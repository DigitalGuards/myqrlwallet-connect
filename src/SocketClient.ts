/**
 * Socket.IO client wrapper for relay communication.
 */

import { io, type Socket } from 'socket.io-client';
import EventEmitter from 'eventemitter3';
import { RELAY_PATH, normalizeRelayUrl } from './config.js';
import { ML_KEM_768_PK_LEN, isCanonicalBase64OfLength } from './PQCrypto.js';

// Cap how long a deferred joinChannel() will wait for the socket to come
// up before giving up. Without this the caller's await hangs forever if
// the relay is unreachable (socket.io retries internally, but our
// pendingJoin only resolves on `connect`).
export const PENDING_JOIN_TIMEOUT_MS = 20_000;
// Bounded window for awaiting a relay ack before the caller is allowed to
// tear the socket down. socket.io buffers emits and disconnect() drops
// anything unflushed, so a fire-and-forget close_channel would race the
// teardown and the tombstone could never land. Mirrors the wallet side.
const SEND_FLUSH_TIMEOUT_MS = 600;
// A normal relay message has already consumed and checkpointed an AEAD
// sequence number by the time it reaches this layer. An acknowledgement that
// never arrives must therefore settle as an ambiguous failure instead of
// pinning ConnectionManager's outbound queue forever.
export const MESSAGE_ACK_TIMEOUT_MS = 15_000;
export const MAX_JOIN_BUFFERED_MESSAGES = 50;
const MAX_JOIN_PARTICIPANTS = 1;
const MAX_RELAY_ERROR_CHARS = 512;
import { log, warn, error as logError } from './utils/logger.js';
import type { RelayMessage } from './types.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseParticipants(value: unknown, expectedPeerType: 'dapp' | 'wallet'): string[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_JOIN_PARTICIPANTS) return null;
  if (!value.every((participant: unknown) => participant === expectedPeerType)) return null;
  return Array<string>(value.length).fill(expectedPeerType);
}

export type RelayJoinRefusalCode = 'dapp_key_required' | 'dapp_key_mismatch';

/**
 * The relay refused a dApp join because of the dApp key bound to the channel:
 * the join omitted the key, or presented a different one. The relay answers
 * these two cases with text only, so they are recognised in classifyJoinRefusal
 * and nowhere else; callers match on `code`.
 */
export class RelayJoinRefusedError extends Error {
  readonly code: RelayJoinRefusalCode;

  constructor(code: RelayJoinRefusalCode, message: string) {
    super(message);
    this.name = 'RelayJoinRefusedError';
    this.code = code;
  }
}

function classifyJoinRefusal(relayError: string): RelayJoinRefusalCode | null {
  if (relayError === 'dApp public key required for this channel') return 'dapp_key_required';
  if (relayError === 'Channel is already bound to a different dApp public key') {
    return 'dapp_key_mismatch';
  }
  return null;
}

interface SocketClientEvents {
  message: (data: unknown) => void;
  connected: () => void;
  disconnected: (reason: string) => void;
  reconnected: (result: JoinResult) => void;
  participants_changed: (data: { event: string; clientType?: string }) => void;
  error: (err: Error) => void;
}

/** The relay's redelivery answer to a join (see docs/RFC-0002-RELAY-REDELIVERY.md). */
export interface RedeliveryAck {
  epoch: string;
  /** Highest delivery number the relay holds as confirmed for this direction. */
  through: number;
}

/** The receiver state the owner supplies for every join. */
export interface DeliveryClaim {
  epoch: string | null;
  last: number;
}

/**
 * Hooks the owner of a SocketClient installs to take part in redelivery.
 * `claim` is called for every join, including the automatic rejoin. `onJoinAck`
 * runs synchronously inside the acknowledgement callback, before any `message`
 * event that follows it, and returns true when it queued the listed messages
 * itself. It returns one of four outcomes:
 * - 'applied': the redelivery state was applied and the list queued by the owner
 *   (the join result's `bufferedMessages` is empty);
 * - 'legacy': the answer carried no `redelivery`; the caller handles the list as
 *   before;
 * - 'not-applied': the owner could not apply the answer (a retirement is running,
 *   or the socket, channel or session does not match, or the hook threw). The
 *   list reaches no caller, numbered live frames stay dropped, and the join still
 *   resolves;
 * - 'invalid': the list failed validation. Nothing of it was queued and the join
 *   fails.
 * @internal
 */
export interface DeliveryHooks {
  claim: (channelId: string) => DeliveryClaim;
  onJoinAck: (
    channelId: string,
    redelivery: RedeliveryAck | null,
    messages: unknown[]
  ) => 'applied' | 'legacy' | 'not-applied' | 'invalid';
}

const DELIVERY_EPOCH_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_DELIVERY_NUMBER = 2 ** 48;

export function isDeliveryEpoch(value: unknown): value is string {
  return typeof value === 'string' && DELIVERY_EPOCH_PATTERN.test(value);
}

export function isDeliveryNumber(value: unknown, min: number): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= min &&
    value <= MAX_DELIVERY_NUMBER
  );
}

/** Parse the relay's `redelivery` field. undefined when absent, null when malformed. */
function parseRedeliveryAck(value: unknown): RedeliveryAck | null | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value) || value.v !== 1) return null;
  if (!isDeliveryEpoch(value.epoch) || !isDeliveryNumber(value.through, 0)) return null;
  return { epoch: value.epoch, through: value.through };
}

export interface JoinResult {
  bufferedMessages: unknown[];
  /**
   * Present when the relay answered with redelivery for this socket and the
   * owner applied the answer.
   * @internal
   */
  redelivery?: RedeliveryAck;
  /**
   * Base64-encoded KEM public key the relay has bound to this channel.
   * Populated for wallet joins (v3 protocol). `null` if the dApp hasn't
   * registered a PK yet - wallet callers must treat this as a retry signal.
   */
  channelPublicKey: string | null;
  /**
   * Client types of the OTHER participants already in the channel at join
   * time (e.g. `['wallet']` or `[]`). Lets a (re)joining peer detect an
   * absent counterparty immediately instead of waiting on a future
   * participants_changed event. Empty array on older relays.
   */
  participants: string[];
  /**
   * True if the channel was explicitly closed (a terminated tombstone). The
   * peer should drop its stored session rather than wait or re-pair.
   */
  terminated: boolean;
}

interface PendingSend {
  timer: ReturnType<typeof setTimeout>;
  reject: (error: Error) => void;
}

interface PendingJoinAttempt {
  timer: ReturnType<typeof setTimeout>;
  reject: (error: Error) => void;
}

export class SocketClient extends EventEmitter<SocketClientEvents> {
  private socket: Socket | null = null;
  private relayUrl: string;
  private channelId: string | null = null;
  private clientType: 'dapp' | 'wallet';
  // The dApp's own PK (base64) per channel. The relay binds the first key a
  // channel sees and requires it on every later dApp join of that channel, so
  // the key belongs to the channel and travels with its id. Wallet-side
  // leaves this empty.
  private channelPublicKeys = new Map<string, string>();
  // Fallback for callers of setPublicKey(): applies to a channel that has no
  // key of its own.
  private publicKeyBase64: string | null = null;
  private seq = 0;
  private pendingJoin: {
    channelId: string;
    promise: Promise<JoinResult>;
    resolve: (result: JoinResult) => void;
    reject: (error: Error) => void;
    watchdog: ReturnType<typeof setTimeout>;
  } | null = null;
  private deliveryHooks: DeliveryHooks | null = null;
  // Redelivery state of the current socket: true only while the latest join
  // acknowledgement carried `redelivery`. The epoch and number below are what
  // the relay already holds as confirmed, so a confirmation is sent only when
  // it moves that number.
  private redeliveryActive = false;
  // The channel whose join answer was applied on the current transport. A
  // numbered frame is dropped before the queue while this is not its channel:
  // the relay keeps it and lists it at the next join.
  private joinAppliedFor: string | null = null;
  // The channel the relay acknowledged this socket as a participant of, on the
  // current transport. Set by a join acknowledgement, cleared on connect,
  // disconnect, leave and close. A set channel id alone proves nothing: it is set
  // before the relay answers.
  private memberOf: string | null = null;
  private joinWaiters: (() => void)[] = [];
  private confirmedEpoch: string | null = null;
  private confirmedThrough = 0;
  private pendingSends = new Set<PendingSend>();
  private pendingJoinAttempts = new Set<PendingJoinAttempt>();

  private get expectedPeerType(): 'dapp' | 'wallet' {
    return this.clientType === 'dapp' ? 'wallet' : 'dapp';
  }

  constructor(relayUrl: string, clientType: 'dapp' | 'wallet') {
    super();
    this.relayUrl = normalizeRelayUrl(relayUrl);
    this.clientType = clientType;
  }

  private static assertDappKey(clientType: 'dapp' | 'wallet', publicKeyBase64: string): void {
    if (clientType !== 'dapp') {
      throw new Error('SocketClient public keys are only valid for dApp clients');
    }
    if (!isCanonicalBase64OfLength(publicKeyBase64, ML_KEM_768_PK_LEN)) {
      throw new Error(`SocketClient public key must be ${ML_KEM_768_PK_LEN} bytes`);
    }
  }

  /**
   * dApp-only: register the PK of one channel. It is uploaded on every
   * join_channel of that channel (explicit joins and auto-rejoins after a
   * reconnect) and on no other channel.
   */
  setChannelPublicKey(channelId: string, publicKeyBase64: string): void {
    SocketClient.assertDappKey(this.clientType, publicKeyBase64);
    this.channelPublicKeys.set(channelId, publicKeyBase64);
  }

  /**
   * Install the redelivery hooks of this client's owner.
   * @internal
   */
  setDeliveryHooks(hooks: DeliveryHooks | null): void {
    this.deliveryHooks = hooks;
  }

  /**
   * Confirm that messages up to `through` of `epoch` were processed. A relay
   * event outside the encrypted channel: it consumes no send number. Returns
   * true when it was emitted. Nothing is sent without redelivery on the current
   * socket, for another channel, or when the relay already holds this number.
   * @internal
   */
  confirmDelivery(channelId: string, epoch: string, through: number): boolean {
    const socket = this.socket;
    if (!socket?.connected || !this.redeliveryActive || this.channelId !== channelId) return false;
    if (!isDeliveryEpoch(epoch) || !isDeliveryNumber(through, 1)) return false;
    if (this.confirmedEpoch === epoch && through <= this.confirmedThrough) return false;
    this.confirmedEpoch = epoch;
    this.confirmedThrough = through;
    socket.emit('delivery_ack', { channelId, epoch, through });
    return true;
  }

  getChannelPublicKey(channelId: string): string | null {
    return this.channelPublicKeys.get(channelId) ?? this.publicKeyBase64;
  }

  /**
   * dApp-only: a PK for channels that have none registered through
   * setChannelPublicKey().
   */
  setPublicKey(publicKeyBase64: string): void {
    SocketClient.assertDappKey(this.clientType, publicKeyBase64);
    this.publicKeyBase64 = publicKeyBase64;
  }

  /**
   * Connect to the relay server.
   */
  connect(): void {
    if (this.socket) {
      // A socket already exists. It may be mid socket.io auto-reconnect
      // (non-null but disconnected). Constructing a second io() here would
      // orphan the first - it keeps retrying forever and double-joins the
      // channel. Reuse the existing socket; nudge it if it is currently down.
      if (!this.socket.connected) this.socket.connect();
      return;
    }

    log('Socket', `Connecting to ${this.relayUrl}`);

    this.socket = io(this.relayUrl, {
      path: RELAY_PATH,
      transports: ['websocket', 'polling'],
      reconnection: true,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 30000,
      reconnectionAttempts: Infinity,
      timeout: 20000,
    });

    this.socket.on('connect', () => {
      log('Socket', 'Connected to relay');
      this.joinAppliedFor = null;
      this.memberOf = null;
      this.redeliveryActive = false;
      this.emit('connected');

      // Re-join channel on reconnect
      if (this.channelId) {
        const reconnectChannelId = this.channelId;
        // A deferred explicit join has a caller that consumes its JoinResult.
        // Only emit reconnected for a true socket auto-rejoin, otherwise the
        // same buffered relay frames would be drained once by the caller and
        // once by the reconnected listener.
        const isExplicitPendingJoin = this.pendingJoin?.channelId === reconnectChannelId;
        this.joinChannelNow(reconnectChannelId)
          .then((result) => {
            this.settlePendingJoin(reconnectChannelId, { result });
            // Carry the re-join ack (roster + terminated) so ConnectionManager
            // can re-derive walletPresent instead of relying on the stale flag
            // cleared by the preceding 'disconnected'.
            if (!isExplicitPendingJoin) this.emit('reconnected', result);
          })
          .catch((err: unknown) => {
            const reconnectErr = err instanceof Error ? err : new Error(String(err));
            this.settlePendingJoin(reconnectChannelId, { error: reconnectErr });
            logError('Socket', `Rejoin failed: ${reconnectErr.message}`);
            // A refusal on the key binding that answers a caller's own join
            // reaches that caller as the rejection. Only an automatic rejoin
            // has nobody else to tell.
            if (!(isExplicitPendingJoin && reconnectErr instanceof RelayJoinRefusedError)) {
              this.emit('error', reconnectErr);
            }
          });
      }
    });

    this.socket.on('disconnect', (reason) => {
      log('Socket', `Disconnected: ${reason}`);
      this.rejectPendingJoinAttempts(
        new Error(`Socket disconnected before join acknowledgement: ${reason}`)
      );
      this.rejectPendingSends(
        new Error(`Socket disconnected before relay acknowledgement: ${reason}`)
      );
      this.redeliveryActive = false;
      this.joinAppliedFor = null;
      this.memberOf = null;
      this.emit('disconnected', reason);
    });

    this.socket.on('message', (data: unknown) => {
      // A numbered frame before the join answer was applied (a late or ignored
      // answer, whose list was dropped) would be opened out of order and marked,
      // and the next claim would release the dropped list. The relay keeps it.
      if (
        isRecord(data) &&
        (data.deliveryEpoch !== undefined || data.deliveryNumber !== undefined) &&
        data.id !== this.joinAppliedFor
      ) {
        warn('Socket', 'Dropping a numbered message received before the join answer was applied');
        return;
      }
      log('Socket', 'Relay message received');
      this.emit('message', data);
    });

    this.socket.on('participants_changed', (data: unknown) => {
      if (!isRecord(data)) return;
      const event = data.event;
      if (
        (event !== 'join' && event !== 'leave' && event !== 'disconnect' && event !== 'close') ||
        data.clientType !== this.expectedPeerType
      ) {
        return;
      }
      log('Socket', `Participants changed: ${event}`);
      this.emit('participants_changed', {
        event,
        clientType: this.expectedPeerType,
      });
    });

    this.socket.on('connect_error', (err) => {
      warn('Socket', `Connection error: ${err.message}`);
      // If the caller's `joinChannel()` is waiting on this connection and
      // we've exhausted the underlying socket.io retry budget (rare - it
      // retries forever by default), the watchdog in `pendingJoin` will
      // reject. We don't reject here because socket.io will retry
      // automatically, but we do emit so subscribers can react.
      this.emit('error', err);
    });
  }

  /**
   * Resolve or reject the currently-pending `joinChannel` promise, if it
   * matches the given channelId. Clears the watchdog timer on settle so
   * it doesn't fire after the fact.
   */
  private settlePendingJoin(
    channelId: string,
    outcome: { result: JoinResult } | { error: Error }
  ): void {
    if (this.pendingJoin?.channelId !== channelId) return;
    clearTimeout(this.pendingJoin.watchdog);
    const pending = this.pendingJoin;
    this.pendingJoin = null;
    if ('result' in outcome) {
      pending.resolve(outcome.result);
    } else {
      pending.reject(outcome.error);
    }
    this.notifyJoinSettled();
  }

  /**
   * True while a join request is waiting for its relay answer.
   * @internal
   */
  isJoinInFlight(): boolean {
    return this.pendingJoin !== null || this.pendingJoinAttempts.size > 0;
  }

  /**
   * Resolves when no join is in flight (at once when none is).
   * @internal
   */
  whenJoinSettled(): Promise<void> {
    if (!this.isJoinInFlight()) return Promise.resolve();
    return new Promise((resolve) => {
      this.joinWaiters.push(resolve);
    });
  }

  private notifyJoinSettled(): void {
    if (this.isJoinInFlight()) return;
    for (const resolve of this.joinWaiters.splice(0)) resolve();
  }

  /**
   * True when the relay acknowledged this socket as a participant of the channel
   * on the current transport. An encrypted send must not leave without it.
   * @internal
   */
  isMember(channelId: string): boolean {
    return this.socket?.connected === true && this.memberOf === channelId;
  }

  /**
   * True when the latest join answer for the channel was applied by the owner
   * (or the owner takes no part in redelivery).
   * @internal
   */
  isJoinApplied(channelId: string): boolean {
    return this.isMember(channelId) && this.joinAppliedFor === channelId;
  }

  /**
   * Join a relay channel. Resolves with any buffered messages plus the
   * dApp's public key bound to the channel (for wallet joins).
   */
  async joinChannel(channelId: string): Promise<JoinResult> {
    if (!this.socket) {
      throw new Error('Socket not initialized. Call connect() before joinChannel()');
    }

    this.channelId = channelId;

    // If already connected, join immediately.
    if (this.socket.connected) {
      return this.joinChannelNow(channelId);
    }

    // If waiting for connect, return a promise that resolves/rejects when the
    // connect handler executes the actual join_channel request.
    if (this.pendingJoin) {
      if (this.pendingJoin.channelId === channelId) {
        return this.pendingJoin.promise;
      }
      clearTimeout(this.pendingJoin.watchdog);
      this.pendingJoin.reject(new Error('Join request superseded by a newer channel'));
      this.pendingJoin = null;
    }

    let resolvePending!: (result: JoinResult) => void;
    let rejectPending!: (error: Error) => void;
    const promise = new Promise<JoinResult>((resolve, reject) => {
      resolvePending = resolve;
      rejectPending = reject;
    });

    // Watchdog so an unreachable relay doesn't hang the caller forever.
    // socket.io's own `reconnectionAttempts: Infinity` means no amount of
    // connect_error events will ever abort from its side.
    const watchdog = setTimeout(() => {
      if (this.channelId === channelId) {
        this.channelId = null;
        // This initial/deferred join has failed terminally. Stop socket.io's
        // infinite reconnect loop so it cannot leave an idle relay transport
        // behind after the caller has abandoned the pairing attempt.
        const socket = this.socket;
        if (socket) {
          socket.removeAllListeners();
          socket.disconnect();
          if (this.socket === socket) this.socket = null;
        }
      }
      this.settlePendingJoin(channelId, {
        error: new Error(`joinChannel timed out after ${PENDING_JOIN_TIMEOUT_MS}ms`),
      });
    }, PENDING_JOIN_TIMEOUT_MS);

    this.pendingJoin = {
      channelId,
      promise,
      resolve: resolvePending,
      reject: rejectPending,
      watchdog,
    };

    return promise;
  }

  private joinChannelNow(channelId: string): Promise<JoinResult> {
    return new Promise((resolve, reject) => {
      const socket = this.socket;
      if (!socket?.connected) {
        reject(new Error('Socket not connected'));
        return;
      }

      let settled = false;
      const abandonJoin = (): void => {
        if (this.channelId !== channelId) return;
        // The join outcome is ambiguous when its acknowledgement is lost. The
        // leave is ordered after join_channel on this socket, so it retires a
        // late server-side join before future code can mistake channelId for a
        // confirmed membership.
        if (socket.connected) socket.emit('leave_channel', { channelId });
        this.channelId = null;
        this.memberOf = null;
      };
      const finish = (outcome: { result: JoinResult } | { error: Error }): void => {
        if (settled) return;
        settled = true;
        clearTimeout(pending.timer);
        this.pendingJoinAttempts.delete(pending);
        if ('result' in outcome) resolve(outcome.result);
        else reject(outcome.error);
        this.notifyJoinSettled();
      };
      const pending: PendingJoinAttempt = {
        timer: setTimeout(() => {
          abandonJoin();
          finish({
            error: new Error(
              `joinChannel acknowledgement timed out after ${PENDING_JOIN_TIMEOUT_MS}ms`
            ),
          });
        }, PENDING_JOIN_TIMEOUT_MS),
        reject: (error: Error) => {
          finish({ error });
        },
      };
      this.pendingJoinAttempts.add(pending);

      const payload: {
        channelId: string;
        clientType: 'dapp' | 'wallet';
        publicKey?: string;
        redelivery?: { v: 1; epoch: string | null; last: number };
      } = { channelId, clientType: this.clientType };
      const channelKey = this.clientType === 'dapp' ? this.getChannelPublicKey(channelId) : null;
      if (channelKey) payload.publicKey = channelKey;
      const hooks = this.deliveryHooks;
      let claim: DeliveryClaim | null = null;
      if (hooks) {
        claim = hooks.claim(channelId);
        payload.redelivery = { v: 1, epoch: claim.epoch, last: claim.last };
      }

      socket.emit('join_channel', payload, (response: unknown) => {
        if (settled) return;
        if (!isRecord(response)) {
          abandonJoin();
          finish({ error: new Error('Relay returned a malformed join acknowledgement') });
          return;
        }
        if (response.success === true) {
          const rawMessages = response.bufferedMessages;
          if (
            (rawMessages !== undefined && !Array.isArray(rawMessages)) ||
            (Array.isArray(rawMessages) && rawMessages.length > MAX_JOIN_BUFFERED_MESSAGES)
          ) {
            abandonJoin();
            finish({ error: new Error('Relay returned an invalid buffered message list') });
            return;
          }
          const rawParticipants = response.participants;
          const participants = parseParticipants(rawParticipants, this.expectedPeerType);
          if (!participants) {
            abandonJoin();
            finish({ error: new Error('Relay returned an invalid participant list') });
            return;
          }
          const rawPublicKey = response.channelPublicKey;
          if (
            rawPublicKey !== undefined &&
            rawPublicKey !== null &&
            !isCanonicalBase64OfLength(rawPublicKey, ML_KEM_768_PK_LEN)
          ) {
            abandonJoin();
            finish({ error: new Error('Relay returned an invalid channel public key') });
            return;
          }
          if (response.terminated !== undefined && typeof response.terminated !== 'boolean') {
            abandonJoin();
            finish({ error: new Error('Relay returned an invalid termination status') });
            return;
          }
          const redelivery = parseRedeliveryAck(response.redelivery);
          if (redelivery === null) {
            abandonJoin();
            finish({ error: new Error('Relay returned an invalid redelivery acknowledgement') });
            return;
          }
          log('Socket', `Joined channel ${channelId}`);
          const messages = Array.isArray(rawMessages) ? rawMessages.slice() : [];
          // Redelivery bookkeeping and the owner's hook run here, synchronously,
          // so the listed messages are queued before any `message` event that
          // follows this acknowledgement is dispatched.
          let active = false;
          if (redelivery !== undefined && claim !== null && response.terminated !== true) {
            active = true;
            const sentLast = claim.epoch === redelivery.epoch ? claim.last : 0;
            this.confirmedEpoch = redelivery.epoch;
            this.confirmedThrough = Math.max(redelivery.through, sentLast);
          }
          this.redeliveryActive = active;
          let outcome: 'applied' | 'legacy' | 'not-applied' | 'invalid' = 'legacy';
          if (hooks && response.terminated !== true) {
            try {
              outcome = hooks.onJoinAck(
                channelId,
                active && redelivery ? redelivery : null,
                messages
              );
            } catch (hookError) {
              logError('Socket', 'Delivery hook failed:', hookError);
              outcome = 'not-applied';
            }
          }
          if (outcome === 'invalid') {
            this.redeliveryActive = false;
            this.joinAppliedFor = null;
            abandonJoin();
            finish({ error: new Error('Relay returned an invalid redelivery list') });
            return;
          }
          // The relay has acknowledged this socket as a participant.
          if (response.terminated !== true) this.memberOf = channelId;
          if (outcome === 'not-applied') {
            // The state was not applied and the list reaches no caller. Numbered
            // live frames stay dropped and with the relay until a regular join
            // applies its answer. The join itself resolves.
            this.redeliveryActive = false;
            this.joinAppliedFor = null;
          } else {
            this.joinAppliedFor = channelId;
          }
          finish({
            result: {
              bufferedMessages: outcome === 'applied' || outcome === 'not-applied' ? [] : messages,
              ...(active && redelivery && outcome === 'applied' ? { redelivery } : {}),
              channelPublicKey: typeof rawPublicKey === 'string' ? rawPublicKey : null,
              participants,
              terminated: response.terminated === true,
            },
          });
        } else {
          const relayError =
            typeof response.error === 'string'
              ? response.error.slice(0, MAX_RELAY_ERROR_CHARS)
              : 'Failed to join channel';
          logError('Socket', `Failed to join channel: ${relayError}`);
          abandonJoin();
          const refusal = classifyJoinRefusal(relayError);
          finish({
            error: refusal ? new RelayJoinRefusedError(refusal, relayError) : new Error(relayError),
          });
        }
      });
    });
  }

  private rejectPendingJoinAttempts(error: Error): void {
    for (const pending of [...this.pendingJoinAttempts]) pending.reject(error);
  }

  /**
   * Send a message through the relay.
   */
  sendMessage(data: RelayMessage): Promise<{ success: boolean; buffered: boolean }> {
    return new Promise((resolve, reject) => {
      const socket = this.socket;
      if (!socket?.connected) {
        reject(new Error('Socket not connected'));
        return;
      }

      const dataWithSeq = { ...data, seq: this.seq++ };
      let settled = false;
      const finish = (
        outcome: { result: { success: true; buffered: boolean } } | { error: Error }
      ): void => {
        if (settled) return;
        settled = true;
        clearTimeout(pending.timer);
        this.pendingSends.delete(pending);
        if ('result' in outcome) resolve(outcome.result);
        else reject(outcome.error);
      };
      const pending: PendingSend = {
        timer: setTimeout(() => {
          finish({
            error: new Error(
              `Relay message acknowledgement timed out after ${MESSAGE_ACK_TIMEOUT_MS}ms`
            ),
          });
        }, MESSAGE_ACK_TIMEOUT_MS),
        reject: (error: Error) => {
          finish({ error });
        },
      };
      this.pendingSends.add(pending);

      socket.emit('message', dataWithSeq, (response: unknown) => {
        if (!isRecord(response)) {
          finish({ error: new Error('Relay returned a malformed message acknowledgement') });
          return;
        }
        if (response.success === true) {
          if (typeof response.buffered !== 'boolean') {
            finish({ error: new Error('Relay returned a malformed message acknowledgement') });
            return;
          }
          finish({ result: { success: true, buffered: response.buffered } });
        } else {
          const relayError =
            typeof response.error === 'string'
              ? response.error.slice(0, MAX_RELAY_ERROR_CHARS)
              : 'Failed to send message';
          finish({ error: new Error(relayError) });
        }
      });
    });
  }

  private rejectPendingSends(error: Error): void {
    for (const pending of [...this.pendingSends]) pending.reject(error);
  }

  /**
   * Emit an event and resolve once the relay acks it, or after a bounded
   * flush window. Lets a caller await transmission before tearing the
   * socket down.
   */
  private flushEmit(event: string, payload: object): Promise<boolean> {
    return new Promise((resolve) => {
      if (!this.socket?.connected) {
        resolve(false);
        return;
      }
      let settled = false;
      const done = (confirmed: boolean): void => {
        if (settled) return;
        settled = true;
        resolve(confirmed);
      };
      const timer = setTimeout(() => {
        done(false);
      }, SEND_FLUSH_TIMEOUT_MS);
      this.socket.emit(event, payload, (response: unknown) => {
        clearTimeout(timer);
        done(isRecord(response) && response.success === true && response.terminated === true);
      });
    });
  }

  /**
   * Explicitly terminate the channel on the relay (durable tombstone), as
   * opposed to the transient leaveChannel(). Used when the session is dead
   * in a way an encrypted TERMINATE cannot communicate (AEAD desync: the
   * peer could not open it). Resolves once the close is flushed or the
   * bounded window elapses, so the caller can safely disconnect afterwards.
   */
  closeChannel(): Promise<boolean> {
    const channelId = this.channelId;
    this.channelId = null;
    this.memberOf = null;
    this.joinAppliedFor = null;
    if (this.pendingJoin) {
      clearTimeout(this.pendingJoin.watchdog);
      this.pendingJoin.reject(new Error('Channel closed before join completed'));
      this.pendingJoin = null;
    }
    this.rejectPendingJoinAttempts(new Error('Channel closed before join completed'));
    this.notifyJoinSettled();
    if (!this.socket?.connected || !channelId) return Promise.resolve(false);
    return this.flushEmit('close_channel', { channelId });
  }

  /**
   * Leave the current channel.
   */
  leaveChannel(): void {
    if (this.pendingJoin) {
      clearTimeout(this.pendingJoin.watchdog);
      this.pendingJoin.reject(new Error('Channel left before join completed'));
      this.pendingJoin = null;
    }
    this.rejectPendingJoinAttempts(new Error('Channel left before join completed'));
    if (this.socket?.connected && this.channelId) {
      this.socket.emit('leave_channel', { channelId: this.channelId });
    }
    this.channelId = null;
    this.memberOf = null;
    this.joinAppliedFor = null;
    this.notifyJoinSettled();
  }

  /**
   * Disconnect from the relay.
   */
  disconnect(): void {
    this.joinAppliedFor = null;
    this.memberOf = null;
    if (this.pendingJoin) {
      clearTimeout(this.pendingJoin.watchdog);
      this.pendingJoin.reject(new Error('Socket disconnected before join completed'));
      this.pendingJoin = null;
    }
    this.rejectPendingJoinAttempts(new Error('Socket disconnected before join completed'));
    this.notifyJoinSettled();
    this.channelId = null;
    this.seq = 0;
    this.rejectPendingSends(new Error('Socket disconnected before relay acknowledgement'));
    if (this.socket) {
      this.socket.removeAllListeners();
      this.socket.disconnect();
      this.socket = null;
    }
  }

  isConnected(): boolean {
    return this.socket?.connected ?? false;
  }

  getChannelId(): string | null {
    return this.channelId;
  }
}
