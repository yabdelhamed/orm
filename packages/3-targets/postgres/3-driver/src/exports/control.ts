import { errorRuntime } from '@internal/errors/execution';
import type { SessionSettings } from '@internal/framework-components/components';
import type {
  ControlDriverConnectOptions,
  ControlDriverDescriptor,
} from '@internal/framework-components/control';
import type { SqlControlDriverInstance } from '@internal/sql-contract/types';
import { SqlQueryError } from '@internal/sql-errors';
import { blindCast } from '@internal/utils/casts';
import { ifDefined } from '@internal/utils/defined';
import { redactDatabaseUrl } from '@internal/utils/redact-db-url';
import { suppressIdleConnectionErrors } from '@internal/utils/suppress-idle-connection-errors';
import { Client, type ClientConfig } from 'pg';
import { postgresDriverDescriptorMeta } from '../core/descriptor-meta';
import { normalizePgClientError, normalizePgConnectFailure } from '../normalize-error';
import { watchClientLoss } from '../pg-client-state';
import { controlTextTypes } from '../server-text-types';
import { createPgClient, refusedStartupOptions, SessionSettingsGuard } from '../session-settings';

export class PostgresControlDriver implements SqlControlDriverInstance<'postgres'> {
  readonly familyId = 'sql' as const;
  readonly targetId = 'postgres' as const;

  private readonly client: Client;

  constructor(client: Client) {
    this.client = watchClientLoss(client);
  }

  async query<Row = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<{ readonly rows: Row[] }> {
    try {
      const query =
        params === undefined
          ? { text: sql, types: controlTextTypes }
          : { text: sql, values: [...params], types: controlTextTypes };
      const result = await this.client.query(query);
      return {
        rows: blindCast<Row[], 'pg query rows are shaped by the query result type'>(result.rows),
      };
    } catch (error) {
      throw normalizePgClientError(this.client, error);
    }
  }

  async databaseName(): Promise<string | undefined> {
    const result = await this.query<{ name: unknown }>('select current_database() as name');
    const name = result.rows[0]?.name;
    return typeof name === 'string' && name.length > 0 ? name : undefined;
  }

  async close(): Promise<void> {
    // On a dropped connection end() itself can reject; the caller already has
    // the real failure.
    await this.client.end().catch(() => {});
  }
}

function watched(client: Client): Client {
  return watchClientLoss(suppressIdleConnectionErrors(client));
}

async function connected(client: Client): Promise<Client> {
  try {
    await client.connect();
    return client;
  } catch (error) {
    await client.end().catch(() => {});
    throw error;
  }
}

/** A connected client whose session has `sessionSettings`: as startup options, or, when the server refuses those, set right after connecting. */
async function connectControlClient(
  config: ClientConfig,
  sessionSettings: SessionSettings,
): Promise<Client> {
  try {
    return await connected(watched(createPgClient(config, sessionSettings)));
  } catch (error) {
    if (Object.keys(sessionSettings).length === 0 || !refusedStartupOptions(error)) throw error;
  }
  const client = await connected(watched(new Client(config)));
  try {
    await new SessionSettingsGuard(sessionSettings, client).ensure(client);
  } catch (error) {
    await client.end().catch(() => {});
    throw error;
  }
  return client;
}

function connectFailureWhy(message: string, error: unknown): string {
  const detail: unknown = error instanceof Error ? Reflect.get(error, 'detail') : undefined;
  const hint: unknown = error instanceof Error ? Reflect.get(error, 'hint') : undefined;
  return [
    message,
    typeof detail === 'string' ? `Detail: ${detail}` : undefined,
    typeof hint === 'string' ? `Hint: ${hint}` : undefined,
  ]
    .filter((part) => part !== undefined)
    .join(' ');
}

/**
 * Postgres driver descriptor for CLI config.
 */
const postgresDriverDescriptor: ControlDriverDescriptor<'sql', 'postgres', PostgresControlDriver> =
  {
    ...postgresDriverDescriptorMeta,
    async create(
      url: string,
      options?: ControlDriverConnectOptions,
    ): Promise<PostgresControlDriver> {
      const config = {
        connectionString: url,
        ...ifDefined('connectionTimeoutMillis', options?.connectTimeoutMs),
      };
      try {
        return new PostgresControlDriver(
          await connectControlClient(config, options?.sessionSettings ?? {}),
        );
      } catch (error) {
        const normalized = normalizePgConnectFailure(error);
        const redacted = redactDatabaseUrl(url);

        const codeFromSqlState = SqlQueryError.is(normalized) ? normalized.sqlState : undefined;
        const causeCode =
          'cause' in normalized && normalized.cause && typeof normalized.cause === 'object'
            ? blindCast<
                { readonly code?: unknown },
                'normalized connection cause is object-shaped'
              >(normalized.cause).code
            : undefined;
        const sqlState = codeFromSqlState ?? causeCode;

        throw errorRuntime('DRIVER.CONNECTION_FAILED', 'Database connection failed', {
          why: connectFailureWhy(normalized.message, error),
          fix: 'Verify the database URL, ensure the database is reachable, and confirm credentials/permissions',
          meta: {
            ...ifDefined('sqlState', sqlState),
            ...redacted,
          },
          cause: error,
        });
      }
    },
  };

export default postgresDriverDescriptor;
