import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
    return this.reason ?? null;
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
    return this.paired ?? this.status === 'connected';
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
  setStatus(status, reason = null) {
    this.reason = reason;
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
  /** The provider looks for the wallet of a saved pairing and finds it. */
  walletAnswers() {
    this.searches();
    this.setStatus('connected');
  }
  /** The same search: the wallet is not in the channel yet. */
  searches() {
    this.paired = true;
    this.setStatus('reconnecting');
    this.setStatus('waiting');
  }
  /** Nobody came within the probe window. */
  givesUp() {
    this.setStatus('disconnected', 'wallet_away');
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
  RECONNECTING: 'reconnecting',
};
const RELAY_INFO = { name: 'MyQRLWallet', rdns: 'com.qrlwallet.connect' };
const HOUR = 60 * 60 * 1000;
const LOOKING = expect.stringMatching(/^Looking for the wallet/);
const SILENT = expect.stringMatching(/does not answer/);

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
    label: null,
  };
  const seen = { at: null };
  const calls = [];
  const ui = {
    log: vi.fn(),
    setStatus: vi.fn((color, label) => {
      page.label = label;
    }),
    updateStatus: vi.fn((status) => {
      page.label = status;
    }),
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
    showSavedPairing: vi.fn((label) => {
      page.account = null;
      page.label = label;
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
    walletSeen: {
      read: () => seen.at,
      mark: () => {
        seen.at = Date.now();
      },
    },
    ui,
  });
  flow.attach();
  return { qrl, flow, ui, page, calls, seen };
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

/** A page that opens with a pairing an earlier visit has saved. */
function returningPage({ mobile = false, lastSeen = Date.now() - HOUR } = {}) {
  const ctx = setup();
  vi.spyOn(ctx.qrl, 'isMobile').mockReturnValue(mobile);
  ctx.seen.at = lastSeen;
  manager.stored = true;
  manager.accounts = [ACCOUNT];
  ctx.flow.restoreSaved();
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

describe('a pairing saved by an earlier visit', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('on a computer shows no account before the wallet has answered, and none when it stays silent', () => {
    const { ui, page, qrl } = returningPage();
    expect(page).toMatchObject({ account: null, active: qrl, label: LOOKING });

    manager.searches();
    expect(page).toMatchObject({ account: null, label: LOOKING });

    manager.givesUp();
    expect(page).toMatchObject({ account: null, active: qrl, label: SILENT });
    expect(ui.showConnectedUI).not.toHaveBeenCalled();
    // The pairing itself is kept: no new code, no picker.
    expect(ui.showQR).not.toHaveBeenCalled();
    expect(ui.showDisconnectedUI).not.toHaveBeenCalled();
  });

  it('comes back without a question once the wallet answers', () => {
    const { page, calls, seen } = returningPage({ lastSeen: null });

    manager.walletAnswers();

    expect(page).toMatchObject({ account: ACCOUNT, label: 'connected' });
    expect(calls).not.toContain('walletRequest qrl_requestAccounts');
    expect(seen.at).toBeGreaterThan(Date.now() - 1000);
  });

  it('keeps the account when a wallet that has answered goes away', () => {
    const { page, ui } = returningPage();
    manager.walletAnswers();

    manager.setStatus('waiting');
    expect(page.label).toMatch(/open MyQRLWallet to answer/);
    manager.givesUp();

    expect(page.account).toBe(ACCOUNT);
    expect(page.label).toMatch(/offline - open MyQRLWallet to answer/);
    expect(ui.showSavedPairing).not.toHaveBeenCalledWith(SILENT);
  });

  it('says what it does when the tab comes back into view and the search starts again', () => {
    const { page } = returningPage();
    manager.searches();
    manager.givesUp();

    manager.searches();
    expect(page).toMatchObject({ account: null, label: LOOKING });
    manager.givesUp();
    expect(page).toMatchObject({ account: null, label: SILENT });
    manager.walletAnswers();
    expect(page.account).toBe(ACCOUNT);
  });

  it('on a phone keeps the account of a wallet that was there an hour ago', () => {
    const { page, qrl } = returningPage({ mobile: true });
    expect(page).toMatchObject({ account: ACCOUNT, active: qrl, label: 'reconnecting' });

    manager.searches();
    expect(page.label).toMatch(/actions will reopen it/);
    manager.givesUp();

    expect(page.account).toBe(ACCOUNT);
    expect(page.label).toMatch(/offline - actions will reopen it/);
  });

  it.each([
    ['25 hours ago', Date.now() - 25 * HOUR],
    ['at a time nobody noted', null],
  ])('on a phone shows no account when the wallet was last there %s', (_when, lastSeen) => {
    const { page } = returningPage({ mobile: true, lastSeen });
    expect(page).toMatchObject({ account: null, label: LOOKING });

    manager.searches();
    manager.givesUp();

    expect(page).toMatchObject({ account: null, label: SILENT });
  });

  it('takes the account off a page that stayed open for a day without its wallet', () => {
    vi.useFakeTimers();
    const { page } = returningPage();
    manager.walletAnswers();
    manager.setStatus('waiting');
    vi.advanceTimersByTime(25 * HOUR);

    manager.givesUp();
    expect(page).toMatchObject({ account: null, label: SILENT });

    manager.searches();
    expect(page).toMatchObject({ account: null, label: LOOKING });
  });

  it('keeps the account through a short break of its own line after a day of use', () => {
    const { page, seen } = returningPage();
    manager.walletAnswers();
    seen.at = Date.now() - 25 * HOUR;

    manager.setStatus('reconnecting');
    expect(page).toMatchObject({ account: ACCOUNT, label: 'reconnecting' });
    manager.setStatus('connected');

    expect(page).toMatchObject({ account: ACCOUNT, label: 'connected' });
    expect(seen.at).toBeGreaterThan(Date.now() - 1000);
  });

  it('keeps the account when its line drops after a day with the wallet there all the time', () => {
    vi.useFakeTimers();
    const { page } = returningPage();
    manager.walletAnswers();
    vi.advanceTimersByTime(25 * HOUR);

    manager.setStatus('reconnecting');
    manager.givesUp();

    expect(page.account).toBe(ACCOUNT);
    expect(page.label).toMatch(/offline - open MyQRLWallet to answer/);
  });

  it('takes the account off after the computer has slept for a day', () => {
    vi.useFakeTimers();
    const { page } = returningPage();
    manager.walletAnswers();
    // Asleep: the clock goes on and the timers stand still.
    vi.setSystemTime(Date.now() + 25 * HOUR);
    vi.advanceTimersByTime(HOUR / 6);

    manager.setStatus('reconnecting');
    manager.givesUp();

    expect(page).toMatchObject({ account: null, label: SILENT });
  });

  it('keeps the account of a wallet that has answered in a browser that stores no time', () => {
    const { page, seen } = returningPage();
    manager.walletAnswers();
    seen.at = null;

    manager.setStatus('waiting');
    seen.at = null;
    manager.givesUp();

    expect(page.account).toBe(ACCOUNT);
  });

  it('New Connection works while the wallet is silent and asks for the account', async () => {
    const { flow, page, ui } = returningPage();
    manager.searches();
    manager.givesUp();
    manager.paired = undefined;

    await flow.newConnection();
    expect(ui.showQR).toHaveBeenCalledTimes(1);
    expect(page.label).toBe('waiting');
    manager.walletPairs();
    await answerAccountRequest();

    await vi.waitFor(() => {
      expect(page.account).toBe(ACCOUNT);
    });
  });

  it('shows a new code when the wallet says it has ended the pairing', async () => {
    const { page, ui } = returningPage();

    manager.setStatus('reconnecting');
    manager.walletEnds();

    await vi.waitFor(() => {
      expect(ui.showQR).toHaveBeenCalledTimes(1);
    });
    expect(page.account).toBeNull();
  });

  it('comes back in a second tab when the tab that held it is closed', () => {
    const { page, qrl } = returningPage();
    manager.setStatus('reconnecting');
    manager.setStatus('disconnected', 'owned_by_another_tab');
    expect(page).toMatchObject({ account: null, active: null, pickerShown: true });

    manager.walletAnswers();

    expect(page).toMatchObject({ account: ACCOUNT, active: qrl });
  });

  it('stops naming another tab when that one is closed and the wallet stays away', () => {
    const { page } = returningPage();
    manager.setStatus('reconnecting');
    manager.setStatus('disconnected', 'owned_by_another_tab');
    expect(page.label).toMatch(/another tab/);

    // This tab takes the pairing over and looks for the wallet.
    manager.searches();
    manager.givesUp();

    expect(page).toMatchObject({ account: null, active: null, pickerShown: true });
    expect(page.label).not.toMatch(/another tab/);
  });

  it('stops naming another tab when that one is closed and the pairing is over', () => {
    const { page, ui } = returningPage();
    manager.setStatus('reconnecting');
    manager.setStatus('disconnected', 'owned_by_another_tab');

    manager.searches();
    manager.walletEnds();

    expect(page).toMatchObject({ account: null, active: null, pickerShown: true });
    expect(page.label).not.toMatch(/another tab/);
    expect(ui.showQR).not.toHaveBeenCalled();
  });

  it('stays at the picker when another wallet was used in between', () => {
    const { flow, page } = returningPage();
    manager.setStatus('reconnecting');
    manager.setStatus('disconnected', 'owned_by_another_tab');
    flow.otherWalletChosen();

    manager.walletAnswers();

    expect(page).toMatchObject({ account: null, active: null, pickerShown: true });
  });

  it('leaves a page alone that uses another wallet by now', () => {
    const { page } = returningPage();
    const extension = {};
    page.active = extension;
    page.account = null;
    page.label = 'Connected via an extension';

    manager.walletAnswers();

    expect(page).toMatchObject({ active: extension, account: null });
    expect(page.label).toBe('Connected via an extension');
  });

  it('leaves the words of another wallet alone, whatever the saved pairing reports', () => {
    const { flow, page, ui } = returningPage();
    flow.otherWalletChosen();
    const extension = {};
    const shown = { account: 'its account', label: 'Connected via an extension' };
    Object.assign(page, shown, { active: extension });

    manager.setStatus('reconnecting');
    manager.setStatus('disconnected', 'owned_by_another_tab');
    expect(page).toMatchObject(shown);

    manager.walletAnswers();
    manager.searches();
    manager.givesUp();
    expect(page).toMatchObject(shown);

    manager.walletAnswers();
    manager.walletEnds();
    expect(page).toMatchObject(shown);
    expect(page.active).toBe(extension);
    expect(ui.showQR).not.toHaveBeenCalled();
  });

  it('notes when the wallet leaves, and nothing when only the own socket drops', () => {
    const { seen } = returningPage();
    manager.walletAnswers();

    seen.at = 1;
    manager.setStatus('reconnecting');
    manager.setStatus('waiting');
    expect(seen.at).toBe(1);

    manager.setStatus('connected');
    seen.at = 1;
    manager.setStatus('waiting');
    expect(seen.at).toBeGreaterThan(Date.now() - 1000);
  });
});
