import type { SqlStorage } from '@internal/sql-contract/types';
import {
  createContract,
  type StartupOptionsRefuser,
  type StartupParameterRecorder,
  startStartupOptionsRefuser,
  startStartupParameterRecorder,
  timeouts,
} from '@repo/test-utils';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import postgres from '../src/runtime/postgres';
import postgresServerless from '../src/runtime/postgres-serverless';

const contract = createContract<SqlStorage>();
const URL_OPTIONS = 'options=-c%20search_path%3Dreports';

function optionsOf(recorder: StartupParameterRecorder): (string | undefined)[] {
  return recorder.all().map((parameters) => parameters['options']);
}

async function failureOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => undefined,
    (failure: unknown) => failure,
  );
}

async function executeOnce(url: string): Promise<void> {
  const db = postgres({ contract, url, verifyMarker: false });
  await failureOf(db.execute(db.raw.sql`SELECT 1`.affectedCount().build()));
  await db.close().catch(() => undefined);
}

describe('the startup message of a connection the client opens from a URL', () => {
  let recorder: StartupParameterRecorder;

  beforeEach(async () => {
    recorder = await startStartupParameterRecorder();
  });

  afterEach(async () => {
    await recorder.close();
  });

  it(
    'carries no options from Prisma',
    async () => {
      await executeOnce(recorder.url);

      expect(optionsOf(recorder)).toEqual([undefined]);
    },
    timeouts.databaseOperation,
  );

  it(
    'carries no options from Prisma on a serverless connection',
    async () => {
      await failureOf(postgresServerless({ contract }).connect({ url: recorder.url }));

      expect(optionsOf(recorder)).toEqual([undefined]);
    },
    timeouts.databaseOperation,
  );

  it(
    'carries exactly the options the URL gives on a serverless connection',
    async () => {
      await failureOf(
        postgresServerless({ contract }).connect({ url: `${recorder.url}?${URL_OPTIONS}` }),
      );

      expect(optionsOf(recorder)).toEqual(['-c search_path=reports']);
    },
    timeouts.databaseOperation,
  );
});

describe('a serverless connect the server refuses', () => {
  let refuser: StartupOptionsRefuser;

  beforeEach(async () => {
    refuser = await startStartupOptionsRefuser();
  });

  afterEach(async () => {
    await refuser.close();
  });

  it(
    'is not retried, and fails with the server error',
    async () => {
      const error = await failureOf(
        postgresServerless({ contract }).connect({ url: `${refuser.url}?${URL_OPTIONS}` }),
      );

      expect(optionsOf(refuser)).toEqual(['-c search_path=reports']);
      expect(error).toMatchObject({
        code: 'DRIVER.CONNECTION_FAILED',
        why: refuser.message,
        cause: { sqlState: refuser.sqlState, cause: { code: refuser.sqlState } },
      });
    },
    timeouts.databaseOperation,
  );
});
