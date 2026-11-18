import { createDevDatabase, startStartupOptionsRefuser, timeouts } from '@repo/test-utils';
import pg from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import postgresControlDriverDescriptor from '../src/exports/control';
import { createBoundDriverFromBinding } from '../src/postgres-driver';
import { executeSql, queryRows } from './sql-queryable-test-utils';

const SESSION_SETTINGS = { DateStyle: 'ISO', lc_monetary: 'C' } as const;
const OTHER_SETTINGS = { DateStyle: 'German, DMY', lc_monetary: 'POSIX' } as const;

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

describe('the session settings on a connection the driver opens', () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
  });

  /** A dev database whose session holds settings other than the target's. The dev database runs every connection in one session, so a `SET` reaches the connections opened after it. */
  async function databaseWithOtherSettings(): Promise<string> {
    const database = await createDevDatabase();
    cleanups.push(() => database.close());
    const admin = new pg.Client({ connectionString: database.connectionString });
    await admin.connect();
    try {
      for (const [name, value] of Object.entries(OTHER_SETTINGS)) {
        await admin.query(`SET ${name} TO '${value}'`);
      }
    } finally {
      await admin.end();
    }
    return database.connectionString;
  }

  async function throughRefuser(databaseUrl: string): Promise<string> {
    const url = new URL(databaseUrl);
    const refuser = await startStartupOptionsRefuser({
      forwardTo: { host: url.hostname, port: Number(url.port) },
    });
    cleanups.push(() => refuser.close());
    const refuserUrl = new URL(refuser.url);
    url.hostname = refuserUrl.hostname;
    url.port = refuserUrl.port;
    return url.toString();
  }

  function urlBindingDriver(url: string) {
    const driver = createBoundDriverFromBinding({ kind: 'url', url }, undefined, {
      sessionSettings: SESSION_SETTINGS,
    });
    cleanups.push(() => driver.close());
    return driver;
  }

  it(
    'start from the other settings without the driver',
    async () => {
      const client = new pg.Client({ connectionString: await databaseWithOtherSettings() });
      await client.connect();
      cleanups.push(() => client.end());
      const result = await client.query(SESSION_QUERY);

      expect(result.rows[0]).toMatchObject(OTHER_SETTINGS);
    },
    timeouts.spinUpPpgDev,
  );

  it(
    'are set after connecting on a control connection',
    async () => {
      const driver = await postgresControlDriverDescriptor.create(
        await databaseWithOtherSettings(),
        { sessionSettings: SESSION_SETTINGS },
      );
      cleanups.push(() => driver.close());

      const result = await driver.query<Session>(SESSION_QUERY);
      expect(result.rows[0]).toMatchObject(APPLIED);
    },
    timeouts.spinUpPpgDev,
  );

  it(
    'are set before first use on a connection of a url binding, and again after a held connection changed them',
    async () => {
      const driver = urlBindingDriver(await databaseWithOtherSettings());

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

  it(
    "are the server's defaults after RESET ALL on a held connection until it is released, and are set again on the next acquire",
    async () => {
      const statements: string[] = [];
      const url = await databaseWithOtherSettings();
      const plain = new pg.Client({ connectionString: url });
      await plain.connect();
      await plain.query('RESET ALL');
      const serverDefaults = (await plain.query(SESSION_QUERY)).rows[0];
      await plain.end();
      const pool = new pg.Pool({ connectionString: url, max: 1 });
      pool.on('connect', (client) => {
        const query = client.query.bind(client);
        client.query = ((request: string | { readonly text: string }, ...rest: unknown[]) => {
          statements.push(typeof request === 'string' ? request : request.text);
          return (query as (...args: unknown[]) => unknown)(request, ...rest);
        }) as typeof client.query;
      });
      cleanups.push(() => pool.end());
      const driver = createBoundDriverFromBinding(
        { kind: 'pgPool', pool, ownedByDriver: false },
        undefined,
        { sessionSettings: SESSION_SETTINGS },
      );
      cleanups.push(() => driver.close());
      const setsSettings = (statement: string) => statement.includes('set_config');

      const held = await driver.acquireConnection();
      expect(await sessionOf(held)).toMatchObject(APPLIED);
      await executeSql(held, 'RESET ALL');
      expect(await sessionOf(held)).toMatchObject({
        DateStyle: serverDefaults?.DateStyle,
        lc_monetary: serverDefaults?.lc_monetary,
      });
      await held.release();
      expect(statements.filter(setsSettings)).toHaveLength(1);

      const again = await driver.acquireConnection();
      expect(await sessionOf(again)).toMatchObject(APPLIED);
      await again.release();
      expect(statements.filter(setsSettings)).toHaveLength(2);
    },
    timeouts.spinUpPpgDev,
  );

  it(
    'are set after connecting through a pooler that refuses startup options',
    async () => {
      const url = await throughRefuser(await databaseWithOtherSettings());
      const control = await postgresControlDriverDescriptor.create(url, {
        sessionSettings: SESSION_SETTINGS,
      });
      cleanups.push(() => control.close());
      const driver = urlBindingDriver(url);

      expect((await control.query<Session>(SESSION_QUERY)).rows[0]).toMatchObject(APPLIED);
      expect(await sessionOf(driver)).toMatchObject(APPLIED);
    },
    timeouts.spinUpPpgDev,
  );
});
