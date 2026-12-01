import { describe, it, expect, assert, vi, beforeEach, afterEach } from 'vitest';

// Mock socket.io-client before importing SocketClient
const mockSocket = {
  connected: false,
  on: vi.fn<(event: string, callback: (...args: unknown[]) => void) => void>(),
  emit: vi.fn<
    (event: string, payload: unknown, callback?: (response: unknown) => void) => void
  >(),
  disconnect: vi.fn(),
  removeAllListeners: vi.fn(),
};

vi.mock('socket.io-client', () => ({
  io: vi.fn(() => mockSocket),
}));

import {
  MAX_JOIN_BUFFERED_MESSAGES,
  MESSAGE_ACK_TIMEOUT_MS,
  PENDING_JOIN_TIMEOUT_MS,
  RelayJoinRefusedError,
  SocketClient,
} from '../src/SocketClient.js';

describe('SocketClient', () => {
  let client: SocketClient;

  beforeEach(() => {
    vi.clearAllMocks();
    mockSocket.connected = false;
    mockSocket.on.mockReset();
    mockSocket.emit.mockReset();
    client = new SocketClient('https://relay.test.com', 'dapp');
  });

  afterEach(() => {
    client.disconnect();
  });

  describe('constructor', () => {
    it('should initialize with correct properties', () => {
      expect(client.isConnected()).toBe(false);
      expect(client.getChannelId()).toBeNull();
    });

    it('accepts only an exact canonical ML-KEM public key on dApp joins', () => {
      const valid = btoa(String.fromCharCode(...new Uint8Array(1184)));
      expect(() => { client.setPublicKey(valid); }).not.toThrow();
      expect(() => { client.setPublicKey('AA=='); }).toThrow('1184 bytes');
      expect(() => { client.setPublicKey(`${valid}AAAA`); }).toThrow('1184 bytes');

      const wallet = new SocketClient('https://relay.test.com', 'wallet');
      expect(() => { wallet.setPublicKey(valid); }).toThrow('only valid for dApp');
      wallet.disconnect();
    });
  });

  describe('connect', () => {
    it('should create socket connection with correct options', async () => {
      const { io } = await import('socket.io-client');
      client.connect();
      expect(io).toHaveBeenCalledWith(
        'https://relay.test.com',
        expect.objectContaining({
          path: '/relay',
          transports: ['websocket', 'polling'],
          reconnection: true,
        })
      );
    });

    it('should register event handlers', () => {
      client.connect();
      const registeredEvents = mockSocket.on.mock.calls.map((c: unknown[]) => c[0]);
      expect(registeredEvents).toContain('connect');
      expect(registeredEvents).toContain('disconnect');
      expect(registeredEvents).toContain('message');
      expect(registeredEvents).toContain('participants_changed');
      expect(registeredEvents).toContain('connect_error');
    });

    it('should not reconnect if already connected', () => {
      mockSocket.connected = true;
      client.connect();
      // First call creates socket
      client.connect();
      // Since socket.connected is true, io should only be called once
      // (the guard is this.socket?.connected which checks the mock)
    });

    it('should emit connected event on connect', () => {
      const connectedSpy = vi.fn();
      client.on('connected', connectedSpy);
      client.connect();

      // Simulate socket connect event
      const connectHandler = mockSocket.on.mock.calls.find(
        (c: unknown[]) => c[0] === 'connect'
      )?.[1];
      connectHandler?.();

      expect(connectedSpy).toHaveBeenCalledOnce();
    });

    it('should emit disconnected event with reason', () => {
      const disconnectedSpy = vi.fn();
      client.on('disconnected', disconnectedSpy);
      client.connect();

      const disconnectHandler = mockSocket.on.mock.calls.find(
        (c: unknown[]) => c[0] === 'disconnect'
      )?.[1];
      disconnectHandler?.('transport close');

      expect(disconnectedSpy).toHaveBeenCalledWith('transport close');
    });

    it('should forward message events', () => {
      const messageSpy = vi.fn();
      client.on('message', messageSpy);
      client.connect();

      const messageHandler = mockSocket.on.mock.calls.find(
        (c: unknown[]) => c[0] === 'message'
      )?.[1];
      const testData = { id: 'chan-1', message: 'encrypted', clientType: 'wallet' };
      messageHandler?.(testData);

      expect(messageSpy).toHaveBeenCalledWith(testData);
    });

    it('should forward participants_changed events', () => {
      const participantsSpy = vi.fn();
      client.on('participants_changed', participantsSpy);
      client.connect();

      const handler = mockSocket.on.mock.calls.find(
        (c: unknown[]) => c[0] === 'participants_changed'
      )?.[1];
      handler?.({ event: 'join', clientType: 'wallet' });

      expect(participantsSpy).toHaveBeenCalledWith({
        event: 'join',
        clientType: 'wallet',
      });

      handler?.({ event: 'close', clientType: 'dapp' });
      handler?.({ event: 'unknown', clientType: 'wallet' });
      expect(participantsSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('joinChannel', () => {
    it('should reject if connect was not called', async () => {
      await expect(client.joinChannel('test-channel')).rejects.toThrow(
        'Socket not initialized. Call connect() before joinChannel()'
      );
    });

    it('should wait for connect and then join channel', async () => {
      client.connect();
      const buffered = [{ id: 'chan', message: 'msg1' }];
      mockSocket.emit.mockImplementation(
        (event: string, _payload: unknown, callback?: (response: unknown) => void) => {
          if (event === 'join_channel' && callback) {
            callback({ success: true, bufferedMessages: buffered });
          }
        }
      );

      const joinPromise = client.joinChannel('test-channel');
      expect(client.getChannelId()).toBe('test-channel');

      const connectHandler = mockSocket.on.mock.calls.find(
        (c: unknown[]) => c[0] === 'connect'
      )?.[1];
      mockSocket.connected = true;
      connectHandler?.();

      const result = await joinPromise;
      expect(client.getChannelId()).toBe('test-channel');
      expect(result.bufferedMessages).toEqual(buffered);
    });

    it('should emit join_channel when connected', async () => {
      client.connect();
      mockSocket.connected = true;

      // Mock the callback response
      mockSocket.emit.mockImplementation(
        (event: string, _payload: unknown, callback?: (response: unknown) => void) => {
          if (event === 'join_channel' && callback) {
            callback({ success: true, bufferedMessages: [] });
          }
        }
      );

      const result = await client.joinChannel('test-channel');
      expect(result.bufferedMessages).toEqual([]);
      expect(mockSocket.emit).toHaveBeenCalledWith(
        'join_channel',
        { channelId: 'test-channel', clientType: 'dapp' },
        expect.any(Function)
      );
    });

    it('presents the key of the channel being joined, and never another channel key', async () => {
      const keyA = btoa(String.fromCharCode(...new Uint8Array(1184).fill(1)));
      const keyB = btoa(String.fromCharCode(...new Uint8Array(1184).fill(2)));
      client.setChannelPublicKey('chan-a', keyA);
      client.setChannelPublicKey('chan-b', keyB);
      client.connect();
      mockSocket.connected = true;
      mockSocket.emit.mockImplementation(
        (event: string, _payload: unknown, callback?: (response: unknown) => void) => {
          if (event === 'join_channel' && callback) callback({ success: true });
        }
      );

      await client.joinChannel('chan-a');
      await client.joinChannel('chan-b');
      await client.joinChannel('chan-c');

      const joins = mockSocket.emit.mock.calls
        .filter((call) => call[0] === 'join_channel')
        .map((call) => call[1]);
      expect(joins).toEqual([
        { channelId: 'chan-a', clientType: 'dapp', publicKey: keyA },
        { channelId: 'chan-b', clientType: 'dapp', publicKey: keyB },
        { channelId: 'chan-c', clientType: 'dapp' },
      ]);
      expect(client.getChannelPublicKey('chan-a')).toBe(keyA);
      expect(client.getChannelPublicKey('chan-c')).toBeNull();
    });

    it('rejoins after a socket reconnect with the key of the channel it holds', async () => {
      const key = btoa(String.fromCharCode(...new Uint8Array(1184).fill(3)));
      client.setChannelPublicKey('chan-r', key);
      client.connect();
      mockSocket.connected = true;
      mockSocket.emit.mockImplementation(
        (event: string, _payload: unknown, callback?: (response: unknown) => void) => {
          if (event === 'join_channel' && callback) callback({ success: true });
        }
      );
      await client.joinChannel('chan-r');
      mockSocket.emit.mockClear();

      const connectHandler = mockSocket.on.mock.calls.find((c: unknown[]) => c[0] === 'connect')?.[1];
      connectHandler?.();

      expect(mockSocket.emit).toHaveBeenCalledWith(
        'join_channel',
        { channelId: 'chan-r', clientType: 'dapp', publicKey: key },
        expect.any(Function)
      );
    });

    it('keeps setPublicKey() as the key for a channel with none of its own', async () => {
      const key = btoa(String.fromCharCode(...new Uint8Array(1184).fill(4)));
      client.setPublicKey(key);
      client.connect();
      mockSocket.connected = true;
      mockSocket.emit.mockImplementation(
        (event: string, _payload: unknown, callback?: (response: unknown) => void) => {
          if (event === 'join_channel' && callback) callback({ success: true });
        }
      );

      await client.joinChannel('any-channel');

      expect(mockSocket.emit).toHaveBeenCalledWith(
        'join_channel',
        { channelId: 'any-channel', clientType: 'dapp', publicKey: key },
        expect.any(Function)
      );
    });

    it('raises a coded error when the relay refuses a join on the dApp key binding', async () => {
      const cases: [string, string][] = [
        ['dApp public key required for this channel', 'dapp_key_required'],
        ['Channel is already bound to a different dApp public key', 'dapp_key_mismatch'],
      ];
      for (const [relayText, code] of cases) {
        client.connect();
        mockSocket.connected = true;
        mockSocket.emit.mockImplementation(
          (event: string, _payload: unknown, callback?: (response: unknown) => void) => {
            if (event === 'join_channel' && callback) {
              callback({ success: false, error: relayText });
            }
          }
        );

        const failure: unknown = await client.joinChannel('chan').catch((err: unknown) => err);

        expect(failure).toBeInstanceOf(RelayJoinRefusedError);
        expect(failure).toMatchObject({ code, message: relayText });
      }
    });

    it('leaves every other join failure a plain error', async () => {
      client.connect();
      mockSocket.connected = true;
      mockSocket.emit.mockImplementation(
        (event: string, _payload: unknown, callback?: (response: unknown) => void) => {
          if (event === 'join_channel' && callback) {
            callback({ success: false, error: 'A dapp participant is already connected' });
          }
        }
      );

      const failure: unknown = await client.joinChannel('chan').catch((err: unknown) => err);

      expect(failure).not.toBeInstanceOf(RelayJoinRefusedError);
      expect(failure).toBeInstanceOf(Error);
    });

    it('should return buffered messages from join', async () => {
      client.connect();
      mockSocket.connected = true;

      const buffered = [{ id: 'chan', message: 'msg1' }];
      mockSocket.emit.mockImplementation(
        (event: string, _payload: unknown, callback?: (response: unknown) => void) => {
          if (event === 'join_channel' && callback) {
            callback({ success: true, bufferedMessages: buffered });
          }
        }
      );

      const result = await client.joinChannel('test-channel');
      expect(result.bufferedMessages).toEqual(buffered);
    });

    it('should reject join acknowledgements with oversized buffered or participant lists', async () => {
      client.connect();
      mockSocket.connected = true;
      mockSocket.emit.mockImplementation(
        (event: string, _payload: unknown, callback?: (response: unknown) => void) => {
          if (event === 'join_channel' && callback) {
            callback({
              success: true,
              bufferedMessages: new Array(MAX_JOIN_BUFFERED_MESSAGES + 1).fill({}),
            });
          }
        }
      );
      await expect(client.joinChannel('test-channel')).rejects.toThrow(/buffered message list/);
      expect(client.getChannelId()).toBeNull();

      mockSocket.emit.mockImplementation(
        (event: string, _payload: unknown, callback?: (response: unknown) => void) => {
          if (event === 'join_channel' && callback) {
            callback({ success: true, participants: ['wallet', 'wallet'] });
          }
        }
      );
      await expect(client.joinChannel('test-channel')).rejects.toThrow(/participant list/);
      expect(client.getChannelId()).toBeNull();
    });

    it('should reject malformed public-key and termination fields in a join acknowledgement', async () => {
      client.connect();
      mockSocket.connected = true;
      mockSocket.emit.mockImplementation(
        (event: string, _payload: unknown, callback?: (response: unknown) => void) => {
          if (event === 'join_channel' && callback) {
            callback({ success: true, channelPublicKey: 'AA==' });
          }
        }
      );
      await expect(client.joinChannel('test-channel')).rejects.toThrow(/channel public key/);

      mockSocket.emit.mockImplementation(
        (event: string, _payload: unknown, callback?: (response: unknown) => void) => {
          if (event === 'join_channel' && callback) {
            callback({ success: true, terminated: 'yes' });
          }
        }
      );
      await expect(client.joinChannel('test-channel')).rejects.toThrow(/termination status/);
    });

    it('should reject on join failure', async () => {
      client.connect();
      mockSocket.connected = true;

      mockSocket.emit.mockImplementation(
        (event: string, _payload: unknown, callback?: (response: unknown) => void) => {
          if (event === 'join_channel' && callback) {
            callback({ success: false, error: 'Channel is full' });
          }
        }
      );

      await expect(client.joinChannel('test-channel')).rejects.toThrow('Channel is full');
      expect(client.getChannelId()).toBeNull();
    });

    it('should reject deferred join when connect-time join fails', async () => {
      client.connect();
      mockSocket.emit.mockImplementation(
        (event: string, _payload: unknown, callback?: (response: unknown) => void) => {
          if (event === 'join_channel' && callback) {
            callback({ success: false, error: 'Channel is full' });
          }
        }
      );

      const joinPromise = client.joinChannel('test-channel');
      const connectHandler = mockSocket.on.mock.calls.find(
        (c: unknown[]) => c[0] === 'connect'
      )?.[1];
      mockSocket.connected = true;
      connectHandler?.();

      await expect(joinPromise).rejects.toThrow('Channel is full');
    });

    it('should time out the deferred join if `connect` never fires', async () => {
      // Regression for the "unreachable relay → caller hangs forever" bug:
      // socket.io-client's `reconnection: true + reconnectionAttempts:
      // Infinity` means connect_error will retry internally and never
      // abort from its side. Without a watchdog the caller's await hangs.
      vi.useFakeTimers();
      try {
        client.connect();
        // Socket never transitions to connected; no `connect` handler fires.
        const joinPromise = client.joinChannel('test-channel');
        // Attach a handler so vitest doesn't warn about unhandled rejection
        // while we're advancing the clock.
        const caught = joinPromise.catch((e: unknown) => e);
        await vi.advanceTimersByTimeAsync(21000);
        const err = await caught;
        expect(err).toHaveProperty('message', expect.stringMatching(/timed out/i));
        expect(client.getChannelId()).toBeNull();
        expect(mockSocket.disconnect).toHaveBeenCalledOnce();

        const connectHandler = mockSocket.on.mock.calls.find(
          (call: unknown[]) => call[0] === 'connect'
        )?.[1];
        mockSocket.connected = true;
        connectHandler?.();
        expect(mockSocket.emit).not.toHaveBeenCalledWith(
          'join_channel',
          expect.anything(),
          expect.anything()
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it('should time out when a connected relay never acknowledges the join', async () => {
      vi.useFakeTimers();
      try {
        client.connect();
        mockSocket.connected = true;
        mockSocket.emit.mockImplementation(() => undefined);

        const join = client.joinChannel('test-channel');
        const caught = join.catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(PENDING_JOIN_TIMEOUT_MS + 1);

        await expect(caught).resolves.toHaveProperty(
          'message',
          expect.stringMatching(/joinChannel acknowledgement timed out/i)
        );
        expect(client.getChannelId()).toBeNull();
        expect(mockSocket.emit).toHaveBeenCalledWith('leave_channel', {
          channelId: 'test-channel',
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it('should reject a connected join immediately when the channel is abandoned', async () => {
      client.connect();
      mockSocket.connected = true;
      mockSocket.emit.mockImplementation(() => undefined);

      const join = client.joinChannel('test-channel');
      const caught = join.catch((error: unknown) => error);
      client.leaveChannel();

      await expect(caught).resolves.toHaveProperty(
        'message',
        expect.stringMatching(/Channel left before join completed/i)
      );
    });

    it('should reject and abandon malformed relay join acknowledgements', async () => {
      client.connect();
      mockSocket.connected = true;
      mockSocket.emit.mockImplementation(
        (event: string, _payload: unknown, callback?: (response: unknown) => void) => {
          if (event === 'join_channel' && callback) callback(undefined);
        }
      );

      await expect(client.joinChannel('test-channel')).rejects.toThrow(
        'malformed join acknowledgement'
      );
      expect(client.getChannelId()).toBeNull();
    });

    it('should clear the watchdog when leaveChannel is called before the socket connects', async () => {
      vi.useFakeTimers();
      try {
        client.connect();
        const joinPromise = client.joinChannel('test-channel');
        const caught = joinPromise.catch((e: unknown) => e);
        // User abandons the pairing before connect fires.
        client.leaveChannel();
        const err = await caught;
        expect(err).toHaveProperty('message', expect.stringMatching(/Channel left/i));
        // Advance past the watchdog deadline - a lingering timer would
        // reject again and this test would fail on an unhandled promise.
        await vi.advanceTimersByTimeAsync(25000);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('sendMessage', () => {
    it('should reject when not connected', async () => {
      await expect(
        client.sendMessage({ id: 'chan', clientType: 'dapp', message: 'test' })
      ).rejects.toThrow('Socket not connected');
    });

    it('should send message when connected', async () => {
      client.connect();
      mockSocket.connected = true;

      mockSocket.emit.mockImplementation(
        (event: string, _payload: unknown, callback?: (response: unknown) => void) => {
          if (event === 'message' && callback) {
            callback({ success: true, buffered: false });
          }
        }
      );

      const result = await client.sendMessage({
        id: 'chan',
        clientType: 'dapp',
        message: 'encrypted-data',
      });
      expect(result).toEqual({ success: true, buffered: false });
    });

    it('should reject on send failure', async () => {
      client.connect();
      mockSocket.connected = true;

      mockSocket.emit.mockImplementation(
        (event: string, _payload: unknown, callback?: (response: unknown) => void) => {
          if (event === 'message' && callback) {
            callback({ success: false, error: 'Rate limit exceeded' });
          }
        }
      );

      await expect(
        client.sendMessage({ id: 'chan', clientType: 'dapp', message: 'test' })
      ).rejects.toThrow('Rate limit exceeded');
    });

    it.each([
      ['non-object', true],
      ['truthy success', { success: 1, buffered: false }],
      ['missing buffered', { success: true }],
      ['untyped buffered', { success: true, buffered: 'false' }],
    ])('rejects a malformed relay acknowledgement: %s', async (_name, response) => {
      client.connect();
      mockSocket.connected = true;
      mockSocket.emit.mockImplementation(
        (event: string, _payload: unknown, callback?: (response: unknown) => void) => {
          if (event === 'message' && callback) callback(response);
        }
      );

      await expect(
        client.sendMessage({ id: 'chan', clientType: 'dapp', message: 'test' })
      ).rejects.toThrow();
    });

    it('bounds relay-controlled send errors', async () => {
      client.connect();
      mockSocket.connected = true;
      mockSocket.emit.mockImplementation(
        (event: string, _payload: unknown, callback?: (response: unknown) => void) => {
          if (event === 'message' && callback) {
            callback({ success: false, error: 'x'.repeat(4096) });
          }
        }
      );

      const error = await client
        .sendMessage({ id: 'chan', clientType: 'dapp', message: 'test' })
        .catch((reason: unknown) => reason);
      assert(error instanceof Error);
      expect(error.message.length).toBe(512);
    });

    it('should reject after a bounded wait when the relay never acknowledges', async () => {
      vi.useFakeTimers();
      try {
        client.connect();
        mockSocket.connected = true;
        mockSocket.emit.mockImplementation(() => undefined);

        const send = client.sendMessage({ id: 'chan', clientType: 'dapp', message: 'test' });
        const caught = send.catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(MESSAGE_ACK_TIMEOUT_MS + 1);

        await expect(caught).resolves.toHaveProperty(
          'message',
          expect.stringMatching(/acknowledgement timed out/i)
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it('should reject an unacknowledged send immediately on disconnect', async () => {
      client.connect();
      mockSocket.connected = true;
      mockSocket.emit.mockImplementation(() => undefined);

      const send = client.sendMessage({ id: 'chan', clientType: 'dapp', message: 'test' });
      const caught = send.catch((error: unknown) => error);
      client.disconnect();

      await expect(caught).resolves.toHaveProperty(
        'message',
        expect.stringMatching(/disconnected before relay acknowledgement/i)
      );
    });
  });

  describe('leaveChannel', () => {
    it('should emit leave_channel and clear channelId', async () => {
      client.connect();
      mockSocket.connected = true;

      mockSocket.emit.mockImplementation(
        (event: string, _payload: unknown, callback?: (response: unknown) => void) => {
          if (event === 'join_channel' && callback) {
            callback({ success: true, bufferedMessages: [] });
          }
        }
      );

      await client.joinChannel('test-channel');
      client.leaveChannel();

      expect(mockSocket.emit).toHaveBeenCalledWith('leave_channel', { channelId: 'test-channel' });
      expect(client.getChannelId()).toBeNull();
    });
  });

  describe('disconnect', () => {
    it('should clean up socket on disconnect', () => {
      client.connect();
      client.disconnect();

      expect(mockSocket.removeAllListeners).toHaveBeenCalled();
      expect(mockSocket.disconnect).toHaveBeenCalled();
      expect(client.getChannelId()).toBeNull();
    });
  });

  describe('closeChannel', () => {
    async function joinChan(id: string): Promise<void> {
      mockSocket.emit.mockImplementation(
        (event: string, _payload: unknown, ack?: (r: unknown) => void) => {
          if (event === 'join_channel' && ack) ack({ success: true });
        }
      );
      client.connect();
      mockSocket.connected = true;
      await client.joinChannel(id);
      mockSocket.emit.mockReset();
    }

    it('should emit close_channel with an explicit channelId and resolve on ack', async () => {
      await joinChan('chan-close-1');
      mockSocket.emit.mockImplementation(
        (_event: string, _payload: unknown, ack?: (r: unknown) => void) => {
          if (ack) ack({ success: true, terminated: true });
        }
      );

      await expect(client.closeChannel()).resolves.toBe(true);

      expect(mockSocket.emit).toHaveBeenCalledWith(
        'close_channel',
        { channelId: 'chan-close-1' },
        expect.any(Function)
      );
      expect(client.getChannelId()).toBeNull();
    });

    it('should resolve after the bounded flush window when the relay never acks', async () => {
      await joinChan('chan-close-2');
      vi.useFakeTimers();
      try {
        mockSocket.emit.mockImplementation(() => undefined); // no ack
        const closed = client.closeChannel();
        await vi.advanceTimersByTimeAsync(700);
        await expect(closed).resolves.toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it('should resolve immediately without emitting when disconnected or unjoined', async () => {
      // never connected / no channel
      await expect(client.closeChannel()).resolves.toBe(false);
      expect(mockSocket.emit).not.toHaveBeenCalledWith(
        'close_channel',
        expect.anything(),
        expect.anything()
      );
    });

    it('does not report a relay rejection as a confirmed tombstone', async () => {
      await joinChan('chan-close-rejected');
      mockSocket.emit.mockImplementation(
        (_event: string, _payload: unknown, ack?: (r: unknown) => void) => {
          if (ack) ack({ success: false, error: 'Control rate limit exceeded' });
        }
      );

      await expect(client.closeChannel()).resolves.toBe(false);
    });

    it('does not treat a generic success acknowledgement as a confirmed tombstone', async () => {
      await joinChan('chan-close-unconfirmed');
      mockSocket.emit.mockImplementation(
        (_event: string, _payload: unknown, ack?: (r: unknown) => void) => {
          if (ack) ack({ success: true });
        }
      );

      await expect(client.closeChannel()).resolves.toBe(false);
    });
  });

  describe('relay redelivery', () => {
    const EPOCH = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';

    function joinWith(response: unknown): void {
      mockSocket.emit.mockImplementation(
        (event: string, _payload: unknown, callback?: (response: unknown) => void) => {
          if (event === 'join_channel' && callback) callback(response);
        }
      );
    }

    function hooks(onJoinAck = vi.fn((): 'applied' | 'legacy' | 'not-applied' | 'invalid' => 'applied')) {
      const claim = vi.fn(() => ({ epoch: EPOCH, last: 4 }));
      client.setDeliveryHooks({ claim, onJoinAck });
      return { claim, onJoinAck };
    }

    it('sends the claim on every join and nothing without hooks', async () => {
      client.connect();
      mockSocket.connected = true;
      joinWith({ success: true });
      await client.joinChannel('chan');
      hooks();
      await client.joinChannel('chan');

      const payloads = mockSocket.emit.mock.calls
        .filter((call) => call[0] === 'join_channel')
        .map((call) => call[1]);
      expect(payloads).toEqual([
        { channelId: 'chan', clientType: 'dapp' },
        { channelId: 'chan', clientType: 'dapp', redelivery: { v: 1, epoch: EPOCH, last: 4 } },
      ]);
    });

    it('hands the acknowledgement and the list to the owner synchronously and empties the result', async () => {
      client.connect();
      mockSocket.connected = true;
      const listed = [{ id: 'chan', clientType: 'wallet', message: 'x' }];
      joinWith({ success: true, bufferedMessages: listed, redelivery: { v: 1, epoch: EPOCH, through: 6 } });
      const order: string[] = [];
      const { onJoinAck } = hooks(
        vi.fn((): 'applied' => {
          order.push('hook');
          return 'applied';
        })
      );

      const joined = client.joinChannel('chan').then((result) => {
        order.push('resolved');
        return result;
      });
      const result = await joined;

      expect(onJoinAck).toHaveBeenCalledExactlyOnceWith('chan', { epoch: EPOCH, through: 6 }, listed);
      expect(order).toEqual(['hook', 'resolved']);
      expect(result.bufferedMessages).toEqual([]);
      expect(result.redelivery).toEqual({ epoch: EPOCH, through: 6 });
    });

    it('keeps the list for the caller when the owner does not take it, and for a legacy relay', async () => {
      client.connect();
      mockSocket.connected = true;
      const listed = [{ id: 'chan', clientType: 'wallet', message: 'x' }];
      joinWith({ success: true, bufferedMessages: listed });
      const { onJoinAck } = hooks(vi.fn((): 'legacy' => 'legacy'));

      const result = await client.joinChannel('chan');

      expect(onJoinAck).toHaveBeenCalledExactlyOnceWith('chan', null, listed);
      expect(result.bufferedMessages).toEqual(listed);
      expect(result.redelivery).toBeUndefined();
    });

    it.each([
      ['wrong version', { v: 2, epoch: EPOCH, through: 1 }],
      ['bad epoch', { v: 1, epoch: 'not valid!', through: 1 }],
      ['negative number', { v: 1, epoch: EPOCH, through: -1 }],
      ['fractional number', { v: 1, epoch: EPOCH, through: 1.5 }],
      ['not an object', 'yes'],
    ])('fails the join for a malformed redelivery field: %s', async (_name, redelivery) => {
      client.connect();
      mockSocket.connected = true;
      joinWith({ success: true, redelivery });
      const { onJoinAck } = hooks();

      await expect(client.joinChannel('chan')).rejects.toThrow('invalid redelivery');
      expect(onJoinAck).not.toHaveBeenCalled();
    });

    it('confirms through the relay event, never twice for one number, and only while active', async () => {
      client.connect();
      mockSocket.connected = true;
      joinWith({ success: true, redelivery: { v: 1, epoch: EPOCH, through: 2 } });
      hooks();
      expect(client.confirmDelivery('chan', EPOCH, 3)).toBe(false);
      await client.joinChannel('chan');
      mockSocket.emit.mockClear();

      expect(client.confirmDelivery('chan', EPOCH, 2)).toBe(false);
      expect(client.confirmDelivery('chan', EPOCH, 5)).toBe(true);
      expect(client.confirmDelivery('chan', EPOCH, 5)).toBe(false);
      expect(client.confirmDelivery('other', EPOCH, 9)).toBe(false);
      expect(mockSocket.emit).toHaveBeenCalledExactlyOnceWith('delivery_ack', {
        channelId: 'chan',
        epoch: EPOCH,
        through: 5,
      });

      const disconnected = mockSocket.on.mock.calls.find((c) => c[0] === 'disconnect')?.[1];
      disconnected?.('transport close');
      expect(client.confirmDelivery('chan', EPOCH, 6)).toBe(false);
    });

    it('drops a numbered message before the join answer was applied and passes unnumbered ones', async () => {
      client.connect();
      const received: unknown[] = [];
      client.on('message', (data) => received.push(data));
      const handler = mockSocket.on.mock.calls.find((c) => c[0] === 'message')?.[1];
      assert(handler);
      mockSocket.connected = true;
      joinWith({ success: true, redelivery: { v: 1, epoch: EPOCH, through: 0 } });
      hooks();

      handler({ id: 'chan', deliveryEpoch: EPOCH, deliveryNumber: 1, message: 'early' });
      handler({ id: 'chan', message: 'plain' });
      await client.joinChannel('chan');
      handler({ id: 'chan', deliveryEpoch: EPOCH, deliveryNumber: 2, message: 'after' });
      handler({ id: 'other', deliveryEpoch: EPOCH, deliveryNumber: 3, message: 'other channel' });

      expect(received).toEqual([
        { id: 'chan', message: 'plain' },
        { id: 'chan', deliveryEpoch: EPOCH, deliveryNumber: 2, message: 'after' },
      ]);
    });

    it('does not apply a join answer that arrives after the join timed out', async () => {
      vi.useFakeTimers();
      try {
        client.connect();
        const received: unknown[] = [];
        client.on('message', (data) => received.push(data));
        const handler = mockSocket.on.mock.calls.find((c) => c[0] === 'message')?.[1];
        assert(handler);
        mockSocket.connected = true;
        let lateAck: ((response: unknown) => void) | undefined;
        mockSocket.emit.mockImplementation(
          (event: string, _payload: unknown, callback?: (response: unknown) => void) => {
            if (event === 'join_channel') lateAck = callback;
          }
        );
        const { onJoinAck } = hooks();

        const joined = client.joinChannel('chan').catch((err: unknown) => err);
        await vi.advanceTimersByTimeAsync(PENDING_JOIN_TIMEOUT_MS + 10);
        expect(await joined).toBeInstanceOf(Error);
        lateAck?.({ success: true, redelivery: { v: 1, epoch: EPOCH, through: 0 } });
        handler({ id: 'chan', deliveryEpoch: EPOCH, deliveryNumber: 1, message: 'live' });

        expect(onJoinAck).not.toHaveBeenCalled();
        expect(received).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    });

    it('fails the join when the owner reports an invalid list', async () => {
      client.connect();
      mockSocket.connected = true;
      joinWith({ success: true, redelivery: { v: 1, epoch: EPOCH, through: 0 } });
      client.setDeliveryHooks({
        claim: () => ({ epoch: null, last: 0 }),
        onJoinAck: () => 'invalid',
      });

      await expect(client.joinChannel('chan')).rejects.toThrow('invalid redelivery list');
      expect(client.confirmDelivery('chan', EPOCH, 1)).toBe(false);
    });

    it('resolves a not-applied join with an empty list, keeps numbered frames dropped and confirms nothing', async () => {
      client.connect();
      const received: unknown[] = [];
      client.on('message', (data) => received.push(data));
      const handler = mockSocket.on.mock.calls.find((c) => c[0] === 'message')?.[1];
      assert(handler);
      mockSocket.connected = true;
      const listed = [{ id: 'chan', clientType: 'wallet', message: 'x' }];
      joinWith({
        success: true,
        bufferedMessages: listed,
        redelivery: { v: 1, epoch: EPOCH, through: 0 },
      });
      hooks(vi.fn((): 'not-applied' => 'not-applied'));

      const result = await client.joinChannel('chan');
      handler({ id: 'chan', deliveryEpoch: EPOCH, deliveryNumber: 1, message: 'live' });

      expect(result.bufferedMessages).toEqual([]);
      expect(result.redelivery).toBeUndefined();
      expect(client.isMember('chan')).toBe(true);
      expect(client.isJoinApplied('chan')).toBe(false);
      expect(received).toEqual([]);
      expect(client.confirmDelivery('chan', EPOCH, 1)).toBe(false);
    });

    it('treats a hook that throws as not applied', async () => {
      client.connect();
      mockSocket.connected = true;
      joinWith({ success: true, redelivery: { v: 1, epoch: EPOCH, through: 0 } });
      hooks(
        vi.fn((): 'applied' => {
          throw new Error('hook bug');
        })
      );

      const result = await client.joinChannel('chan');

      expect(result.bufferedMessages).toEqual([]);
      expect(client.isJoinApplied('chan')).toBe(false);
    });

    it('hands the list of an answer without redelivery to the caller and lets live frames flow', async () => {
      client.connect();
      const received: unknown[] = [];
      client.on('message', (data) => received.push(data));
      const handler = mockSocket.on.mock.calls.find((c) => c[0] === 'message')?.[1];
      assert(handler);
      mockSocket.connected = true;
      const listed = [{ id: 'chan', clientType: 'wallet', message: 'buffered' }];
      joinWith({ success: true, bufferedMessages: listed });
      hooks(vi.fn((): 'legacy' => 'legacy'));

      const result = await client.joinChannel('chan');
      handler({ id: 'chan', clientType: 'wallet', message: 'live' });

      expect(result.bufferedMessages).toEqual(listed);
      expect(client.isJoinApplied('chan')).toBe(true);
      expect(received).toEqual([{ id: 'chan', clientType: 'wallet', message: 'live' }]);
    });

    it('reports membership only after the relay acknowledged the join and drops it with the transport', async () => {
      client.connect();
      mockSocket.connected = true;
      let answer: ((response: unknown) => void) | undefined;
      mockSocket.emit.mockImplementation(
        (event: string, _payload: unknown, callback?: (response: unknown) => void) => {
          if (event === 'join_channel') answer = callback;
        }
      );

      const joined = client.joinChannel('chan');
      // The channel id is set, the relay has not answered.
      expect(client.getChannelId()).toBe('chan');
      expect(client.isMember('chan')).toBe(false);
      expect(client.isJoinInFlight()).toBe(true);
      let settled = false;
      void client.whenJoinSettled().then(() => {
        settled = true;
      });
      await Promise.resolve();
      expect(settled).toBe(false);

      answer?.({ success: true });
      await joined;
      await Promise.resolve();

      expect(client.isMember('chan')).toBe(true);
      expect(client.isJoinInFlight()).toBe(false);
      expect(settled).toBe(true);
      const disconnected = mockSocket.on.mock.calls.find((c) => c[0] === 'disconnect')?.[1];
      disconnected?.('transport close');
      expect(client.isMember('chan')).toBe(false);
    });

    it.each([
      ['disconnect()', (c: SocketClient) => { c.disconnect(); }],
      ['closeChannel()', (c: SocketClient) => { void c.closeChannel(); }],
      ['leaveChannel()', (c: SocketClient) => { c.leaveChannel(); }],
    ])('wakes a waiter when %s ends a join that only waited for the connection', async (_name, end) => {
      client.connect();
      mockSocket.connected = false;
      const joined = client.joinChannel('chan').catch((err: unknown) => err);
      expect(client.isJoinInFlight()).toBe(true);
      let woke = false;
      void client.whenJoinSettled().then(() => {
        woke = true;
      });
      await Promise.resolve();
      expect(woke).toBe(false);

      end(client);
      await joined;
      await Promise.resolve();

      expect(woke).toBe(true);
      expect(client.isJoinInFlight()).toBe(false);
    });

    it('does not confirm after a join that carried no redelivery', async () => {
      client.connect();
      mockSocket.connected = true;
      joinWith({ success: true });
      hooks(vi.fn((): 'legacy' => 'legacy'));
      await client.joinChannel('chan');

      expect(client.confirmDelivery('chan', EPOCH, 1)).toBe(false);
    });
  });
});
