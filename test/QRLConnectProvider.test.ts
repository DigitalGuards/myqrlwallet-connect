import { describe, it, expect, assert, vi, beforeEach, afterEach } from 'vitest';
import EventEmitter from 'eventemitter3';
import {
  ConnectionStatus,
  isQrlConnectTheme,
  QRL_CONNECT_THEMES,
  ResponseLostError,
  type QrlConnectTheme,
} from '../src/types.js';
import { isCurrentQrlAddress, REQUEST_TIMEOUT_MS } from '../src/config.js';
import type { ConnectionManager } from '../src/ConnectionManager.js';
import { at } from './helpers.js';
import { malformed } from './helpers/malformed.js';

const ADDRESS_A = `Q${'a'.repeat(128)}`;
const ADDRESS_B = `Q${'b'.repeat(128)}`;
const ADDRESS_1 = `Q${'1'.repeat(128)}`;

// Mock the platform helpers so the wallet-wake redirect can be asserted
// without a browser environment (and without actually navigating anywhere).
const platformMocks = vi.hoisted(() => ({
  isMobileBrowser: vi.fn((): boolean => false),
  attemptWalletRedirect: vi.fn((): Promise<boolean> => Promise.resolve(true)),
}));

vi.mock('../src/utils/platform.js', () => ({
  isMobileBrowser: platformMocks.isMobileBrowser,
  attemptWalletRedirect: platformMocks.attemptWalletRedirect,
  getAppStoreUrl: vi.fn(() => 'https://example.invalid/store'),
}));

// Track all mock instances
let latestMockCM: MockConnectionManager;

class MockConnectionManager extends EventEmitter {
  status = ConnectionStatus.DISCONNECTED;
  accounts: string[] = [];
  chainId = '0x0';
  channelId = 'mock-channel';
  paired = false;
  walletPresent = false;
  reason: 'session_not_restorable' | 'wallet_away' | 'owned_by_another_tab' | null = null;
  resume = vi.fn();
  getDisconnectReason() {
    return this.reason;
  }
  getStatus() {
    return this.status;
  }
  getAccounts() {
    return this.accounts;
  }
  getChainId() {
    return this.chainId;
  }
  getChannelId() {
    return this.channelId;
  }
  isPaired() {
    return this.paired;
  }
  isWalletPresent() {
    return this.walletPresent;
  }
  getConnectionURI = vi.fn().mockResolvedValue('qrlconnect://?channelId=mock');
  authorizeAccounts = vi.fn((value: unknown) => {
    if (!Array.isArray(value) || value.length !== 1) throw new Error('invalid accounts');
    const accounts: string[] = [];
    for (const account of value) {
      if (!isCurrentQrlAddress(account)) {
        throw new Error('invalid accounts');
      }
      accounts.push(account);
    }
    this.accounts = accounts;
    return Promise.resolve([...this.accounts]);
  });
  sendJsonRpc = vi.fn<ConnectionManager['sendJsonRpc']>().mockResolvedValue(undefined);
  ensureChannelJoined = vi.fn().mockResolvedValue(false);
  hasStoredSession = vi.fn().mockReturnValue(false);
  reconnect = vi.fn().mockResolvedValue(false);
  resetForNewChannel = vi.fn().mockResolvedValue(undefined);
  disconnect = vi.fn().mockResolvedValue(undefined);
}

vi.mock('../src/ConnectionManager.js', () => ({
  ConnectionManager: vi.fn().mockImplementation(function (..._args: unknown[]) {
    latestMockCM = new MockConnectionManager();
    return latestMockCM;
  }),
}));

import { QRLConnectProvider } from '../src/QRLConnectProvider.js';
import type { LateResponse, ProviderEvents, QRLConnectOptions } from '../src/types.js';

describe('QRLConnectProvider', () => {
  let provider: QRLConnectProvider;
  let mockCM: MockConnectionManager;
  const authorizedAccount = ADDRESS_A;
  const recipientAccount = ADDRESS_B;
  const defaultOptions: QRLConnectOptions = {
    dappMetadata: { name: 'Test DApp', url: 'https://test.com' },
    autoReconnect: false,
  };

  beforeEach(() => {
    provider = new QRLConnectProvider(defaultOptions);
    mockCM = latestMockCM;
    // Most request tests exercise post-approval behavior. Tests covering the
    // fresh-pairing boundary clear this explicitly.
    mockCM.accounts = [authorizedAccount];
  });

  afterEach(() => {
    void provider.disconnect();
    vi.clearAllMocks();
  });

  describe('constructor', () => {
    it('supports requests and disconnect when the browser denies access to its storage getter', async () => {
      vi.stubGlobal('localStorage', undefined);
      Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        get() {
          throw new DOMException('Storage access denied', 'SecurityError');
        },
      });
      try {
        const storageDeniedProvider = new QRLConnectProvider(defaultOptions);
        const cm = latestMockCM;
        cm.status = ConnectionStatus.CONNECTED;
        cm.accounts = [authorizedAccount];
        const result = storageDeniedProvider.request({
          method: 'qrl_signMessage',
          params: [authorizedAccount, '0x00'],
        });
        const sent = at(cm.sendJsonRpc.mock.calls, 0)[0];
        cm.emit('jsonrpc_response', { jsonrpc: '2.0', id: sent.id, result: 'signed' });
        await expect(result).resolves.toBe('signed');
        await expect(storageDeniedProvider.disconnect()).resolves.toBeUndefined();
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('should set isQRLConnect flag', () => {
      expect(provider.isQRLConnect).toBe(true);
    });

    it('should start disconnected', () => {
      expect(provider.getStatus()).toBe(ConnectionStatus.DISCONNECTED);
    });

    it('should return empty accounts initially', () => {
      mockCM.accounts = [];
      expect(provider.getAccounts()).toEqual([]);
    });

    it('installs each connection listener exactly once', () => {
      expect(mockCM.listenerCount('status_changed')).toBe(1);
      expect(mockCM.listenerCount('accounts_changed')).toBe(1);
      expect(mockCM.listenerCount('jsonrpc_response')).toBe(1);
    });
  });

  describe('getConnectionURI', () => {
    it('should delegate to ConnectionManager', async () => {
      const uri = await provider.getConnectionURI();
      expect(uri).toBe('qrlconnect://?channelId=mock');
      expect(mockCM.getConnectionURI).toHaveBeenCalledOnce();
    });

    it('should cancel active and queued approvals before rotating the channel', async () => {
      mockCM.status = ConnectionStatus.CONNECTED;

      const active = provider.request({
        method: 'qrl_sendTransaction',
        params: [{ from: authorizedAccount, to: recipientAccount, value: '0x0' }],
      });
      const queued = provider.request({
        method: 'qrl_signMessage',
        params: [ADDRESS_A, '0x00'],
      });
      expect(mockCM.sendJsonRpc).toHaveBeenCalledOnce();

      await provider.getConnectionURI();

      await expect(active).rejects.toThrow('Connection reset');
      await expect(queued).rejects.toThrow('Connection reset');
      expect(mockCM.sendJsonRpc).toHaveBeenCalledOnce();

      // Once the replacement pairing is ready, a fresh approval owns the
      // serial slot and no request from the retired wallet crosses into it.
      const fresh = provider.request({
        method: 'qrl_signMessage',
        params: [authorizedAccount, '0x02'],
      });
      expect(mockCM.sendJsonRpc).toHaveBeenCalledTimes(2);
      const sent = at(mockCM.sendJsonRpc.mock.calls, 1)[0];
      mockCM.emit('jsonrpc_response', { jsonrpc: '2.0', id: sent.id, result: '0xsigned' });
      await expect(fresh).resolves.toBe('0xsigned');
    });

    it('should reject concurrent URI rotations', async () => {
      let finishRotation!: (uri: string) => void;
      mockCM.getConnectionURI.mockImplementationOnce(
        () =>
          new Promise<string>((resolve) => {
            finishRotation = resolve;
          })
      );

      const first = provider.getConnectionURI();
      await expect(provider.getConnectionURI()).rejects.toThrow(
        'Connection lifecycle transition is already in progress'
      );
      expect(mockCM.getConnectionURI).toHaveBeenCalledOnce();

      finishRotation('qrlconnect://?channelId=replacement');
      await expect(first).resolves.toBe('qrlconnect://?channelId=replacement');
    });
  });

  describe('request - local methods', () => {
    it('should handle qrl_chainId locally', async () => {
      mockCM.chainId = '0x1';
      const result = await provider.request({ method: 'qrl_chainId' });
      expect(result).toBe('0x1');
      expect(mockCM.sendJsonRpc).not.toHaveBeenCalled();
    });

    it('should return cached accounts for qrl_accounts', async () => {
      mockCM.accounts = [ADDRESS_1];
      const result = await provider.request({ method: 'qrl_accounts' });
      expect(result).toEqual([ADDRESS_1]);
      expect(mockCM.sendJsonRpc).not.toHaveBeenCalled();
    });

    it('returns an empty qrl_accounts result locally before approval', async () => {
      mockCM.accounts = [];
      await expect(provider.request({ method: 'qrl_accounts' })).resolves.toEqual([]);
      expect(mockCM.sendJsonRpc).not.toHaveBeenCalled();
    });
  });

  describe('request - remote methods', () => {
    it.each(['qrl_sendTransaction', 'qrl_signTransaction'])(
      'preserves a matching explicit chain on %s',
      async (method) => {
        mockCM.status = ConnectionStatus.CONNECTED;
        mockCM.chainId = '0x301825';
        const tx = { from: authorizedAccount, to: recipientAccount, chainId: '0x301825' };
        const pending = provider.request({ method, params: [tx] });
        tx.chainId = '0x1';
        const wire = at(mockCM.sendJsonRpc.mock.calls, 0)[0];
        assert(wire.params !== undefined);
        const transaction = at(wire.params, 0);
        assert(typeof transaction === 'object' && transaction !== null && 'chainId' in transaction);
        expect(transaction.chainId).toBe('0x301825');
        mockCM.emit('jsonrpc_response', { jsonrpc: '2.0', id: wire.id, result: '0xtx' });
        await expect(pending).resolves.toBe('0xtx');
      }
    );

    it.each(['0x1', '0x0', '0x0301825', '3151909', 3151909, null, `0x${'1'.repeat(65)}`])(
      'rejects a mismatching or malformed transaction chain %s before transport',
      async (chainId) => {
        mockCM.status = ConnectionStatus.CONNECTED;
        mockCM.chainId = '0x301825';
        await expect(
          provider.request({
            method: 'qrl_sendTransaction',
            params: [{ from: authorizedAccount, to: recipientAccount, chainId }],
          })
        ).rejects.toThrow(/chainId/);
        expect(mockCM.sendJsonRpc).not.toHaveBeenCalled();
      }
    );

    it('rechecks the declared chain after waiting behind another approval', async () => {
      mockCM.status = ConnectionStatus.CONNECTED;
      mockCM.chainId = '0x301825';
      const first = provider.request({
        method: 'qrl_signMessage',
        params: [authorizedAccount, '0x00'],
      });
      const queued = provider.request({
        method: 'qrl_sendTransaction',
        params: [{ from: authorizedAccount, to: recipientAccount, chainId: '0x301825' }],
      });
      const rejected = expect(queued).rejects.toThrow('chainId does not match');
      mockCM.chainId = '0x1';
      const wire = at(mockCM.sendJsonRpc.mock.calls, 0)[0];
      mockCM.emit('jsonrpc_response', { jsonrpc: '2.0', id: wire.id, result: '0xsigned' });
      await first;
      await rejected;
      expect(mockCM.sendJsonRpc).toHaveBeenCalledOnce();
    });

    it('rechecks the declared chain after channel rejoin', async () => {
      mockCM.status = ConnectionStatus.DISCONNECTED;
      mockCM.chainId = '0x301825';
      mockCM.ensureChannelJoined.mockImplementationOnce(() => {
        mockCM.chainId = '0x1';
        return Promise.resolve(true);
      });
      await expect(
        provider.request({
          method: 'qrl_signTransaction',
          params: [{ from: authorizedAccount, to: recipientAccount, chainId: '0x301825' }],
        })
      ).rejects.toThrow('chainId does not match');
      expect(mockCM.sendJsonRpc).not.toHaveBeenCalled();
    });

    it.each<[string, unknown[]]>([
      ['qrl_sendTransaction', [{ to: authorizedAccount, value: '0x0' }]],
      ['qrl_signTransaction', [{ from: authorizedAccount, to: authorizedAccount }]],
      ['qrl_signMessage', [authorizedAccount, '0x00']],
      [
        'qrl_signTypedData',
        [
          authorizedAccount,
          {
            types: {
              QRLDomain: [{ name: 'name', type: 'string' }],
              Payload: [{ name: 'value', type: 'uint8' }],
            },
            primaryType: 'Payload',
            domain: { name: 'Authorization test' },
            message: { value: 1 },
          },
        ],
      ],
    ])('rejects %s locally before account approval', async (method, params) => {
      mockCM.status = ConnectionStatus.CONNECTED;
      mockCM.paired = true;
      mockCM.accounts = [];

      await expect(provider.request({ method, params })).rejects.toThrow(
        'call qrl_requestAccounts first'
      );
      expect(mockCM.sendJsonRpc).not.toHaveBeenCalled();
    });

    it('should throw when not connected', async () => {
      await expect(
        provider.request({ method: 'qrl_getBalance', params: ['Q1234', 'latest'] })
      ).rejects.toThrow('Not connected to QRL Wallet');
    });

    it('should throw for unsupported methods', async () => {
      await expect(provider.request({ method: 'invalid_method' })).rejects.toThrow(
        'Unsupported method: invalid_method'
      );
    });

    it('rejects malformed or oversized method names before policy lookup', async () => {
      mockCM.status = ConnectionStatus.CONNECTED;

      await expect(provider.request({ method: 'x'.repeat(129) })).rejects.toThrow(
        'Invalid JSON-RPC method'
      );
      await expect(provider.request({ method: 'qrl method' })).rejects.toThrow(
        'Invalid JSON-RPC method'
      );
      expect(mockCM.sendJsonRpc).not.toHaveBeenCalled();
    });

    it.each([
      'qrl_sendRawTransaction',
      'wallet_addQrlChain',
      'qrl_newFilter',
      'qrl_mining',
      'qrl_signArbitraryPayload',
      'wallet_signArbitraryPayload',
    ])('should fail closed for signing or broadcast method %s', async (method) => {
      mockCM.status = ConnectionStatus.CONNECTED;

      await expect(provider.request({ method, params: ['0xdeadbeef'] })).rejects.toThrow(
        `Unsupported method: ${method}`
      );
      expect(mockCM.sendJsonRpc).not.toHaveBeenCalled();
    });

    it('should send JSON-RPC to wallet when connected', async () => {
      mockCM.status = ConnectionStatus.CONNECTED;

      const requestPromise = provider.request({
        method: 'qrl_getBalance',
        params: ['Q1234', 'latest'],
      });

      expect(mockCM.sendJsonRpc).toHaveBeenCalledWith(
        expect.objectContaining({
          jsonrpc: '2.0',
          method: 'qrl_getBalance',
          params: ['Q1234', 'latest'],
        })
      );

      // Simulate response from wallet
      const sentRequest = at(mockCM.sendJsonRpc.mock.calls, 0)[0];
      mockCM.emit('jsonrpc_response', {
        jsonrpc: '2.0',
        id: sentRequest.id,
        result: '0x1000',
      });

      const result = await requestPromise;
      expect(result).toBe('0x1000');
    });

    it('should snapshot unrestricted params before caller mutation', async () => {
      mockCM.status = ConnectionStatus.CONNECTED;
      const call = { to: 'Q1111', data: '0x01' };
      const params = [call, 'latest'];

      const requestPromise = provider.request({ method: 'qrl_call', params });
      const sentRequest = at(mockCM.sendJsonRpc.mock.calls, 0)[0];
      call.data = '0x02';
      params.push('mutated');

      expect(sentRequest.params).toEqual([{ to: 'Q1111', data: '0x01' }, 'latest']);
      mockCM.emit('jsonrpc_response', {
        jsonrpc: '2.0',
        id: sentRequest.id,
        result: '0xresult',
      });
      await expect(requestPromise).resolves.toBe('0xresult');
    });

    it('should reject on error response', async () => {
      mockCM.status = ConnectionStatus.CONNECTED;

      const requestPromise = provider.request({
        method: 'qrl_sendTransaction',
        params: [{ from: authorizedAccount, to: recipientAccount, value: '0x0' }],
      });

      const sentRequest = at(mockCM.sendJsonRpc.mock.calls, 0)[0];
      mockCM.emit('jsonrpc_response', {
        jsonrpc: '2.0',
        id: sentRequest.id,
        error: { code: -32000, message: 'User rejected' },
      });

      await expect(requestPromise).rejects.toThrow('User rejected');
    });

    it.each([4001, 4902, -32000])(
      'preserves wallet error code %i and its data for dApp recovery',
      async (code) => {
        mockCM.status = ConnectionStatus.CONNECTED;
        const result = provider.request({
          method: 'wallet_switchQrlChain',
          params: [{ chainId: '0x539' }],
        });
        const sent = at(mockCM.sendJsonRpc.mock.calls, 0)[0];
        const error = { code, message: 'Wallet declined request', data: { chainId: '0x539' } };
        mockCM.emit('jsonrpc_response', { jsonrpc: '2.0', id: sent.id, error });
        await expect(result).rejects.toMatchObject(error);
        await expect(result).rejects.toBeInstanceOf(Error);
      }
    );

    it('should serialize approval-bound requests by request id', async () => {
      mockCM.status = ConnectionStatus.CONNECTED;

      const first = provider.request({
        method: 'qrl_sendTransaction',
        params: [{ from: authorizedAccount, to: recipientAccount, value: '0x0' }],
      });
      const second = provider.request({
        method: 'qrl_signMessage',
        params: [ADDRESS_A, '0x00'],
      });

      expect(mockCM.sendJsonRpc).toHaveBeenCalledTimes(1);
      const firstWire = at(mockCM.sendJsonRpc.mock.calls, 0)[0];
      mockCM.emit('jsonrpc_response', {
        jsonrpc: '2.0',
        id: firstWire.id,
        result: '0xhash',
      });
      await expect(first).resolves.toBe('0xhash');

      await vi.waitFor(() => {
        expect(mockCM.sendJsonRpc).toHaveBeenCalledTimes(2);
      });
      const secondWire = at(mockCM.sendJsonRpc.mock.calls, 1)[0];
      expect(secondWire.method).toBe('qrl_signMessage');
      expect(secondWire.id).not.toBe(firstWire.id);
      mockCM.emit('jsonrpc_response', {
        jsonrpc: '2.0',
        id: secondWire.id,
        result: { signature: '0xsig' },
      });
      await expect(second).resolves.toEqual({ signature: '0xsig' });
    });

    it('should reject a false-success chain switch response', async () => {
      mockCM.status = ConnectionStatus.CONNECTED;
      mockCM.chainId = '0x1';

      const switched = provider.request({
        method: 'wallet_switchQrlChain',
        params: [{ chainId: '0x539' }],
      });
      const wire = at(mockCM.sendJsonRpc.mock.calls, 0)[0];
      mockCM.emit('jsonrpc_response', { jsonrpc: '2.0', id: wire.id, result: null });

      await expect(switched).rejects.toThrow('did not switch to requested chain 0x539');
    });

    it('should accept a chain switch only after wallet state reflects the target', async () => {
      mockCM.status = ConnectionStatus.CONNECTED;
      mockCM.chainId = '0x539';

      const switched = provider.request({
        method: 'wallet_switchQrlChain',
        params: [{ chainId: '0x0539' }],
      });
      const wire = at(mockCM.sendJsonRpc.mock.calls, 0)[0];
      mockCM.emit('jsonrpc_response', { jsonrpc: '2.0', id: wire.id, result: null });

      await expect(switched).resolves.toBeNull();
    });

    it('should bind the chain-switch postcondition before caller params can change', async () => {
      mockCM.status = ConnectionStatus.CONNECTED;
      mockCM.chainId = '0x1';
      const chain = { chainId: '0x539' };
      const params = [chain];

      const switched = provider.request({ method: 'wallet_switchQrlChain', params });
      const wire = at(mockCM.sendJsonRpc.mock.calls, 0)[0];
      chain.chainId = '0x1';
      expect(wire.params).toEqual([{ chainId: '0x539' }]);
      mockCM.emit('jsonrpc_response', { jsonrpc: '2.0', id: wire.id, result: null });

      await expect(switched).rejects.toThrow('did not switch to requested chain 0x539');
    });

    it('should settle and advance the restricted queue after switch params are mutated', async () => {
      mockCM.status = ConnectionStatus.CONNECTED;
      mockCM.chainId = '0x539';
      const chain = { chainId: '0x539' };
      const params = [chain];

      const switched = provider.request({ method: 'wallet_switchQrlChain', params });
      const next = provider.request({
        method: 'qrl_sendTransaction',
        params: [{ from: authorizedAccount, to: recipientAccount, value: '0x0' }],
      });
      const switchWire = at(mockCM.sendJsonRpc.mock.calls, 0)[0];
      chain.chainId = 'malformed-after-send';

      expect(() =>
        mockCM.emit('jsonrpc_response', {
          jsonrpc: '2.0',
          id: switchWire.id,
          result: null,
        })
      ).not.toThrow();
      await expect(switched).resolves.toBeNull();

      await vi.waitFor(() => {
        expect(mockCM.sendJsonRpc).toHaveBeenCalledTimes(2);
      });
      const nextWire = at(mockCM.sendJsonRpc.mock.calls, 1)[0];
      mockCM.emit('jsonrpc_response', {
        jsonrpc: '2.0',
        id: nextWire.id,
        result: '0xhash',
      });
      await expect(next).resolves.toBe('0xhash');
    });

    it('should clean up and advance the restricted queue after a synchronous send failure', async () => {
      mockCM.status = ConnectionStatus.CONNECTED;
      mockCM.sendJsonRpc.mockImplementationOnce(() => {
        throw new Error('session changed before send');
      });

      const failed = provider.request({
        method: 'qrl_sendTransaction',
        params: [{ from: authorizedAccount, to: recipientAccount, value: '0x0' }],
      });
      const next = provider.request({
        method: 'qrl_signMessage',
        params: [ADDRESS_A, '0x00'],
      });

      await expect(failed).rejects.toThrow('session changed before send');
      await vi.waitFor(() => {
        expect(mockCM.sendJsonRpc).toHaveBeenCalledTimes(2);
      });
      const nextWire = at(mockCM.sendJsonRpc.mock.calls, 1)[0];
      mockCM.emit('jsonrpc_response', {
        jsonrpc: '2.0',
        id: nextWire.id,
        result: { signature: '0xsig' },
      });
      await expect(next).resolves.toEqual({ signature: '0xsig' });
    });

    it('sends QIP-55 typed data to the wallet (QRL-SIGN-TYPED-v2)', async () => {
      mockCM.status = ConnectionStatus.CONNECTED;
      const payload = {
        types: {
          QRLDomain: [{ name: 'name', type: 'string' }],
          Payload: [{ name: 'account', type: 'address' }],
        },
        primaryType: 'Payload',
        domain: { name: 'Security test' },
        message: { account: ADDRESS_A },
      };

      const pending = provider.request({
        method: 'qrl_signTypedData',
        params: [ADDRESS_A, payload],
      });
      await vi.waitFor(() => {
        expect(mockCM.sendJsonRpc).toHaveBeenCalledTimes(1);
      });
      const wire = at(mockCM.sendJsonRpc.mock.calls, 0)[0];
      expect(wire.method).toBe('qrl_signTypedData');
      expect(wire.params).toEqual([ADDRESS_A, payload]);
      mockCM.emit('jsonrpc_response', { jsonrpc: '2.0', id: wire.id, result: { signed: true } });
      await expect(pending).resolves.toEqual({ signed: true });
    });

    it('should enforce current Q-address and message-size rules before signing', async () => {
      mockCM.status = ConnectionStatus.CONNECTED;

      await expect(
        provider.request({ method: 'qrl_signMessage', params: ['Q1234', '0x00'] })
      ).rejects.toThrow('valid Q-address signer');
      await expect(
        provider.request({
          method: 'qrl_signMessage',
          params: [ADDRESS_A, `0x${'00'.repeat(16 * 1024 + 1)}`],
        })
      ).rejects.toThrow('bounded 0x-prefixed bytes');
      expect(mockCM.sendJsonRpc).not.toHaveBeenCalled();
    });

    it('binds explicit signers and transaction from fields to the authorized account', async () => {
      mockCM.status = ConnectionStatus.CONNECTED;
      const differentlyCased = `Q${'A'.repeat(128)}`;

      await expect(
        provider.request({ method: 'qrl_signMessage', params: [differentlyCased, '0x00'] })
      ).rejects.toThrow('signer is not the authorized account');
      await expect(
        provider.request({
          method: 'qrl_signTypedData',
          params: [
            differentlyCased,
            {
              types: {
                QRLDomain: [{ name: 'name', type: 'string' }],
                Payload: [{ name: 'value', type: 'uint8' }],
              },
              primaryType: 'Payload',
              domain: { name: 'Binding test' },
              message: { value: 1 },
            },
          ],
        })
      ).rejects.toThrow('signer is not the authorized account');
      await expect(
        provider.request({
          method: 'qrl_sendTransaction',
          params: [{ from: differentlyCased, to: recipientAccount }],
        })
      ).rejects.toThrow('from is not the authorized account');
      expect(mockCM.sendJsonRpc).not.toHaveBeenCalled();
    });

    it.each([
      ['missing from', { to: recipientAccount }],
      ['missing to', { from: authorizedAccount }],
      ['unknown field', { from: authorizedAccount, to: recipientAccount, nonce: '0x1' }],
      ['leading-zero value', { from: authorizedAccount, to: recipientAccount, value: '0x00' }],
      [
        'unsafe gas',
        { from: authorizedAccount, to: recipientAccount, gas: Number.MAX_SAFE_INTEGER + 1 },
      ],
      ['odd data', { from: authorizedAccount, to: recipientAccount, data: '0xabc' }],
    ])('rejects malformed transaction input: %s', async (_name, tx) => {
      mockCM.status = ConnectionStatus.CONNECTED;

      await expect(
        provider.request({ method: 'qrl_signTransaction', params: [tx] })
      ).rejects.toThrow();
      expect(mockCM.sendJsonRpc).not.toHaveBeenCalled();
    });

    it('rejects malformed typed data before it enters the restricted request queue', async () => {
      mockCM.status = ConnectionStatus.CONNECTED;
      const first = provider.request({
        method: 'qrl_sendTransaction',
        params: [{ from: authorizedAccount, to: recipientAccount, value: '0x0' }],
      });
      await expect(
        provider.request({
          method: 'qrl_signTypedData',
          params: [
            ADDRESS_A,
            {
              types: {
                QRLDomain: [{ name: 'name', type: 'string' }],
                Payload: [{ name: 'value', type: 'Missing' }],
              },
              primaryType: 'Payload',
              domain: { name: 'Security test' },
              message: { value: 1 },
            },
          ],
        })
      ).rejects.toThrow('unknown type');
      expect(mockCM.sendJsonRpc).toHaveBeenCalledTimes(1);

      const firstWire = at(mockCM.sendJsonRpc.mock.calls, 0)[0];
      mockCM.emit('jsonrpc_response', {
        jsonrpc: '2.0',
        id: firstWire.id,
        result: '0xhash',
      });
      await expect(first).resolves.toBe('0xhash');
    });
  });

  describe('request - wallet away (buffered + revive)', () => {
    it('should send while WAITING when a paired session exists', async () => {
      mockCM.status = ConnectionStatus.WAITING;
      mockCM.paired = true;
      mockCM.ensureChannelJoined.mockResolvedValue(true);

      const requestPromise = provider.request({ method: 'qrl_blockNumber' });
      await vi.waitFor(() => {
        expect(mockCM.sendJsonRpc).toHaveBeenCalled();
      });
      expect(mockCM.ensureChannelJoined).toHaveBeenCalledOnce();

      const sentRequest = at(mockCM.sendJsonRpc.mock.calls, 0)[0];
      mockCM.emit('jsonrpc_response', {
        jsonrpc: '2.0',
        id: sentRequest.id,
        result: '0x10',
      });
      await expect(requestPromise).resolves.toBe('0x10');
    });

    it('should throw when there is no session to revive', async () => {
      mockCM.status = ConnectionStatus.DISCONNECTED;
      mockCM.ensureChannelJoined.mockResolvedValue(false);

      await expect(provider.request({ method: 'qrl_blockNumber' })).rejects.toThrow(
        'Not connected to QRL Wallet'
      );
      expect(mockCM.sendJsonRpc).not.toHaveBeenCalled();
    });

    it('should answer qrl_requestAccounts from the paired cache without a round-trip', async () => {
      mockCM.status = ConnectionStatus.WAITING;
      mockCM.paired = true;
      mockCM.accounts = ['Q1234'];

      await expect(provider.request({ method: 'qrl_requestAccounts' })).resolves.toEqual(['Q1234']);
      expect(mockCM.ensureChannelJoined).not.toHaveBeenCalled();
      expect(mockCM.sendJsonRpc).not.toHaveBeenCalled();
    });

    it('should reject fast when the send cannot reach the relay', async () => {
      mockCM.status = ConnectionStatus.CONNECTED;
      mockCM.sendJsonRpc.mockReturnValue(Promise.reject(new Error('Socket not connected')));

      await expect(provider.request({ method: 'qrl_blockNumber' })).rejects.toThrow(
        'Socket not connected'
      );
    });
  });

  describe('request - wallet wake redirect', () => {
    beforeEach(() => {
      platformMocks.isMobileBrowser.mockReturnValue(true);
      mockCM.status = ConnectionStatus.WAITING;
      mockCM.paired = true;
      mockCM.walletPresent = false;
      mockCM.ensureChannelJoined.mockResolvedValue(true);
    });

    afterEach(() => {
      platformMocks.isMobileBrowser.mockReturnValue(false);
    });

    /** Resolve the in-flight request so no pending timers leak across tests. */
    async function settleRequest(requestPromise: Promise<unknown>): Promise<void> {
      await vi.waitFor(() => {
        expect(mockCM.sendJsonRpc).toHaveBeenCalled();
      });
      const sentRequest = at(mockCM.sendJsonRpc.mock.calls, 0)[0];
      mockCM.emit('jsonrpc_response', { jsonrpc: '2.0', id: sentRequest.id, result: null });
      await requestPromise;
    }

    it('should deep-link the wallet awake for restricted methods when it is absent', async () => {
      const requestPromise = provider.request({
        method: 'qrl_sendTransaction',
        params: [{ from: authorizedAccount, to: recipientAccount, value: '0x0' }],
      });

      await vi.waitFor(() => {
        expect(platformMocks.attemptWalletRedirect).toHaveBeenCalledWith(
          'qrlconnect://?wake=mock-channel'
        );
      });
      await settleRequest(requestPromise);
    });

    it('should not redirect for unrestricted methods', async () => {
      await settleRequest(provider.request({ method: 'qrl_blockNumber' }));
      expect(platformMocks.attemptWalletRedirect).not.toHaveBeenCalled();
    });

    it('should not redirect while the wallet is present in the channel', async () => {
      mockCM.status = ConnectionStatus.CONNECTED;
      mockCM.walletPresent = true;

      await settleRequest(
        provider.request({
          method: 'qrl_sendTransaction',
          params: [{ from: authorizedAccount, to: recipientAccount, value: '0x0' }],
        })
      );
      expect(platformMocks.attemptWalletRedirect).not.toHaveBeenCalled();
    });

    it('should not redirect for qrl_requestAccounts even when otherwise eligible', async () => {
      // An empty account cache falls through the cached-accounts early
      // return and sends, but the redirect must still not fire: dApps call
      // qrl_requestAccounts on page load with no user gesture.
      mockCM.accounts = [];

      const requestPromise = provider.request({ method: 'qrl_requestAccounts' });
      await vi.waitFor(() => {
        expect(mockCM.sendJsonRpc).toHaveBeenCalled();
      });
      expect(platformMocks.attemptWalletRedirect).not.toHaveBeenCalled();

      const sentRequest = at(mockCM.sendJsonRpc.mock.calls, 0)[0];
      mockCM.emit('jsonrpc_response', {
        jsonrpc: '2.0',
        id: sentRequest.id,
        result: [ADDRESS_1],
      });
      await expect(requestPromise).resolves.toEqual([ADDRESS_1]);
    });

    it('should not redirect when walletRedirectOnRequest is false', async () => {
      const optOutProvider = new QRLConnectProvider({
        ...defaultOptions,
        walletRedirectOnRequest: false,
      });
      const optOutCM = latestMockCM;
      optOutCM.status = ConnectionStatus.WAITING;
      optOutCM.paired = true;
      optOutCM.accounts = [authorizedAccount];
      optOutCM.ensureChannelJoined.mockResolvedValue(true);

      const requestPromise = optOutProvider.request({
        method: 'qrl_sendTransaction',
        params: [{ from: authorizedAccount, to: recipientAccount, value: '0x0' }],
      });
      await vi.waitFor(() => {
        expect(optOutCM.sendJsonRpc).toHaveBeenCalled();
      });
      const sentRequest = at(optOutCM.sendJsonRpc.mock.calls, 0)[0];
      optOutCM.emit('jsonrpc_response', { jsonrpc: '2.0', id: sentRequest.id, result: null });
      await requestPromise;

      expect(platformMocks.attemptWalletRedirect).not.toHaveBeenCalled();
      await optOutProvider.disconnect();
    });
  });

  describe('late responses after a page reload', () => {
    const INFLIGHT_KEY = '@qrlwallet/connect:session:inflight';
    let store: Map<string, string>;

    beforeEach(() => {
      store = new Map();
      vi.stubGlobal('localStorage', {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, v);
        },
        removeItem: (k: string) => {
          store.delete(k);
        },
      });
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('persists restricted in-flight ids and emits late_response on a reloaded provider', async () => {
      const firstProvider = new QRLConnectProvider(defaultOptions);
      const firstCM = latestMockCM;
      firstCM.status = ConnectionStatus.CONNECTED;
      firstCM.accounts = [authorizedAccount];
      const requestPromise = firstProvider.request({
        method: 'qrl_sendTransaction',
        params: [{ from: authorizedAccount, to: recipientAccount, value: '0x0' }],
      });
      const sentRequest = at(firstCM.sendJsonRpc.mock.calls, 0)[0];
      expect(store.has(INFLIGHT_KEY)).toBe(true);

      // "Reload": a fresh provider over the same storage, no pending map.
      const reloaded = new QRLConnectProvider(defaultOptions);
      const reloadedCM = latestMockCM;
      const late = vi.fn();
      reloaded.on('late_response', late);

      reloadedCM.emit('jsonrpc_response', {
        jsonrpc: '2.0',
        id: sentRequest.id,
        result: '0xhash',
      });

      expect(late).toHaveBeenCalledWith({
        id: sentRequest.id,
        method: 'qrl_sendTransaction',
        result: '0xhash',
      });
      // Consumed: storage cleared, no double emission on a further response.
      expect(store.has(INFLIGHT_KEY)).toBe(false);

      await reloaded.disconnect();
      await firstProvider.disconnect();
      await expect(requestPromise).rejects.toThrow('Disconnected');
    });

    it('clears the persisted record when the original request settles normally', async () => {
      const p = new QRLConnectProvider(defaultOptions);
      const cm = latestMockCM;
      cm.status = ConnectionStatus.CONNECTED;
      cm.accounts = [authorizedAccount];
      const requestPromise = p.request({
        method: 'qrl_signMessage',
        params: [ADDRESS_A, '0x00'],
      });
      const sentRequest = at(cm.sendJsonRpc.mock.calls, 0)[0];
      expect(store.has(INFLIGHT_KEY)).toBe(true);

      cm.emit('jsonrpc_response', { jsonrpc: '2.0', id: sentRequest.id, result: { ok: true } });
      await requestPromise;
      expect(store.has(INFLIGHT_KEY)).toBe(false);
      await p.disconnect();
    });

    it('does not emit a false-success late chain-switch response', async () => {
      store.set(
        INFLIGHT_KEY,
        JSON.stringify([
          {
            id: 'old-switch',
            method: 'wallet_switchQrlChain',
            expectedChainId: '0x539',
            ts: Date.now(),
          },
        ])
      );
      const reloaded = new QRLConnectProvider(defaultOptions);
      const reloadedCM = latestMockCM;
      reloadedCM.chainId = '0x1';
      const late = vi.fn();
      reloaded.on('late_response', late);

      reloadedCM.emit('jsonrpc_response', {
        jsonrpc: '2.0',
        id: 'old-switch',
        result: null,
      });

      expect(late).toHaveBeenCalledWith({
        id: 'old-switch',
        method: 'wallet_switchQrlChain',
        error: {
          code: -32000,
          message: 'Wallet reported success but did not switch to requested chain 0x539',
        },
      });
      expect(store.has(INFLIGHT_KEY)).toBe(false);
      await reloaded.disconnect();
    });
  });

  describe('EIP-1193 events', () => {
    it('should emit connect on CONNECTED status', () => {
      const connectSpy = vi.fn();
      provider.on('connect', connectSpy);

      mockCM.emit('status_changed', ConnectionStatus.CONNECTED);
      expect(connectSpy).toHaveBeenCalledWith({ chainId: '0x0' });
    });

    it('should emit disconnect on DISCONNECTED status', () => {
      const disconnectSpy = vi.fn();
      provider.on('disconnect', disconnectSpy);

      mockCM.emit('status_changed', ConnectionStatus.DISCONNECTED);
      expect(disconnectSpy).toHaveBeenCalledWith({
        code: 4900,
        message: 'Disconnected from QRL Wallet',
      });
    });

    it('should emit accountsChanged', () => {
      const accountsSpy = vi.fn();
      provider.on('accountsChanged', accountsSpy);

      mockCM.emit('accounts_changed', ['Q1111', 'Q2222']);
      expect(accountsSpy).toHaveBeenCalledWith(['Q1111', 'Q2222']);
    });

    it('should emit chainChanged', () => {
      const chainSpy = vi.fn();
      provider.on('chainChanged', chainSpy);

      mockCM.emit('chain_changed', '0x1');
      expect(chainSpy).toHaveBeenCalledWith('0x1');
    });
  });

  describe('connection_lost', () => {
    it('should reject all pending requests on connection lost', async () => {
      mockCM.status = ConnectionStatus.CONNECTED;

      const promise1 = provider.request({ method: 'qrl_getBalance', params: ['Q1', 'latest'] });
      const promise2 = provider.request({ method: 'qrl_blockNumber' });

      mockCM.emit('connection_lost');

      await expect(promise1).rejects.toThrow('Connection to QRL Wallet lost');
      await expect(promise2).rejects.toThrow('Connection to QRL Wallet lost');
    });
  });

  describe('session_terminated', () => {
    it('should reject all pending requests when the session is terminated', async () => {
      mockCM.status = ConnectionStatus.CONNECTED;

      const promise = provider.request({ method: 'qrl_blockNumber' });

      mockCM.emit('session_terminated');

      await expect(promise).rejects.toThrow('Session terminated by wallet');
    });

    it('should reject approval requests that were queued but never sent', async () => {
      mockCM.status = ConnectionStatus.CONNECTED;

      const active = provider.request({
        method: 'qrl_sendTransaction',
        params: [{ from: authorizedAccount, to: recipientAccount, value: '0x0' }],
      });
      const queued = provider.request({
        method: 'qrl_signMessage',
        params: [ADDRESS_A, '0x00'],
      });
      expect(mockCM.sendJsonRpc).toHaveBeenCalledOnce();

      mockCM.emit('session_terminated');

      await expect(active).rejects.toThrow('Session terminated by wallet');
      await expect(queued).rejects.toThrow('Session terminated by wallet');
      expect(mockCM.sendJsonRpc).toHaveBeenCalledOnce();
    });
  });

  describe('session_not_restorable', () => {
    it('fails pending requests and tags the disconnect event with a stable reason', async () => {
      mockCM.status = ConnectionStatus.CONNECTED;
      const disconnectSpy = vi.fn();
      provider.on('disconnect', disconnectSpy);
      const promise = provider.request({ method: 'qrl_blockNumber' });

      mockCM.emit('session_not_restorable');
      mockCM.reason = 'session_not_restorable';
      mockCM.emit('status_changed', ConnectionStatus.DISCONNECTED);

      await expect(promise).rejects.toMatchObject({
        code: 'session_not_restorable',
        message: 'This pairing can no longer be restored. Connect again.',
      });
      expect(disconnectSpy).toHaveBeenCalledWith({
        code: 4900,
        message: 'This pairing can no longer be restored. Connect again.',
        reason: 'session_not_restorable',
      });
    });

    it('does not carry the reason over to a later, ordinary disconnect', () => {
      mockCM.status = ConnectionStatus.RECONNECTING;
      const disconnectSpy = vi.fn();
      provider.on('disconnect', disconnectSpy);

      mockCM.emit('session_not_restorable');
      mockCM.reason = 'session_not_restorable';
      mockCM.emit('status_changed', ConnectionStatus.DISCONNECTED);
      expect(disconnectSpy).toHaveBeenCalledTimes(1);
      mockCM.reason = null;
      mockCM.emit('status_changed', ConnectionStatus.CONNECTING);
      mockCM.emit('status_changed', ConnectionStatus.DISCONNECTED);

      expect(disconnectSpy).toHaveBeenCalledTimes(2);
      expect(disconnectSpy).toHaveBeenLastCalledWith({
        code: 4900,
        message: 'Disconnected from QRL Wallet',
      });
    });

    it('emits the reason at once when the manager is already disconnected, and clears it', () => {
      mockCM.status = ConnectionStatus.DISCONNECTED;
      const disconnectSpy = vi.fn();
      provider.on('disconnect', disconnectSpy);

      mockCM.emit('session_not_restorable');
      expect(disconnectSpy).toHaveBeenCalledTimes(1);
      expect(disconnectSpy).toHaveBeenLastCalledWith({
        code: 4900,
        message: 'This pairing can no longer be restored. Connect again.',
        reason: 'session_not_restorable',
      });

      mockCM.reason = null;
      mockCM.emit('status_changed', ConnectionStatus.CONNECTING);
      mockCM.emit('status_changed', ConnectionStatus.DISCONNECTED);
      expect(disconnectSpy).toHaveBeenLastCalledWith({
        code: 4900,
        message: 'Disconnected from QRL Wallet',
      });
    });
  });

  describe('typed disconnect reasons', () => {
    it('tells wallet_away, owned_by_another_tab and no reason apart on the disconnect event', () => {
      const disconnectSpy = vi.fn<ProviderEvents['disconnect']>();
      provider.on('disconnect', disconnectSpy);

      mockCM.reason = 'wallet_away';
      mockCM.emit('status_changed', ConnectionStatus.DISCONNECTED);
      mockCM.reason = 'owned_by_another_tab';
      mockCM.emit('status_changed', ConnectionStatus.DISCONNECTED);
      mockCM.reason = null;
      mockCM.emit('status_changed', ConnectionStatus.DISCONNECTED);

      expect(disconnectSpy.mock.calls.map(([event]) => event.reason)).toEqual([
        'wallet_away',
        'owned_by_another_tab',
        undefined,
      ]);
      mockCM.reason = 'wallet_away';
      expect(provider.getDisconnectReason()).toBe('wallet_away');
    });

    it('rejects a request that could not join with the typed error for the reason', async () => {
      mockCM.status = ConnectionStatus.DISCONNECTED;
      mockCM.ensureChannelJoined.mockResolvedValue(false);

      mockCM.reason = 'owned_by_another_tab';
      await expect(provider.request({ method: 'qrl_blockNumber' })).rejects.toMatchObject({
        code: 'owned_by_another_tab',
        message: 'This site is paired in another tab.',
      });
      mockCM.reason = 'session_not_restorable';
      await expect(provider.request({ method: 'qrl_blockNumber' })).rejects.toMatchObject({
        code: 'session_not_restorable',
      });
      mockCM.reason = 'wallet_away';
      await expect(provider.request({ method: 'qrl_blockNumber' })).rejects.toThrow(
        'Not connected to QRL Wallet'
      );
    });
  });

  describe('a refusal that is delivered while the provider resets', () => {
    it.each(['newConnection', 'getConnectionURI'] as const)(
      '%s() keeps the new pairing usable: no reasoned disconnect, and the account request reaches the wallet',
      async (call) => {
        const disconnectSpy = vi.fn<ProviderEvents['disconnect']>();
        const connectSpy = vi.fn();
        provider.on('disconnect', disconnectSpy);
        provider.on('connect', connectSpy);
        mockCM.accounts = [];
        mockCM.getConnectionURI.mockImplementationOnce(() => {
          // The old record's refusal arrives while the new pairing is issued.
          mockCM.reason = 'session_not_restorable';
          mockCM.emit('session_not_restorable');
          mockCM.emit('status_changed', ConnectionStatus.DISCONNECTED);
          mockCM.reason = null;
          return Promise.resolve('qrlconnect://?q=fresh');
        });

        await provider[call]();

        expect(disconnectSpy.mock.calls.some(([event]) => event.reason !== undefined)).toBe(false);

        // The handshake completes and the dApp asks for the account.
        mockCM.status = ConnectionStatus.CONNECTED;
        mockCM.emit('status_changed', ConnectionStatus.CONNECTED);
        expect(connectSpy).toHaveBeenCalledTimes(1);
        const request = provider.request({ method: 'qrl_requestAccounts' });
        await vi.waitFor(() => {
          expect(mockCM.sendJsonRpc).toHaveBeenCalledWith(
            expect.objectContaining({ method: 'qrl_requestAccounts' })
          );
        });
        const sent = mockCM.sendJsonRpc.mock.calls[0]?.[0];
        mockCM.emit('jsonrpc_response', { jsonrpc: '2.0', id: sent?.id ?? 0, result: [ADDRESS_A] });
        await expect(request).resolves.toEqual([ADDRESS_A]);
      }
    );
  });

  describe('reason that becomes known in a tab that is already disconnected', () => {
    it('emits one disconnect event with the reason and no statusChanged', () => {
      const disconnectSpy = vi.fn<ProviderEvents['disconnect']>();
      const statusSpy = vi.fn();
      provider.on('disconnect', disconnectSpy);
      provider.on('statusChanged', statusSpy);

      mockCM.emit('disconnect_reason', 'owned_by_another_tab');

      expect(statusSpy).not.toHaveBeenCalled();
      expect(disconnectSpy).toHaveBeenCalledTimes(1);
      expect(disconnectSpy).toHaveBeenCalledWith({
        code: 4900,
        message: 'This site is paired in another tab.',
        reason: 'owned_by_another_tab',
      });
    });
  });

  describe('resume listeners of a dropped session', () => {
    class FakeWindow extends EventTarget {}
    class FakeDocument extends EventTarget {
      visibilityState = 'visible';
    }

    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    });

    it('arms the listeners after the URI is issued when a refusal fired during the call', async () => {
      vi.useFakeTimers();
      const win = new FakeWindow();
      vi.stubGlobal('window', win);
      vi.stubGlobal('document', new FakeDocument());
      const armed = new QRLConnectProvider(defaultOptions);
      const manager = latestMockCM;
      manager.getConnectionURI.mockImplementationOnce(() => {
        manager.emit('session_not_restorable');
        return Promise.resolve('qrlconnect://?q=fresh');
      });

      await expect(armed.getConnectionURI()).resolves.toBe('qrlconnect://?q=fresh');
      win.dispatchEvent(new Event('online'));
      vi.advanceTimersByTime(400);

      expect(manager.resume).toHaveBeenCalledTimes(1);
    });

    it('stops reacting to focus, online and pageshow once the manager drops the session', () => {
      vi.useFakeTimers();
      const win = new FakeWindow();
      const doc = new FakeDocument();
      vi.stubGlobal('window', win);
      vi.stubGlobal('document', doc);
      const armed = new QRLConnectProvider(defaultOptions);
      const manager = latestMockCM;

      win.dispatchEvent(new Event('online'));
      vi.advanceTimersByTime(400);
      expect(manager.resume).toHaveBeenCalledTimes(1);

      manager.emit('session_not_restorable');
      win.dispatchEvent(new Event('online'));
      win.dispatchEvent(new Event('pageshow'));
      doc.dispatchEvent(new Event('visibilitychange'));
      vi.advanceTimersByTime(400);

      expect(manager.resume).toHaveBeenCalledTimes(1);
      void armed;
    });

    it('re-arms them when the same provider pairs again, and drops them after a failed attempt', async () => {
      vi.useFakeTimers();
      const win = new FakeWindow();
      vi.stubGlobal('window', win);
      vi.stubGlobal('document', new FakeDocument());
      const armed = new QRLConnectProvider(defaultOptions);
      const manager = latestMockCM;
      manager.emit('session_not_restorable');

      await armed.getConnectionURI();
      win.dispatchEvent(new Event('online'));
      vi.advanceTimersByTime(400);
      expect(manager.resume).toHaveBeenCalledTimes(1);

      manager.getConnectionURI.mockRejectedValueOnce(new Error('relay down'));
      await expect(armed.getConnectionURI()).rejects.toThrow('relay down');
      win.dispatchEvent(new Event('online'));
      vi.advanceTimersByTime(400);
      expect(manager.resume).toHaveBeenCalledTimes(1);
    });
  });

  describe('account authorization', () => {
    it('does not resolve qrl_requestAccounts from unrelated WALLET_INFO', async () => {
      mockCM.status = ConnectionStatus.CONNECTED;
      const requestPromise = provider.request({
        method: 'qrl_requestAccounts',
      });
      mockCM.emit('wallet_info', {
        accounts: [ADDRESS_1],
        chainId: '0x0',
      });
      await Promise.resolve();
      expect(mockCM.authorizeAccounts).not.toHaveBeenCalled();

      const sent = at(mockCM.sendJsonRpc.mock.calls, 0)[0];
      mockCM.emit('jsonrpc_response', {
        jsonrpc: '2.0',
        id: sent.id,
        result: [ADDRESS_1],
      });
      await expect(requestPromise).resolves.toEqual([ADDRESS_1]);
    });

    it('commits a strictly validated successful qrl_requestAccounts result', async () => {
      mockCM.status = ConnectionStatus.CONNECTED;
      mockCM.accounts = [];
      const requestPromise = provider.request({ method: 'qrl_requestAccounts' });
      const sent = at(mockCM.sendJsonRpc.mock.calls, 0)[0];
      const accounts = [ADDRESS_A];

      mockCM.emit('jsonrpc_response', { jsonrpc: '2.0', id: sent.id, result: accounts });

      await expect(requestPromise).resolves.toEqual(accounts);
      expect(mockCM.authorizeAccounts).toHaveBeenCalledWith(accounts);
      await expect(provider.request({ method: 'qrl_accounts' })).resolves.toEqual(accounts);
    });

    it('allows signing only after the approval result is committed', async () => {
      mockCM.status = ConnectionStatus.CONNECTED;
      mockCM.accounts = [];
      const approval = provider.request({ method: 'qrl_requestAccounts' });
      const approvalWire = at(mockCM.sendJsonRpc.mock.calls, 0)[0];
      mockCM.emit('jsonrpc_response', {
        jsonrpc: '2.0',
        id: approvalWire.id,
        result: [authorizedAccount],
      });
      await expect(approval).resolves.toEqual([authorizedAccount]);

      const signing = provider.request({
        method: 'qrl_signMessage',
        params: [authorizedAccount, '0x00'],
      });
      await vi.waitFor(() => {
        expect(mockCM.sendJsonRpc).toHaveBeenCalledTimes(2);
      });
      const signingWire = at(mockCM.sendJsonRpc.mock.calls, 1)[0];
      mockCM.emit('jsonrpc_response', {
        jsonrpc: '2.0',
        id: signingWire.id,
        result: { signature: '0xsig' },
      });
      await expect(signing).resolves.toEqual({ signature: '0xsig' });
    });

    it('keeps the account cache empty after rejection or malformed success', async () => {
      mockCM.status = ConnectionStatus.CONNECTED;
      mockCM.accounts = [];
      const rejected = provider.request({ method: 'qrl_requestAccounts' });
      const rejectedWire = at(mockCM.sendJsonRpc.mock.calls, 0)[0];
      mockCM.emit('jsonrpc_response', {
        jsonrpc: '2.0',
        id: rejectedWire.id,
        error: { code: 4001, message: 'User rejected' },
      });
      await expect(rejected).rejects.toThrow('User rejected');
      expect(mockCM.accounts).toEqual([]);

      const malformed = provider.request({ method: 'qrl_requestAccounts' });
      const malformedWire = at(mockCM.sendJsonRpc.mock.calls, 1)[0];
      mockCM.emit('jsonrpc_response', {
        jsonrpc: '2.0',
        id: malformedWire.id,
        result: ['Q1234'],
      });
      await expect(malformed).rejects.toThrow('invalid accounts');
      expect(mockCM.accounts).toEqual([]);
    });
  });

  describe('disconnect', () => {
    it('should reject pending requests and delegate to ConnectionManager', async () => {
      mockCM.status = ConnectionStatus.CONNECTED;

      const promise = provider.request({ method: 'qrl_blockNumber' });

      void provider.disconnect();

      await expect(promise).rejects.toThrow('Disconnected');
      expect(mockCM.disconnect).toHaveBeenCalled();
    });

    it('should cancel a request that has not reached the pending map while rejoining', async () => {
      mockCM.status = ConnectionStatus.WAITING;
      let finishJoin!: (joined: boolean) => void;
      mockCM.ensureChannelJoined.mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            finishJoin = resolve;
          })
      );

      const request = provider.request({
        method: 'qrl_sendTransaction',
        params: [{ from: authorizedAccount, to: recipientAccount, value: '0x0' }],
      });
      await vi.waitFor(() => {
        expect(mockCM.ensureChannelJoined).toHaveBeenCalledOnce();
      });

      const disconnect = provider.disconnect();
      finishJoin(true);

      await expect(request).rejects.toThrow('Disconnected');
      await disconnect;
      expect(mockCM.sendJsonRpc).not.toHaveBeenCalled();
    });

    it('should reject new requests until an explicit disconnect finishes', async () => {
      mockCM.status = ConnectionStatus.CONNECTED;
      let finishDisconnect!: () => void;
      mockCM.disconnect.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finishDisconnect = resolve;
          })
      );

      const disconnect = provider.disconnect();
      await expect(provider.request({ method: 'qrl_blockNumber' })).rejects.toThrow('Disconnected');
      expect(mockCM.sendJsonRpc).not.toHaveBeenCalled();

      finishDisconnect();
      await disconnect;
    });
  });

  describe('wallet messages lost before this page', () => {
    const INFLIGHT_KEY = '@qrlwallet/connect:session:inflight';
    const TX_PARAMS = [{ from: authorizedAccount, to: recipientAccount, value: '0x0' }];
    let store: Map<string, string>;

    beforeEach(() => {
      store = new Map();
      vi.stubGlobal('localStorage', {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, v);
        },
        removeItem: (k: string) => {
          store.delete(k);
        },
      });
      mockCM.status = ConnectionStatus.CONNECTED;
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    function gap(skipped: number, answeredId?: string | number): void {
      mockCM.emit('message_gap', { skipped, answeredId });
    }

    async function settled(promise: Promise<unknown>): Promise<unknown> {
      return promise.then(
        () => null,
        (err: unknown) => err
      );
    }

    async function sent(count: number): Promise<void> {
      await vi.waitFor(() => {
        expect(mockCM.sendJsonRpc).toHaveBeenCalledTimes(count);
      });
    }

    it('rejects a pending read with a typed error and emits message_gap once', async () => {
      const onGap = vi.fn();
      provider.on('message_gap', onGap);
      const outcome = settled(provider.request({ method: 'qrl_blockNumber' }));
      await sent(1);

      gap(2);

      const err = await outcome;
      expect(err).toBeInstanceOf(ResponseLostError);
      assert(err instanceof ResponseLostError);
      expect(err.code).toBe('response_lost');
      expect(err.method).toBe('qrl_blockNumber');
      expect(err.skipped).toBe(2);
      expect(err.message).toContain('safe to ask again');
      expect(onGap).toHaveBeenCalledExactlyOnceWith({ skipped: 2, pendingApprovals: [] });
    });

    it('keeps the read that the revealing message answers', async () => {
      const lost = settled(provider.request({ method: 'qrl_blockNumber' }));
      const answered = provider.request({ method: 'qrl_gasPrice' });
      await sent(2);
      const second = at(mockCM.sendJsonRpc.mock.calls, 1)[0];

      gap(1, second.id);
      mockCM.emit('jsonrpc_response', { jsonrpc: '2.0', id: second.id, result: '0x1' });

      await expect(answered).resolves.toBe('0x1');
      expect(await lost).toBeInstanceOf(ResponseLostError);
    });

    it('drops a late answer to a rejected read and leaves a later read alone', async () => {
      const lostOutcome = settled(provider.request({ method: 'qrl_blockNumber' }));
      await sent(1);
      const sentLost = at(mockCM.sendJsonRpc.mock.calls, 0)[0];
      gap(3);
      expect(await lostOutcome).toBeInstanceOf(ResponseLostError);

      const after = provider.request({ method: 'qrl_gasPrice' });
      await sent(2);
      const sentAfter = at(mockCM.sendJsonRpc.mock.calls, 1)[0];
      const late = vi.fn();
      provider.on('late_response', late);
      mockCM.emit('jsonrpc_response', { jsonrpc: '2.0', id: sentLost.id, result: '0x9' });
      mockCM.emit('jsonrpc_response', { jsonrpc: '2.0', id: sentAfter.id, result: '0x2' });

      await expect(after).resolves.toBe('0x2');
      expect(late).not.toHaveBeenCalled();
    });

    it('never rejects a pending approval, lists it, and still resolves it with its answer', async () => {
      const onGap = vi.fn();
      provider.on('message_gap', onGap);
      const tx = provider.request({ method: 'qrl_sendTransaction', params: TX_PARAMS });
      const settledTx = vi.fn();
      void tx.then(settledTx, settledTx);
      await sent(1);
      const sentTx = at(mockCM.sendJsonRpc.mock.calls, 0)[0];

      gap(1);
      await Promise.resolve();

      expect(settledTx).not.toHaveBeenCalled();
      expect(onGap).toHaveBeenCalledExactlyOnceWith({
        skipped: 1,
        pendingApprovals: [{ id: sentTx.id, method: 'qrl_sendTransaction' }],
      });
      mockCM.emit('jsonrpc_response', { jsonrpc: '2.0', id: sentTx.id, result: '0xhash' });
      await expect(tx).resolves.toBe('0xhash');
    });

    it('keeps the approval queue blocked behind a pending approval', async () => {
      const first = provider.request({ method: 'qrl_sendTransaction', params: TX_PARAMS });
      const second = provider.request({ method: 'qrl_sendTransaction', params: TX_PARAMS });
      await sent(1);
      const sentFirst = at(mockCM.sendJsonRpc.mock.calls, 0)[0];

      gap(1);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(mockCM.sendJsonRpc).toHaveBeenCalledTimes(1);

      mockCM.emit('jsonrpc_response', { jsonrpc: '2.0', id: sentFirst.id, result: '0x1' });
      await expect(first).resolves.toBe('0x1');
      await sent(2);
      const sentSecond = at(mockCM.sendJsonRpc.mock.calls, 1)[0];
      mockCM.emit('jsonrpc_response', { jsonrpc: '2.0', id: sentSecond.id, result: '0x2' });
      await expect(second).resolves.toBe('0x2');
    });

    it('lists the in-flight records of an earlier page load and still delivers their answer', async () => {
      store.set(
        INFLIGHT_KEY,
        JSON.stringify([
          { id: 'old-1', method: 'qrl_sendTransaction', ts: Date.now() },
          { id: 'old-2', method: 'qrl_signMessage', ts: Date.now() },
        ])
      );
      const reloaded = new QRLConnectProvider(defaultOptions);
      const reloadedCM = latestMockCM;
      const late = vi.fn<(payload: LateResponse) => void>();
      const onGap = vi.fn();
      reloaded.on('late_response', late);
      reloaded.on('message_gap', onGap);

      reloadedCM.emit('message_gap', { skipped: 1, answeredId: 'old-2' });

      expect(onGap).toHaveBeenCalledExactlyOnceWith({
        skipped: 1,
        pendingApprovals: [{ id: 'old-1', method: 'qrl_sendTransaction' }],
      });
      expect(late).not.toHaveBeenCalled();
      reloadedCM.emit('jsonrpc_response', { jsonrpc: '2.0', id: 'old-1', result: '0xhash' });
      expect(late).toHaveBeenCalledExactlyOnceWith({
        id: 'old-1',
        method: 'qrl_sendTransaction',
        result: '0xhash',
      });
      await reloaded.disconnect();
    });

    it('stops listing a record of an earlier page load after the request timeout, and still delivers its answer', async () => {
      vi.useFakeTimers();
      try {
        store.set(
          INFLIGHT_KEY,
          JSON.stringify([{ id: 'old-1', method: 'qrl_sendTransaction', ts: Date.now() }])
        );
        const reloaded = new QRLConnectProvider(defaultOptions);
        const reloadedCM = latestMockCM;
        const onGap = vi.fn();
        const late = vi.fn<(payload: LateResponse) => void>();
        reloaded.on('message_gap', onGap);
        reloaded.on('late_response', late);

        reloadedCM.emit('message_gap', { skipped: 1, answeredId: undefined });
        expect(at(onGap.mock.calls, 0)[0]).toEqual({
          skipped: 1,
          pendingApprovals: [{ id: 'old-1', method: 'qrl_sendTransaction' }],
        });

        vi.advanceTimersByTime(REQUEST_TIMEOUT_MS + 1000);
        reloadedCM.emit('message_gap', { skipped: 1, answeredId: undefined });
        expect(at(onGap.mock.calls, 1)[0]).toEqual({ skipped: 1, pendingApprovals: [] });

        reloadedCM.emit('jsonrpc_response', { jsonrpc: '2.0', id: 'old-1', result: '0xhash' });
        expect(late).toHaveBeenCalledExactlyOnceWith({
          id: 'old-1',
          method: 'qrl_sendTransaction',
          result: '0xhash',
        });
        await reloaded.disconnect();
      } finally {
        vi.useRealTimers();
      }
    });

    it('survives a throwing message_gap listener and still rejects the pending read', async () => {
      provider.on('message_gap', () => {
        throw new Error('listener bug');
      });
      const outcome = settled(provider.request({ method: 'qrl_blockNumber' }));
      await sent(1);

      gap(1);

      expect(await outcome).toBeInstanceOf(ResponseLostError);
    });

    it('does not reject a read that a message_gap listener sends', async () => {
      const outcome = settled(provider.request({ method: 'qrl_blockNumber' }));
      await sent(1);
      let fresh: Promise<unknown> | null = null;
      provider.on('message_gap', () => {
        fresh = provider.request({ method: 'qrl_gasPrice' });
      });

      gap(1);
      expect(await outcome).toBeInstanceOf(ResponseLostError);
      await sent(2);
      const second = at(mockCM.sendJsonRpc.mock.calls, 1)[0];
      mockCM.emit('jsonrpc_response', { jsonrpc: '2.0', id: second.id, result: '0x3' });

      await expect(fresh).resolves.toBe('0x3');
    });
  });

  describe('isConnected', () => {
    it('should return true when status is CONNECTED', () => {
      mockCM.status = ConnectionStatus.CONNECTED;
      expect(provider.isConnected()).toBe(true);
    });

    it('should return false when not connected', () => {
      mockCM.status = ConnectionStatus.DISCONNECTED;
      expect(provider.isConnected()).toBe(false);
    });
  });

  describe('getChannelId', () => {
    it('should delegate to ConnectionManager', () => {
      expect(provider.getChannelId()).toBe('mock-channel');
    });
  });

  describe('theme preference', () => {
    it('defaults to undefined and accepts dark, light, and system', () => {
      expect(QRL_CONNECT_THEMES).toEqual(['dark', 'light', 'system']);
      expect(isQrlConnectTheme('light')).toBe(true);
      expect(isQrlConnectTheme('neon')).toBe(false);
      expect(provider.getTheme()).toBeUndefined();

      for (const theme of QRL_CONNECT_THEMES) {
        const themed = new QRLConnectProvider({ ...defaultOptions, theme });
        expect(themed.getTheme()).toBe(theme);
      }
    });

    it('updates and clears the theme via setTheme', () => {
      provider.setTheme('light');
      expect(provider.getTheme()).toBe('light');
      provider.setTheme('system');
      expect(provider.getTheme()).toBe('system');
      provider.setTheme(undefined);
      expect(provider.getTheme()).toBeUndefined();
    });

    it('rejects unsupported theme values in options and setTheme', () => {
      expect(
        () =>
          new QRLConnectProvider(
            malformed<QRLConnectOptions>({ ...defaultOptions, theme: 'solarized' })
          )
      ).toThrow(RangeError);
      expect(() => {
        provider.setTheme(malformed<QrlConnectTheme>('solarized'));
      }).toThrow(RangeError);
    });
  });
});
