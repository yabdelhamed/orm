import { createDevDatabase, startStartupOptionsRefuser, timeouts } from '@repo/test-utils';
import pg from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import postgresControlDriverDescriptor from '../src/exports/control';
import { createBoundDriverFromBinding } from '../src/postgres-driver';
import { executeSql, queryRows } from './sql-queryable-test-utils';

const SESSION_SETTINGS = { DateStyle: 'ISO', lc_monetary: 'C' } as const;
const OTHER_DEFAULTS = { DateStyle: 'German, DMY', lc_monetary: 'POSIX' } as const;

type Queryable = Parameters<typeof queryRows>[0];

interface Session {
  readonly pid: number;
  readonly DateStyle: string;
  readonly lc_monetary: string;
}

const SESSION_QUERY =
  "SELECT pg_backend_pid() AS pid, current_setting('DateStyle') AS \"DateStyle\", current_setting('lc_monetary') AS lc_monetary";

async function sessionOf(queryable: Queryable): Promise<Session | undefined> {
  const [session] = await queryRows<Session>(queryable, SESSION_QUERY);
  return session;
}

const APPLIED = { DateStyle: expect.stringMatching(/^ISO/), lc_monetary: 'C' };

describe('the session settings behind a pooler that refuses startup options', () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
  });

  /** A URL through a refuser to a dev database holding settings other than the target's. The dev database runs every connection in one session, so a `SET` reaches the connections opened after it; a database that ignores `ALTER DATABASE ... SET` at connect time leaves no other way. */
  async function urlThroughRefuser(): Promise<string> {
    const database = await createDevDatabase();
    cleanups.push(() => database.close());
    const admin = new pg.Client({ connectionString: database.connectionString });
    await admin.connect();
    try {
      for (const [name, value] of Object.entries(OTHER_DEFAULTS)) {
        await admin.query(`SET ${name} TO '${value}'`);
      }
    } finally {
      await admin.end();
    }
    const url = new URL(database.connectionString);
    const refuser = await startStartupOptionsRefuser({
      forwardTo: { host: url.hostname, port: Number(url.port) },
    });
    cleanups.push(() => refuser.close());
    const refuserUrl = new URL(refuser.url);
    url.hostname = refuserUrl.hostname;
    url.port = refuserUrl.port;
    return url.toString();
  }

  it(
    'start a plain session with the other defaults',
    async () => {
      const client = new pg.Client({ connectionString: await urlThroughRefuser() });
      await client.connect();
      cleanups.push(() => client.end());
      const result = await client.query(SESSION_QUERY);

      expect(result.rows[0]).toMatchObject(OTHER_DEFAULTS);
    },
    timeouts.spinUpPpgDev,
  );

  it(
    'are set after connecting on a control connection',
    async () => {
      const driver = await postgresControlDriverDescriptor.create(await urlThroughRefuser(), {
        sessionSettings: SESSION_SETTINGS,
      });
      cleanups.push(() => driver.close());

      const result = await driver.query<Session>(SESSION_QUERY);
      expect(result.rows[0]).toMatchObject(APPLIED);
    },
    timeouts.spinUpPpgDev,
  );

  it(
    'are set after connecting on a connection of a url binding, and again after a held connection changed them',
    async () => {
      const driver = createBoundDriverFromBinding(
        { kind: 'url', url: await urlThroughRefuser() },
        undefined,
        { sessionSettings: SESSION_SETTINGS },
      );
      cleanups.push(() => driver.close());

      expect(await sessionOf(driver)).toMatchObject(APPLIED);

      const held = await driver.acquireConnection();
      const heldSession = await sessionOf(held);
      await executeSql(held, "SET DateStyle TO 'German, DMY'");
      await executeSql(held, "SET lc_monetary TO 'POSIX'");
      await held.release();

      const again = await driver.acquireConnection();
      const againSession = await sessionOf(again);
      await again.release();
      expect(againSession?.pid).toBe(heldSession?.pid);
      expect(againSession).toMatchObject(APPLIED);
    },
    timeouts.spinUpPpgDev,
  );
});
