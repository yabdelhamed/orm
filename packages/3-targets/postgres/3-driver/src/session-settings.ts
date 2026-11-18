import type { SessionSettings } from '@internal/framework-components/components';
import {
  Client,
  type ClientBase,
  type ClientConfig,
  DatabaseError,
  Pool,
  type PoolClient,
  type PoolConfig,
} from 'pg';
import { parse } from 'pg-connection-string';

/** The settings pg's `ConnectionParameters` reads from a parsed connection string, except `binary`, which a pg client also applies to every query when it is in the client's own settings. Any other query parameter is not a connection setting, and pg ignores it in a connection string. */
const CONNECTION_SETTINGS = [
  'user',
  'password',
  'host',
  'port',
  'database',
  'options',
  'ssl',
  'sslnegotiation',
  'client_encoding',
  'replication',
  'application_name',
  'fallback_application_name',
  'statement_timeout',
  'lock_timeout',
  'idle_in_transaction_session_timeout',
  'query_timeout',
] as const;

function startupOptions(sessionSettings: SessionSettings): string {
  return Object.entries(sessionSettings)
    .map(([name, value]) => `-c ${name}=${value.replace(/[\\ ]/g, '\\$&')}`)
    .join(' ');
}

/**
 * The pg settings of a connection that starts with `sessionSettings`: the connection settings `config` gives, its connection string read as pg reads it, and each session setting as a startup option after the options the connection string gives, or else after `PGOPTIONS`, which is where pg reads them from. A startup option sets the session's default, so `RESET ALL` keeps it.
 */
export function pgConnectionConfig(
  config: ClientConfig,
  sessionSettings: SessionSettings,
): ClientConfig {
  const { connectionString, ...rest } = config;
  const merged: ClientConfig = { ...rest };
  if (connectionString !== undefined) {
    const parsed = parse(connectionString);
    for (const setting of CONNECTION_SETTINGS) {
      const value: unknown = Reflect.get(parsed, setting);
      if (value !== undefined) Object.assign(merged, { [setting]: value });
    }
  }
  const startup = startupOptions(sessionSettings);
  if (startup === '') return merged;
  const given = merged.options || process.env['PGOPTIONS'];
  merged.options = given ? `${given} ${startup}` : startup;
  return merged;
}

/** SQLSTATEs a server answers a startup message with for a reason other than its options: a refused sign-in, a missing database, a busy or starting server. */
const NOT_ABOUT_STARTUP_OPTIONS = /^(28...|53...|3D000|57P03)$/;

/**
 * Whether a failed connect may be the server refusing the session's startup options, as PgBouncer and other poolers refuse options they cannot apply: the server answered the startup message with an error other than a refused sign-in, a missing database or a busy server.
 */
export function refusedStartupOptions(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code: unknown = Reflect.get(error, 'code');
  return (
    typeof code === 'string' &&
    /^[0-9A-Z]{5}$/.test(code) &&
    !NOT_ABOUT_STARTUP_OPTIONS.test(code) &&
    error instanceof DatabaseError
  );
}

/** Whether `error`, or an error in its chain of causes, such as the pg error a driver error wraps, may be the server refusing the startup options. */
function refusedStartupOptionsWithin(error: unknown): boolean {
  for (let current = error; current instanceof Error; current = current.cause) {
    if (refusedStartupOptions(current)) return true;
  }
  return false;
}

function sqlStateOf(error: unknown): string | undefined {
  return error instanceof DatabaseError ? error.code : undefined;
}

/** `error`, with `first` as the cause at the end of its chain of causes, so a failed retry also reports the failure that led to it. */
function retriedAfter(error: unknown, first: unknown): unknown {
  let last: unknown = error;
  while (last instanceof Error && last.cause instanceof Error) last = last.cause;
  if (last instanceof Error && last.cause === undefined) last.cause = first;
  return error;
}

/** The pools and clients made by `createPgPool` and `createPgClient`, with the settings their sessions start with. */
const startupSettingsOf = new WeakMap<object, SessionSettings>();

/** The clients a pool made by `createPgPool` opened without startup options, after the server refused them. */
const openedWithoutStartupOptions = new WeakSet<object>();

/** Whether a pool made by `createPgPool` still starts its sessions with the settings as startup options. */
const sendsStartupOptions = new WeakMap<Pool, { value: boolean }>();

/** A pg client class whose every client starts its session with `sessionSettings` while `startupOptions` says so. It reads its connection string, and `PGOPTIONS`, when each client is made, as pg does. */
function clientClassStartingWith(
  sessionSettings: SessionSettings,
  startupOptions: { readonly value: boolean } = { value: true },
): typeof Client {
  return class SessionSettingsClient extends Client {
    constructor(config?: ClientConfig) {
      super(pgConnectionConfig({ ...config }, startupOptions.value ? sessionSettings : {}));
      if (!startupOptions.value) openedWithoutStartupOptions.add(this);
    }
  };
}

/** A pg pool whose connections start their sessions with `sessionSettings`, until {@link connectPgPool} finds that the server refuses them as startup options. */
export function createPgPool(config: PoolConfig, sessionSettings: SessionSettings): Pool {
  const startupOptions = { value: true };
  const pool = new Pool({
    ...config,
    Client: clientClassStartingWith(sessionSettings, startupOptions),
  });
  startupSettingsOf.set(pool, sessionSettings);
  sendsStartupOptions.set(pool, startupOptions);
  return pool;
}

/**
 * Takes a client from `pool`. When the server refuses the startup options of a pool made by `createPgPool` with session settings, the pool opens its connections without them from then on, and this takes a client once more; a {@link SessionSettingsGuard} then sets the settings with a statement. When that connection is refused with the same SQLSTATE, the refusal was not about the options, so the pool goes back to sending them.
 */
export async function connectPgPool(pool: Pool): Promise<PoolClient> {
  try {
    return await pool.connect();
  } catch (error) {
    const startupOptions = sendsStartupOptions.get(pool);
    const settings = startupSettingsOf.get(pool) ?? {};
    if (
      startupOptions === undefined ||
      Object.keys(settings).length === 0 ||
      !refusedStartupOptions(error)
    ) {
      throw error;
    }
    startupOptions.value = false;
    try {
      return await pool.connect();
    } catch (retryError) {
      if (sqlStateOf(retryError) === sqlStateOf(error)) startupOptions.value = true;
      throw retriedAfter(retryError, error);
    }
  }
}

/** A pg client whose session starts with `sessionSettings`. */
export function createPgClient(config: ClientConfig, sessionSettings: SessionSettings): Client {
  const SessionSettingsClient = clientClassStartingWith(sessionSettings);
  const client = new SessionSettingsClient(config);
  startupSettingsOf.set(client, sessionSettings);
  return client;
}

/**
 * Runs `open` on a client made by `createPgClient` with `sessionSettings`. When the server refuses its startup options, it runs `open` once more on a pg client that sends none, whose settings `open` must then ensure, with a {@link SessionSettingsGuard} made for that client. `open` must end the client it was given when it fails.
 */
export async function openPgClient<T>(
  config: ClientConfig,
  sessionSettings: SessionSettings,
  open: (client: Client) => Promise<T>,
): Promise<T> {
  try {
    return await open(createPgClient(config, sessionSettings));
  } catch (error) {
    if (Object.keys(sessionSettings).length === 0 || !refusedStartupOptionsWithin(error)) {
      throw error;
    }
    try {
      return await open(new Client(config));
    } catch (retryError) {
      throw retriedAfter(retryError, error);
    }
  }
}

function startsWith(poolOrClient: object, sessionSettings: SessionSettings): boolean {
  const atStartup = startupSettingsOf.get(poolOrClient);
  return (
    atStartup !== undefined &&
    Object.entries(sessionSettings).every(([name, value]) => atStartup[name] === value)
  );
}

/**
 * Ensures the session settings a target declares on each pg client a driver uses from `poolOrClient`. A pool or client made by `createPgPool` or `createPgClient` with the settings needs nothing, because each session starts with them and `RESET ALL` keeps a startup setting, except on a connection the pool opened without them after the server refused them. On any other, each client is set once, and again after it was handed out for exclusive use, whose holder may have changed or reset its session.
 */
export class SessionSettingsGuard {
  readonly #entries: readonly (readonly [string, string])[];
  readonly #startsWithSettings: boolean;
  readonly #ensured = new WeakSet<ClientBase>();

  constructor(sessionSettings: SessionSettings, poolOrClient: object) {
    this.#entries = Object.entries(sessionSettings);
    this.#startsWithSettings = startsWith(poolOrClient, sessionSettings);
  }

  needs(client: ClientBase): boolean {
    if (this.#entries.length === 0 || this.#ensured.has(client)) return false;
    return !this.#startsWithSettings || openedWithoutStartupOptions.has(client);
  }

  /** Sets the settings on a client that {@link SessionSettingsGuard.needs} them. */
  async ensure(client: ClientBase): Promise<void> {
    const calls = this.#entries.map(
      (_, index) => `set_config($${index * 2 + 1}, $${index * 2 + 2}, false)`,
    );
    await client.query(`SELECT ${calls.join(', ')}`, this.#entries.flat());
    this.#ensured.add(client);
  }

  /** Marks a client returned from exclusive use, so its settings are ensured again before the driver next uses it. */
  forget(client: ClientBase): void {
    this.#ensured.delete(client);
  }
}
