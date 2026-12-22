import { Events } from 'discord.js';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ClientModule from '../src/bot/client.js';
import { attachLifecycleLogging, createClient } from '../src/bot/client.js';
import { setLogLevel } from '../src/logger.js';
import { flush } from './helpers/harness.js';
import { captureLogs, type LogLine } from './helpers/logs.js';

let logs: LogLine[];

beforeEach(() => {
  logs = captureLogs();
});

afterEach(() => {
  setLogLevel('info');
  vi.restoreAllMocks();
});

describe('gateway logging', () => {
  it('records why the gateway closed for good, and shard errors', () => {
    const client = createClient();
    attachLifecycleLogging(client);
    client.emit(Events.ShardDisconnect, { code: 4004, reason: '', wasClean: true }, 0);
    client.emit(Events.ShardError, new Error('socket hang up'), 0);
    expect(logs).toMatchObject([
      { level: 'error', msg: 'client.shard_disconnect', shardId: 0, code: 4004 },
      { level: 'error', msg: 'client.shard_error', shardId: 0, err: 'socket hang up' },
    ]);
  });
});

describe('entrypoint', () => {
  let signals: Record<'SIGTERM' | 'SIGINT', NodeJS.SignalsListener[]>;

  beforeEach(() => {
    signals = { SIGTERM: process.listeners('SIGTERM'), SIGINT: process.listeners('SIGINT') };
    vi.resetModules();
  });

  afterEach(() => {
    for (const signal of ['SIGTERM', 'SIGINT'] as const) {
      for (const listener of process.listeners(signal)) {
        if (!signals[signal].includes(listener)) process.off(signal, listener);
      }
    }
    vi.unstubAllEnvs();
    vi.doUnmock('../src/bot/client.js');
  });

  // The deploy waits for this line, whatever LOG_LEVEL the server uses.
  it.each(['debug', 'info', 'warn', 'error'])(
    'prints bot.ready once, after login, with LOG_LEVEL=%s',
    async (level) => {
      let finishLogin!: () => void;
      const login = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            finishLogin = resolve;
          }),
      );
      vi.doMock('../src/bot/client.js', async (original) => ({
        ...(await original<typeof ClientModule>()),
        createClient: () => Object.assign(new EventEmitter(), { login }),
      }));
      vi.stubEnv('DISCORD_TOKEN', 'token');
      vi.stubEnv('DISCORD_CLIENT_ID', 'client');
      vi.stubEnv('GOOGLE_TRANSLATE_API_KEY', 'key');
      vi.stubEnv('OWNER_DISCORD_ID', '100000000000000001');
      vi.stubEnv('SKIP_COMMAND_REGISTRATION', 'true');
      vi.stubEnv('DATABASE_PATH', ':memory:');
      vi.stubEnv('LOG_LEVEL', level);

      await import('../src/index.js');
      await vi.waitFor(() => {
        expect(login).toHaveBeenCalledOnce();
      });
      const ready = () => logs.filter((l) => l.msg === 'bot.ready');
      expect(ready()).toEqual([]);
      finishLogin();
      await flush();
      expect(ready()).toHaveLength(1);
    },
  );
});
