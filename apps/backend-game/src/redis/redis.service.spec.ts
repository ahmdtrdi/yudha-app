import type { ConfigService } from '@nestjs/config';
import { EventEmitter } from 'node:events';

type FakeClient = EventEmitter & {
  status: string;
  connect: jest.Mock;
  ping: jest.Mock;
  quit: jest.Mock;
  disconnect: jest.Mock;
};

const mockClients: FakeClient[] = [];
const mockRedisConstructor = jest.fn();

jest.mock('ioredis', () => ({
  __esModule: true,
  default: jest.fn((...args: unknown[]) => {
    mockRedisConstructor(...args);
    const emitter = new EventEmitter() as FakeClient;
    emitter.status = 'wait';
    emitter.connect = jest.fn(() => {
      emitter.status = 'ready';
      emitter.emit('ready');
      return Promise.resolve();
    });
    emitter.ping = jest.fn().mockResolvedValue('PONG');
    emitter.quit = jest.fn(() => {
      emitter.status = 'end';
      return Promise.resolve();
    });
    emitter.disconnect = jest.fn();
    mockClients.push(emitter);
    return emitter;
  }),
}));

import { AppController } from '../app.controller';
import { AppService } from '../app.service';
import { RedisService } from './redis.service';

describe('RedisService lifecycle', () => {
  const previousIntegration = process.env.REDIS_INTEGRATION_TEST;

  beforeEach(() => {
    mockClients.length = 0;
    mockRedisConstructor.mockClear();
    process.env.REDIS_INTEGRATION_TEST = '1';
  });

  afterAll(() => {
    if (previousIntegration === undefined) {
      delete process.env.REDIS_INTEGRATION_TEST;
    } else {
      process.env.REDIS_INTEGRATION_TEST = previousIntegration;
    }
  });

  it('connects four independent clients with rediss:// and closes all of them', async () => {
    const service = createService();

    await expect(service.connect()).resolves.toBe(true);
    expect(mockClients).toHaveLength(4);
    expect(
      mockClients.every((client) => client.connect.mock.calls.length === 1),
    ).toBe(true);
    await expect(service.ping()).resolves.toBe(true);

    await service.onApplicationShutdown();
    expect(
      mockClients.every((client) => client.quit.mock.calls.length === 1),
    ).toBe(true);
  });

  it('connects cleanly with a redis:// internal URL and passes readiness', async () => {
    const railwayUrl = 'redis://default:secret@redis.railway.internal:6379';
    const service = createService(railwayUrl);

    await expect(service.connect()).resolves.toBe(true);
    expect(mockClients).toHaveLength(4);
    await expect(service.ping()).resolves.toBe(true);

    const controller = new AppController(new AppService(), service);
    await expect(controller.getReadiness()).resolves.toEqual({
      status: 'ok',
      dependencies: { redis: 'up' },
    });
  });

  it('configures a 5000ms commandTimeout for every Redis client', () => {
    createService('redis://default:secret@redis.railway.internal:6379');

    expect(mockRedisConstructor).toHaveBeenCalledTimes(4);
    for (const [, options] of mockRedisConstructor.mock.calls) {
      expect(options).toEqual(
        expect.objectContaining({
          commandTimeout: 5_000,
          connectTimeout: 5_000,
        }),
      );
    }
  });

  it('rejects unsupported Redis URL schemes', () => {
    expect(() => createService('http://invalid.example:6379')).toThrow(
      'REDIS_URL must use the redis:// or rediss:// scheme.',
    );
  });

  it('requires a rediss:// TLS URL when REDIS_REQUIRE_TLS is enabled', () => {
    expect(() =>
      createService('redis://not-tls.example:6379', {
        REDIS_REQUIRE_TLS: 'true',
      }),
    ).toThrow('REDIS_URL must use the rediss:// TLS scheme.');

    expect(() =>
      createService('redis://not-tls.example:6379', {
        REDIS_REQUIRE_TLS: '1',
      }),
    ).toThrow('REDIS_URL must use the rediss:// TLS scheme.');

    expect(() =>
      createService('rediss://default:secret@example.invalid:6379', {
        REDIS_REQUIRE_TLS: 'true',
      }),
    ).not.toThrow();
  });

  function createService(
    url = 'rediss://default:secret@example.invalid:6379',
    overrides: Record<string, string> = {},
  ) {
    const values: Record<string, string> = {
      REDIS_URL: url,
      REDIS_KEY_PREFIX: 'yudha:test:unit',
      GAME_INSTANCE_ID: 'unit-instance',
      NODE_ENV: 'test',
      ...overrides,
    };
    return new RedisService({
      get: (key: string) => values[key],
    } as ConfigService);
  }
});
