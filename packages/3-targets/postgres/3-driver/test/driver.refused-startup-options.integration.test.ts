import { createDevDatabase, startStartupOptionsRefuser, timeouts } from '@repo/test-utils';
import { afterEach, describe, expect, it } from 'vitest';
import postgresControlDriverDescriptor from '../src/exports/control';
import { createBoundDriverFromBinding } from '../src/postgres-driver';
import { queryRows } from './sql-queryable-test-utils';

const SESSION_SETTINGS = { DateStyle: 'ISO', lc_monetary: 'C' } as const;

type Queryable = Parameters<typeof queryRows>[0];

async function settingsOf(
  queryable: Queryable,
): Promise<{ DateStyle: string; lc_monetary: string }> {
  const [dateStyle] = await queryRows<{ DateStyle: string }>(queryable, 'SHOW DateStyle');
  const [lcMonetary] = await queryRows<{ lc_monetary: string }>(queryable, 'SHOW lc_monetary');
  return { DateStyle: dateStyle?.DateStyle ?? '', lc_monetary: lcMonetary?.lc_monetary ?? '' };
}

const APPLIED = { DateStyle: expect.stringMatching(/^ISO/), lc_monetary: 'C' };

describe('the session settings behind a pooler that refuses startup options', () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
  });

  async function urlThroughRefuser(): Promise<string> {
    const database = await createDevDatabase();
    cleanups.push(() => database.close());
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
    'are set after connecting on a control connection',
    async () => {
      const driver = await postgresControlDriverDescriptor.create(await urlThroughRefuser(), {
        sessionSettings: SESSION_SETTINGS,
      });
      cleanups.push(() => driver.close());

      const dateStyle = await driver.query<{ DateStyle: string }>('SHOW DateStyle');
      const lcMonetary = await driver.query<{ lc_monetary: string }>('SHOW lc_monetary');
      expect({
        DateStyle: dateStyle.rows[0]?.DateStyle,
        lc_monetary: lcMonetary.rows[0]?.lc_monetary,
      }).toEqual(APPLIED);
    },
    timeouts.spinUpPpgDev,
  );

  it(
    'are set after connecting on each connection of a url binding',
    async () => {
      const driver = createBoundDriverFromBinding(
        { kind: 'url', url: await urlThroughRefuser() },
        undefined,
        { sessionSettings: SESSION_SETTINGS },
      );
      cleanups.push(() => driver.close());

      expect(await settingsOf(driver)).toEqual(APPLIED);
      const connection = await driver.acquireConnection();
      expect(await settingsOf(connection)).toEqual(APPLIED);
      await connection.release();
    },
    timeouts.spinUpPpgDev,
  );
});
