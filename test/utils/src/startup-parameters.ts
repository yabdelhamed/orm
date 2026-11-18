import { connect, createServer, type Socket } from 'node:net';

const SSL_REQUEST_CODE = 80_877_103;
const SSL_REFUSED = 'N';

export type StartupParameters = Readonly<Record<string, string>>;

/** A server that records the parameters of each PostgreSQL startup message it receives, then drops the connection. */
export interface StartupParameterRecorder {
  /** A URL that points a PostgreSQL client at the recorder. */
  readonly url: string;
  /** The parameters of the next startup message the recorder receives. */
  next(): Promise<StartupParameters>;
  /** The parameters of every startup message the recorder has received, in order. */
  all(): readonly StartupParameters[];
  close(): Promise<void>;
}

/** A recorder that refuses each startup message carrying `options` with a FATAL error, as PgBouncer refuses one it cannot apply. */
export interface StartupOptionsRefuser extends StartupParameterRecorder {
  /** The SQLSTATE of the refusal. */
  readonly sqlState: string;
  /** The message of the refusal. */
  readonly message: string;
  /** The hint of the refusal. */
  readonly hint: string;
}

export interface ServerAddress {
  readonly host: string;
  readonly port: number;
}

function parametersOf(message: Buffer): StartupParameters {
  const fields = message.subarray(8).toString('utf8').split('\0');
  const parameters: Record<string, string> = {};
  for (let index = 0; index + 1 < fields.length && fields[index] !== ''; index += 2) {
    parameters[fields[index] ?? ''] = fields[index + 1] ?? '';
  }
  return parameters;
}

function errorResponse(sqlState: string, message: string, hint: string): Buffer {
  const fields = Buffer.from(`SFATAL\0VFATAL\0C${sqlState}\0M${message}\0H${hint}\0\0`, 'utf8');
  const header = Buffer.alloc(5);
  header.write('E', 0);
  header.writeInt32BE(fields.length + 4, 1);
  return Buffer.concat([header, fields]);
}

type StartupHandler = (
  socket: Socket,
  parameters: StartupParameters,
  startup: Buffer,
  sockets: Set<Socket>,
) => void;

async function startStartupServer(
  user: string,
  handle: StartupHandler,
): Promise<StartupParameterRecorder> {
  const all: StartupParameters[] = [];
  const received: StartupParameters[] = [];
  const waiting: ((parameters: StartupParameters) => void)[] = [];
  const record = (parameters: StartupParameters) => {
    all.push(parameters);
    const waiter = waiting.shift();
    if (waiter === undefined) received.push(parameters);
    else waiter(parameters);
  };

  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    let buffered = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      while (buffered.length >= 8 && buffered.length >= buffered.readInt32BE(0)) {
        const length = buffered.readInt32BE(0);
        const message = buffered.subarray(0, length);
        buffered = buffered.subarray(length);
        if (message.readInt32BE(4) === SSL_REQUEST_CODE) {
          socket.write(SSL_REFUSED);
          continue;
        }
        socket.off('data', onData);
        const parameters = parametersOf(message);
        record(parameters);
        handle(socket, parameters, Buffer.concat([message, buffered]), sockets);
        return;
      }
    };
    socket.on('data', onData);
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;

  return {
    url: `postgres://${user}@127.0.0.1:${port}/${user}`,
    next: () => {
      const parameters = received.shift();
      if (parameters !== undefined) return Promise.resolve(parameters);
      return new Promise((resolve) => waiting.push(resolve));
    },
    all: () => [...all],
    close: () =>
      new Promise((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

export function startStartupParameterRecorder(): Promise<StartupParameterRecorder> {
  return startStartupServer('recorder', (socket) => socket.destroy());
}

function forward(socket: Socket, startup: Buffer, to: ServerAddress, sockets: Set<Socket>): void {
  const upstream = connect(to.port, to.host);
  sockets.add(upstream);
  upstream.on('close', () => {
    sockets.delete(upstream);
    socket.destroy();
  });
  upstream.on('error', () => socket.destroy());
  socket.on('close', () => upstream.destroy());
  upstream.write(startup);
  socket.pipe(upstream);
  upstream.pipe(socket);
}

/**
 * Starts a server that records each startup message and refuses one carrying `options`, or every one with `refuseEvery`. One it does not refuse it forwards, with everything after it, to `forwardTo`; without `forwardTo` it drops the connection.
 */
export async function startStartupOptionsRefuser(options?: {
  readonly forwardTo?: ServerAddress;
  readonly refuseEvery?: boolean;
}): Promise<StartupOptionsRefuser> {
  const sqlState = '08P01';
  const message = 'unsupported startup parameter: options';
  const hint = 'Remove options from the connection string';
  const forwardTo = options?.forwardTo;
  const refuses = (parameters: StartupParameters) =>
    options?.refuseEvery === true || parameters['options'] !== undefined;
  const server = await startStartupServer('refuser', (socket, parameters, startup, sockets) => {
    if (refuses(parameters)) socket.end(errorResponse(sqlState, message, hint));
    else if (forwardTo === undefined) socket.destroy();
    else forward(socket, startup, forwardTo, sockets);
  });
  return { ...server, sqlState, message, hint };
}
