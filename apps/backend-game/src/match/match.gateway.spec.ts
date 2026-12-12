import type { INestApplication } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import {
  io as createSocketClient,
  type Socket as ClientSocket,
} from 'socket.io-client';
import { SupabaseService } from '../supabase/supabase.service';
import { MatchGateway } from './match.gateway';
import { MatchService } from './match.service';

describe('MatchGateway', () => {
  let gateway: MatchGateway;
  const getUser = jest.fn();
  const matchService = {
    setEmitServer: jest.fn(),
    registerSocket: jest.fn(() => Promise.resolve({ emits: [] })),
    getUserIdForSocket: jest.fn(),
    handleAcknowledgedCommand: jest.fn(),
    handleDisconnect: jest.fn(() => ({ emits: [] })),
    handleJoinQueue: jest.fn(() => ({ emits: [] })),
    handleCancelQueue: jest.fn(() => ({ emits: [] })),
    handleCreatePrivateRoom: jest.fn(),
    handleJoinPrivateRoom: jest.fn(),
    handleCancelPrivateRoom: jest.fn(),
    handleOpenCard: jest.fn(() => ({ emits: [] })),
    handlePlayCard: jest.fn(() => ({ emits: [] })),
    handleSurrender: jest.fn(() => ({ emits: [] })),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        MatchGateway,
        {
          provide: SupabaseService,
          useValue: {
            getClient: jest.fn(() => ({
              auth: { getUser },
            })),
          },
        },
        {
          provide: MatchService,
          useValue: matchService,
        },
      ],
    }).compile();

    gateway = module.get<MatchGateway>(MatchGateway);
    jest.clearAllMocks();
    matchService.registerSocket.mockResolvedValue({ emits: [] });
  });

  it('should be defined', () => {
    expect(gateway).toBeDefined();
  });

  it('acknowledges a Private command before emitting its domain event', async () => {
    const emit = jest.fn();
    const acknowledgement = jest.fn();
    gateway.server = {
      to: jest.fn(() => ({ emit })),
    } as never;
    matchService.getUserIdForSocket.mockReturnValue('player-a');
    matchService.handleCreatePrivateRoom.mockResolvedValue({
      ack: {
        data: {
          code: 'ABC234',
          target: 'cpns',
          expiresAt: '2026-08-18T01:15:00.000Z',
        },
        requestId: 'request-1',
      },
      emits: [
        {
          socketId: 'socket-a',
          event: 'private_room_created',
          payload: { code: 'ABC234' },
        },
      ],
    });

    await gateway.handleCreatePrivateRoom(
      { id: 'socket-a', emit: jest.fn() } as never,
      { commandId: 'create-1' },
      acknowledgement,
    );

    expect(acknowledgement).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledTimes(1);
    expect(acknowledgement.mock.invocationCallOrder[0]).toBeLessThan(
      emit.mock.invocationCallOrder[0],
    );
  });

  it('waits for pending authentication when join_queue arrives immediately after connect', async () => {
    const registeredUsers = new Map<string, string>();
    let resolveAuth!: (value: unknown) => void;
    getUser.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveAuth = resolve;
      }),
    );
    matchService.registerSocket.mockImplementation(
      (socketId: string, userId: string) => {
        registeredUsers.set(socketId, userId);
        return Promise.resolve({ emits: [] });
      },
    );
    matchService.getUserIdForSocket.mockImplementation((socketId: string) =>
      registeredUsers.get(socketId),
    );
    matchService.handleAcknowledgedCommand.mockResolvedValue({
      ack: {
        data: { accepted: true, operation: 'join_queue' },
        requestId: 'req-1',
      },
      emits: [],
    });

    const client = {
      id: 'socket-fast',
      disconnected: false,
      handshake: { auth: { token: 'valid-token' }, headers: {} },
      emit: jest.fn(),
      disconnect: jest.fn(),
    };
    const acknowledgement = jest.fn();

    const connection = gateway.handleConnection(client as never);
    const join = gateway.handleJoinQueue(
      client as never,
      { commandId: 'cmd-1', mode: 'casual' },
      acknowledgement,
    );

    expect(matchService.handleAcknowledgedCommand).not.toHaveBeenCalled();

    resolveAuth({ data: { user: { id: 'user-fast' } }, error: null });
    await Promise.all([connection, join]);

    expect(matchService.handleAcknowledgedCommand).toHaveBeenCalledWith(
      'user-fast',
      'cmd-1',
      'join_queue',
      { commandId: 'cmd-1', mode: 'casual' },
      expect.any(Function),
    );
    expect(acknowledgement).toHaveBeenCalledWith({
      data: { accepted: true, operation: 'join_queue' },
      requestId: 'req-1',
    });
    expect(client.emit).not.toHaveBeenCalledWith('error', expect.anything());
  });

  it('returns an UNAUTHORIZED ack when pending authentication fails', async () => {
    getUser.mockResolvedValueOnce({
      data: { user: null },
      error: { message: 'Invalid token' },
    });
    matchService.getUserIdForSocket.mockReturnValue(undefined);

    const client = {
      id: 'socket-bad',
      disconnected: false,
      handshake: { auth: { token: 'bad-token' }, headers: {} },
      emit: jest.fn(),
      disconnect: jest.fn(),
    };
    const acknowledgement = jest.fn();

    const connection = gateway.handleConnection(client as never);
    const join = gateway.handleJoinQueue(
      client as never,
      { commandId: 'cmd-2', mode: 'casual' },
      acknowledgement,
    );

    await Promise.all([connection, join]);

    expect(client.disconnect).toHaveBeenCalledTimes(1);
    const ackCalls = acknowledgement.mock.calls as Array<[unknown]>;
    expect(ackCalls).toHaveLength(1);
    expect(ackCalls[0][0]).toEqual({
      error: {
        code: 'UNAUTHORIZED',
        message: 'Socket is not authenticated.',
        details: { recoverable: false },
        requestId: expect.any(String) as unknown,
      },
    });
  });

  it('returns a structured INTERNAL_ERROR ack when a message handler throws unexpectedly', async () => {
    const loggerErrorSpy = jest
      .spyOn(
        (gateway as unknown as { logger: { error: jest.Mock } }).logger,
        'error',
      )
      .mockImplementation(() => undefined);
    matchService.getUserIdForSocket.mockReturnValue('player-a');
    matchService.handleAcknowledgedCommand.mockRejectedValueOnce(
      new Error('Unexpected Redis crash'),
    );

    const client = { id: 'socket-a', emit: jest.fn() };
    const acknowledgement = jest.fn();

    await expect(
      gateway.handleJoinQueue(
        client as never,
        { commandId: 'cmd-err', mode: 'ranked' },
        acknowledgement,
      ),
    ).resolves.toBeUndefined();

    const ackCalls = acknowledgement.mock.calls as Array<[unknown]>;
    expect(ackCalls).toHaveLength(1);
    expect(ackCalls[0][0]).toEqual({
      error: {
        code: 'INTERNAL_ERROR',
        message: 'Terjadi kesalahan pada server. Coba lagi.',
        details: { recoverable: true },
        requestId: expect.any(String) as unknown,
      },
    });
    expect(client.emit).toHaveBeenCalledWith('error', {
      code: 'INTERNAL_ERROR',
      message: 'Terjadi kesalahan pada server. Coba lagi.',
      details: { recoverable: true },
      requestId: expect.any(String) as unknown,
    });
    expect(loggerErrorSpy).toHaveBeenCalledWith(
      expect.stringContaining('Unexpected Redis crash'),
      expect.any(String),
    );
  });

  it('does not call acknowledgement twice if emitting domain events fails', async () => {
    jest
      .spyOn(
        (gateway as unknown as { logger: { error: jest.Mock } }).logger,
        'error',
      )
      .mockImplementation(() => undefined);
    gateway.server = {
      to: jest.fn(() => {
        throw new Error('Adapter emit failed');
      }),
    } as never;
    matchService.getUserIdForSocket.mockReturnValue('player-a');
    matchService.handleCreatePrivateRoom.mockResolvedValue({
      ack: { data: { code: 'ABC234' }, requestId: 'req-ok' },
      emits: [
        {
          socketId: 'socket-a',
          event: 'private_room_created',
          payload: { code: 'ABC234' },
        },
      ],
    });

    const client = { id: 'socket-a', emit: jest.fn() };
    const acknowledgement = jest.fn();

    await expect(
      gateway.handleCreatePrivateRoom(
        client as never,
        { commandId: 'cmd-emit-fail' },
        acknowledgement,
      ),
    ).resolves.toBeUndefined();

    expect(acknowledgement).toHaveBeenCalledTimes(1);
    expect(acknowledgement).toHaveBeenCalledWith({
      data: { code: 'ABC234' },
      requestId: 'req-ok',
    });
  });

  it('does not expose the debug ping_server handler', () => {
    expect('handlePing' in gateway).toBe(false);
  });

  describe('WebSocket transport CORS and fast-client auth', () => {
    const previousOrigins = process.env.CORS_ALLOWED_ORIGINS;
    let app: INestApplication;
    let baseUrl: string;
    const sockets: ClientSocket[] = [];

    beforeEach(async () => {
      process.env.CORS_ALLOWED_ORIGINS = 'https://yudha.app';
      const module: TestingModule = await Test.createTestingModule({
        providers: [
          MatchGateway,
          {
            provide: SupabaseService,
            useValue: {
              getClient: jest.fn(() => ({
                auth: { getUser },
              })),
            },
          },
          {
            provide: MatchService,
            useValue: matchService,
          },
        ],
      }).compile();

      app = module.createNestApplication();
      await app.listen(0, '127.0.0.1');
      const httpServer = app.getHttpServer() as {
        address: () => { port: number };
      };
      const address = httpServer.address();
      baseUrl = `http://127.0.0.1:${address.port}`;
    });

    afterEach(async () => {
      for (const socket of sockets.splice(0)) {
        socket.disconnect();
      }
      await app.close();
      if (previousOrigins === undefined) {
        delete process.env.CORS_ALLOWED_ORIGINS;
      } else {
        process.env.CORS_ALLOWED_ORIGINS = previousOrigins;
      }
    });

    it('rejects WebSocket connections from unauthorized origins', async () => {
      const socket = createSocketClient(`${baseUrl}/match`, {
        transports: ['websocket'],
        extraHeaders: { Origin: 'https://evil.example' },
        auth: { token: 'valid-token' },
        reconnection: false,
      });
      sockets.push(socket);

      const error = await new Promise<Error>((resolve, reject) => {
        socket.once('connect', () =>
          reject(new Error('Unauthorized origin should have been rejected.')),
        );
        socket.once('connect_error', (err) => resolve(err));
      });

      expect(error).toBeInstanceOf(Error);
    });

    it('accepts authorized origins and authenticates immediate join_queue emits', async () => {
      const registeredUsers = new Map<string, string>();
      getUser.mockImplementation(
        () =>
          new Promise((resolve) => {
            setTimeout(() => {
              resolve({ data: { user: { id: 'user-live' } }, error: null });
            }, 30);
          }),
      );
      matchService.registerSocket.mockImplementation(
        (socketId: string, userId: string) => {
          registeredUsers.set(socketId, userId);
          return Promise.resolve({ emits: [] });
        },
      );
      matchService.getUserIdForSocket.mockImplementation((socketId: string) =>
        registeredUsers.get(socketId),
      );
      matchService.handleAcknowledgedCommand.mockResolvedValue({
        ack: {
          data: { accepted: true, operation: 'join_queue' },
          requestId: 'req-live',
        },
        emits: [],
      });

      const socket = createSocketClient(`${baseUrl}/match`, {
        transports: ['websocket'],
        extraHeaders: { Origin: 'https://yudha.app' },
        auth: { token: 'valid-token' },
        reconnection: false,
      });
      sockets.push(socket);

      const ack = await new Promise<unknown>((resolve, reject) => {
        socket.once('connect_error', reject);
        socket.once('connect', () => {
          socket.emit(
            'join_queue',
            { commandId: 'cmd-live', mode: 'casual' },
            (response: unknown) => resolve(response),
          );
        });
      });

      expect(ack).toEqual({
        data: { accepted: true, operation: 'join_queue' },
        requestId: 'req-live',
      });
    });
  });
});
