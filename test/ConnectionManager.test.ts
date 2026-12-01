import { describe, it, expect, assert, vi, beforeEach, afterEach } from 'vitest';
import EventEmitter from 'eventemitter3';
import { ConnectionStatus, KeyExchangeMessageType } from '../src/types.js';
import type { KeyExchange } from '../src/KeyExchange.js';
import type { DeliveryHooks, JoinResult } from '../src/SocketClient.js';
import * as qrUri from '../src/utils/qrUri.js';
import { at } from './helpers.js';
import { malformed } from './helpers/malformed.js';

// Track latest mock instances (same pattern as QRLConnectProvider.test.ts)
let latestMockSocket: MockSocketClient;
let latestMockKex: MockKeyExchange;
let nextJoinError: Error | null = null;
const TERMINATE_TEST_TIMEOUT_MS = 801;
const VALID_SYNACK_CT = btoa(String.fromCharCode(...new Uint8Array(1088)));
const VALID_SYNACK_C0 = btoa(String.fromCharCode(...new Uint8Array(31)));
const ADDRESS_A = `Q${'a'.repeat(128)}`;
const ADDRESS_B = `Q${'b'.repeat(128)}`;
const ADDRESS_C = `Q${'c'.repeat(128)}`;
const ADDRESS_1 = `Q${'1'.repeat(128)}`;

const PERSISTED_KEX = {
  protocolVersion: 3,
  cid: 'ERERERERQRGBEREREREREQ==',
  kAeadRaw: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
  htx: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
  sendDir: 'AAAAAQ==',
  recvDir: 'AAAAAg==',
  sendSeq: 4,
  recvSeq: 7,
};

interface MockLockManager {
  request: (
    name: string,
    options: LockOptions,
    callback: (lock: Lock | null) => void | PromiseLike<void>
  ) => Promise<unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function fakeLockManager(): MockLockManager {
  let held = false;
  return {
    request: vi.fn(
      async <T>(
        name: string,
        _options: LockOptions,
        callback: (lock: Lock | null) => T | PromiseLike<T>
      ): Promise<T> => {
        // A browser runs the callback on a later task. It does not run inside request(),
        // and frees the lock only when the callback's promise has settled.
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 0);
        });
        if (held) return callback(null);
        held = true;
        try {
          return await callback({ name, mode: 'exclusive' });
        } finally {
          held = false;
        }
      }
    ),
  };
}

function deferredLockManager(): {
  manager: MockLockManager;
  dispatch: () => Promise<void>;
} {
  let callback: ((lock: Lock | null) => void | PromiseLike<void>) | null = null;
  let resolveRequest: (() => void) | null = null;
  let rejectRequest: ((error: unknown) => void) | null = null;
  const manager = {
    request: vi.fn(
      (
        _name: string,
        _options: LockOptions,
        lockCallback: (lock: Lock | null) => void | PromiseLike<void>
      ): Promise<void> => {
        callback = lockCallback;
        return new Promise<void>((resolve, reject) => {
          resolveRequest = resolve;
          rejectRequest = reject;
        });
      }
    ),
  };

  return {
    manager,
    dispatch: async () => {
      if (!callback || !resolveRequest || !rejectRequest) {
        throw new Error('No deferred lock request');
      }
      try {
        await callback({ name: 'test:aead-owner', mode: 'exclusive' });
        resolveRequest();
      } catch (error) {
        rejectRequest(error);
      }
    },
  };
}

function installBrowserStorage(
  options: {
    failReads?: boolean;
    failWrites?: boolean;
    failRemoves?: boolean;
    lockManager?: MockLockManager;
  } = {}
): Map<string, string> {
  const values = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => {
      if (options.failReads) throw new Error('read denied');
      return values.get(key) ?? null;
    },
    setItem: (key: string, value: string) => {
      if (options.failWrites) throw new Error('quota denied');
      values.set(key, value);
    },
    removeItem: (key: string) => {
      if (options.failRemoves) throw new Error('removal denied');
      values.delete(key);
    },
  });
  vi.stubGlobal('navigator', { locks: options.lockManager ?? fakeLockManager() });
  return values;
}

function storedSession(sendSeq = 4): string {
  return JSON.stringify({
    version: 5,
    channelId: '11111111-1111-4111-8111-111111111111',
    keyExchange: { ...PERSISTED_KEX, sendSeq },
    dappMetadata: { name: 'Stored dApp', url: 'https://stored.invalid' },
    connectedAccounts: [ADDRESS_A],
    chainId: '0x539',
    createdAt: Date.now(),
    lastActivity: Date.now(),
  });
}

class MockSocketClient extends EventEmitter {
  channelId: string | null = null;
  connected = false;

  channelKeys = new Map<string, string>();
  setPublicKey = vi.fn();
  hooks: DeliveryHooks | null = null;
  setDeliveryHooks = vi.fn((hooks: DeliveryHooks | null) => {
    this.hooks = hooks;
  });
  confirmDelivery = vi.fn((_channelId: string, _epoch: string, _through: number) => true);
  setChannelPublicKey = vi.fn((channelId: string, key: string) => {
    this.channelKeys.set(channelId, key);
  });
  getChannelPublicKey = vi.fn((channelId: string) => this.channelKeys.get(channelId) ?? null);
  connect = vi.fn(() => {
    this.connected = true;
  });
  joinChannel = vi.fn((channelId: string): Promise<JoinResult> => {
    if (nextJoinError) {
      const error = nextJoinError;
      nextJoinError = null;
      return Promise.reject(error);
    }
    this.channelId = channelId;
    return Promise.resolve({
      bufferedMessages: [],
      channelPublicKey: null,
      participants: ['wallet'],
      terminated: false,
    });
  });
  sendMessage = vi.fn().mockResolvedValue({ success: true, buffered: false });
  leaveChannel = vi.fn(() => {
    this.channelId = null;
  });
  closeChannel = vi.fn(() => {
    this.channelId = null;
    return Promise.resolve(true);
  });
  disconnect = vi.fn(() => {
    this.connected = false;
    this.channelId = null;
  });
  isConnected() {
    return this.connected;
  }
  getChannelId() {
    return this.channelId;
  }
  // Membership as the real client reports it: the relay acknowledged the join.
  // The mock treats a set channel id on a connected socket as acknowledged.
  isMember = vi.fn((channelId: string) => this.connected && this.channelId === channelId);
  isJoinApplied = vi.fn((channelId: string) => this.connected && this.channelId === channelId);
  isJoinInFlight = vi.fn(() => false);
  whenJoinSettled = vi.fn(() => Promise.resolve());
}

class MockKeyExchange extends EventEmitter {
  exchanged = false;

  initiate = vi.fn(() => ({
    publicKey: new Uint8Array(1184),
    capability: new Uint8Array(32).fill(0xa5),
  }));
  reset = vi.fn(() => {
    this.exchanged = false;
  });
  areKeysExchanged() {
    return this.exchanged;
  }
  decryptMessage = vi.fn<KeyExchange['decryptMessage']>();
  encryptMessage = vi.fn<KeyExchange['encryptMessage']>().mockResolvedValue('ciphertext');
  exportPersisted = vi.fn().mockResolvedValue(null);
  onSynAck = vi.fn();
  getLastAck = vi.fn(() => null);
  confirmOriginatorAckDelivered = vi.fn(() => {
    if (this.exchanged) return;
    this.exchanged = true;
    this.emit('keys_exchanged');
  });
}

vi.mock('../src/SocketClient.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/SocketClient.js')>()),
  SocketClient: vi.fn().mockImplementation(function () {
    latestMockSocket = new MockSocketClient();
    return latestMockSocket;
  }),
}));

vi.mock('../src/KeyExchange.js', () => ({
  SYNACK_C0_LEN: 31,
  KeyExchange: Object.assign(
    vi.fn().mockImplementation(function () {
      latestMockKex = new MockKeyExchange();
      return latestMockKex;
    }),
    { sessionFromPersisted: vi.fn() }
  ),
}));

import { ConnectionManager } from '../src/ConnectionManager.js';
import { RelayJoinRefusedError } from '../src/SocketClient.js';

const DAPP_KEY = btoa(String.fromCharCode(...new Uint8Array(1184)));
const STORED_CHANNEL = '11111111-1111-4111-8111-111111111111';
const STORAGE_KEY = '@qrlwallet/connect:session';

function storedSessionWithKey(dappPublicKey: unknown): string {
  const record: unknown = JSON.parse(storedSession());
  assert(isRecord(record));
  record.dappPublicKey = dappPublicKey;
  return JSON.stringify(record);
}

/** Construct a manager with a completed (mock) handshake on a live socket. */
async function pairedManager() {
  const cm = new ConnectionManager({
    dappMetadata: { name: 'Test dApp', url: 'https://test.invalid' },
  });
  await cm.getConnectionURI();
  const socket = latestMockSocket;
  const kex = latestMockKex;
  kex.exchanged = true;
  return { cm, socket, kex };
}

function walletCiphertext(cm: ConnectionManager): {
  id: string;
  clientType: string;
  message: string;
} {
  return { id: cm.getChannelId(), clientType: 'wallet', message: 'opaque-ciphertext' };
}

function walletSynAck(cm: ConnectionManager) {
  return {
    id: cm.getChannelId(),
    clientType: 'wallet',
    message: {
      type: KeyExchangeMessageType.SYNACK,
      ct: VALID_SYNACK_CT,
      c0: VALID_SYNACK_C0,
      v: 3,
    },
  };
}

describe('ConnectionManager desync teardown', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    nextJoinError = null;
  });

  afterEach(() => {
    if (vi.isMockFunction(qrUri.generateConnectionURI)) {
      vi.mocked(qrUri.generateConnectionURI).mockRestore();
    }
    vi.unstubAllGlobals();
  });

  it('canonicalizes credential-free HTTP(S) dApp and redirect metadata URLs', async () => {
    const cm = new ConnectionManager({
      dappMetadata: {
        name: 'Canonical metadata',
        url: 'HTTPS://DAPP.Example:443/a/../home?mode=1#section',
        redirectUrl: 'https://Return.Example:443/path/../done?flow=mobile#state',
      },
    });
    await cm.getConnectionURI();
    const kex = latestMockKex;
    kex.exchanged = true;
    kex.emit('keys_exchanged');

    await vi.waitFor(() => {
      expect(kex.encryptMessage).toHaveBeenCalledOnce();
    });
    const payload: unknown = JSON.parse(at(kex.encryptMessage.mock.calls, 0)[0]);
    assert(typeof payload === 'object' && payload !== null && 'originatorInfo' in payload);
    const { originatorInfo } = payload;
    assert(
      typeof originatorInfo === 'object' &&
        originatorInfo !== null &&
        'url' in originatorInfo &&
        'redirectUrl' in originatorInfo
    );
    expect(originatorInfo.url).toBe('https://dapp.example/home?mode=1#section');
    expect(originatorInfo.redirectUrl).toBe(
      'https://return.example/done?flow=mobile#state'
    );
    await cm.disconnect();
  });

  it.each([
    ['url', 'javascript:alert(1)'],
    ['url', 'https://user:secret@dapp.example/'],
    ['url', 'http://dapp.example/'],
    ['url', 'http://127.0.0.2/'],
    ['url', 'mydapp://return'],
    ['redirectUrl', 'javascript:alert(1)'],
    ['redirectUrl', 'https://user:secret@dapp.example/return'],
    ['redirectUrl', 'http://dapp.example/return'],
    ['redirectUrl', 'http://127.0.0.2/return'],
    ['redirectUrl', 'mydapp://return'],
  ] as const)('rejects unsafe dApp metadata %s %s', (field, value) => {
    expect(
      () =>
        new ConnectionManager({
          dappMetadata: {
            name: 'Unsafe metadata',
            url: 'https://safe.example/',
            redirectUrl: 'https://safe.example/return',
            [field]: value,
          },
        })
    ).toThrow('Invalid or unbounded dApp metadata');
  });

  it.each([
    ['embedded C0 control', 'Safe\u0000evil.example'],
    ['DEL control', 'Safe\u007fevil.example'],
    ['C1 control', 'Safe\u0085evil.example'],
    ['Arabic letter mark', 'Safe\u061cevil.example'],
    ['zero-width text', 'Safe\u200bevil.example'],
    ['bidi mark', 'Safe\u200eevil.example'],
    ['line separator', 'Safe\u2028evil.example'],
    ['paragraph separator', 'Safe\u2029evil.example'],
    ['bidi override', 'Safe\u202eevil.example'],
    ['word joiner', 'Safe\u2060evil.example'],
    ['bidi isolate', 'Safe\u2066evil.example'],
    ['byte-order mark', 'Safe\ufeffevil.example'],
  ] as const)('rejects %s in a dApp display name before pairing', (_label, name) => {
    expect(
      () =>
        new ConnectionManager({
          dappMetadata: {
            name,
            url: 'https://safe.example/',
          },
        })
    ).toThrow('Invalid or unbounded dApp metadata');
  });

  it('accepts plain HTTP metadata only on explicit localhost hostnames', async () => {
    for (const [url, redirectUrl] of [
      ['http://dev.localhost:5173/app', 'http://localhost:5173/return'],
      ['http://127.0.0.1:5173/app', 'http://127.0.0.1:5173/return'],
      ['http://[::1]:5173/app', 'http://[::1]:5173/return'],
    ] as const) {
      const cm = new ConnectionManager({
        dappMetadata: { name: 'Local development', url, redirectUrl },
      });
      await cm.disconnect();
    }
  });

  it('terminates the session after two consecutive AEAD open failures', async () => {
    const { cm, socket, kex } = await pairedManager();
    kex.decryptMessage.mockRejectedValue(new Error('AEAD tag failed'));
    const terminated = vi.fn();
    cm.on('session_terminated', terminated);

    socket.emit('message', walletCiphertext(cm));
    socket.emit('message', walletCiphertext(cm));

    await vi.waitFor(() => {
      expect(terminated).toHaveBeenCalledOnce();
    });
    // Tombstone lands via the relay-level close, not an encrypted TERMINATE
    // (a desynced peer could not open one).
    expect(socket.closeChannel).toHaveBeenCalledOnce();
    expect(cm.getStatus()).toBe(ConnectionStatus.DISCONNECTED);
    expect(cm.isPaired()).toBe(false);
    // Nothing left to revive.
    await expect(cm.ensureChannelJoined()).resolves.toBe(false);
  });

  describe('lost wallet messages', () => {
    function stubStorageWithOrder(order: string[]): void {
      const values = new Map<string, string>();
      vi.stubGlobal('localStorage', {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => {
          order.push('persist');
          values.set(key, value);
        },
        removeItem: (key: string) => values.delete(key),
      });
      vi.stubGlobal('navigator', { locks: fakeLockManager() });
    }

    it('announces a skipped number after the counter checkpoint and before the dispatch, and only then', async () => {
      const order: string[] = [];
      stubStorageWithOrder(order);
      const { cm, socket, kex } = await pairedManager();
      kex.exportPersisted.mockResolvedValue({ ...PERSISTED_KEX });
      const response = (id: string): string =>
        JSON.stringify({ type: 'jsonrpc', jsonrpc: '2.0', id, result: '0x1' });
      kex.decryptMessage
        .mockResolvedValueOnce(response('req-1'))
        .mockImplementationOnce((_ciphertext, onSkipped) => {
          onSkipped?.(2);
          return Promise.resolve(response('req-7'));
        });
      order.length = 0;
      cm.on('message_gap', (gap) =>
        order.push(`gap:${gap.skipped}:${String(gap.answeredId)}`)
      );
      cm.on('jsonrpc_response', (r) => order.push(`response:${String(r.id)}`));

      socket.emit('message', walletCiphertext(cm));
      socket.emit('message', walletCiphertext(cm));

      await vi.waitFor(() => {
        expect(order).toContain('response:req-7');
      });
      // No gap for the first message. For the second: the checkpoint, the
      // announcement naming the answered request, then the dispatch.
      expect(order).toEqual([
        'persist',
        'response:req-1',
        'persist',
        'gap:2:req-7',
        'response:req-7',
      ]);
    });

    it('still dispatches a message when a gap listener throws, and announces an unparsable one', async () => {
      const { cm, socket, kex } = await pairedManager();
      kex.decryptMessage
        .mockImplementationOnce((_ciphertext, onSkipped) => {
          onSkipped?.(1);
          return Promise.resolve(
            JSON.stringify({ type: 'jsonrpc', jsonrpc: '2.0', id: 'req-1', result: '0x1' })
          );
        })
        .mockImplementationOnce((_ciphertext, onSkipped) => {
          onSkipped?.(1);
          return Promise.resolve('not json');
        });
      const responded = vi.fn();
      const gap = vi.fn(() => {
        throw new Error('listener bug');
      });
      cm.on('jsonrpc_response', responded);
      cm.on('message_gap', gap);

      socket.emit('message', walletCiphertext(cm));
      socket.emit('message', walletCiphertext(cm));

      await vi.waitFor(() => {
        expect(gap).toHaveBeenCalledTimes(2);
      });
      expect(responded).toHaveBeenCalledOnce();
    });

    it('lets a wallet terminate end the session without a gap announcement', async () => {
      const { cm, socket, kex } = await pairedManager();
      kex.decryptMessage
        .mockImplementationOnce((_ciphertext, onSkipped) => {
          onSkipped?.(1);
          return Promise.resolve(
            JSON.stringify({ type: 'jsonrpc', jsonrpc: '2.0', id: 'req-1', result: '0x1' })
          );
        })
        .mockImplementationOnce((_ciphertext, onSkipped) => {
          onSkipped?.(1);
          return Promise.resolve(JSON.stringify({ type: 'terminate' }));
        });
      const gap = vi.fn();
      const terminated = vi.fn();
      cm.on('message_gap', gap);
      cm.on('session_terminated', terminated);

      socket.emit('message', walletCiphertext(cm));
      socket.emit('message', walletCiphertext(cm));

      await vi.waitFor(() => {
        expect(terminated).toHaveBeenCalledOnce();
      });
      expect(gap).toHaveBeenCalledOnce();
    });

    it('counts a failure only when the open failed, and a success after a gap resets the count', async () => {
      const { cm, socket, kex } = await pairedManager();
      const terminated = vi.fn();
      const gap = vi.fn();
      cm.on('session_terminated', terminated);
      cm.on('message_gap', gap);
      kex.decryptMessage
        .mockRejectedValueOnce(new Error('AEAD tag failed'))
        .mockImplementationOnce((_ciphertext, onSkipped) => {
          onSkipped?.(1);
          return Promise.resolve(
            JSON.stringify({ type: 'jsonrpc', jsonrpc: '2.0', id: 'req-2', result: '0x1' })
          );
        })
        .mockRejectedValueOnce(new Error('AEAD tag failed'));

      socket.emit('message', walletCiphertext(cm));
      socket.emit('message', walletCiphertext(cm));
      socket.emit('message', walletCiphertext(cm));

      await vi.waitFor(() => {
        expect(kex.decryptMessage).toHaveBeenCalledTimes(3);
      });
      await vi.waitFor(() => {
        expect(gap).toHaveBeenCalledOnce();
      });
      // One failure, a success, one failure: never two in a row.
      expect(terminated).not.toHaveBeenCalled();
      expect(cm.isPaired()).toBe(true);
    });
  });

  describe('relay redelivery receiver (RFC-0002)', () => {
    const EPOCH = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
    const CONFLICT_TEXT = 'A dapp participant is already connected';

    function numbered(cm: ConnectionManager, number: number, epoch = EPOCH) {
      return { ...walletCiphertext(cm), deliveryEpoch: epoch, deliveryNumber: number };
    }

    function ack(socket: MockSocketClient, cm: ConnectionManager, through: number, epoch = EPOCH) {
      return socket.hooks?.onJoinAck(cm.getChannelId(), { epoch, through }, []);
    }

    function stubStorage(writes: string[], order: string[] = []): void {
      const values = new Map<string, string>();
      vi.stubGlobal('localStorage', {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => {
          order.push('persist');
          writes.push(value);
          values.set(key, value);
        },
        removeItem: (key: string) => values.delete(key),
      });
      vi.stubGlobal('navigator', { locks: fakeLockManager() });
    }

    const response = (id: string): string =>
      JSON.stringify({ type: 'jsonrpc', jsonrpc: '2.0', id, result: '0x1' });

    it('claims the stored state in the join, and nothing for a channel without state', async () => {
      const { cm, socket } = await pairedManager();
      expect(socket.hooks?.claim(cm.getChannelId())).toEqual({ epoch: null, last: 0 });
      ack(socket, cm, 3);
      expect(socket.hooks?.claim(cm.getChannelId())).toEqual({ epoch: EPOCH, last: 3 });
      expect(socket.hooks?.claim('another-channel')).toEqual({ epoch: null, last: 0 });
    });

    it('drops a number it already accounts for before any open or failure count', async () => {
      const { cm, socket, kex } = await pairedManager();
      kex.decryptMessage.mockRejectedValue(new Error('AEAD tag failed'));
      const terminated = vi.fn();
      cm.on('session_terminated', terminated);
      ack(socket, cm, 5);

      // Numbers 4 and 5 are covered. They would fail the open and, twice, end the session.
      socket.emit('message', numbered(cm, 4));
      socket.emit('message', numbered(cm, 5));
      socket.emit('message', numbered(cm, 5));
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(kex.decryptMessage).not.toHaveBeenCalled();
      expect(terminated).not.toHaveBeenCalled();
      expect(cm.isWalletPresent()).toBe(false);
    });

    it('moves last with the open and confirms only after the checkpoint write', async () => {
      const order: string[] = [];
      const writes: string[] = [];
      stubStorage(writes, order);
      const { cm, socket, kex } = await pairedManager();
      kex.exportPersisted.mockResolvedValue({ ...PERSISTED_KEX });
      kex.decryptMessage.mockResolvedValue(response('req-1'));
      socket.confirmDelivery.mockImplementation(() => {
        order.push('confirm');
        return true;
      });
      cm.on('jsonrpc_response', () => order.push('dispatch'));
      ack(socket, cm, 0);
      order.length = 0;

      socket.emit('message', numbered(cm, 1));
      await vi.waitFor(() => {
        expect(order).toContain('dispatch');
      });

      expect(order).toEqual(['persist', 'confirm', 'dispatch']);
      expect(socket.confirmDelivery).toHaveBeenCalledExactlyOnceWith(cm.getChannelId(), EPOCH, 1);
      // The confirmation is a relay event: no send number, no encrypted message.
      expect(kex.encryptMessage).not.toHaveBeenCalled();
      expect(socket.sendMessage).not.toHaveBeenCalled();
      const stored: unknown = JSON.parse(at(writes, writes.length - 1));
      assert(isRecord(stored));
      expect(stored.delivery).toEqual({ epoch: EPOCH, last: 1 });
    });

    it('never stores a receive counter without its delivery number, also when a send races the open', async () => {
      const writes: string[] = [];
      stubStorage(writes);
      const { cm, socket, kex } = await pairedManager();
      let recv = 7;
      kex.exportPersisted.mockImplementation(() =>
        Promise.resolve({ ...PERSISTED_KEX, recvSeq: recv })
      );
      kex.decryptMessage.mockImplementation(async () => {
        // The counter moves when the open starts, as in the real KeyExchange the
        // moment its AEAD open returns, well before the open task ends.
        recv++;
        await new Promise((resolve) => setTimeout(resolve, 30));
        return response('req-1');
      });
      ack(socket, cm, 0);
      writes.length = 0;

      socket.emit('message', numbered(cm, 1));
      await new Promise((resolve) => setTimeout(resolve, 5));
      // An outbound checkpoint is requested while the open is in flight.
      void cm.sendJsonRpc({ jsonrpc: '2.0', id: 'out-1', method: 'qrl_blockNumber' });
      await vi.waitFor(() => {
        expect(writes.length).toBeGreaterThanOrEqual(2);
      });

      for (const raw of writes) {
        const record: unknown = JSON.parse(raw);
        assert(isRecord(record) && isRecord(record.keyExchange));
        const delivery = isRecord(record.delivery) ? record.delivery.last : undefined;
        if (record.keyExchange.recvSeq === 7) expect(delivery).toBeUndefined();
        else expect(delivery).toBe(1);
      }
    });

    it('applies an epoch change, keeps the maximum within an epoch and treats a legacy ack as none', async () => {
      const { cm, socket } = await pairedManager();
      ack(socket, cm, 9);
      ack(socket, cm, 4);
      expect(socket.hooks?.claim(cm.getChannelId())).toEqual({ epoch: EPOCH, last: 9 });
      ack(socket, cm, 2, 'other-epoch');
      expect(socket.hooks?.claim(cm.getChannelId())).toEqual({ epoch: 'other-epoch', last: 2 });
      socket.hooks?.onJoinAck(cm.getChannelId(), null, []);
      expect(socket.hooks?.claim(cm.getChannelId())).toEqual({ epoch: null, last: 0 });
    });

    it('treats an envelope of another epoch or without numbering as unnumbered: opened, never confirmed', async () => {
      const { cm, socket, kex } = await pairedManager();
      kex.decryptMessage.mockResolvedValue(response('req-1'));
      ack(socket, cm, 5);

      socket.emit('message', numbered(cm, 1, 'old-epoch'));
      socket.emit('message', walletCiphertext(cm));
      await vi.waitFor(() => {
        expect(kex.decryptMessage).toHaveBeenCalledTimes(2);
      });

      expect(socket.confirmDelivery).not.toHaveBeenCalled();
      expect(socket.hooks?.claim(cm.getChannelId())).toEqual({ epoch: EPOCH, last: 5 });
    });

    it('lets a failed open consume its number, counts it as before and confirms it', async () => {
      const writes: string[] = [];
      stubStorage(writes);
      const { cm, socket, kex } = await pairedManager();
      writes.length = 0;
      kex.decryptMessage.mockRejectedValueOnce(new Error('AEAD tag failed'));
      const terminated = vi.fn();
      cm.on('session_terminated', terminated);
      ack(socket, cm, 0);

      socket.emit('message', numbered(cm, 1));
      await vi.waitFor(() => {
        expect(socket.confirmDelivery).toHaveBeenCalledWith(cm.getChannelId(), EPOCH, 1);
      });
      // The same frame redelivered at a later join costs no open and no failure.
      socket.emit('message', numbered(cm, 1));
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(kex.decryptMessage).toHaveBeenCalledOnce();
      expect(terminated).not.toHaveBeenCalled();
      // A failed open changed no stored state: it is confirmed at once, no write.
      expect(writes).toEqual([]);
    });

    it('confirms a handshake-phase envelope that opens nothing', async () => {
      const { cm, socket, kex } = await pairedManager();
      kex.exchanged = false;
      ack(socket, cm, 0);

      socket.emit('message', numbered(cm, 1));
      await vi.waitFor(() => {
        expect(socket.confirmDelivery).toHaveBeenCalledWith(cm.getChannelId(), EPOCH, 1);
      });
      expect(kex.decryptMessage).not.toHaveBeenCalled();
    });

    it('sends no confirmation after a failed checkpoint and tears the session down', async () => {
      const values = new Map<string, string>();
      let failWrites = false;
      vi.stubGlobal('localStorage', {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => {
          if (failWrites) throw new Error('quota denied');
          values.set(key, value);
        },
        removeItem: (key: string) => values.delete(key),
      });
      vi.stubGlobal('navigator', { locks: fakeLockManager() });
      const { cm, socket, kex } = await pairedManager();
      kex.exportPersisted.mockResolvedValue({ ...PERSISTED_KEX });
      kex.decryptMessage.mockResolvedValue(response('req-1'));
      const terminated = vi.fn();
      cm.on('session_terminated', terminated);
      ack(socket, cm, 0);
      failWrites = true;

      socket.emit('message', numbered(cm, 1));
      await vi.waitFor(() => {
        expect(terminated).toHaveBeenCalledOnce();
      });

      expect(socket.confirmDelivery).not.toHaveBeenCalled();
    });

    it('queues the list synchronously in the acknowledgement, ahead of a message that follows', async () => {
      const { cm, socket, kex } = await pairedManager();
      const seen: string[] = [];
      kex.decryptMessage.mockImplementation((ciphertext) => {
        seen.push(ciphertext);
        return Promise.resolve(response('req-1'));
      });

      const consumed = socket.hooks?.onJoinAck(
        cm.getChannelId(),
        { epoch: EPOCH, through: 0 },
        [
          { ...numbered(cm, 1), message: 'listed-1' },
          { ...numbered(cm, 2), message: 'listed-2' },
        ]
      );
      // A message event in the same tick as the acknowledgement.
      socket.emit('message', { ...numbered(cm, 3), message: 'live-3' });

      expect(consumed).toBe('applied');
      await vi.waitFor(() => {
        expect(seen).toHaveLength(3);
      });
      expect(seen).toEqual(['listed-1', 'listed-2', 'live-3']);
    });

    it('claims and confirms only what its checkpoint write has returned', async () => {
      const writes: string[] = [];
      stubStorage(writes);
      const { cm, socket, kex } = await pairedManager();
      let finishExport: () => void = () => undefined;
      kex.exportPersisted.mockImplementation(
        () =>
          new Promise((resolve) => {
            finishExport = () => {
              resolve({ ...PERSISTED_KEX });
            };
          })
      );
      kex.decryptMessage.mockResolvedValue(response('req-1'));
      ack(socket, cm, 4);

      socket.emit('message', numbered(cm, 5));
      await vi.waitFor(() => {
        expect(kex.exportPersisted).toHaveBeenCalled();
      });

      // The checkpoint is still awaiting: a rejoin now claims the previous number.
      expect(socket.hooks?.claim(cm.getChannelId())).toEqual({ epoch: EPOCH, last: 4 });
      expect(socket.confirmDelivery).not.toHaveBeenCalled();
      // The filter already counts the frame, so a repeat is dropped, and the repeat
      // confirms nothing while the write of the frame is still awaiting.
      socket.emit('message', numbered(cm, 5));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(socket.confirmDelivery).not.toHaveBeenCalled();

      finishExport();
      await vi.waitFor(() => {
        expect(socket.confirmDelivery).toHaveBeenCalledExactlyOnceWith(cm.getChannelId(), EPOCH, 5);
      });
      expect(socket.hooks?.claim(cm.getChannelId())).toEqual({ epoch: EPOCH, last: 5 });
      expect(kex.decryptMessage).toHaveBeenCalledOnce();
      expect(writes.length).toBeGreaterThanOrEqual(1);
    });

    it('does not claim a frame whose checkpoint failed', async () => {
      stubStorage([]);
      const { cm, socket, kex } = await pairedManager();
      kex.decryptMessage.mockResolvedValue(response('req-1'));
      kex.exportPersisted.mockRejectedValue(new Error('export failed'));
      const terminated = vi.fn();
      cm.on('session_terminated', terminated);
      ack(socket, cm, 4);

      socket.emit('message', numbered(cm, 5));
      await vi.waitFor(() => {
        expect(terminated).toHaveBeenCalledOnce();
      });

      expect(socket.hooks?.claim(cm.getChannelId()).last).not.toBe(5);
      expect(socket.confirmDelivery).not.toHaveBeenCalled();
    });

    interface ListEntry {
      n?: number;
      epoch?: string;
      id?: string;
      clientType?: string;
    }

    it.each<[string, ListEntry[]]>([
      ['a number at or below through', [{ n: 3 }]],
      ['numbers out of order', [{ n: 6 }, { n: 5 }]],
      ['a repeated number', [{ n: 5 }, { n: 5 }]],
      ['another epoch', [{ n: 5, epoch: 'other-epoch' }]],
      ['another channel', [{ n: 5, id: 'another-channel' }]],
      ['the dApp role', [{ n: 5, clientType: 'dapp' }]],
      ['an entry without numbering', [{ n: 5 }, {}]],
    ])('rejects a join list with %s as a whole', async (_name, entries) => {
      const { cm, socket, kex } = await pairedManager();
      kex.decryptMessage.mockResolvedValue(response('req-1'));
      ack(socket, cm, 3);

      const list = entries.map((entry) => {
        const envelope: Record<string, unknown> = { ...walletCiphertext(cm) };
        if (entry.n !== undefined) {
          envelope.deliveryEpoch = entry.epoch ?? EPOCH;
          envelope.deliveryNumber = entry.n;
        }
        if (entry.id !== undefined) envelope.id = entry.id;
        if (entry.clientType !== undefined) envelope.clientType = entry.clientType;
        return envelope;
      });
      const taken = socket.hooks?.onJoinAck(cm.getChannelId(), { epoch: EPOCH, through: 3 }, list);
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(taken).toBe('invalid');
      expect(kex.decryptMessage).not.toHaveBeenCalled();
      expect(socket.confirmDelivery).not.toHaveBeenCalled();
      expect(socket.hooks?.claim(cm.getChannelId())).toEqual({ epoch: EPOCH, last: 3 });
    });

    it('gives a frame from a join list no presence effect and a live frame its usual one', async () => {
      const { cm, socket, kex } = await pairedManager();
      kex.decryptMessage.mockResolvedValue(response('req-1'));
      expect(cm.isWalletPresent()).toBe(false);

      socket.hooks?.onJoinAck(cm.getChannelId(), { epoch: EPOCH, through: 0 }, [numbered(cm, 1)]);
      await vi.waitFor(() => {
        expect(kex.decryptMessage).toHaveBeenCalledOnce();
      });
      expect(cm.isWalletPresent()).toBe(false);

      socket.emit('message', numbered(cm, 2));
      await vi.waitFor(() => {
        expect(kex.decryptMessage).toHaveBeenCalledTimes(2);
      });
      expect(cm.isWalletPresent()).toBe(true);
    });

    it('filters the listed copy of a frame whose open failed, so a stale failure cannot end the session', async () => {
      const { cm, socket, kex } = await pairedManager();
      const terminated = vi.fn();
      cm.on('session_terminated', terminated);
      kex.decryptMessage
        .mockRejectedValueOnce(new Error('AEAD tag failed'))
        .mockResolvedValueOnce(response('req-2'))
        .mockRejectedValueOnce(new Error('AEAD tag failed'));
      // The confirmation of the failed frame could not be sent.
      socket.confirmDelivery.mockReturnValue(false);
      ack(socket, cm, 0);

      socket.emit('message', numbered(cm, 1));
      await vi.waitFor(() => {
        expect(kex.decryptMessage).toHaveBeenCalledOnce();
      });
      // A rejoin lists the frame again, plus the next one.
      socket.hooks?.onJoinAck(cm.getChannelId(), { epoch: EPOCH, through: 0 }, [
        numbered(cm, 1),
        numbered(cm, 2),
      ]);
      socket.emit('message', numbered(cm, 3));
      await vi.waitFor(() => {
        expect(kex.decryptMessage).toHaveBeenCalledTimes(3);
      });

      // The copy cost no open; two failures never came in a row.
      expect(terminated).not.toHaveBeenCalled();
      expect(cm.isPaired()).toBe(true);
    });

    it('consumes the number of an unusable body in a join list and joins on', async () => {
      const { cm, socket, kex } = await pairedManager();
      const seen: string[] = [];
      kex.decryptMessage.mockImplementation((ciphertext) => {
        seen.push(ciphertext);
        return Promise.resolve(response('req-1'));
      });
      ack(socket, cm, 0);
      socket.confirmDelivery.mockClear();

      const taken = socket.hooks?.onJoinAck(cm.getChannelId(), { epoch: EPOCH, through: 0 }, [
        { ...numbered(cm, 1), message: 42 },
        { ...numbered(cm, 2), message: 'good-2' },
      ]);
      await vi.waitFor(() => {
        expect(seen).toEqual(['good-2']);
      });

      expect(taken).toBe('applied');
      const through = socket.confirmDelivery.mock.calls.map((call) => call[2]);
      expect(through).toEqual([1, 2]);
      expect(socket.hooks?.claim(cm.getChannelId())).toEqual({ epoch: EPOCH, last: 2 });
    });

    it('consumes a live numbered frame with an unusable body, confirms it and covers it in the next claim', async () => {
      const { cm, socket, kex } = await pairedManager();
      ack(socket, cm, 0);

      socket.emit('message', { ...numbered(cm, 1), message: ['not', 'a', 'body'] });
      await vi.waitFor(() => {
        expect(socket.confirmDelivery).toHaveBeenCalledWith(cm.getChannelId(), EPOCH, 1);
      });

      expect(kex.decryptMessage).not.toHaveBeenCalled();
      expect(socket.hooks?.claim(cm.getChannelId())).toEqual({ epoch: EPOCH, last: 1 });
      // A repeat is filtered and an unnumbered malformed envelope is still dropped.
      socket.emit('message', { ...numbered(cm, 1), message: true });
      socket.emit('message', { ...walletCiphertext(cm), message: 7 });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(socket.confirmDelivery).toHaveBeenCalledOnce();
    });

    it('confirms at the end of an applied answer a frame whose write returned after the claim was captured', async () => {
      const writes: string[] = [];
      stubStorage(writes);
      const { cm, socket, kex } = await pairedManager();
      kex.exportPersisted.mockResolvedValue({ ...PERSISTED_KEX });
      kex.decryptMessage.mockResolvedValue(response('req-1'));
      ack(socket, cm, 0);
      // The claim of the rejoin in flight is captured now: last 0.
      expect(socket.hooks?.claim(cm.getChannelId())).toEqual({ epoch: EPOCH, last: 0 });

      // The frame's write returns before the relay answers the join.
      socket.emit('message', numbered(cm, 1));
      await vi.waitFor(() => {
        expect(socket.confirmDelivery).toHaveBeenCalledWith(cm.getChannelId(), EPOCH, 1);
      });
      socket.confirmDelivery.mockClear();

      // The answer arrives with through 0 (the claim was 0). The client skipped the
      // earlier confirmation as inactive, so the answer's end must send it again.
      socket.hooks?.onJoinAck(cm.getChannelId(), { epoch: EPOCH, through: 0 }, [numbered(cm, 1)]);

      expect(socket.confirmDelivery).toHaveBeenCalledExactlyOnceWith(cm.getChannelId(), EPOCH, 1);
    });

    it('reports four distinct outcomes for a join answer', async () => {
      const { cm, socket } = await pairedManager();
      const id = cm.getChannelId();

      expect(socket.hooks?.onJoinAck(id, null, [])).toBe('legacy');
      expect(socket.hooks?.onJoinAck(id, { epoch: EPOCH, through: 0 }, [])).toBe('applied');
      expect(socket.hooks?.onJoinAck('another-channel', { epoch: EPOCH, through: 0 }, [])).toBe(
        'not-applied'
      );
      expect(
        socket.hooks?.onJoinAck(id, { epoch: EPOCH, through: 0 }, [{ message: 'no stamp' }])
      ).toBe('invalid');
    });

    it('applies nothing of a join answer during a retirement and joins again at once when the retirement fails', async () => {
      const { cm, socket, kex } = await pairedManager();
      const E2 = 'b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2';
      const seen: string[] = [];
      kex.decryptMessage.mockImplementation((ciphertext) => {
        seen.push(ciphertext);
        return Promise.resolve(response('req-1'));
      });
      ack(socket, cm, 5);
      const outcomes: unknown[] = [];
      let joins = 0;
      socket.channelId = null;
      socket.joinChannel.mockImplementation((channelId: string) => {
        joins++;
        socket.channelId = channelId;
        // The relay restarted: a new epoch. The first join is the retirement's.
        const list =
          joins === 1
            ? []
            : [
                { ...numbered(cm, 1, E2), message: 'frame-1' },
                { ...numbered(cm, 2, E2), message: 'frame-2' },
              ];
        outcomes.push(socket.hooks?.onJoinAck(channelId, { epoch: E2, through: 0 }, list));
        return Promise.resolve({
          bufferedMessages: [],
          channelPublicKey: null,
          participants: ['wallet'],
          terminated: false,
        });
      });
      // The close times out: the retirement fails and the session stays.
      socket.closeChannel.mockImplementation(() => {
        socket.channelId = null;
        return Promise.resolve(false);
      });

      await expect(cm.disconnect()).rejects.toThrow('Unable to retire the relay channel');

      expect(outcomes).toEqual(['not-applied', 'applied']);
      await vi.waitFor(() => {
        expect(seen).toEqual(['frame-1', 'frame-2']);
      });
      expect(socket.hooks?.claim(cm.getChannelId())).toEqual({ epoch: E2, last: 2 });
      expect(cm.isPaired()).toBe(true);
    });

    it('waits for a join in flight before a request sends, and sends after its answer', async () => {
      const { cm, socket } = await pairedManager();
      let answer: () => void = () => undefined;
      socket.isJoinApplied.mockReturnValue(false);
      socket.isJoinInFlight.mockReturnValue(true);
      socket.whenJoinSettled.mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            answer = () => {
              socket.isJoinInFlight.mockReturnValue(false);
              socket.isJoinApplied.mockReturnValue(true);
              resolve();
            };
          })
      );
      const joinsBefore = socket.joinChannel.mock.calls.length;
      let settled = false;
      const joined = cm.ensureChannelJoined().then((value) => {
        settled = true;
        return value;
      });

      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(settled).toBe(false);
      expect(socket.sendMessage).not.toHaveBeenCalled();
      expect(socket.joinChannel.mock.calls.length).toBe(joinsBefore);

      answer();
      await expect(joined).resolves.toBe(true);
      expect(socket.joinChannel.mock.calls.length).toBe(joinsBefore);
    });

    it('rejects a request when the join in flight is refused, and keeps the session', async () => {
      const { cm, socket } = await pairedManager();
      const terminated = vi.fn();
      cm.on('session_terminated', terminated);
      let refuse: () => void = () => undefined;
      socket.isJoinApplied.mockReturnValue(false);
      socket.isJoinInFlight.mockReturnValue(true);
      socket.whenJoinSettled.mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            refuse = () => {
              socket.isJoinInFlight.mockReturnValue(false);
              resolve();
            };
          })
      );
      socket.joinChannel.mockImplementation(() => Promise.reject(new Error(CONFLICT_TEXT)));
      const joined = cm.ensureChannelJoined();

      refuse();

      await expect(joined).resolves.toBe(false);
      expect(terminated).not.toHaveBeenCalled();
      expect(socket.closeChannel).not.toHaveBeenCalled();
      expect(cm.isPaired()).toBe(true);
    });

    it('touches nothing when the session ended while a request waited for a join in flight', async () => {
      const { cm, socket } = await pairedManager();
      let wake: () => void = () => undefined;
      socket.isJoinApplied.mockReturnValue(false);
      socket.isJoinInFlight.mockReturnValue(true);
      socket.whenJoinSettled.mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            wake = resolve;
          })
      );
      const waiting = cm.ensureChannelJoined();
      await new Promise((resolve) => setTimeout(resolve, 10));

      await cm.disconnect();
      expect(cm.getStatus()).toBe(ConnectionStatus.DISCONNECTED);
      const statuses: ConnectionStatus[] = [];
      cm.on('status_changed', (status) => statuses.push(status));
      const joinsBefore = socket.joinChannel.mock.calls.length;
      socket.isJoinInFlight.mockReturnValue(false);
      wake();

      await expect(waiting).resolves.toBe(false);
      expect(cm.getStatus()).toBe(ConnectionStatus.DISCONNECTED);
      expect(statuses).toEqual([]);
      expect(socket.joinChannel.mock.calls.length).toBe(joinsBefore);
    });

    it('sends no encrypted message from a socket whose join the relay has not acknowledged', async () => {
      const { cm, socket, kex } = await pairedManager();
      const terminated = vi.fn();
      cm.on('session_terminated', terminated);
      socket.isMember.mockReturnValue(false);

      await expect(
        cm.sendJsonRpc({ jsonrpc: '2.0', id: 'out-1', method: 'qrl_blockNumber' })
      ).rejects.toThrow('has not acknowledged the join');

      // No send number was reserved, nothing left, no teardown.
      expect(kex.encryptMessage).not.toHaveBeenCalled();
      expect(socket.sendMessage).not.toHaveBeenCalled();
      expect(terminated).not.toHaveBeenCalled();
      expect(socket.closeChannel).not.toHaveBeenCalled();
    });

    it('restores the stored delivery state and claims it before the first join', async () => {
      const values = installBrowserStorage();
      const record: unknown = JSON.parse(storedSession());
      assert(isRecord(record));
      record.delivery = { epoch: EPOCH, last: 12 };
      values.set('@qrlwallet/connect:session', JSON.stringify(record));
      const cm = new ConnectionManager({
        dappMetadata: { name: 'Stored dApp', url: 'https://stored.invalid' },
      });
      const socket = latestMockSocket;

      expect(socket.hooks?.claim(STORED_CHANNEL)).toEqual({ epoch: EPOCH, last: 12 });
      await cm.disconnect();
    });

    it('reads an invalid stored delivery state as none', async () => {
      const values = installBrowserStorage();
      const record: unknown = JSON.parse(storedSession());
      assert(isRecord(record));
      record.delivery = { epoch: 'bad epoch!', last: -1 };
      values.set('@qrlwallet/connect:session', JSON.stringify(record));
      const cm = new ConnectionManager({
        dappMetadata: { name: 'Stored dApp', url: 'https://stored.invalid' },
      });
      const socket = latestMockSocket;

      expect(socket.hooks?.claim(STORED_CHANNEL)).toEqual({ epoch: null, last: 0 });
      await cm.disconnect();
    });
  });

  describe('disconnect while the library tears a session down', () => {
    it('resolves in the plain disconnected state when the tombstone is not confirmed', async () => {
      const { cm, socket, kex } = await pairedManager();
      kex.decryptMessage.mockRejectedValue(new Error('AEAD tag failed'));
      // The tombstone flush is still in flight when the page disconnects, and
      // it ends unconfirmed (the socket dropped before the relay answered).
      let finishClose: (confirmed: boolean) => void = () => undefined;
      socket.closeChannel.mockImplementationOnce(() => {
        socket.channelId = null;
        return new Promise<boolean>((resolve) => {
          finishClose = resolve;
        });
      });
      // A join on a socket that disconnects before the relay answers rejects.
      let rejectJoin: (error: Error) => void = () => undefined;
      socket.joinChannel.mockImplementationOnce(
        () =>
          new Promise<JoinResult>((_resolve, reject) => {
            rejectJoin = reject;
          })
      );
      socket.disconnect.mockImplementation(() => {
        socket.connected = false;
        socket.channelId = null;
        rejectJoin(new Error('Socket disconnected before join completed'));
      });
      const terminated = vi.fn();
      cm.on('session_terminated', terminated);

      socket.emit('message', walletCiphertext(cm));
      socket.emit('message', walletCiphertext(cm));
      await vi.waitFor(() => {
        expect(socket.closeChannel).toHaveBeenCalledOnce();
      });

      const disconnecting = cm.disconnect();
      await vi.waitFor(() => {
        expect(socket.joinChannel).toHaveBeenCalled();
      });
      finishClose(false);

      await expect(disconnecting).resolves.toBeUndefined();
      expect(terminated).toHaveBeenCalledOnce();
      expect(cm.getStatus()).toBe(ConnectionStatus.DISCONNECTED);
      expect(cm.isPaired()).toBe(false);
    });

    /** The real SocketClient returns false when no channel is left to close. */
    function faithfulClose(socket: MockSocketClient, answer: () => Promise<boolean>): void {
      socket.closeChannel.mockImplementation(() => {
        const hadChannel = socket.channelId !== null;
        socket.channelId = null;
        return hadChannel ? answer() : Promise.resolve(false);
      });
    }

    it('ends cleanly when the wallet goodbye is the second failed open while the TERMINATE is flushing', async () => {
      const { cm, socket, kex } = await pairedManager();
      kex.decryptMessage.mockRejectedValue(new Error('AEAD tag failed'));
      faithfulClose(socket, () => Promise.resolve(true));
      // The dApp TERMINATE waits for the relay acknowledgement.
      let acknowledge: () => void = () => undefined;
      socket.sendMessage.mockImplementation(
        () =>
          new Promise((resolve) => {
            acknowledge = () => {
              resolve({ success: true, buffered: false });
            };
          })
      );

      const disconnecting = cm.disconnect();
      await vi.waitFor(() => {
        expect(socket.sendMessage).toHaveBeenCalled();
      });
      // The wallet's goodbye and one more frame cannot be opened.
      socket.emit('message', walletCiphertext(cm));
      socket.emit('message', walletCiphertext(cm));
      await vi.waitFor(() => {
        expect(kex.decryptMessage).toHaveBeenCalledTimes(2);
      });
      acknowledge();

      await expect(disconnecting).resolves.toBeUndefined();
      // The retirement owns the close; the teardown leaves the channel to it.
      expect(socket.closeChannel).toHaveBeenCalledOnce();
      expect(cm.getStatus()).toBe(ConnectionStatus.DISCONNECTED);
      expect(cm.isPaired()).toBe(false);
    });

    it('still fails a disconnect() whose own close is not confirmed, as before', async () => {
      const { cm, socket } = await pairedManager();
      faithfulClose(socket, () => Promise.resolve(false));

      await expect(cm.disconnect()).rejects.toThrow('Unable to retire the relay channel');
      expect(cm.isPaired()).toBe(true);
    });

    it('runs the desync teardown that a failed retirement put off', async () => {
      const { cm, socket, kex } = await pairedManager();
      kex.decryptMessage.mockRejectedValue(new Error('AEAD tag failed'));
      faithfulClose(socket, () => Promise.resolve(false));
      let acknowledge: () => void = () => undefined;
      socket.sendMessage.mockImplementation(
        () =>
          new Promise((resolve) => {
            acknowledge = () => {
              resolve({ success: true, buffered: false });
            };
          })
      );
      const terminated = vi.fn();
      cm.on('session_terminated', terminated);

      const disconnecting = cm.disconnect();
      const outcome = disconnecting.then(
        () => null,
        (err: unknown) => err
      );
      await vi.waitFor(() => {
        expect(socket.sendMessage).toHaveBeenCalled();
      });
      socket.emit('message', walletCiphertext(cm));
      socket.emit('message', walletCiphertext(cm));
      await vi.waitFor(() => {
        expect(kex.decryptMessage).toHaveBeenCalledTimes(2);
      });
      acknowledge();

      // The retirement cannot confirm its close and throws. The session known to
      // be desynced must not stay alive and connected.
      expect(await outcome).toMatchObject({ message: 'Unable to retire the relay channel' });
      expect(terminated).toHaveBeenCalledOnce();
      expect(cm.isPaired()).toBe(false);
      expect(cm.getStatus()).toBe(ConnectionStatus.DISCONNECTED);
    });

    it('ends cleanly when two failed opens arrive while the disconnect close is in flight', async () => {
      const { cm, socket, kex } = await pairedManager();
      kex.decryptMessage.mockRejectedValue(new Error('AEAD tag failed'));
      let finishClose: (confirmed: boolean) => void = () => undefined;
      faithfulClose(
        socket,
        () =>
          new Promise<boolean>((resolve) => {
            finishClose = resolve;
          })
      );

      const disconnecting = cm.disconnect();
      await vi.waitFor(() => {
        expect(socket.closeChannel).toHaveBeenCalled();
      });
      socket.emit('message', walletCiphertext(cm));
      socket.emit('message', walletCiphertext(cm));
      await vi.waitFor(() => {
        expect(kex.decryptMessage).toHaveBeenCalledTimes(2);
      });
      finishClose(true);

      await expect(disconnecting).resolves.toBeUndefined();
      expect(socket.closeChannel).toHaveBeenCalledOnce();
      expect(cm.getStatus()).toBe(ConnectionStatus.DISCONNECTED);
    });
  });

  it('zeroizes an abandoned pre-handshake key exchange on reset', async () => {
    const cm = new ConnectionManager({
      dappMetadata: { name: 'Reset handshake', url: 'https://reset.invalid' },
    });
    await cm.getConnectionURI();
    const pendingKex = latestMockKex;

    await cm.resetForNewChannel();

    expect(pendingKex.reset).toHaveBeenCalledOnce();
  });

  it('zeroizes an abandoned pre-handshake key exchange on disconnect', async () => {
    const cm = new ConnectionManager({
      dappMetadata: { name: 'Disconnect handshake', url: 'https://disconnect.invalid' },
    });
    await cm.getConnectionURI();
    const pendingKex = latestMockKex;

    await cm.disconnect();

    expect(pendingKex.reset).toHaveBeenCalledOnce();
  });

  it('tombstones the old channel and clears authorization before generating another URI', async () => {
    const { cm, socket: oldSocket } = await pairedManager();
    const oldChannelId = cm.getChannelId();
    const account = ADDRESS_A;
    await cm.authorizeAccounts([account]);
    const accountsChanged = vi.fn();
    cm.on('accounts_changed', accountsChanged);

    const nextUri = await cm.getConnectionURI();

    expect(nextUri).toMatch(/^qrlconnect:/);
    expect(oldSocket.closeChannel).toHaveBeenCalledOnce();
    expect(cm.getChannelId()).not.toBe(oldChannelId);
    expect(cm.getAccounts()).toEqual([]);
    expect(accountsChanged).toHaveBeenCalledWith([]);
  });

  it('joins and tombstones a cold stored channel before replacing it', async () => {
    const values = installBrowserStorage();
    values.set('@qrlwallet/connect:session', storedSession());
    const cm = new ConnectionManager({
      dappMetadata: { name: 'Cold rotation', url: 'https://cold-rotation.invalid' },
    });
    const oldSocket = latestMockSocket;
    const accountsChanged = vi.fn();
    cm.on('accounts_changed', accountsChanged);

    await expect(cm.getConnectionURI()).resolves.toMatch(/^qrlconnect:/);

    expect(oldSocket.joinChannel).toHaveBeenCalledWith('11111111-1111-4111-8111-111111111111');
    expect(oldSocket.closeChannel).toHaveBeenCalledOnce();
    expect(cm.getAccounts()).toEqual([]);
    expect(accountsChanged).toHaveBeenCalledWith([]);
  });

  it('joins and tombstones a cold stored channel on disconnect', async () => {
    const values = installBrowserStorage();
    values.set('@qrlwallet/connect:session', storedSession());
    const cm = new ConnectionManager({
      dappMetadata: { name: 'Cold disconnect', url: 'https://cold-disconnect.invalid' },
    });
    const socket = latestMockSocket;

    await cm.disconnect();

    expect(socket.joinChannel).toHaveBeenCalledWith('11111111-1111-4111-8111-111111111111');
    expect(socket.closeChannel).toHaveBeenCalledOnce();
    expect(values.has('@qrlwallet/connect:session')).toBe(false);
    expect(cm.getAccounts()).toEqual([]);
  });

  it('retires the socket and handshake when an initial channel join fails', async () => {
    const cm = new ConnectionManager({
      dappMetadata: { name: 'Failed join', url: 'https://failed-join.invalid' },
    });
    nextJoinError = new Error('relay unavailable');

    await expect(cm.getConnectionURI()).rejects.toThrow('relay unavailable');

    const socket = latestMockSocket;
    expect(socket.leaveChannel).toHaveBeenCalledOnce();
    expect(socket.disconnect).toHaveBeenCalledOnce();
    expect(latestMockKex.reset).toHaveBeenCalledOnce();
    expect(cm.isPaired()).toBe(false);
    expect(cm.getStatus()).toBe(ConnectionStatus.DISCONNECTED);
  });

  it('retires capability, transport, and Web Lock when URI generation fails', async () => {
    const locks = fakeLockManager();
    installBrowserStorage({ lockManager: locks });
    vi.spyOn(qrUri, 'generateConnectionURI').mockRejectedValueOnce(
      new Error('fingerprint generation failed')
    );
    const cm = new ConnectionManager({
      dappMetadata: { name: 'Failed URI', url: 'https://failed-uri.invalid' },
    });

    await expect(cm.getConnectionURI()).rejects.toThrow('fingerprint generation failed');

    const failedKex = latestMockKex;
    const failedSocket = latestMockSocket;
    const initiatedResult = at(failedKex.initiate.mock.results, 0);
    assert(initiatedResult.type === 'return');
    const initiated = initiatedResult.value;
    expect(Array.from(initiated.capability)).toEqual(new Array(32).fill(0));
    expect(failedKex.reset).toHaveBeenCalledOnce();
    expect(failedSocket.leaveChannel).toHaveBeenCalledOnce();
    expect(failedSocket.disconnect).toHaveBeenCalledOnce();
    expect(cm.getStatus()).toBe(ConnectionStatus.DISCONNECTED);
    expect(cm.isPaired()).toBe(false);

    const second = new ConnectionManager({
      dappMetadata: { name: 'Second tab', url: 'https://second.invalid' },
    });
    await expect(second.getConnectionURI()).resolves.toMatch(/^qrlconnect:/);
    await second.disconnect();
  });

  it('tombstones and retires a pairing after SYNACK authentication fails', async () => {
    const cm = new ConnectionManager({
      dappMetadata: { name: 'Rejected handshake', url: 'https://rejected.invalid' },
    });
    await cm.getConnectionURI();
    const socket = latestMockSocket;
    const kex = latestMockKex;
    kex.onSynAck.mockRejectedValueOnce(new Error('wallet hello AEAD tag failed'));
    const terminated = vi.fn();
    cm.on('session_terminated', terminated);

    socket.emit('message', {
      id: cm.getChannelId(),
      clientType: 'wallet',
      message: {
        type: KeyExchangeMessageType.SYNACK,
        ct: VALID_SYNACK_CT,
        c0: VALID_SYNACK_C0,
        v: 3,
      },
    });

    await vi.waitFor(() => {
      expect(terminated).toHaveBeenCalledOnce();
    });
    expect(socket.closeChannel).toHaveBeenCalledOnce();
    expect(kex.reset).toHaveBeenCalledOnce();
    expect(cm.getStatus()).toBe(ConnectionStatus.DISCONNECTED);
    expect(cm.isPaired()).toBe(false);
  });

  it('publishes the session only after the relay acknowledges the originator ACK', async () => {
    const cm = new ConnectionManager({
      dappMetadata: { name: 'ACK gate', url: 'https://ack-gate.invalid' },
    });
    await cm.getConnectionURI();
    const socket = latestMockSocket;
    const kex = latestMockKex;
    kex.onSynAck.mockResolvedValueOnce({
      type: KeyExchangeMessageType.ACK,
      c1: btoa(String.fromCharCode(...new Uint8Array(29))),
      v: 3,
    });
    let acknowledge!: () => void;
    const pendingAck = new Promise<void>((resolve) => {
      acknowledge = resolve;
    });
    socket.sendMessage.mockImplementationOnce(() => pendingAck);

    socket.emit('message', walletSynAck(cm));

    await vi.waitFor(() => {
      expect(socket.sendMessage).toHaveBeenCalledOnce();
    });
    expect(kex.confirmOriginatorAckDelivered).not.toHaveBeenCalled();
    expect(kex.encryptMessage).not.toHaveBeenCalled();
    expect(cm.getStatus()).toBe(ConnectionStatus.KEY_EXCHANGE);
    expect(cm.isPaired()).toBe(false);

    acknowledge();
    await vi.waitFor(() => {
      expect(kex.confirmOriginatorAckDelivered).toHaveBeenCalledOnce();
      expect(kex.encryptMessage).toHaveBeenCalledOnce();
    });
    expect(cm.getStatus()).toBe(ConnectionStatus.CONNECTED);
    expect(cm.isPaired()).toBe(true);
  });

  it('queues originator identity before a synchronous CONNECTED listener request', async () => {
    const cm = new ConnectionManager({
      dappMetadata: { name: 'Ordering gate', url: 'https://ordering.invalid' },
    });
    await cm.getConnectionURI();
    const socket = latestMockSocket;
    const kex = latestMockKex;
    const requestSends: Promise<void>[] = [];

    cm.on('status_changed', (status) => {
      if (status !== ConnectionStatus.CONNECTED) return;
      requestSends.push(
        cm.sendJsonRpc({
          jsonrpc: '2.0',
          id: 'sync-request-accounts',
          method: 'qrl_requestAccounts',
          params: [],
        })
      );
    });

    kex.exchanged = true;
    kex.emit('keys_exchanged');

    await vi.waitFor(() => {
      expect(kex.encryptMessage).toHaveBeenCalledTimes(2);
    });
    const encryptedPayloads = kex.encryptMessage.mock.calls.map(
      ([plaintext]): unknown => JSON.parse(plaintext)
    );
    expect(encryptedPayloads).toEqual([
      expect.objectContaining({ type: 'originator_info' }),
      expect.objectContaining({ type: 'jsonrpc', method: 'qrl_requestAccounts' }),
    ]);
    await Promise.all(requestSends);
    expect(socket.sendMessage).toHaveBeenCalledTimes(2);
    await cm.disconnect();
  });

  it('retires a provisional session when ACK delivery is ambiguous', async () => {
    const stored = installBrowserStorage();
    const cm = new ConnectionManager({
      dappMetadata: { name: 'Failed ACK', url: 'https://failed-ack.invalid' },
    });
    await cm.getConnectionURI();
    const socket = latestMockSocket;
    const kex = latestMockKex;
    kex.onSynAck.mockResolvedValueOnce({
      type: KeyExchangeMessageType.ACK,
      c1: btoa(String.fromCharCode(...new Uint8Array(29))),
      v: 3,
    });
    socket.sendMessage.mockRejectedValueOnce(new Error('relay ack lost'));
    const terminated = vi.fn();
    cm.on('session_terminated', terminated);

    socket.emit('message', walletSynAck(cm));

    await vi.waitFor(() => {
      expect(terminated).toHaveBeenCalledOnce();
    });
    expect(kex.confirmOriginatorAckDelivered).not.toHaveBeenCalled();
    expect(kex.encryptMessage).not.toHaveBeenCalled();
    expect(kex.reset).toHaveBeenCalledOnce();
    expect(socket.closeChannel).toHaveBeenCalledOnce();
    expect(cm.isPaired()).toBe(false);
    expect(cm.getStatus()).toBe(ConnectionStatus.DISCONNECTED);
    expect(stored.size).toBe(0);
  });

  it('queues an early wallet ciphertext until ACK delivery completes', async () => {
    const cm = new ConnectionManager({
      dappMetadata: { name: 'ACK race', url: 'https://ack-race.invalid' },
    });
    await cm.getConnectionURI();
    const socket = latestMockSocket;
    const kex = latestMockKex;
    kex.onSynAck.mockResolvedValueOnce({
      type: KeyExchangeMessageType.ACK,
      c1: btoa(String.fromCharCode(...new Uint8Array(29))),
      v: 3,
    });
    kex.decryptMessage.mockResolvedValue(
      JSON.stringify({ type: 'wallet_info', accounts: [], chainId: '0x1' })
    );
    let acknowledge!: () => void;
    const pendingAck = new Promise<void>((resolve) => {
      acknowledge = resolve;
    });
    socket.sendMessage.mockImplementationOnce(() => pendingAck);

    socket.emit('message', walletSynAck(cm));
    socket.emit('message', walletCiphertext(cm));

    await vi.waitFor(() => {
      expect(socket.sendMessage).toHaveBeenCalledOnce();
    });
    expect(kex.decryptMessage).not.toHaveBeenCalled();

    acknowledge();
    await vi.waitFor(() => {
      expect(kex.decryptMessage).toHaveBeenCalledOnce();
    });
    expect(kex.confirmOriginatorAckDelivered).toHaveBeenCalledOnce();
    expect(cm.getStatus()).toBe(ConnectionStatus.CONNECTED);
  });

  it('drops cross-channel and self-role envelopes before they reach session state', async () => {
    const { cm, socket, kex } = await pairedManager();
    kex.decryptMessage.mockRejectedValue(new Error('must not be reached'));
    const channelId = cm.getChannelId();

    socket.emit('message', {
      id: '22222222-2222-4222-8222-222222222222',
      clientType: 'wallet',
      message: 'cross-channel-ciphertext',
    });
    socket.emit('message', {
      id: channelId,
      clientType: 'dapp',
      message: 'self-role-ciphertext',
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(kex.decryptMessage).not.toHaveBeenCalled();
    expect(socket.closeChannel).not.toHaveBeenCalled();
    expect(cm.isPaired()).toBe(true);
  });

  it('drops oversized or non-canonical SYNACK fields before key exchange decoding', async () => {
    const cm = new ConnectionManager({
      dappMetadata: { name: 'Bounded handshake', url: 'https://bounded.invalid' },
    });
    await cm.getConnectionURI();
    const socket = latestMockSocket;
    const kex = latestMockKex;

    socket.emit('message', {
      id: cm.getChannelId(),
      clientType: 'wallet',
      message: {
        type: KeyExchangeMessageType.SYNACK,
        ct: `${VALID_SYNACK_CT}AAAA`,
        c0: VALID_SYNACK_C0,
        v: 3,
      },
    });
    socket.emit('message', {
      id: cm.getChannelId(),
      clientType: 'wallet',
      message: {
        type: KeyExchangeMessageType.SYNACK,
        ct: VALID_SYNACK_CT,
        c0: `${VALID_SYNACK_C0.slice(0, -2)}AB`,
        v: 3,
      },
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(kex.onSynAck).not.toHaveBeenCalled();
    expect(socket.closeChannel).not.toHaveBeenCalled();
    expect(cm.getStatus()).toBe(ConnectionStatus.WAITING);
    await cm.disconnect();
  });

  it('resets the failure counter on a successful decrypt', async () => {
    const { cm, socket, kex } = await pairedManager();
    kex.decryptMessage
      .mockRejectedValueOnce(new Error('AEAD tag failed'))
      .mockResolvedValueOnce(
        JSON.stringify({
          type: 'wallet_info',
          accounts: [ADDRESS_1],
          chainId: '0x1',
        })
      )
      .mockRejectedValueOnce(new Error('AEAD tag failed'));
    const terminated = vi.fn();
    cm.on('session_terminated', terminated);

    socket.emit('message', walletCiphertext(cm));
    socket.emit('message', walletCiphertext(cm));
    socket.emit('message', walletCiphertext(cm));

    await vi.waitFor(() => {
      expect(kex.decryptMessage).toHaveBeenCalledTimes(3);
    });
    expect(socket.closeChannel).not.toHaveBeenCalled();
    expect(terminated).not.toHaveBeenCalled();
    expect(cm.isPaired()).toBe(true);
  });

  it('counts transport flaps until a channel rejoin actually succeeds', async () => {
    const { cm, socket } = await pairedManager();
    const lost = vi.fn();
    cm.on('connection_lost', lost);

    for (let attempt = 0; attempt < 5; attempt++) {
      socket.emit('disconnected', 'transport close');
      // A transport connection alone is not a successful channel rejoin.
      socket.emit('connected');
    }

    expect(lost).toHaveBeenCalledOnce();
    expect(cm.getStatus()).toBe(ConnectionStatus.RECONNECTING);
  });

  it('drains an auto-rejoin backlog once and persists counters before CONNECTED', async () => {
    const order: string[] = [];
    const values = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => {
        order.push('persist');
        values.set(key, value);
      },
      removeItem: (key: string) => values.delete(key),
    });
    vi.stubGlobal('navigator', { locks: fakeLockManager() });
    const { cm, socket, kex } = await pairedManager();
    kex.exportPersisted.mockResolvedValue({ ...PERSISTED_KEX });
    kex.decryptMessage.mockImplementation((ciphertext: string) => {
      order.push(`decrypt:${ciphertext}`);
      return Promise.resolve(
        JSON.stringify({
          type: 'jsonrpc',
          jsonrpc: '2.0',
          id: ciphertext,
          result: ciphertext,
        })
      );
    });
    cm.on('status_changed', (status) => order.push(`status:${status}`));
    socket.emit('participants_changed', { event: 'join', clientType: 'wallet' });
    socket.emit('disconnected', 'transport close');
    order.length = 0;

    socket.emit('reconnected', {
      bufferedMessages: [
        { id: cm.getChannelId(), clientType: 'wallet', message: 'ciphertext-1' },
        { id: cm.getChannelId(), clientType: 'wallet', message: 'ciphertext-2' },
      ],
      channelPublicKey: null,
      participants: ['wallet'],
      terminated: false,
    });

    await vi.waitFor(() => {
      expect(cm.getStatus()).toBe(ConnectionStatus.CONNECTED);
    });
    expect(kex.decryptMessage.mock.calls.map(([ciphertext]) => ciphertext)).toEqual([
      'ciphertext-1',
      'ciphertext-2',
    ]);
    expect(order.filter((entry) => entry === 'persist')).toHaveLength(2);
    const connectedIndex = order.indexOf(`status:${ConnectionStatus.CONNECTED}`);
    expect(connectedIndex).toBeGreaterThan(order.lastIndexOf('persist'));
    await Promise.resolve();
    expect(kex.decryptMessage).toHaveBeenCalledTimes(2);
  });

  it('does not count a throwing consumer listener toward the teardown', async () => {
    const { cm, socket, kex } = await pairedManager();
    kex.decryptMessage
      .mockResolvedValueOnce(
        JSON.stringify({ jsonrpc: '2.0', type: 'jsonrpc', id: 'r-1', result: '0x1' })
      )
      .mockRejectedValueOnce(new Error('AEAD tag failed'));
    // A bug in the dApp's own event handler must not read as stream death.
    cm.on('jsonrpc_response', () => {
      throw new Error('consumer bug');
    });
    const terminated = vi.fn();
    cm.on('session_terminated', terminated);

    socket.emit('message', walletCiphertext(cm));
    socket.emit('message', walletCiphertext(cm));

    await vi.waitFor(() => {
      expect(kex.decryptMessage).toHaveBeenCalledTimes(2);
    });
    expect(socket.closeChannel).not.toHaveBeenCalled();
    expect(terminated).not.toHaveBeenCalled();
  });

  it('drops malformed JSON-RPC responses at the decrypted boundary', async () => {
    const { cm, socket, kex } = await pairedManager();
    kex.decryptMessage
      .mockResolvedValueOnce(JSON.stringify({ type: 'jsonrpc', id: 'a', result: 1 }))
      .mockResolvedValueOnce(
        JSON.stringify({ type: 'jsonrpc', jsonrpc: '2.0', id: 'b', result: 1, error: {} })
      )
      .mockResolvedValueOnce(JSON.stringify({ type: 'jsonrpc', jsonrpc: '2.0', id: 'c' }))
      .mockResolvedValueOnce(
        JSON.stringify({
          type: 'jsonrpc',
          jsonrpc: '2.0',
          id: 'd',
          error: { code: 1.5, message: 'fractional code' },
        })
      )
      .mockResolvedValueOnce(
        JSON.stringify({
          type: 'jsonrpc',
          jsonrpc: '2.0',
          id: 'e',
          error: { code: -32000, message: 'x'.repeat(1025) },
        })
      )
      .mockResolvedValueOnce(
        JSON.stringify({ type: 'jsonrpc', jsonrpc: '2.0', id: 'ok', result: 'accepted' })
      );
    const responses = vi.fn();
    cm.on('jsonrpc_response', responses);

    for (let i = 0; i < 6; i++) socket.emit('message', walletCiphertext(cm));

    await vi.waitFor(() => {
      expect(kex.decryptMessage).toHaveBeenCalledTimes(6);
    });
    expect(responses).toHaveBeenCalledOnce();
    expect(responses).toHaveBeenCalledWith({ jsonrpc: '2.0', id: 'ok', result: 'accepted' });
  });

  it('fails closed before sending when the advanced counter cannot be persisted', async () => {
    installBrowserStorage({ failWrites: true });
    const { cm, socket, kex } = await pairedManager();
    kex.exportPersisted.mockResolvedValue(PERSISTED_KEX);

    await expect(
      cm.sendJsonRpc({ jsonrpc: '2.0', id: 'persist-fail', method: 'qrl_blockNumber' })
    ).rejects.toThrow('Failed to persist AEAD counters');

    expect(socket.sendMessage).not.toHaveBeenCalled();
    expect(socket.closeChannel).toHaveBeenCalledOnce();
    expect(cm.isPaired()).toBe(false);
  });

  it('retires the session when sealing fails after counter reservation', async () => {
    const { cm, socket, kex } = await pairedManager();
    kex.encryptMessage.mockRejectedValueOnce(new Error('WebCrypto seal failed'));

    await expect(
      cm.sendJsonRpc({ jsonrpc: '2.0', id: 'seal-fail', method: 'qrl_blockNumber' })
    ).rejects.toThrow('WebCrypto seal failed');

    expect(socket.sendMessage).not.toHaveBeenCalled();
    expect(socket.closeChannel).toHaveBeenCalledOnce();
    expect(cm.isPaired()).toBe(false);
  });

  it('rejects unbounded ids and method names at the final outbound boundary', async () => {
    const { cm, socket, kex } = await pairedManager();

    expect(() =>
      cm.sendJsonRpc({ jsonrpc: '2.0', id: 'x'.repeat(129), method: 'qrl_blockNumber' })
    ).toThrow('Invalid JSON-RPC request id');
    expect(() =>
      cm.sendJsonRpc({
        jsonrpc: '2.0',
        id: Number.MAX_SAFE_INTEGER + 1,
        method: 'qrl_blockNumber',
      })
    ).toThrow('Invalid JSON-RPC request id');
    expect(() => cm.sendJsonRpc({ jsonrpc: '2.0', id: 'valid', method: 'qrl method' })).toThrow(
      'Unsupported JSON-RPC method'
    );
    expect(() =>
      cm.sendJsonRpc({ jsonrpc: '2.0', id: 'valid', method: 'qrl_getTransactionByHash' })
    ).toThrow('Unsupported JSON-RPC method');

    expect(kex.encryptMessage).not.toHaveBeenCalled();
    expect(socket.sendMessage).not.toHaveBeenCalled();
  });

  it('tombstones the session when a relay send outcome is unknown', async () => {
    const { cm, socket } = await pairedManager();
    socket.sendMessage.mockRejectedValueOnce(new Error('relay acknowledgement timed out'));

    await expect(
      cm.sendJsonRpc({ jsonrpc: '2.0', id: 'ack-timeout', method: 'qrl_blockNumber' })
    ).rejects.toThrow('relay acknowledgement timed out');

    expect(socket.closeChannel).toHaveBeenCalledOnce();
    expect(cm.isPaired()).toBe(false);
    expect(cm.getStatus()).toBe(ConnectionStatus.DISCONNECTED);
  });

  it('does not let stalled work cross into a replacement session', async () => {
    const { cm, socket: oldSocket } = await pairedManager();
    let acknowledgeOld!: () => void;
    oldSocket.sendMessage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          acknowledgeOld = () => {
            resolve({ success: true, buffered: false });
          };
        })
    );

    const oldSend = cm.sendJsonRpc({
      jsonrpc: '2.0',
      id: 'old-request',
      method: 'qrl_blockNumber',
    });
    await vi.waitFor(() => {
      expect(oldSocket.sendMessage).toHaveBeenCalledOnce();
    });

    vi.useFakeTimers();
    try {
      const reset = cm.resetForNewChannel();
      await vi.advanceTimersByTimeAsync(TERMINATE_TEST_TIMEOUT_MS);
      await reset;
    } finally {
      vi.useRealTimers();
    }

    await cm.getConnectionURI();
    const replacementSocket = latestMockSocket;
    const replacementKex = latestMockKex;
    replacementKex.exchanged = true;

    await expect(
      cm.sendJsonRpc({
        jsonrpc: '2.0',
        id: 'replacement-request',
        method: 'qrl_blockNumber',
      })
    ).resolves.toBeUndefined();
    expect(replacementSocket.sendMessage).toHaveBeenCalledOnce();

    acknowledgeOld();
    await expect(oldSend).resolves.toBeUndefined();
    await Promise.resolve();
    await Promise.resolve();

    // The old queue also contained resetForNewChannel's TERMINATE. It must
    // fail its generation check instead of encrypting against the replacement.
    expect(replacementSocket.sendMessage).toHaveBeenCalledOnce();
  });

  it('drops queued messages and late events from a retired transport', async () => {
    const { cm, socket: oldSocket, kex: oldKex } = await pairedManager();
    let finishOldDecrypt!: () => void;
    oldKex.decryptMessage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishOldDecrypt = () => {
            resolve(
              JSON.stringify({
                type: 'wallet_info',
                accounts: [ADDRESS_A],
              })
            );
          };
        })
    );

    oldSocket.emit('message', walletCiphertext(cm));
    oldSocket.emit('message', walletCiphertext(cm));
    await vi.waitFor(() => {
      expect(oldKex.decryptMessage).toHaveBeenCalledOnce();
    });

    await cm.resetForNewChannel();
    await cm.getConnectionURI();
    const replacementSocket = latestMockSocket;
    const replacementKex = latestMockKex;
    replacementKex.exchanged = true;
    replacementKex.decryptMessage.mockResolvedValue(
      JSON.stringify({
        type: 'wallet_info',
        accounts: [ADDRESS_B],
        chainId: '0x539',
      })
    );

    // An event already dispatched by the retired SocketClient must not be
    // allowed to tombstone the replacement pairing.
    oldSocket.emit('participants_changed', { event: 'close', clientType: 'wallet' });
    replacementSocket.emit('message', walletCiphertext(cm));
    await vi.waitFor(() => {
      expect(replacementKex.decryptMessage).toHaveBeenCalledOnce();
    });
    finishOldDecrypt();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(replacementKex.decryptMessage).toHaveBeenCalledOnce();
    expect(cm.isPaired()).toBe(true);
  });

  it('does not authorize or disclose accounts from fresh WALLET_INFO metadata', async () => {
    const { cm, socket, kex } = await pairedManager();
    kex.decryptMessage.mockResolvedValue(
      JSON.stringify({
        type: 'wallet_info',
        accounts: [ADDRESS_A],
        chainId: '0x539',
      })
    );
    const walletInfo = vi.fn();
    const accountsChanged = vi.fn();
    cm.on('wallet_info', walletInfo);
    cm.on('accounts_changed', accountsChanged);

    socket.emit('message', walletCiphertext(cm));
    await vi.waitFor(() => {
      expect(walletInfo).toHaveBeenCalledWith({ accounts: [], chainId: '0x539' });
    });
    expect(accountsChanged).not.toHaveBeenCalled();
    expect(cm.getAccounts()).toEqual([]);
  });

  it('persists approved accounts without exposing mutable internal references', async () => {
    const { cm } = await pairedManager();
    cm.on('accounts_changed', (accounts) => {
      accounts.length = 0;
    });

    await expect(cm.authorizeAccounts([ADDRESS_A])).resolves.toEqual([ADDRESS_A]);

    const returned = cm.getAccounts();
    returned[0] = ADDRESS_C;
    expect(cm.getAccounts()).toEqual([ADDRESS_A]);
  });

  it('rejects multi-account approval results at the session boundary', async () => {
    const { cm } = await pairedManager();

    await expect(cm.authorizeAccounts([ADDRESS_A, ADDRESS_B])).rejects.toThrow(
      'invalid account list'
    );
    expect(cm.getAccounts()).toEqual([]);
  });

  it('stores only accounts committed through the approval result boundary', async () => {
    const values = installBrowserStorage();
    const cm = new ConnectionManager({
      dappMetadata: { name: 'Account persistence', url: 'https://accounts.invalid' },
    });
    await cm.getConnectionURI();
    const kex = latestMockKex;
    kex.exchanged = true;
    kex.exportPersisted.mockResolvedValue(PERSISTED_KEX);

    const account = ADDRESS_A;
    await cm.authorizeAccounts([account]);

    const stored: unknown = JSON.parse(values.get('@qrlwallet/connect:session') ?? '{}');
    assert(isRecord(stored));
    expect(stored.connectedAccounts).toEqual([account]);
    await cm.disconnect();
  });

  it('drops authenticated wallet info containing a malformed current-format address', async () => {
    const { cm, socket, kex } = await pairedManager();
    kex.decryptMessage.mockResolvedValue(
      JSON.stringify({ type: 'wallet_info', accounts: ['Q1234'], chainId: '0x539' })
    );
    const walletInfo = vi.fn();
    cm.on('wallet_info', walletInfo);

    socket.emit('message', walletCiphertext(cm));
    await vi.waitFor(() => {
      expect(kex.decryptMessage).toHaveBeenCalledOnce();
    });

    expect(walletInfo).not.toHaveBeenCalled();
    expect(cm.getAccounts()).toEqual([]);
  });

  it('drops wallet info from a legacy Q plus 40 peer', async () => {
    const { cm, socket, kex } = await pairedManager();
    kex.decryptMessage.mockResolvedValue(
      JSON.stringify({
        type: 'wallet_info',
        accounts: [`Q${'a'.repeat(40)}`],
        chainId: '0x539',
      })
    );
    const walletInfo = vi.fn();
    cm.on('wallet_info', walletInfo);

    socket.emit('message', walletCiphertext(cm));
    await vi.waitFor(() => {
      expect(kex.decryptMessage).toHaveBeenCalledOnce();
    });

    expect(walletInfo).not.toHaveBeenCalled();
    expect(cm.getAccounts()).toEqual([]);
  });

  it('drops authenticated wallet info containing a non-canonical chain id', async () => {
    const { cm, socket, kex } = await pairedManager();
    kex.decryptMessage.mockResolvedValue(
      JSON.stringify({ type: 'wallet_info', accounts: [], chainId: '0x0539' })
    );
    const walletInfo = vi.fn();
    cm.on('wallet_info', walletInfo);

    socket.emit('message', walletCiphertext(cm));
    await vi.waitFor(() => {
      expect(kex.decryptMessage).toHaveBeenCalledOnce();
    });

    expect(walletInfo).not.toHaveBeenCalled();
    expect(cm.getChainId()).toBe('0x0');
  });

  it('does not revive a restore that was cancelled during key hydration', async () => {
    const values = installBrowserStorage();
    values.set('@qrlwallet/connect:session', storedSession());
    const hydrate = vi.mocked(
      (await import('../src/KeyExchange.js')).KeyExchange
    ).sessionFromPersisted;
    let finishHydration!: () => void;
    hydrate.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishHydration = () => {
            resolve(malformed(undefined));
          };
        })
    );
    const cm = new ConnectionManager({
      dappMetadata: { name: 'Cancelled restore', url: 'https://restore.invalid' },
    });

    const reconnect = cm.reconnect();
    await vi.waitFor(() => {
      expect(hydrate).toHaveBeenCalledOnce();
    });
    await cm.disconnect();
    finishHydration();

    await expect(reconnect).resolves.toBe(false);
    expect(latestMockSocket.joinChannel).toHaveBeenCalledWith(
      '11111111-1111-4111-8111-111111111111'
    );
    expect(latestMockSocket.closeChannel).toHaveBeenCalledOnce();
    expect(cm.isPaired()).toBe(false);
  });

  it('does not acquire or reconnect after disconnect cancels a pending Web Lock request', async () => {
    const locks = deferredLockManager();
    const values = installBrowserStorage({ lockManager: locks.manager });
    values.set('@qrlwallet/connect:session', storedSession());
    const hydrate = vi.mocked(
      (await import('../src/KeyExchange.js')).KeyExchange
    ).sessionFromPersisted;
    const cm = new ConnectionManager({
      dappMetadata: { name: 'Pending ownership', url: 'https://ownership.invalid' },
    });

    const reconnect = cm.reconnect();
    const disconnect = cm.disconnect();
    // Let disconnect() retire the cold relay channel and advance into
    // release() before the browser dispatches the deferred Web Locks callback.
    await Promise.resolve();
    const dispatch = locks.dispatch();

    await expect(disconnect).resolves.toBeUndefined();
    await dispatch;
    await expect(reconnect).resolves.toBe(false);
    expect(hydrate).not.toHaveBeenCalled();
    expect(latestMockSocket.joinChannel).toHaveBeenCalledWith(
      '11111111-1111-4111-8111-111111111111'
    );
    expect(latestMockSocket.closeChannel).toHaveBeenCalledOnce();
    expect(cm.isPaired()).toBe(false);
  });

  it('does not let a stale restore release ownership from a concurrent fresh pairing', async () => {
    const locks = deferredLockManager();
    const values = installBrowserStorage({ lockManager: locks.manager });
    values.set('@qrlwallet/connect:session', storedSession());
    const hydrate = vi.mocked(
      (await import('../src/KeyExchange.js')).KeyExchange
    ).sessionFromPersisted;
    const cm = new ConnectionManager({
      dappMetadata: { name: 'Fresh pairing', url: 'https://fresh.invalid' },
    });

    const staleReconnect = cm.reconnect();
    // The reset waits for the lock answer before it retires anything.
    const reset = cm.resetForNewChannel();
    const dispatch = locks.dispatch();
    await reset;
    const freshUri = cm.getConnectionURI();

    await expect(staleReconnect).resolves.toBe(false);
    await expect(freshUri).resolves.toMatch(/^qrlconnect:/);
    expect(hydrate).not.toHaveBeenCalled();

    const freshKex = latestMockKex;
    const freshSocket = latestMockSocket;
    freshKex.exchanged = true;
    freshKex.exportPersisted.mockResolvedValue(PERSISTED_KEX);
    await expect(
      cm.sendJsonRpc({ jsonrpc: '2.0', id: 'fresh', method: 'qrl_blockNumber' })
    ).resolves.toBeUndefined();
    expect(freshSocket.closeChannel).not.toHaveBeenCalled();

    await cm.disconnect();
    await dispatch;
  });

  it('does not dispatch decrypted plaintext when the receive counter cannot be persisted', async () => {
    installBrowserStorage({ failWrites: true });
    const { cm, socket, kex } = await pairedManager();
    kex.exportPersisted.mockResolvedValue(PERSISTED_KEX);
    kex.decryptMessage.mockResolvedValue(
      JSON.stringify({
        type: 'wallet_info',
        accounts: [ADDRESS_1],
        chainId: '0x539',
      })
    );
    const walletInfo = vi.fn();
    cm.on('wallet_info', walletInfo);

    socket.emit('message', walletCiphertext(cm));

    await vi.waitFor(() => {
      expect(socket.closeChannel).toHaveBeenCalledOnce();
    });
    expect(walletInfo).not.toHaveBeenCalled();
    expect(cm.isPaired()).toBe(false);
  });

  it('allows only one tab to own and restore a persisted counter stream', async () => {
    const values = installBrowserStorage();
    values.set('@qrlwallet/connect:session', storedSession());

    const first = new ConnectionManager({
      dappMetadata: { name: 'First', url: 'https://first.invalid' },
    });
    const second = new ConnectionManager({
      dappMetadata: { name: 'Second', url: 'https://second.invalid' },
    });

    await expect(first.reconnect()).resolves.toBe(true);
    await expect(second.reconnect()).resolves.toBe(false);

    await first.disconnect();
    await second.disconnect();
  });

  it('refreshes counters from storage only after acquiring tab ownership', async () => {
    const values = installBrowserStorage();
    values.set('@qrlwallet/connect:session', storedSession(4));
    const cm = new ConnectionManager({
      dappMetadata: { name: 'Refresh', url: 'https://refresh.invalid' },
    });

    values.set('@qrlwallet/connect:session', storedSession(19));
    await expect(cm.reconnect()).resolves.toBe(true);

    const hydrate = vi.mocked(
      (await import('../src/KeyExchange.js')).KeyExchange
    ).sessionFromPersisted;
    expect(hydrate).toHaveBeenCalledWith(expect.objectContaining({ sendSeq: 19 }));
    await cm.disconnect();
  });

  it('keeps an established restore and its ownership across redundant reconnect calls', async () => {
    const locks = fakeLockManager();
    const storageOptions = {
      failReads: false,
      failWrites: false,
      failRemoves: false,
      lockManager: locks,
    };
    const values = installBrowserStorage(storageOptions);
    values.set('@qrlwallet/connect:session', storedSession());
    const hydrate = vi.mocked(
      (await import('../src/KeyExchange.js')).KeyExchange
    ).sessionFromPersisted;
    const first = new ConnectionManager({
      dappMetadata: { name: 'Idempotent restore', url: 'https://idempotent.invalid' },
    });

    await expect(first.reconnect()).resolves.toBe(true);
    const firstKex = latestMockKex;
    firstKex.exchanged = true;
    firstKex.exportPersisted.mockResolvedValue(PERSISTED_KEX);
    storageOptions.failReads = true;

    await expect(first.reconnect()).resolves.toBe(true);
    expect(hydrate).toHaveBeenCalledOnce();

    storageOptions.failReads = false;
    const second = new ConnectionManager({
      dappMetadata: { name: 'Blocked duplicate', url: 'https://duplicate.invalid' },
    });
    await expect(second.reconnect()).resolves.toBe(false);

    await first.disconnect();
    await second.disconnect();
  });

  it('retains ownership when hydration and stored-session invalidation both fail', async () => {
    const locks = fakeLockManager();
    const storageOptions = {
      failReads: false,
      failWrites: false,
      failRemoves: false,
      lockManager: locks,
    };
    const values = installBrowserStorage(storageOptions);
    values.set('@qrlwallet/connect:session', storedSession());
    const hydrate = vi.mocked(
      (await import('../src/KeyExchange.js')).KeyExchange
    ).sessionFromPersisted;
    hydrate.mockRejectedValueOnce(new Error('key import failed'));
    const first = new ConnectionManager({
      dappMetadata: { name: 'Hydration failure', url: 'https://hydrate.invalid' },
    });
    const error = vi.fn();
    first.on('error', error);
    storageOptions.failWrites = true;
    storageOptions.failRemoves = true;

    await expect(first.reconnect()).resolves.toBe(false);
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'Unable to invalidate stored session; retaining browser-tab ownership',
      })
    );

    const second = new ConnectionManager({
      dappMetadata: { name: 'Blocked hydration restore', url: 'https://blocked-hydrate.invalid' },
    });
    await expect(second.reconnect()).resolves.toBe(false);

    storageOptions.failWrites = false;
    storageOptions.failRemoves = false;
    await first.disconnect();
    await second.disconnect();
  });

  it('retains ownership when refresh read and invalidation both fail', async () => {
    const locks = fakeLockManager();
    const storageOptions = {
      failReads: false,
      failWrites: false,
      failRemoves: false,
      lockManager: locks,
    };
    const values = installBrowserStorage(storageOptions);
    values.set('@qrlwallet/connect:session', storedSession());
    const first = new ConnectionManager({
      dappMetadata: { name: 'Refresh failure', url: 'https://refresh-failure.invalid' },
    });
    const error = vi.fn();
    first.on('error', error);
    storageOptions.failReads = true;
    storageOptions.failWrites = true;
    storageOptions.failRemoves = true;

    await expect(first.reconnect()).resolves.toBe(false);
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'Unable to invalidate stored session; retaining browser-tab ownership',
      })
    );

    storageOptions.failReads = false;
    const second = new ConnectionManager({
      dappMetadata: { name: 'Blocked refresh restore', url: 'https://blocked-refresh.invalid' },
    });
    await expect(second.reconnect()).resolves.toBe(false);

    storageOptions.failWrites = false;
    storageOptions.failRemoves = false;
    await first.disconnect();
    await second.disconnect();
  });

  it('drops pre-PQP3 version 4 sessions instead of restoring their keys', async () => {
    const values = installBrowserStorage();
    const legacy: unknown = JSON.parse(storedSession());
    assert(isRecord(legacy));
    legacy.version = 4;
    values.set('@qrlwallet/connect:session', JSON.stringify(legacy));

    const cm = new ConnectionManager({
      dappMetadata: { name: 'Migration', url: 'https://migration.invalid' },
    });

    expect(cm.hasStoredSession()).toBe(false);
    expect(values.has('@qrlwallet/connect:session')).toBe(false);
    await cm.disconnect();
  });

  it('drops a version 5 record whose inner key exchange predates protocol v3', async () => {
    const values = installBrowserStorage();
    const legacy: unknown = JSON.parse(storedSession());
    assert(isRecord(legacy) && isRecord(legacy.keyExchange));
    legacy.keyExchange.protocolVersion = 2;
    values.set('@qrlwallet/connect:session', JSON.stringify(legacy));

    const cm = new ConnectionManager({
      dappMetadata: { name: 'Inner migration', url: 'https://inner-migration.invalid' },
    });

    expect(cm.hasStoredSession()).toBe(false);
    expect(values.has('@qrlwallet/connect:session')).toBe(false);
    await cm.disconnect();
  });

  it('drops persisted sessions whose base64 fields do not have exact decoded widths', async () => {
    const fields = ['cid', 'kAeadRaw', 'htx', 'sendDir', 'recvDir'] as const;
    for (const field of fields) {
      const values = installBrowserStorage();
      const malformed: unknown = JSON.parse(storedSession());
      assert(isRecord(malformed) && isRecord(malformed.keyExchange));
      malformed.keyExchange[field] = 'AA==';
      values.set('@qrlwallet/connect:session', JSON.stringify(malformed));

      const cm = new ConnectionManager({
        dappMetadata: { name: `Malformed ${field}`, url: 'https://base64.invalid' },
      });
      expect(cm.hasStoredSession()).toBe(false);
      expect(values.has('@qrlwallet/connect:session')).toBe(false);
      await cm.disconnect();
    }
  });

  it('drops poisoned stored metadata, chain ids, and timestamps', async () => {
    const poisoners: ((session: Record<string, unknown>) => void)[] = [
      (session) => {
        const metadata = session.dappMetadata;
        assert(isRecord(metadata));
        metadata.name = 'x'.repeat(129);
      },
      (session) => {
        const metadata = session.dappMetadata;
        assert(isRecord(metadata));
        metadata.url = 'javascript:alert(1)';
      },
      (session) => {
        session.chainId = '0x0539';
      },
      (session) => {
        session.createdAt = Date.now() + 10 * 60 * 1000;
        session.lastActivity = session.createdAt;
      },
      (session) => {
        session.lastActivity = 1;
      },
      (session) => {
        session.connectedAccounts = [ADDRESS_A, ADDRESS_B];
      },
    ];

    for (const poison of poisoners) {
      const values = installBrowserStorage();
      const session: unknown = JSON.parse(storedSession());
      assert(isRecord(session));
      poison(session);
      values.set('@qrlwallet/connect:session', JSON.stringify(session));

      const cm = new ConnectionManager({
        dappMetadata: { name: 'Poisoned storage', url: 'https://poisoned.invalid' },
      });
      expect(cm.hasStoredSession()).toBe(false);
      expect(values.has('@qrlwallet/connect:session')).toBe(false);
      await cm.disconnect();
    }
  });

  it('drops a persisted session whose numeric counter cannot advance safely', async () => {
    const values = installBrowserStorage();
    values.set('@qrlwallet/connect:session', storedSession(Number.MAX_SAFE_INTEGER));

    const cm = new ConnectionManager({
      dappMetadata: { name: 'Counter validation', url: 'https://counter.invalid' },
    });

    expect(cm.hasStoredSession()).toBe(false);
    expect(values.has('@qrlwallet/connect:session')).toBe(false);
    await cm.disconnect();
  });

  it.each([
    ['malformed', 'Q1234'],
    ['legacy Q plus 40', `Q${'a'.repeat(40)}`],
  ])('drops a persisted session containing a %s account', async (_label, account) => {
    const values = installBrowserStorage();
    const malformed: unknown = JSON.parse(storedSession());
    assert(isRecord(malformed));
    malformed.connectedAccounts = [account];
    values.set('@qrlwallet/connect:session', JSON.stringify(malformed));

    const cm = new ConnectionManager({
      dappMetadata: { name: 'Address validation', url: 'https://address.invalid' },
    });

    expect(cm.hasStoredSession()).toBe(false);
    expect(values.has('@qrlwallet/connect:session')).toBe(false);
    await cm.disconnect();
  });

  it('invalidates a stored session by overwrite when removal is unavailable', async () => {
    const storageOptions = { failRemoves: false, failWrites: false };
    const values = installBrowserStorage(storageOptions);
    const cm = new ConnectionManager({
      dappMetadata: { name: 'Overwrite fallback', url: 'https://overwrite.invalid' },
    });
    await cm.getConnectionURI();
    const socket = latestMockSocket;
    socket.closeChannel.mockResolvedValue(true);
    values.set('@qrlwallet/connect:session', storedSession());
    storageOptions.failRemoves = true;

    await expect(cm.disconnect()).resolves.toBeUndefined();
    expect(values.get('@qrlwallet/connect:session')).toBe('{"version":0}');
  });

  it('retains tab ownership when neither storage nor relay can retire the session', async () => {
    const locks = fakeLockManager();
    const storageOptions = {
      failRemoves: false,
      failWrites: false,
      lockManager: locks,
    };
    const values = installBrowserStorage(storageOptions);
    const first = new ConnectionManager({
      dappMetadata: { name: 'Retirement failure', url: 'https://retirement.invalid' },
    });
    await first.getConnectionURI();
    const firstSocket = latestMockSocket;
    firstSocket.closeChannel.mockResolvedValue(false);
    values.set('@qrlwallet/connect:session', storedSession());
    storageOptions.failRemoves = true;
    storageOptions.failWrites = true;

    await expect(first.disconnect()).rejects.toThrow('Unable to retire the relay channel');

    const second = new ConnectionManager({
      dappMetadata: { name: 'Second tab', url: 'https://second-tab.invalid' },
    });
    await expect(second.reconnect()).resolves.toBe(false);

    // Restore storage only for deterministic cleanup of the retained lock.
    storageOptions.failRemoves = false;
    storageOptions.failWrites = false;
    firstSocket.closeChannel.mockResolvedValue(true);
    await first.disconnect();
    await second.disconnect();
  });

  it('retains tab ownership when fresh URI rotation cannot invalidate storage', async () => {
    const locks = fakeLockManager();
    const storageOptions = {
      failRemoves: false,
      failWrites: false,
      lockManager: locks,
    };
    const values = installBrowserStorage(storageOptions);
    const first = new ConnectionManager({
      dappMetadata: { name: 'Failed rotation', url: 'https://rotation.invalid' },
    });
    await first.getConnectionURI();
    values.set('@qrlwallet/connect:session', storedSession());
    storageOptions.failRemoves = true;
    storageOptions.failWrites = true;

    await expect(first.getConnectionURI()).rejects.toThrow(
      'Unable to invalidate stored session; retaining browser-tab ownership'
    );

    const second = new ConnectionManager({
      dappMetadata: { name: 'Blocked second tab', url: 'https://blocked.invalid' },
    });
    await expect(second.reconnect()).resolves.toBe(false);

    storageOptions.failRemoves = false;
    storageOptions.failWrites = false;
    await first.disconnect();
    await second.disconnect();
  });

  it('rejects disconnect and retains ownership despite a confirmed relay close', async () => {
    const locks = fakeLockManager();
    const storageOptions = {
      failRemoves: false,
      failWrites: false,
      lockManager: locks,
    };
    const values = installBrowserStorage(storageOptions);
    const first = new ConnectionManager({
      dappMetadata: { name: 'Confirmed disconnect', url: 'https://disconnect-close.invalid' },
    });
    await first.getConnectionURI();
    const socket = latestMockSocket;
    socket.closeChannel.mockResolvedValue(true);
    values.set('@qrlwallet/connect:session', storedSession());
    storageOptions.failRemoves = true;
    storageOptions.failWrites = true;

    await expect(first.disconnect()).rejects.toThrow(
      'Unable to invalidate stored session; retaining browser-tab ownership'
    );
    expect(socket.closeChannel).toHaveBeenCalledOnce();

    const second = new ConnectionManager({
      dappMetadata: { name: 'Blocked restore', url: 'https://blocked-restore.invalid' },
    });
    await expect(second.reconnect()).resolves.toBe(false);

    storageOptions.failRemoves = false;
    storageOptions.failWrites = false;
    await first.disconnect();
    await second.disconnect();
  });

  it('rejects reset when storage invalidation fails after a confirmed relay close', async () => {
    const storageOptions = { failRemoves: false, failWrites: false };
    const values = installBrowserStorage(storageOptions);
    const cm = new ConnectionManager({
      dappMetadata: { name: 'Confirmed reset', url: 'https://reset-close.invalid' },
    });
    await cm.getConnectionURI();
    const socket = latestMockSocket;
    socket.closeChannel.mockResolvedValue(true);
    values.set('@qrlwallet/connect:session', storedSession());
    storageOptions.failRemoves = true;
    storageOptions.failWrites = true;

    await expect(cm.resetForNewChannel()).rejects.toThrow(
      'Unable to invalidate stored session; retaining browser-tab ownership'
    );
    expect(socket.closeChannel).toHaveBeenCalledOnce();

    storageOptions.failRemoves = false;
    storageOptions.failWrites = false;
    await cm.disconnect();
  });

  it('retains ownership after terminal relay evidence when storage invalidation fails', async () => {
    const locks = fakeLockManager();
    const storageOptions = {
      failRemoves: false,
      failWrites: false,
      lockManager: locks,
    };
    const values = installBrowserStorage(storageOptions);
    const first = new ConnectionManager({
      dappMetadata: { name: 'Terminal evidence', url: 'https://terminal.invalid' },
    });
    await first.getConnectionURI();
    const socket = latestMockSocket;
    values.set('@qrlwallet/connect:session', storedSession());
    storageOptions.failRemoves = true;
    storageOptions.failWrites = true;
    const error = vi.fn();
    first.on('error', error);

    socket.emit('participants_changed', { event: 'close', clientType: 'wallet' });

    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'Unable to invalidate stored session; retaining browser-tab ownership',
      })
    );
    expect(first.getStatus()).toBe(ConnectionStatus.DISCONNECTED);

    const second = new ConnectionManager({
      dappMetadata: { name: 'Blocked terminal restore', url: 'https://blocked-terminal.invalid' },
    });
    await expect(second.reconnect()).resolves.toBe(false);

    storageOptions.failRemoves = false;
    storageOptions.failWrites = false;
    await first.disconnect();
    await second.disconnect();
  });
});

describe('ConnectionManager dApp key on every join of a channel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    nextJoinError = null;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('registers the key against the channel it belongs to and persists it with the session', async () => {
    const values = installBrowserStorage();
    const { cm, socket, kex } = await pairedManager();
    expect(socket.setChannelPublicKey).toHaveBeenCalledWith(cm.getChannelId(), DAPP_KEY);
    kex.exportPersisted.mockResolvedValue({ ...PERSISTED_KEX, cid: 'ERERERERQRGBEREREREREQ==' });

    await cm.authorizeAccounts([ADDRESS_A]);

    const stored: unknown = JSON.parse(values.get(STORAGE_KEY) ?? 'null');
    assert(isRecord(stored));
    expect(stored.dappPublicKey).toBe(DAPP_KEY);
    expect(stored.version).toBe(5);
    await cm.disconnect();
  });

  it('hands a stored key to the socket client only after the tab owns the session', async () => {
    const values = installBrowserStorage({ lockManager: fakeLockManager() });
    values.set(STORAGE_KEY, storedSessionWithKey(DAPP_KEY));

    const cm = new ConnectionManager({
      dappMetadata: { name: 'Keyed restore', url: 'https://keyed.invalid' },
    });

    // Constructing a manager must not arm a join that could retire a channel
    // another tab owns.
    expect(latestMockSocket.setChannelPublicKey).not.toHaveBeenCalled();
    await cm.reconnect();
    expect(latestMockSocket.setChannelPublicKey).toHaveBeenCalledWith(STORED_CHANNEL, DAPP_KEY);
    await cm.disconnect();
  });

  it('keeps reading a record that has no key and registers nothing for it', async () => {
    const values = installBrowserStorage();
    values.set(STORAGE_KEY, storedSession());

    const cm = new ConnectionManager({
      dappMetadata: { name: 'Earlier record', url: 'https://earlier.invalid' },
    });

    expect(cm.hasStoredSession()).toBe(true);
    expect(latestMockSocket.setChannelPublicKey).not.toHaveBeenCalled();
    await cm.disconnect();
  });

  it('treats a stored key that is not a canonical ML-KEM public key as absent', async () => {
    for (const badKey of ['AA==', 7, null, `${DAPP_KEY}AAAA`, '!!!']) {
      const values = installBrowserStorage({ lockManager: fakeLockManager() });
      values.set(STORAGE_KEY, storedSessionWithKey(badKey));
      const cm = new ConnectionManager({
        dappMetadata: { name: 'Invalid key', url: 'https://invalid-key.invalid' },
      });
      // The record is not corrupt and no constructor deletes it.
      expect(cm.hasStoredSession()).toBe(true);
      expect(values.has(STORAGE_KEY)).toBe(true);
      await cm.reconnect();
      expect(latestMockSocket.setChannelPublicKey).not.toHaveBeenCalled();
      await cm.disconnect();
    }
  });

  it('drops a restored session the relay refuses on the key binding and reports why', async () => {
    const values = installBrowserStorage();
    values.set(STORAGE_KEY, storedSession());
    const hydrate = vi.mocked(
      (await import('../src/KeyExchange.js')).KeyExchange
    ).sessionFromPersisted;
    hydrate.mockResolvedValueOnce(malformed(undefined));
    const cm = new ConnectionManager({
      dappMetadata: { name: 'Refused restore', url: 'https://refused.invalid' },
    });
    const refusedSocket = latestMockSocket;
    nextJoinError = new RelayJoinRefusedError(
      'dapp_key_required',
      'dApp public key required for this channel'
    );
    const reasons = vi.fn();
    cm.on('session_not_restorable', reasons);
    const accounts = vi.fn();
    cm.on('accounts_changed', accounts);

    await expect(cm.reconnect()).resolves.toBe(false);

    expect(reasons).toHaveBeenCalledOnce();
    expect(accounts).toHaveBeenCalledWith([]);
    expect(cm.getStatus()).toBe(ConnectionStatus.DISCONNECTED);
    expect(cm.hasStoredSession()).toBe(false);
    expect(cm.isPaired()).toBe(false);
    expect(refusedSocket.disconnect).toHaveBeenCalled();

    await expect(cm.getConnectionURI()).resolves.toMatch(/^qrlconnect:\/\/\?q=/);
    await cm.disconnect();
  });

  it('ends disconnect() cleanly when the relay refuses the join that would retire the channel', async () => {
    const values = installBrowserStorage();
    values.set(STORAGE_KEY, storedSession());
    const cm = new ConnectionManager({
      dappMetadata: { name: 'Refused retire', url: 'https://refused-retire.invalid' },
    });
    const refusedSocket = latestMockSocket;
    nextJoinError = new RelayJoinRefusedError(
      'dapp_key_required',
      'dApp public key required for this channel'
    );

    await expect(cm.disconnect()).resolves.toBeUndefined();

    expect(refusedSocket.closeChannel).not.toHaveBeenCalled();
    expect(values.has(STORAGE_KEY)).toBe(false);
    expect(cm.getStatus()).toBe(ConnectionStatus.DISCONNECTED);
    await cm.disconnect();
  });

  it('lets resetForNewChannel() and a fresh URI proceed after a refused retirement join', async () => {
    const values = installBrowserStorage();
    values.set(STORAGE_KEY, storedSession());
    const cm = new ConnectionManager({
      dappMetadata: { name: 'Refused reset', url: 'https://refused-reset.invalid' },
    });
    nextJoinError = new RelayJoinRefusedError(
      'dapp_key_mismatch',
      'Channel is already bound to a different dApp public key'
    );

    await expect(cm.resetForNewChannel()).resolves.toBeUndefined();
    expect(values.has(STORAGE_KEY)).toBe(false);
    await expect(cm.getConnectionURI()).resolves.toMatch(/^qrlconnect:\/\/\?q=/);
    await cm.disconnect();
  });

  it('counts the channel as retired when the wallet closes it while disconnect() is closing it', async () => {
    installBrowserStorage();
    const { cm, socket } = await pairedManager();
    socket.closeChannel.mockImplementation(() => {
      // The wallet answered TERMINATE with its own close first: the relay tells
      // this dApp, the manager tears the socket down, and its own close finds
      // nothing left to close.
      socket.emit('participants_changed', { event: 'close', clientType: 'wallet' });
      return Promise.resolve(false);
    });

    await expect(cm.disconnect()).resolves.toBeUndefined();
    expect(cm.getStatus()).toBe(ConnectionStatus.DISCONNECTED);
  });

  it('counts the channel as retired when the wallet closes it while resetForNewChannel() is closing it', async () => {
    installBrowserStorage();
    const { cm, socket } = await pairedManager();
    socket.closeChannel.mockImplementation(() => {
      socket.emit('participants_changed', { event: 'close', clientType: 'wallet' });
      return Promise.resolve(false);
    });

    await expect(cm.resetForNewChannel()).resolves.toBeUndefined();
    await cm.disconnect();
  });

  it('still reports a join failure that is not a key refusal as a failed retirement', async () => {
    const values = installBrowserStorage();
    values.set(STORAGE_KEY, storedSession());
    const cm = new ConnectionManager({
      dappMetadata: { name: 'Other refusal', url: 'https://other-refusal.invalid' },
    });
    nextJoinError = new Error('A dapp participant is already connected');

    await expect(cm.disconnect()).rejects.toThrow('Unable to retire the relay channel');
    expect(values.has(STORAGE_KEY)).toBe(true);
  });
});

describe('ConnectionManager ownership, typed reasons and retirement', () => {
  const dapp = (name: string) => ({
    dappMetadata: { name, url: 'https://reasons.invalid' },
  });
  const refusal = () =>
    new RelayJoinRefusedError('dapp_key_required', 'dApp public key required for this channel');

  beforeEach(() => {
    vi.clearAllMocks();
    nextJoinError = null;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('a tab that cannot take ownership gets owned_by_another_tab and leaves the owner record alone', async () => {
    const values = installBrowserStorage({ lockManager: fakeLockManager() });
    values.set(STORAGE_KEY, storedSession());
    const owner = new ConnectionManager(dapp('Owner'));
    const ownerSocket = latestMockSocket;
    await expect(owner.reconnect()).resolves.toBe(true);

    const second = new ConnectionManager(dapp('Second'));
    const secondSocket = latestMockSocket;
    const secondStatuses = vi.fn();
    const secondReasons = vi.fn();
    second.on('status_changed', secondStatuses);
    second.on('disconnect_reason', secondReasons);
    await expect(second.reconnect()).resolves.toBe(false);
    // The tab was DISCONNECTED all along: the status does not repeat, and the
    // new reason arrives through its own signal.
    expect(secondStatuses).not.toHaveBeenCalled();
    expect(secondReasons).toHaveBeenCalledTimes(1);
    expect(secondReasons).toHaveBeenCalledWith('owned_by_another_tab');
    expect(second.getStatus()).toBe(ConnectionStatus.DISCONNECTED);
    expect(second.getDisconnectReason()).toBe('owned_by_another_tab');

    const recordBefore = values.get(STORAGE_KEY);
    await expect(second.disconnect()).rejects.toMatchObject({ code: 'owned_by_another_tab' });
    await expect(second.resetForNewChannel()).rejects.toMatchObject({ code: 'owned_by_another_tab' });
    await expect(second.getConnectionURI()).rejects.toMatchObject({ code: 'owned_by_another_tab' });

    expect(values.get(STORAGE_KEY)).toBe(recordBefore);
    expect(secondSocket.joinChannel).not.toHaveBeenCalled();
    expect(secondSocket.closeChannel).not.toHaveBeenCalled();
    expect(ownerSocket.closeChannel).not.toHaveBeenCalled();
    expect(owner.isPaired()).toBe(false);
    expect(owner.getStatus()).not.toBe(ConnectionStatus.DISCONNECTED);
    await owner.disconnect();
  });

  it('reports wallet_away when the reconnect probe runs out, and when the relay is unreachable', async () => {
    installBrowserStorage();
    const { cm, socket } = await pairedManager();
    vi.useFakeTimers();
    socket.emit('reconnected', {
      bufferedMessages: [],
      channelPublicKey: null,
      participants: [],
      terminated: false,
    });
    await vi.advanceTimersByTimeAsync(12_001);
    expect(cm.getStatus()).toBe(ConnectionStatus.DISCONNECTED);
    expect(cm.getDisconnectReason()).toBe('wallet_away');

    vi.useRealTimers();
    const values = installBrowserStorage();
    values.set(STORAGE_KEY, storedSession());
    const offline = new ConnectionManager(dapp('Offline'));
    nextJoinError = new Error('Socket disconnected before join acknowledgement: transport close');
    await expect(offline.reconnect()).resolves.toBe(false);
    expect(offline.getDisconnectReason()).toBe('wallet_away');
    expect(offline.hasStoredSession()).toBe(true);
  });

  it('has no reason for an explicit disconnect and clears a reason when the status moves on', async () => {
    const values = installBrowserStorage();
    values.set(STORAGE_KEY, storedSession());
    const cm = new ConnectionManager(dapp('Plain'));
    nextJoinError = new Error('offline');
    await cm.reconnect();
    expect(cm.getDisconnectReason()).toBe('wallet_away');
    await cm.disconnect();
    expect(cm.getDisconnectReason()).toBeNull();
  });

  it('keeps the stored session and the lock after a transient retirement failure, and retires on retry', async () => {
    const values = installBrowserStorage({ lockManager: fakeLockManager() });
    values.set(STORAGE_KEY, storedSession());
    const cm = new ConnectionManager(dapp('Transient'));
    nextJoinError = new Error('Socket disconnected before join acknowledgement: transport close');

    await expect(cm.disconnect()).rejects.toThrow('Unable to retire the relay channel');
    expect(values.has(STORAGE_KEY)).toBe(true);
    const other = new ConnectionManager(dapp('Other tab'));
    await expect(other.reconnect()).resolves.toBe(false);
    expect(other.getDisconnectReason()).toBe('owned_by_another_tab');

    await expect(cm.disconnect()).resolves.toBeUndefined();
    expect(values.has(STORAGE_KEY)).toBe(false);
    await expect(new ConnectionManager(dapp('After')).getConnectionURI()).resolves.toMatch(
      /^qrlconnect:/
    );
  });

  it('keeps the stored session after a transient failure in resetForNewChannel()', async () => {
    const values = installBrowserStorage({ lockManager: fakeLockManager() });
    values.set(STORAGE_KEY, storedSession());
    const cm = new ConnectionManager(dapp('Transient reset'));
    nextJoinError = new Error('Socket disconnected before join acknowledgement: transport close');

    await expect(cm.resetForNewChannel()).rejects.toThrow(
      'Unable to retire the previous relay channel'
    );
    expect(values.has(STORAGE_KEY)).toBe(true);
    await expect(cm.resetForNewChannel()).resolves.toBeUndefined();
    expect(values.has(STORAGE_KEY)).toBe(false);
  });

  it('releases the Web Lock when a refused retirement drops the session, so another instance can pair', async () => {
    const values = installBrowserStorage({ lockManager: fakeLockManager() });
    values.set(STORAGE_KEY, storedSession());
    const cm = new ConnectionManager(dapp('Refused'));
    nextJoinError = refusal();

    await expect(cm.disconnect()).resolves.toBeUndefined();
    expect(values.has(STORAGE_KEY)).toBe(false);
    await expect(new ConnectionManager(dapp('Next')).getConnectionURI()).resolves.toMatch(
      /^qrlconnect:/
    );
  });

  it('releases the Web Lock when a refused restore drops the session, and the same manager pairs again', async () => {
    const values = installBrowserStorage({ lockManager: fakeLockManager() });
    values.set(STORAGE_KEY, storedSession());
    const cm = new ConnectionManager(dapp('Refused restore'));
    nextJoinError = refusal();

    await expect(cm.reconnect()).resolves.toBe(false);
    expect(cm.getDisconnectReason()).toBe('session_not_restorable');
    await expect(new ConnectionManager(dapp('Peer')).getConnectionURI()).resolves.toMatch(
      /^qrlconnect:/
    );
    await expect(cm.getConnectionURI()).rejects.toMatchObject({ code: 'owned_by_another_tab' });
  });

  it('leaves nothing of a dropped restore behind: no socket activity after the drop', async () => {
    const values = installBrowserStorage({ lockManager: fakeLockManager() });
    values.set(STORAGE_KEY, storedSession());
    const cm = new ConnectionManager(dapp('No leftovers'));
    const droppedSocket = latestMockSocket;
    nextJoinError = refusal();
    await cm.reconnect();
    droppedSocket.connect.mockClear();
    droppedSocket.joinChannel.mockClear();

    cm.resume();
    await cm.ensureChannelJoined();

    expect(droppedSocket.connect).not.toHaveBeenCalled();
    expect(droppedSocket.joinChannel).not.toHaveBeenCalled();
    expect(latestMockSocket.joinChannel).not.toHaveBeenCalled();
    expect(droppedSocket.disconnect).toHaveBeenCalled();
  });
});

describe('ConnectionManager retirement needs ownership, and a pairing keeps its lock', () => {
  const dapp = (name: string) => ({
    dappMetadata: { name, url: 'https://review.invalid' },
  });
  const refusal = () =>
    new RelayJoinRefusedError('dapp_key_required', 'dApp public key required for this channel');

  beforeEach(() => {
    vi.clearAllMocks();
    nextJoinError = null;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function deferredJoin() {
    let settle!: (outcome: { error: Error } | { result: JoinResult }) => void;
    const promise = new Promise<JoinResult>((resolve, reject) => {
      settle = (outcome) => {
        if ('error' in outcome) reject(outcome.error);
        else resolve(outcome.result);
      };
    });
    return { promise, settle };
  }

  it('a second tab that calls disconnect() or resetForNewChannel() at once cannot retire the owner channel', async () => {
    const values = installBrowserStorage({ lockManager: fakeLockManager() });
    values.set(STORAGE_KEY, storedSessionWithKey(DAPP_KEY));
    const owner = new ConnectionManager(dapp('Owner'));
    const ownerSocket = latestMockSocket;
    await expect(owner.reconnect()).resolves.toBe(true);
    // The owner's socket is out of the channel (backgrounded), so the relay
    // would accept a join for the right key from anyone.
    ownerSocket.channelId = null;
    ownerSocket.connected = false;
    const recordBefore = values.get(STORAGE_KEY);

    const second = new ConnectionManager(dapp('Second'));
    const secondSocket = latestMockSocket;
    const disconnect = second.disconnect();
    await expect(disconnect).rejects.toMatchObject({ code: 'owned_by_another_tab' });
    const reset = new ConnectionManager(dapp('Third'));
    const thirdSocket = latestMockSocket;
    await expect(reset.resetForNewChannel()).rejects.toMatchObject({
      code: 'owned_by_another_tab',
    });

    expect(values.get(STORAGE_KEY)).toBe(recordBefore);
    for (const socket of [secondSocket, thirdSocket]) {
      expect(socket.joinChannel).not.toHaveBeenCalled();
      expect(socket.closeChannel).not.toHaveBeenCalled();
      expect(socket.setChannelPublicKey).not.toHaveBeenCalled();
    }
  });

  it('a single tab that disconnects at load wins the lock, retires for real and owns nothing afterwards', async () => {
    const values = installBrowserStorage({ lockManager: fakeLockManager() });
    values.set(STORAGE_KEY, storedSessionWithKey(DAPP_KEY));
    const cm = new ConnectionManager(dapp('Single'));
    const socket = latestMockSocket;

    await expect(cm.disconnect()).resolves.toBeUndefined();

    expect(socket.setChannelPublicKey).toHaveBeenCalledWith(STORED_CHANNEL, DAPP_KEY);
    expect(socket.joinChannel).toHaveBeenCalledWith(STORED_CHANNEL);
    expect(socket.closeChannel).toHaveBeenCalledOnce();
    expect(values.has(STORAGE_KEY)).toBe(false);
    await expect(new ConnectionManager(dapp('After')).getConnectionURI()).resolves.toMatch(
      /^qrlconnect:/
    );
  });

  it.each([
    ['refused', () => ({ error: refusal() })],
    ['terminated', () => ({ result: { bufferedMessages: [], channelPublicKey: null, participants: [], terminated: true } })],
  ] as const)(
    'Connect while a cold restore join is pending and then %s: a URI comes back with the lock held and the first persist works',
    async (_name, outcome) => {
      const values = installBrowserStorage({ lockManager: fakeLockManager() });
      values.set(STORAGE_KEY, storedSession());
      const cm = new ConnectionManager(dapp('Connect during restore'));
      const restoreSocket = latestMockSocket;
      const pending = deferredJoin();
      restoreSocket.joinChannel.mockImplementation(() => pending.promise);
      const restore = cm.reconnect();
      await vi.waitFor(() => {
        expect(restoreSocket.joinChannel).toHaveBeenCalled();
      });

      const uri = cm.getConnectionURI();
      await vi.waitFor(() => {
        expect(restoreSocket.joinChannel.mock.calls.length).toBeGreaterThan(1);
      });
      pending.settle(outcome());

      await expect(uri).resolves.toMatch(/^qrlconnect:/);
      await restore;
      const freshKex = latestMockKex;
      freshKex.exchanged = true;
      freshKex.exportPersisted.mockResolvedValue(PERSISTED_KEX);
      // The first persist of the new pairing needs the lock.
      await expect(cm.authorizeAccounts([ADDRESS_A])).resolves.toEqual([ADDRESS_A]);
      expect(values.has(STORAGE_KEY)).toBe(true);
      await cm.disconnect();
    }
  );

  it('a refused restore followed at once by getConnectionURI() pairs without waiting', async () => {
    const values = installBrowserStorage({ lockManager: fakeLockManager() });
    values.set(STORAGE_KEY, storedSession());
    const cm = new ConnectionManager(dapp('Zero wait'));
    nextJoinError = refusal();

    const restore = cm.reconnect();
    const uri = cm.getConnectionURI();

    await expect(uri).resolves.toMatch(/^qrlconnect:/);
    await restore;
    latestMockKex.exchanged = true;
    latestMockKex.exportPersisted.mockResolvedValue(PERSISTED_KEX);
    await expect(cm.authorizeAccounts([ADDRESS_A])).resolves.toEqual([ADDRESS_A]);
    expect(values.has(STORAGE_KEY)).toBe(true);
    await cm.disconnect();
  });

  it('a tab constructed before another tab paired cannot clear that record', async () => {
    const values = installBrowserStorage({ lockManager: fakeLockManager() });
    const early = new ConnectionManager(dapp('Early tab'));
    const earlySocket = latestMockSocket;
    const owner = new ConnectionManager(dapp('Owner'));
    await owner.getConnectionURI();
    latestMockKex.exchanged = true;
    latestMockKex.exportPersisted.mockResolvedValue({
      ...PERSISTED_KEX,
      cid: 'ERERERERQRGBEREREREREQ==',
    });
    await owner.authorizeAccounts([ADDRESS_A]);
    const recordBefore = values.get(STORAGE_KEY);
    expect(recordBefore).toBeDefined();

    await expect(early.resetForNewChannel()).rejects.toMatchObject({
      code: 'owned_by_another_tab',
    });
    expect(values.get(STORAGE_KEY)).toBe(recordBefore);
    await expect(early.disconnect()).resolves.toBeUndefined();
    expect(values.get(STORAGE_KEY)).toBe(recordBefore);
    expect(earlySocket.closeChannel).not.toHaveBeenCalled();
    expect(owner.getStatus()).toBe(ConnectionStatus.WAITING);
  });
});

describe('ConnectionManager retirement survives the wallet goodbye', () => {
  const TERMINATE_PLAINTEXT = JSON.stringify({ type: 'terminate' });

  beforeEach(() => {
    vi.clearAllMocks();
    nextJoinError = null;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /**
   * closeChannel() of the real SocketClient clears the channel id before it
   * emits, so only the first caller can succeed, and tearing the socket down
   * drops the acknowledgement still pending.
   */
  function realisticClose(socket: InstanceType<typeof MockSocketClient>) {
    let settle!: (confirmed: boolean) => void;
    let calls = 0;
    socket.closeChannel.mockImplementation(() => {
      calls += 1;
      if (calls > 1) return Promise.resolve(false);
      socket.channelId = null;
      return new Promise<boolean>((resolve) => {
        settle = resolve;
      });
    });
    socket.disconnect.mockImplementation(() => {
      socket.connected = false;
      socket.channelId = null;
      settle(false);
    });
    return {
      acknowledge: () => {
        settle(true);
      },
      calls: () => calls,
    };
  }

  async function walletTerminateArrives(
    cm: ConnectionManager,
    kex: InstanceType<typeof MockKeyExchange>,
    socket: InstanceType<typeof MockSocketClient>
  ) {
    kex.decryptMessage.mockResolvedValue(TERMINATE_PLAINTEXT);
    socket.emit('message', walletCiphertext(cm));
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 20);
    });
  }

  it.each(['disconnect', 'resetForNewChannel'] as const)(
    '%s() succeeds when the wallet TERMINATE arrives while its own close is waiting for the relay',
    async (call) => {
      installBrowserStorage();
      const { cm, socket, kex } = await pairedManager();
      kex.exportPersisted.mockResolvedValue({ ...PERSISTED_KEX });
      const close = realisticClose(socket);

      const done = cm[call]();
      await vi.waitFor(() => {
        expect(close.calls()).toBe(1);
      });
      await walletTerminateArrives(cm, kex, socket);
      close.acknowledge();

      await expect(done).resolves.toBeUndefined();
      expect(close.calls()).toBe(1);
      await cm.disconnect().catch(() => undefined);
    }
  );

  it('does not tear the session down on a wallet TERMINATE that arrives during a retirement', async () => {
    installBrowserStorage();
    const { cm, socket, kex } = await pairedManager();
    kex.exportPersisted.mockResolvedValue({ ...PERSISTED_KEX });
    const close = realisticClose(socket);
    const terminated = vi.fn();
    cm.on('session_terminated', terminated);

    const done = cm.disconnect();
    await vi.waitFor(() => {
      expect(close.calls()).toBe(1);
    });
    await walletTerminateArrives(cm, kex, socket);

    expect(terminated).not.toHaveBeenCalled();
    expect(socket.disconnect).not.toHaveBeenCalled();
    close.acknowledge();
    await done;
  });
});

describe('ConnectionManager rejoin retry after a participant conflict', () => {
  const CONFLICT = 'A dapp participant is already connected';
  const JOIN_AT_MS = [2000, 6000, 14000, 30000, 60000];

  beforeEach(() => {
    vi.clearAllMocks();
    nextJoinError = null;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function joinCalls(socket: MockSocketClient): number {
    return socket.joinChannel.mock.calls.length;
  }

  it('retries the automatic rejoin of a paired session and ends connected when the conflict clears', async () => {
    const { cm, socket } = await pairedManager();
    const base = joinCalls(socket);
    vi.useFakeTimers();

    // The automatic rejoin was refused by the stale previous socket.
    socket.emit('error', new Error(CONFLICT));
    expect(joinCalls(socket)).toBe(base);
    await vi.advanceTimersByTimeAsync(1999);
    expect(joinCalls(socket)).toBe(base);
    await vi.advanceTimersByTimeAsync(1);

    expect(joinCalls(socket)).toBe(base + 1);
    expect(cm.getStatus()).toBe(ConnectionStatus.CONNECTED);
    // The retry sends nothing encrypted and consumes no send number.
    expect(latestMockKex.encryptMessage).not.toHaveBeenCalled();
    expect(socket.sendMessage).not.toHaveBeenCalled();
    // The schedule starts over after a success: nothing is waiting.
    await vi.advanceTimersByTimeAsync(120000);
    expect(joinCalls(socket)).toBe(base + 1);
  });

  it('retries at 2, 6, 14, 30 and 60 seconds on the automatic path, then stays reconnecting as in 5.4.0', async () => {
    const { cm, socket } = await pairedManager();
    const base = joinCalls(socket);
    socket.joinChannel.mockImplementation(() => Promise.reject(new Error(CONFLICT)));
    vi.useFakeTimers();
    const events: unknown[] = [];
    cm.on('disconnect_reason', (reason) => events.push(reason));

    socket.emit('error', new Error(CONFLICT));
    for (const [index, at] of JOIN_AT_MS.entries()) {
      await vi.advanceTimersByTimeAsync(at - (JOIN_AT_MS[index - 1] ?? 0));
      expect(joinCalls(socket)).toBe(base + index + 1);
    }

    // The old outcome of this path: no event, no new status, the session kept.
    expect(cm.getStatus()).toBe(ConnectionStatus.RECONNECTING);
    expect(cm.getDisconnectReason()).toBeNull();
    expect(events).toEqual([]);
    await vi.advanceTimersByTimeAsync(300000);
    expect(joinCalls(socket)).toBe(base + JOIN_AT_MS.length);
    expect(cm.isPaired()).toBe(true);
  });

  it('retries at 2, 6, 14, 30 and 60 seconds on an explicit join, then ends with wallet_away and stops', async () => {
    const { cm, socket } = await pairedManager();
    const base = joinCalls(socket);
    socket.joinChannel.mockImplementation(() => Promise.reject(new Error(CONFLICT)));
    socket.channelId = null;
    vi.useFakeTimers();

    // A request's join (ensureChannelJoined) is refused.
    await expect(cm.ensureChannelJoined()).resolves.toBe(false);
    for (const [index, at] of JOIN_AT_MS.entries()) {
      expect(joinCalls(socket)).toBe(base + index + 1);
      await vi.advanceTimersByTimeAsync(at - (JOIN_AT_MS[index - 1] ?? 0));
    }

    expect(joinCalls(socket)).toBe(base + JOIN_AT_MS.length + 1);
    expect(cm.getStatus()).toBe(ConnectionStatus.DISCONNECTED);
    expect(cm.getDisconnectReason()).toBe('wallet_away');
    await vi.advanceTimersByTimeAsync(300000);
    expect(joinCalls(socket)).toBe(base + JOIN_AT_MS.length + 1);
    expect(cm.isPaired()).toBe(true);
  });

  it('ends a refused explicit join as wallet_away after an automatic chain was used up', async () => {
    const { cm, socket } = await pairedManager();
    socket.joinChannel.mockImplementation(() => Promise.reject(new Error(CONFLICT)));
    vi.useFakeTimers();
    const statuses: ConnectionStatus[] = [];
    cm.on('status_changed', (status) => statuses.push(status));

    // An automatic chain is used up: reconnecting, no event.
    socket.emit('error', new Error(CONFLICT));
    await vi.advanceTimersByTimeAsync(60000);
    expect(cm.getStatus()).toBe(ConnectionStatus.RECONNECTING);
    expect(statuses).not.toContain(ConnectionStatus.DISCONNECTED);
    const joins = joinCalls(socket);

    // Then a request's join is refused: it ends as in 5.4.0, once, with no schedule.
    socket.channelId = null;
    await expect(cm.ensureChannelJoined()).resolves.toBe(false);

    expect(cm.getStatus()).toBe(ConnectionStatus.DISCONNECTED);
    expect(cm.getDisconnectReason()).toBe('wallet_away');
    expect(statuses.filter((status) => status === ConnectionStatus.DISCONNECTED)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(300000);
    expect(joinCalls(socket)).toBe(joins + 1);
    expect(vi.getTimerCount()).toBe(0);
    expect(cm.isPaired()).toBe(true);
  });

  it('does not start a second schedule when the last refusal reaches both the error listener and the join', async () => {
    const { cm, socket } = await pairedManager();
    const base = joinCalls(socket);
    socket.joinChannel.mockImplementation(() => {
      const err = new Error(CONFLICT);
      // The refusal reaches the socket error listener and the join's catch.
      socket.emit('error', err);
      return Promise.reject(err);
    });
    vi.useFakeTimers();

    socket.emit('error', new Error(CONFLICT));
    await vi.advanceTimersByTimeAsync(600000);

    // Five retries, no sixth join, no timer left.
    expect(joinCalls(socket)).toBe(base + JOIN_AT_MS.length);
    expect(vi.getTimerCount()).toBe(0);
    expect(cm.getStatus()).toBe(ConnectionStatus.RECONNECTING);
  });

  it('cancels a waiting retry and resets the count when an automatic rejoin succeeds', async () => {
    const { cm, socket } = await pairedManager();
    vi.useFakeTimers();
    socket.emit('error', new Error(CONFLICT));
    expect(vi.getTimerCount()).toBe(1);
    const joins = joinCalls(socket);

    // The socket reconnected by itself and its automatic rejoin succeeded.
    socket.emit('reconnected', {
      bufferedMessages: [],
      channelPublicKey: null,
      participants: ['wallet'],
      terminated: false,
    });
    await vi.advanceTimersByTimeAsync(1);

    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(120000);
    expect(joinCalls(socket)).toBe(joins);
    expect(cm.getStatus()).toBe(ConnectionStatus.CONNECTED);
    // The count started over: a new incident gets the full schedule again.
    socket.emit('error', new Error(CONFLICT));
    await vi.advanceTimersByTimeAsync(2000);
    expect(joinCalls(socket)).toBe(joins + 1);
  });

  it('does not retry a join failure that is not the conflict', async () => {
    const { cm, socket } = await pairedManager();
    const base = joinCalls(socket);
    vi.useFakeTimers();

    socket.emit('error', new Error('Relay returned a malformed join acknowledgement'));
    await vi.advanceTimersByTimeAsync(120000);

    expect(joinCalls(socket)).toBe(base);
    expect(cm.getStatus()).not.toBe(ConnectionStatus.DISCONNECTED);
  });

  it('retries the rejoin of a restored stored session that meets the conflict', async () => {
    const values = installBrowserStorage();
    values.set(STORAGE_KEY, storedSession());
    const cm = new ConnectionManager({
      dappMetadata: { name: 'Stored retry', url: 'https://stored-retry.invalid' },
    });
    const socket = latestMockSocket;
    const hydrate = vi.mocked(
      (await import('../src/KeyExchange.js')).KeyExchange
    ).sessionFromPersisted;
    hydrate.mockResolvedValue(malformed(undefined));
    nextJoinError = new Error(CONFLICT);
    vi.useFakeTimers();

    const restored = cm.reconnect();
    await vi.advanceTimersByTimeAsync(10);
    await expect(restored).resolves.toBe(false);
    expect(cm.getStatus()).toBe(ConnectionStatus.RECONNECTING);
    expect(joinCalls(socket)).toBe(1);
    // The hydrated session is paired.
    latestMockKex.exchanged = true;
    await vi.advanceTimersByTimeAsync(2000);

    expect(joinCalls(socket)).toBe(2);
    expect(cm.getStatus()).not.toBe(ConnectionStatus.DISCONNECTED);
    await cm.disconnect();
  });

  it('keeps the rotation to a fresh channel when a fresh pairing meets the conflict, with no retry', async () => {
    const cm = new ConnectionManager({
      dappMetadata: { name: 'Fresh pairing', url: 'https://fresh.invalid' },
    });
    const firstChannel = cm.getChannelId();
    nextJoinError = new Error(CONFLICT);
    vi.useFakeTimers();

    await cm.getConnectionURI();

    expect(cm.getChannelId()).not.toBe(firstChannel);
    const current = latestMockSocket;
    const joins = joinCalls(current);
    expect(joins).toBeGreaterThanOrEqual(1);
    await vi.advanceTimersByTimeAsync(120000);
    expect(joinCalls(current)).toBe(joins);
  });

  it('cancels a waiting retry when disconnect() arrives', async () => {
    const { cm, socket } = await pairedManager();
    vi.useFakeTimers();
    socket.emit('error', new Error(CONFLICT));
    await vi.advanceTimersByTimeAsync(1000);
    const before = joinCalls(socket);

    await cm.disconnect();
    const afterDisconnect = joinCalls(socket);
    await vi.advanceTimersByTimeAsync(300000);

    expect(afterDisconnect).toBeGreaterThanOrEqual(before);
    expect(joinCalls(socket)).toBe(afterDisconnect);
    expect(cm.getStatus()).toBe(ConnectionStatus.DISCONNECTED);
  });

  it('cancels a waiting retry when newConnection() arrives', async () => {
    const { cm, socket } = await pairedManager();
    vi.useFakeTimers();
    socket.emit('error', new Error(CONFLICT));
    await vi.advanceTimersByTimeAsync(1000);

    await cm.resetForNewChannel();
    const afterReset = joinCalls(socket);
    const fresh = latestMockSocket;
    await vi.advanceTimersByTimeAsync(300000);

    expect(joinCalls(socket)).toBe(afterReset);
    expect(joinCalls(fresh)).toBe(0);
  });

  it('schedules no retry for a join refused during a retirement; the regular join after it follows the schedule', async () => {
    const { cm, socket } = await pairedManager();
    const base = joinCalls(socket);
    vi.useFakeTimers();
    // The retirement's own join is refused with the conflict and the socket
    // reports it the way the real client does for an automatic join.
    socket.channelId = null;
    socket.joinChannel.mockImplementation(() => {
      const err = new Error(CONFLICT);
      socket.emit('error', err);
      return Promise.reject(err);
    });

    const disconnecting = cm.disconnect();
    const outcome = disconnecting.then(
      () => null,
      (err: unknown) => err
    );
    await vi.advanceTimersByTimeAsync(10);
    expect(await outcome).toMatchObject({ message: 'Unable to retire the relay channel' });
    // The retirement's join and the regular join after it.
    const afterFailure = joinCalls(socket);
    expect(afterFailure).toBe(base + 2);

    // No retry belongs to the retirement; the regular join runs the schedule once.
    await vi.advanceTimersByTimeAsync(300000);
    expect(joinCalls(socket)).toBe(afterFailure + JOIN_AT_MS.length);
    expect(vi.getTimerCount()).toBe(0);
  });
});
