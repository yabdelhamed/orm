import {
  type StartupOptionsRefuser,
  type StartupParameterRecorder,
  startStartupOptionsRefuser,
  startStartupParameterRecorder,
} from '@repo/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import postgresControlDriverDescriptor from '../src/exports/control';
import postgresRuntimeDriverDescriptor from '../src/exports/runtime';
import { createBoundDriverFromBinding } from '../src/postgres-driver';
import { queryRows } from './sql-queryable-test-utils';

const SESSION_SETTINGS = { DateStyle: 'ISO', lc_monetary: 'C' } as const;

const URL_OPTIONS = 'options=-c%20search_path%3Dreports%20-c%20DateStyle%3DGerman';
const GIVEN_OPTIONS = '-c search_path=reports -c DateStyle=German';

function optionsOf(recorder: StartupParameterRecorder): (string | undefined)[] {
  return recorder.all().map((parameters) => parameters['options']);
}

async function failureOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => undefined,
    (failure: unknown) => failure,
  );
}

async function queryOnUrlBinding(url: string): Promise<unknown> {
  const driver = createBoundDriverFromBinding({ kind: 'url', url }, undefined, {
    sessionSettings: SESSION_SETTINGS,
  });
  const failure = await failureOf(queryRows(driver, 'select 1'));
  await driver.close().catch(() => undefined);
  return failure;
}

describe('the startup message of a connection the driver opens', () => {
  let recorder: StartupParameterRecorder;

  beforeEach(async () => {
    recorder = await startStartupParameterRecorder();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await recorder.close();
  });

  it('carries no options on a control connection', async () => {
    await failureOf(
      postgresControlDriverDescriptor.create(recorder.url, { sessionSettings: SESSION_SETTINGS }),
    );

    expect(optionsOf(recorder)).toEqual([undefined]);
  });

  it('carries exactly the options the URL gives on a control connection', async () => {
    await failureOf(
      postgresControlDriverDescriptor.create(`${recorder.url}?${URL_OPTIONS}`, {
        sessionSettings: SESSION_SETTINGS,
      }),
    );

    expect(optionsOf(recorder)).toEqual([GIVEN_OPTIONS]);
  });

  it('carries no options on a connection of a url binding', async () => {
    await queryOnUrlBinding(recorder.url);

    expect(optionsOf(recorder)).toEqual([undefined]);
  });

  it('carries exactly the options the URL gives on a connection of a url binding', async () => {
    await queryOnUrlBinding(`${recorder.url}?${URL_OPTIONS}`);

    expect(optionsOf(recorder)).toEqual([GIVEN_OPTIONS]);
  });

  it('carries exactly the options PGOPTIONS gives on a connection a runtime driver opens', async () => {
    vi.stubEnv('PGOPTIONS', '-c search_path=later');
    const driver = postgresRuntimeDriverDescriptor.create(undefined, SESSION_SETTINGS);
    await driver.connect({ kind: 'url', url: recorder.url });
    await failureOf(queryRows(driver, 'select 1'));
    await driver.close().catch(() => undefined);

    expect(optionsOf(recorder)).toEqual(['-c search_path=later']);
  });
});

describe('a connect the server refuses', () => {
  let refuser: StartupOptionsRefuser;

  beforeEach(async () => {
    refuser = await startStartupOptionsRefuser();
  });

  afterEach(async () => {
    await refuser.close();
  });

  it("is not retried on a control connection, and fails with the server's message and hint", async () => {
    const error = await failureOf(
      postgresControlDriverDescriptor.create(`${refuser.url}?${URL_OPTIONS}`, {
        sessionSettings: SESSION_SETTINGS,
      }),
    );

    expect(optionsOf(refuser)).toEqual([GIVEN_OPTIONS]);
    expect(error).toMatchObject({
      code: 'DRIVER.CONNECTION_FAILED',
      why: `${refuser.message} Hint: ${refuser.hint}`,
      meta: { sqlState: refuser.sqlState },
      cause: { code: refuser.sqlState, message: refuser.message },
    });
  });

  it('is not retried on a url binding, and fails with the server error', async () => {
    const error = await queryOnUrlBinding(`${refuser.url}?${URL_OPTIONS}`);

    expect(optionsOf(refuser)).toEqual([GIVEN_OPTIONS]);
    expect(error).toMatchObject({
      message: refuser.message,
      sqlState: refuser.sqlState,
      cause: { code: refuser.sqlState },
    });
  });
});
