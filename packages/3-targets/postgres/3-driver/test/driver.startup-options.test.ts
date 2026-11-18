import {
  type StartupOptionsRefuser,
  type StartupParameterRecorder,
  startStartupOptionsRefuser,
  startStartupParameterRecorder,
} from '@repo/test-utils';
import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import postgresControlDriverDescriptor from '../src/exports/control';
import postgresRuntimeDriverDescriptor from '../src/exports/runtime';
import { createBoundDriverFromBinding } from '../src/postgres-driver';
import { createPgPool } from '../src/session-settings';
import { queryRows } from './sql-queryable-test-utils';

const SESSION_SETTINGS = { DateStyle: 'ISO', lc_monetary: 'C' } as const;

const URL_OPTIONS = 'options=-c%20search_path%3Dreports%20-c%20DateStyle%3DGerman';

describe('the startup options of a connection', () => {
  let recorder: StartupParameterRecorder;

  beforeEach(async () => {
    recorder = await startStartupParameterRecorder();
  });

  afterEach(async () => {
    await recorder.close();
  });

  it('set the session settings, after the options the URL gives, on a runtime connection Prisma opens', async () => {
    const driver = createBoundDriverFromBinding(
      { kind: 'url', url: `${recorder.url}?${URL_OPTIONS}` },
      undefined,
      { sessionSettings: SESSION_SETTINGS },
    );
    await queryRows(driver, 'select 1').catch(() => undefined);
    await driver.close().catch(() => undefined);

    expect((await recorder.next())['options']).toBe(
      '-c search_path=reports -c DateStyle=German -c DateStyle=ISO -c lc_monetary=C',
    );
  });

  it('set the session settings a runtime driver is created with on the connections it opens', async () => {
    const driver = postgresRuntimeDriverDescriptor.create(undefined, SESSION_SETTINGS);
    await driver.connect({ kind: 'url', url: recorder.url });
    await queryRows(driver, 'select 1').catch(() => undefined);
    await driver.close().catch(() => undefined);

    expect((await recorder.next())['options']).toBe('-c DateStyle=ISO -c lc_monetary=C');
  });

  it('set the session settings on a control connection Prisma opens', async () => {
    await postgresControlDriverDescriptor
      .create(recorder.url, { sessionSettings: SESSION_SETTINGS })
      .catch(() => undefined);

    expect((await recorder.next())['options']).toBe('-c DateStyle=ISO -c lc_monetary=C');
  });

  it('are left as they are on a client the application supplies', async () => {
    const driver = createBoundDriverFromBinding(
      {
        kind: 'pgClient',
        client: new pg.Client({ connectionString: `${recorder.url}?${URL_OPTIONS}` }),
        ownedByDriver: false,
      },
      undefined,
      { sessionSettings: SESSION_SETTINGS },
    );
    await queryRows(driver, 'select 1').catch(() => undefined);
    await driver.close().catch(() => undefined);

    expect((await recorder.next())['options']).toBe('-c search_path=reports -c DateStyle=German');
  });

  it('read PGOPTIONS when a pool opens each connection, not once when the pool is made', async () => {
    const pool = createPgPool({ connectionString: recorder.url }, SESSION_SETTINGS);
    vi.stubEnv('PGOPTIONS', '-c search_path=later');
    try {
      await pool.connect().catch(() => undefined);
      expect((await recorder.next())['options']).toBe(
        '-c search_path=later -c DateStyle=ISO -c lc_monetary=C',
      );
    } finally {
      vi.unstubAllEnvs();
      await pool.end().catch(() => undefined);
    }
  });
});

const STARTUP = '-c DateStyle=ISO -c lc_monetary=C';
const URL_OWN_OPTIONS = 'options=-c%20search_path%3Dreports';

function optionsOf(refuser: StartupOptionsRefuser): (string | undefined)[] {
  return refuser.all().map((parameters) => parameters['options']);
}

async function failureOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => undefined,
    (failure: unknown) => failure,
  );
}

describe('a control connection whose startup options the server refuses', () => {
  let refuser: StartupOptionsRefuser;

  beforeEach(async () => {
    refuser = await startStartupOptionsRefuser();
  });

  afterEach(async () => {
    await refuser.close();
  });

  it('is opened once more without them', async () => {
    await failureOf(
      postgresControlDriverDescriptor.create(refuser.url, { sessionSettings: SESSION_SETTINGS }),
    );

    expect(optionsOf(refuser)).toEqual([STARTUP, undefined]);
  });

  it('is not opened again when there are no session settings', async () => {
    await failureOf(postgresControlDriverDescriptor.create(`${refuser.url}?${URL_OWN_OPTIONS}`));

    expect(optionsOf(refuser)).toEqual(['-c search_path=reports']);
  });

  it("fails with the server's refusal and hint, caused by the first refusal, when the URL's own options are refused", async () => {
    const error = await failureOf(
      postgresControlDriverDescriptor.create(`${refuser.url}?${URL_OWN_OPTIONS}`, {
        sessionSettings: SESSION_SETTINGS,
      }),
    );

    expect(optionsOf(refuser)).toEqual([
      `-c search_path=reports ${STARTUP}`,
      '-c search_path=reports',
    ]);
    expect(error).toMatchObject({
      code: 'DRIVER.CONNECTION_FAILED',
      why: `${refuser.message} Hint: ${refuser.hint}`,
      meta: { sqlState: refuser.sqlState },
      cause: {
        code: refuser.sqlState,
        cause: { code: refuser.sqlState, message: refuser.message },
      },
    });
  });
});

describe('a url binding whose startup options the server refuses', () => {
  const refusers: StartupOptionsRefuser[] = [];

  afterEach(async () => {
    for (const refuser of refusers.splice(0)) await refuser.close();
  });

  async function refuserWith(options?: { readonly refuseEvery?: boolean }) {
    const refuser = await startStartupOptionsRefuser(options);
    refusers.push(refuser);
    return refuser;
  }

  async function queryTwice(url: string, sessionSettings = SESSION_SETTINGS as object) {
    const driver = createBoundDriverFromBinding({ kind: 'url', url }, undefined, {
      sessionSettings: { ...sessionSettings },
    });
    const first = await failureOf(queryRows(driver, 'select 1'));
    await failureOf(queryRows(driver, 'select 1'));
    await driver.close().catch(() => undefined);
    return first;
  }

  it('opens its connections without them from then on', async () => {
    const refuser = await refuserWith();
    await queryTwice(refuser.url);

    expect(optionsOf(refuser)).toEqual([STARTUP, undefined, undefined]);
  });

  it('goes back to startup options when the connection without them is refused as well', async () => {
    const refuser = await refuserWith({ refuseEvery: true });
    const error = await queryTwice(refuser.url);

    expect(optionsOf(refuser)).toEqual([STARTUP, undefined, STARTUP, undefined]);
    expect(error).toMatchObject({
      cause: { code: refuser.sqlState, cause: { code: refuser.sqlState } },
    });
  });

  it('is not opened again when there are no session settings', async () => {
    const refuser = await refuserWith();
    await queryTwice(`${refuser.url}?${URL_OWN_OPTIONS}`, {});

    expect(optionsOf(refuser)).toEqual(['-c search_path=reports', '-c search_path=reports']);
  });
});
