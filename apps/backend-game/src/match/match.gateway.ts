import { Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import {
  Ack,
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayDisconnect,
  OnGatewayInit,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { CLIENT_MATCH_EVENTS } from '../contracts/match.events';
import type {
  CancelPrivateRoomPayload,
  CancelQueuePayload,
  CreatePrivateRoomPayload,
  JoinQueuePayload,
  JoinPrivateRoomPayload,
  OpenCardPayload,
  PlayCardPayload,
  SocketCommandAck,
  SurrenderPayload,
} from '../contracts/match.payloads';
import { SupabaseService } from '../supabase/supabase.service';
import {
  MatchService,
  type MatchServiceResult,
  type PrivateCommandResult,
} from './match.service';

@WebSocketGateway({ namespace: '/match', cors: true })
export class MatchGateway
  implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect
{
  @WebSocketServer()
  server: Server;

  private readonly logger = new Logger(MatchGateway.name);
  private readonly authentication = new Map<string, Promise<void>>();

  constructor(
    private readonly supabaseService: SupabaseService,
    private readonly matchService: MatchService,
  ) {}

  afterInit(): void {
    this.matchService.setEmitServer(({ emits }) => {
      for (const emit of emits) {
        this.server.to(emit.socketId).emit(emit.event, emit.payload);
      }
    });
  }

  handleConnection(client: Socket): Promise<void> {
    const pending = this.authenticate(client).finally(() => {
      if (this.authentication.get(client.id) === pending) {
        this.authentication.delete(client.id);
      }
    });
    this.authentication.set(client.id, pending);
    return pending;
  }

  private async authenticate(client: Socket): Promise<void> {
    try {
      const authToken: unknown = client.handshake.auth?.token;
      let token = typeof authToken === 'string' ? authToken : undefined;
      const authorization = client.handshake.headers.authorization;
      if (!token && typeof authorization === 'string') {
        token = authorization.split(' ')[1];
      }
      if (!token) throw new Error('No token provided');

      const supabase = this.supabaseService.getClient();
      const {
        data: { user },
        error,
      } = await supabase.auth.getUser(token);

      if (error || !user) throw new Error('Invalid token');
      if (client.disconnected) return;

      this.emitAll(await this.matchService.registerSocket(client.id, user.id));
      client.emit('connection_success', { message: 'Welcome to the Arena!' });
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Connection rejected';
      client.emit('error', { message });
      client.disconnect();
    }
  }

  async handleDisconnect(client: Socket) {
    try {
      const pending = this.authentication.get(client.id);
      this.authentication.delete(client.id);
      if (pending) {
        await pending;
      }
      this.emitAll(await this.matchService.handleDisconnect(client.id));
    } catch (error) {
      this.logger.error(
        `Unhandled disconnect error for socket ${client.id}: ${error instanceof Error ? error.message : String(error)}`,
        error instanceof Error ? error.stack : undefined,
      );
    }
  }

  @SubscribeMessage('ping_server')
  handlePing(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: unknown,
  ) {
    const playerId = this.matchService.getUserIdForSocket(client.id);
    client.emit('pong_client', {
      message: `Hello player ${playerId}, I received your data!`,
      yourData: payload,
    });
  }

  @SubscribeMessage(CLIENT_MATCH_EVENTS.joinQueue)
  async handleJoinQueue(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload?: JoinQueuePayload,
    @Ack() acknowledgement?: (payload: unknown) => void,
  ) {
    await this.executeAuthorizedCommand(
      CLIENT_MATCH_EVENTS.joinQueue,
      client,
      acknowledgement,
      (userId) =>
        this.matchService.handleAcknowledgedCommand(
          userId,
          payload?.commandId,
          CLIENT_MATCH_EVENTS.joinQueue,
          payload,
          () => this.matchService.handleJoinQueue(userId, client.id, payload),
        ),
    );
  }

  @SubscribeMessage(CLIENT_MATCH_EVENTS.cancelQueue)
  async handleCancelQueue(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload?: CancelQueuePayload,
    @Ack() acknowledgement?: (payload: unknown) => void,
  ) {
    await this.executeAuthorizedCommand(
      CLIENT_MATCH_EVENTS.cancelQueue,
      client,
      acknowledgement,
      (userId) =>
        this.matchService.handleAcknowledgedCommand(
          userId,
          payload?.commandId,
          CLIENT_MATCH_EVENTS.cancelQueue,
          payload,
          () => this.matchService.handleCancelQueue(userId, client.id),
        ),
    );
  }

  @SubscribeMessage(CLIENT_MATCH_EVENTS.createPrivateRoom)
  async handleCreatePrivateRoom(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: CreatePrivateRoomPayload,
    @Ack() acknowledgement?: (payload: unknown) => void,
  ) {
    await this.executeAuthorizedCommand(
      CLIENT_MATCH_EVENTS.createPrivateRoom,
      client,
      acknowledgement,
      (userId) =>
        this.matchService.handleCreatePrivateRoom(userId, client.id, payload),
    );
  }

  @SubscribeMessage(CLIENT_MATCH_EVENTS.joinPrivateRoom)
  async handleJoinPrivateRoom(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: JoinPrivateRoomPayload,
    @Ack() acknowledgement?: (payload: unknown) => void,
  ) {
    await this.executeAuthorizedCommand(
      CLIENT_MATCH_EVENTS.joinPrivateRoom,
      client,
      acknowledgement,
      (userId) =>
        this.matchService.handleJoinPrivateRoom(userId, client.id, payload),
    );
  }

  @SubscribeMessage(CLIENT_MATCH_EVENTS.cancelPrivateRoom)
  async handleCancelPrivateRoom(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: CancelPrivateRoomPayload,
    @Ack() acknowledgement?: (payload: unknown) => void,
  ) {
    await this.executeAuthorizedCommand(
      CLIENT_MATCH_EVENTS.cancelPrivateRoom,
      client,
      acknowledgement,
      (userId) =>
        this.matchService.handleCancelPrivateRoom(userId, client.id, payload),
    );
  }

  @SubscribeMessage(CLIENT_MATCH_EVENTS.openCard)
  async handleOpenCard(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: OpenCardPayload,
    @Ack() acknowledgement?: (payload: unknown) => void,
  ) {
    await this.executeAuthorizedCommand(
      CLIENT_MATCH_EVENTS.openCard,
      client,
      acknowledgement,
      (userId) =>
        this.matchService.handleAcknowledgedCommand(
          userId,
          payload?.commandId,
          CLIENT_MATCH_EVENTS.openCard,
          payload,
          () => this.matchService.handleOpenCard(userId, client.id, payload),
        ),
    );
  }

  @SubscribeMessage(CLIENT_MATCH_EVENTS.playCard)
  async handlePlayCard(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: PlayCardPayload,
    @Ack() acknowledgement?: (payload: unknown) => void,
  ) {
    await this.executeAuthorizedCommand(
      CLIENT_MATCH_EVENTS.playCard,
      client,
      acknowledgement,
      (userId) =>
        this.matchService.handleAcknowledgedCommand(
          userId,
          payload?.commandId,
          CLIENT_MATCH_EVENTS.playCard,
          payload,
          () => this.matchService.handlePlayCard(userId, client.id, payload),
        ),
    );
  }

  @SubscribeMessage(CLIENT_MATCH_EVENTS.surrender)
  async handleSurrender(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: SurrenderPayload,
    @Ack() acknowledgement?: (payload: unknown) => void,
  ) {
    await this.executeAuthorizedCommand(
      CLIENT_MATCH_EVENTS.surrender,
      client,
      acknowledgement,
      (userId) =>
        this.matchService.handleAcknowledgedCommand(
          userId,
          payload?.commandId,
          CLIENT_MATCH_EVENTS.surrender,
          payload,
          () => this.matchService.handleSurrender(userId, client.id, payload),
        ),
    );
  }

  private async executeAuthorizedCommand(
    event: string,
    client: Socket,
    acknowledgement: ((payload: unknown) => void) | undefined,
    handler: (userId: string) => Promise<PrivateCommandResult>,
  ): Promise<void> {
    let ackSent = false;
    try {
      const userId = await this.requireUser(client, acknowledgement);
      if (!userId) return;
      const result = await handler(userId);
      acknowledgement?.(result.ack);
      ackSent = true;
      this.emitAll(result);
    } catch (error) {
      this.handleUnexpectedError(
        event,
        client,
        error,
        ackSent ? undefined : acknowledgement,
      );
    }
  }

  private handleUnexpectedError(
    event: string,
    client: Socket,
    error: unknown,
    acknowledgement?: (payload: unknown) => void,
  ): void {
    const requestId = randomUUID();
    const detail = error instanceof Error ? error.message : String(error);
    this.logger.error(
      `Unhandled error in ${event} for socket ${client.id} (requestId=${requestId}): ${detail}`,
      error instanceof Error ? error.stack : undefined,
    );
    const ackError: SocketCommandAck<never> = {
      error: {
        code: 'INTERNAL_ERROR',
        message: 'Terjadi kesalahan pada server. Coba lagi.',
        details: { recoverable: true },
        requestId,
      },
    };
    acknowledgement?.(ackError);
    client.emit('error', {
      code: 'INTERNAL_ERROR',
      message: ackError.error.message,
      details: ackError.error.details,
      requestId,
    });
  }

  private emitAll(result: MatchServiceResult): void {
    for (const emit of result.emits) {
      this.server.to(emit.socketId).emit(emit.event, emit.payload);
    }
  }

  private async requireUser(
    client: Socket,
    acknowledgement?: (payload: unknown) => void,
  ): Promise<string | undefined> {
    // Socket.IO can deliver commands while handleConnection awaits Supabase.
    const pending = this.authentication.get(client.id);
    if (pending) {
      await pending;
    }
    const userId = this.matchService.getUserIdForSocket(client.id);
    if (!userId) {
      const message = 'Socket is not authenticated.';
      client.emit('error', { message });
      acknowledgement?.({
        error: {
          code: 'UNAUTHORIZED',
          message,
          details: { recoverable: false },
          requestId: randomUUID(),
        },
      } satisfies SocketCommandAck<never>);
      return undefined;
    }
    return userId;
  }
}
