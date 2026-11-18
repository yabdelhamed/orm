import type { SqlStorage } from '@internal/sql-contract/types';
import {
  createContract,
  type StartupOptionsRefuser,
  startStartupOptionsRefuser,
} from '@repo/test-utils';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import postgresServerless from '../src/runtime/postgres-serverless';

describe('a serverless connection whose startup options the server refuses', () => {
  let refuser: StartupOptionsRefuser;

  beforeEach(async () => {
    refuser = await startStartupOptionsRefuser();
  });

  afterEach(async () => {
    await refuser.close();
  });

  it('is opened once more without them, and fails with the refusal at the end of its causes', async () => {
    const error = await postgresServerless({ contract: createContract<SqlStorage>() })
      .connect({ url: refuser.url })
      .then(
        () => undefined,
        (failure: unknown) => failure,
      );

    expect(refuser.all().map((parameters) => parameters['options'])).toEqual([
      '-c DateStyle=ISO -c lc_monetary=C',
      undefined,
    ]);
    expect(error).toMatchObject({
      code: 'DRIVER.CONNECTION_FAILED',
      cause: { kind: 'sql_connection', cause: { cause: { code: 'DRIVER.CONNECTION_FAILED' } } },
    });
  });
});
