import { EventEmitter } from 'node:events';
import type { Client } from 'pg';
import { types as pgTypes } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { PostgresControlDriver } from '../src/exports/control';

describe('@internal/driver-postgres control', () => {
  it('absorbs client error events after create() instead of crashing the process', async () => {
    const listeners = new Map<string, (...args: unknown[]) => void>();
    const mockClient = {
      connect: vi.fn(async () => {}),
      end: vi.fn(async () => {}),
      on: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
        listeners.set(event, listener);
      }),
    };
    vi.doMock('pg', () => ({
      Client: vi.fn(function Client() {
        return mockClient;
      }),
    }));
    vi.resetModules();
    const { default: descriptor } = await import('../src/exports/control');

    const driver = await descriptor.create('postgres://localhost/test');

    expect(listeners.has('error')).toBe(true);
    expect(() =>
      listeners.get('error')?.(new Error('connection terminated unexpectedly')),
    ).not.toThrow();

    await driver.close();
    vi.doUnmock('pg');
  });

  it('passes the URL and a connect timeout to the client as given, and sets the session settings with one statement after connecting', async () => {
    const configs: unknown[] = [];
    const events: string[] = [];
    const mockClient = {
      connect: vi.fn(async () => {
        events.push('connect');
      }),
      query: vi.fn(async (text: string, values: unknown[]) => {
        events.push(`${text} ${JSON.stringify(values)}`);
        return { rows: [] };
      }),
      end: vi.fn(async () => {}),
      on: vi.fn(),
    };
    vi.doMock('pg', () => ({
      Client: vi.fn(function Client(config: unknown) {
        configs.push(config);
        return mockClient;
      }),
    }));
    vi.resetModules();
    const { default: descriptor } = await import('../src/exports/control');

    await descriptor.create('postgres://localhost/test?options=-c%20search_path%3Dapp', {
      connectTimeoutMs: 3000,
      sessionSettings: { DateStyle: 'ISO', lc_monetary: 'C' },
    });
    await descriptor.create('postgres://localhost/test');

    expect(configs).toEqual([
      {
        connectionString: 'postgres://localhost/test?options=-c%20search_path%3Dapp',
        connectionTimeoutMillis: 3000,
      },
      { connectionString: 'postgres://localhost/test' },
    ]);
    expect(events).toEqual([
      'connect',
      'SELECT set_config($1, $2, false), set_config($3, $4, false) ["DateStyle","ISO","lc_monetary","C"]',
      'connect',
    ]);
    vi.doUnmock('pg');
  });

  it('fails the connection with the error of the statement that sets the session settings, and ends the client', async () => {
    const refused = Object.assign(new Error('parameter "lc_monetary" cannot be changed now'), {
      code: '55P02',
    });
    const mockClient = {
      connect: vi.fn(async () => {}),
      query: vi.fn(async () => {
        throw refused;
      }),
      end: vi.fn(async () => {}),
      on: vi.fn(),
    };
    vi.doMock('pg', () => ({
      Client: vi.fn(function Client() {
        return mockClient;
      }),
    }));
    vi.resetModules();
    const { default: descriptor } = await import('../src/exports/control');

    await expect(
      descriptor.create('postgres://localhost/test', { sessionSettings: { lc_monetary: 'C' } }),
    ).rejects.toMatchObject({
      code: 'DRIVER.CONNECTION_FAILED',
      why: refused.message,
      meta: { sqlState: '55P02' },
      cause: refused,
    });
    expect(mockClient.end).toHaveBeenCalledTimes(1);
    vi.doUnmock('pg');
  });

  it('queries arrays as raw text while preserving scalar parsers', async () => {
    const query = vi.fn(
      async (config: {
        readonly text: string;
        readonly values?: readonly unknown[];
        readonly types?: {
          readonly getTypeParser: (oid: number, format?: string) => (value: string) => unknown;
        };
      }) => {
        expect(config.types?.getTypeParser(1009, 'text')('{a,b}')).toBe('{a,b}');
        expect(config.types?.getTypeParser(1114, 'text')('2026-01-02 03:04:05')).toEqual(
          pgTypes.getTypeParser(1114, 'text')('2026-01-02 03:04:05'),
        );
        return { rows: [{ name: 'appdb' }] };
      },
    );
    const driver = new PostgresControlDriver({ query, on: () => undefined } as unknown as Client);

    await expect(driver.query('select 1')).resolves.toEqual({ rows: [{ name: 'appdb' }] });
  });

  it('names the connected database', async () => {
    const mockClient = {
      on: () => undefined,
      query: vi.fn(async () => ({ rows: [{ name: 'appdb' }] })),
    };
    const driver = new PostgresControlDriver(mockClient as unknown as Client);

    await expect(driver.databaseName()).resolves.toBe('appdb');
  });

  it('names nothing when the server returns no name', async () => {
    const mockClient = {
      on: () => undefined,
      query: vi.fn(async () => ({ rows: [] })),
    };
    const driver = new PostgresControlDriver(mockClient as unknown as Client);

    await expect(driver.databaseName()).resolves.toBeUndefined();
  });

  it('close() resolves even when the underlying client.end() rejects', async () => {
    const mockClient = {
      on: () => undefined,
      end: vi.fn(async () => {
        throw new Error('connection already dropped');
      }),
    };
    const driver = new PostgresControlDriver(mockClient as unknown as Client);

    await expect(driver.close()).resolves.toBeUndefined();
  });

  it('classifies a code-less error after the client ended as a connection error', async () => {
    const client = new EventEmitter();
    const cause = new Error('Connection terminated unexpectedly');
    const driver = new PostgresControlDriver(
      Object.assign(client, {
        query: vi.fn(async () => {
          client.emit('end');
          throw cause;
        }),
      }) as unknown as Client,
    );

    await expect(driver.query('select 1')).rejects.toMatchObject({
      kind: 'sql_connection',
      cause,
    });
  });

  it('leaves a code-less error on a live client unclassified', async () => {
    const cause = new Error('Connection terminated unexpectedly');
    const driver = new PostgresControlDriver({
      on: () => undefined,
      query: vi.fn(async () => {
        throw cause;
      }),
    } as unknown as Client);

    await expect(driver.query('select 1')).rejects.toBe(cause);
  });
});
