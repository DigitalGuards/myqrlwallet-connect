import { describe, expect, it, vi, beforeEach } from 'vitest';
import EventEmitter from 'eventemitter3';

// The flow runs against the real provider. Only the connection manager under it
// is replaced, by one that behaves like the real one for the lifecycle calls:
// a reset ends the pairing (plain disconnect) and a new URI starts a new one.
let manager;

class FakeManager extends EventEmitter {
  status = 'disconnected';
  accounts = [];
  channel = 'channel-0';
  sent = [];
  failReset = false;

  getStatus() {
    return this.status;
  }
  getDisconnectReason() {
    return null;
  }
  getJoinEpoch() {
    return 1;
  }
  getAccounts() {
    return this.accounts;
  }
  getChainId() {
    return '0x0';
  }
  getChannelId() {
    return this.channel;
  }
  isPaired() {
    return this.status === 'connected';
  }
  isWalletPresent() {
    return this.status === 'connected';
  }
  hasStoredSession() {
    return this.stored ?? false;
  }
  resume() {}
  reconnect() {
    return Promise.resolve(false);
  }
  ensureChannelJoined() {
    return Promise.resolve(this.status === 'connected');
  }
  setStatus(status) {
    if (status === this.status) return;
    this.status = status;
    this.emit('status_changed', status);
  }
  resetForNewChannel() {
    if (this.failReset)
      return Promise.reject(new Error('Unable to retire the previous relay channel'));
    if (this.accounts.length > 0) {
      this.accounts = [];
      this.emit('accounts_changed', []);
    }
    this.stored = false;
    this.setStatus('disconnected');
    return Promise.resolve();
  }
  getConnectionURI() {
    // Like the real manager: a pairing that exists is retired first.
    if (this.status !== 'disconnected' || this.accounts.length > 0) {
      void this.resetForNewChannel();
    }
    this.channel = `channel-${Number(this.channel.split('-')[1]) + 1}`;
    this.setStatus('connecting');
    this.setStatus('waiting');
    return Promise.resolve(`qrlconnect://?q=${this.channel}`);
  }
  disconnect() {
    this.accounts = [];
    this.stored = false;
    this.setStatus('disconnected');
    return Promise.resolve();
  }
  authorizeAccounts(value) {
    this.accounts = [...value];
    this.emit('accounts_changed', [...value]);
    return Promise.resolve([...value]);
  }
  sendJsonRpc(request) {
    this.sent.push(request);
    return Promise.resolve();
  }
  /** The wallet ends the pairing: the account goes first, then the disconnect. */
  walletEnds() {
    this.accounts = [];
    this.emit('accounts_changed', []);
    this.stored = false;
    this.setStatus('disconnected');
  }
  /** The wallet scans the QR and the handshake completes. */
  walletPairs() {
    this.setStatus('key_exchange');
    this.setStatus('connected');
  }
}

vi.mock('../src/ConnectionManager.js', () => ({
  ConnectionManager: vi.fn().mockImplementation(function () {
    manager = new FakeManager();
    return manager;
  }),
}));

import { QRLConnectProvider } from '../src/QRLConnectProvider.js';
import { createRelayFlow } from './relay-flow.js';

const ACCOUNT = `Q${'1'.repeat(128)}`;
const STATUS = {
  DISCONNECTED: 'disconnected',
  CONNECTING: 'connecting',
  WAITING: 'waiting',
  CONNECTED: 'connected',
};
const RELAY_INFO = { name: 'MyQRLWallet', rdns: 'com.qrlwallet.connect' };

function setup() {
  const qrl = new QRLConnectProvider({
    dappMetadata: { name: 'Example', url: 'https://example.invalid' },
    autoReconnect: false,
    announceProvider: false,
  });
  const page = {
    active: null,
    info: null,
    account: null,
    disconnectOffered: false,
    pickerShown: false,
  };
  const calls = [];
  const ui = {
    log: vi.fn(),
    setStatus: vi.fn(),
    updateStatus: vi.fn(),
    showDisconnectedUI: vi.fn(() => {
      // Like the page: a disconnected page has no active wallet.
      page.active = null;
      page.info = null;
      page.account = null;
      page.disconnectOffered = false;
      page.pickerShown = true;
      calls.push('showDisconnectedUI');
    }),
    hidePicker: vi.fn(),
    // Like the page: anything but exactly one address is an invalid wallet
    // answer and resets the page.
    showConnectedUI: vi.fn((accounts) => {
      if (!Array.isArray(accounts) || accounts.length !== 1) {
        ui.showDisconnectedUI();
        return;
      }
      page.account = accounts[0];
      page.disconnectOffered = true;
      page.pickerShown = false;
    }),
    clearAccount: vi.fn(() => {
      page.account = null;
      calls.push('clearAccount');
    }),
    accountListForDisplay: (accounts) => accounts.join(', '),
    syncApprovalWallet: vi.fn(),
    walletRequest: vi.fn((provider, args) => {
      calls.push(`walletRequest ${args.method}`);
      return provider.request(args);
    }),
    accountForDisplay: (account) => account.slice(0, 6),
    showQR: vi.fn(() => Promise.resolve()),
    showMobileFallback: vi.fn(() => Promise.resolve()),
    tryOpenMobileDeepLink: vi.fn(() => Promise.resolve(true)),
    showDisconnectButton: vi.fn(),
    newConnectionBusy: vi.fn(),
    newConnectionPairing: vi.fn(),
  };
  const flow = createRelayFlow({
    qrl,
    status: STATUS,
    relayInfo: RELAY_INFO,
    getActive: () => page.active,
    setActive: (provider, info) => {
      page.active = provider;
      page.info = info;
    },
    getActiveInfo: () => page.info,
    ui,
  });
  flow.attach();
  return { qrl, flow, ui, page, calls };
}

/** A page whose wallet is paired, connected and authorized. */
function connectedPage() {
  const ctx = setup();
  ctx.page.active = ctx.qrl;
  ctx.page.info = RELAY_INFO;
  manager.status = 'connected';
  manager.accounts = [ACCOUNT];
  return ctx;
}

async function answerAccountRequest() {
  await vi.waitFor(() => {
    expect(manager.sent.some((r) => r.method === 'qrl_requestAccounts')).toBe(true);
  });
  const request = manager.sent.find((r) => r.method === 'qrl_requestAccounts');
  manager.emit('jsonrpc_response', { jsonrpc: '2.0', id: request.id, result: [ACCOUNT] });
  manager.accounts = [ACCOUNT];
}

describe('example relay flow, driven through the real provider', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('paired, New Connection, wallet pairs: the account is requested', async () => {
    const { flow, ui, page, calls, qrl } = connectedPage();

    await flow.newConnection();

    // The reset's own plain disconnect must not reset the page or start a second pairing.
    expect(calls).not.toContain('showDisconnectedUI');
    expect(page.active).toBe(qrl);
    expect(ui.showQR).toHaveBeenCalledTimes(1);
    expect(ui.newConnectionBusy).toHaveBeenLastCalledWith(false);

    manager.walletPairs();

    await vi.waitFor(() => {
      expect(calls).toContain('walletRequest qrl_requestAccounts');
    });
    await answerAccountRequest();
    await vi.waitFor(() => {
      expect(ui.showConnectedUI).toHaveBeenCalledWith([ACCOUNT], RELAY_INFO);
    });
  });

  it('New Connection, Disconnect, then a picker pairing: the account is requested', async () => {
    const { flow, ui, page, calls, qrl } = connectedPage();
    await flow.newConnection();
    manager.walletPairs();
    await answerAccountRequest();
    await vi.waitFor(() => {
      expect(ui.showConnectedUI).toHaveBeenCalled();
    });
    manager.sent.length = 0;

    // The Disconnect click: retire the session, then show the disconnected page.
    expect(await flow.retireRelaySession('Unable to disconnect')).toBe(true);
    ui.showDisconnectedUI();
    expect(page.active).toBeNull();

    await flow.connectViaRelay({ info: RELAY_INFO });
    expect(page.active).toBe(qrl);
    manager.walletPairs();

    await vi.waitFor(() => {
      expect(manager.sent.some((r) => r.method === 'qrl_requestAccounts')).toBe(true);
    });
    expect(calls.filter((c) => c === 'walletRequest qrl_requestAccounts').length).toBe(2);
  });

  it('a picker pairing started while a session is paired also asks for the account', async () => {
    const { flow, calls, qrl, page } = connectedPage();

    await flow.connectViaRelay({ info: RELAY_INFO });
    expect(page.active).toBe(qrl);
    manager.walletPairs();

    await vi.waitFor(() => {
      expect(calls).toContain('walletRequest qrl_requestAccounts');
    });
  });

  it('a wallet-initiated disconnect still regenerates the QR', async () => {
    const { ui, calls } = connectedPage();

    manager.setStatus('disconnected');

    await vi.waitFor(() => {
      expect(ui.showQR).toHaveBeenCalledTimes(1);
    });
    expect(calls).toContain('showDisconnectedUI');
  });

  it('the account the provider clears during New Connection leaves the active wallet alone', async () => {
    const { flow, ui, page, qrl } = connectedPage();
    page.account = ACCOUNT;

    await flow.newConnection();

    expect(page.active).toBe(qrl);
    expect(page.pickerShown).toBe(false);
    expect(ui.showConnectedUI).not.toHaveBeenCalledWith([], expect.anything());
    manager.walletPairs();
    await answerAccountRequest();
    await vi.waitFor(() => {
      expect(page.account).toBe(ACCOUNT);
    });
    // Disconnect is offered once the new account is on the page.
    expect(page.disconnectOffered).toBe(true);
    expect(page.active).toBe(qrl);
  });

  it('a wallet-initiated disconnect of a session with an account regenerates the QR and takes the account off the page', async () => {
    const { ui, page, calls, qrl } = connectedPage();
    page.account = ACCOUNT;

    manager.walletEnds();

    await vi.waitFor(() => {
      expect(ui.showQR).toHaveBeenCalledTimes(1);
    });
    expect(calls).toContain('clearAccount');
    expect(page.account).toBeNull();
    expect(page.active).toBe(qrl);
    expect(page.pickerShown).toBe(true);
  });

  it('an invalid account list still resets the page', () => {
    const { page } = connectedPage();

    manager.emit('accounts_changed', [ACCOUNT, ACCOUNT]);

    expect(page.active).toBeNull();
  });

  it('keeps no flag after a failed call: a later wallet-initiated disconnect is handled', async () => {
    const { flow, ui } = connectedPage();
    manager.failReset = true;
    await flow.newConnection();
    manager.failReset = false;
    expect(ui.newConnectionBusy).toHaveBeenLastCalledWith(false);
    manager.status = 'connected';

    manager.setStatus('disconnected');

    await vi.waitFor(() => {
      expect(ui.showQR).toHaveBeenCalledTimes(1);
    });
  });
});
