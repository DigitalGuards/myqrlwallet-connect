import { planDisconnect, savedPairingCounts } from './demo-utils.js';

const LOOKING = 'Looking for the wallet from your last visit...';
const SILENT =
  'The wallet from your last visit does not answer. Open it and reload this page, or press New Connection.';
/** While the wallet is there, the time is noted this often. */
const NOTE_EVERY_MS = 10 * 60 * 1000;

/**
 * The relay (QRL Connect) connection flow of the example: pairing, New
 * Connection, Disconnect, the account request after a pairing, and what to do
 * with a provider `disconnect` event. Kept free of the DOM and of the SDK
 * imports so the whole flow can be driven by a test with a provider and plain
 * callbacks.
 *
 * Every call this flow makes into the provider that resets or ends the pairing
 * (getConnectionURI, newConnection, disconnect) is an own call. The provider
 * emits a plain `disconnect` while such a call runs, and that event is the
 * call's own doing: reacting to it, for example by pairing again from the
 * handler, would start a second pairing call inside the first and strand the
 * page without an account request. Events are ignored while an own call is in
 * flight. The counter is released in a finally block, so no flag outlives a call.
 *
 * A pairing saved by an earlier visit is no connected wallet. Its account comes
 * onto the page when the wallet answers, see `savedPairingCounts`.
 *
 * @param {object} deps
 * @param {object} deps.qrl                    The QRLConnect provider.
 * @param {object} deps.status                 ConnectionStatus values.
 * @param {object} deps.relayInfo              EIP-6963 info of the relay wallet.
 * @param {() => unknown} deps.getActive       The provider currently in use.
 * @param {(provider: unknown, info: unknown) => void} deps.setActive
 * @param {() => unknown} deps.getActiveInfo
 * @param {object} deps.walletSeen             When the paired wallet was last there, kept across
 *                                             visits: `read()` (time or null) and `mark()`.
 * @param {object} deps.ui                     Callbacks into the page.
 */
export function createRelayFlow({
  qrl,
  status,
  relayInfo,
  getActive,
  setActive,
  getActiveInfo,
  walletSeen,
  ui,
}) {
  let relayAccountRequest = null;
  let ownCalls = 0;
  /** True once the wallet has answered on this page. Saved data never sets it. */
  let answeredHere = false;
  let lastStatus = null;
  let lastNote = Date.now();
  /** True while another tab of this browser holds the pairing and this page shows the picker. */
  let heldElsewhere = false;

  const stillCounts = () =>
    savedPairingCounts({
      answeredHere,
      isMobile: qrl.isMobile(),
      accounts: qrl.getAccounts(),
      lastSeen: walletSeen.read(),
      now: Date.now(),
    });

  function walletAnswered() {
    answeredHere = true;
    walletSeen.mark();
  }

  function noteWallet() {
    const now = Date.now();
    // A tick that comes late: the computer slept, and how long the wallet was there is unknown.
    const onTime = now - lastNote < 2 * NOTE_EVERY_MS;
    lastNote = now;
    if (onTime && lastStatus === status.CONNECTED) walletSeen.mark();
  }

  async function ownCall(call) {
    ownCalls += 1;
    try {
      return await call();
    } finally {
      ownCalls -= 1;
    }
  }

  async function retireRelaySession(context) {
    try {
      await ownCall(() => qrl.disconnect());
      return true;
    } catch (err) {
      ui.log(`${context}: ${err?.message ?? err}. The relay session is still active.`, 'error');
      ui.setStatus('red', 'Disconnect failed - retry required');
      ui.showDisconnectButton();
      return false;
    }
  }

  async function authorizeRelayAccount() {
    if (getActive() !== qrl) return;

    const cached = qrl.getAccounts();
    if (cached.length === 1) {
      ui.showConnectedUI(cached, getActiveInfo());
      return;
    }
    if (relayAccountRequest) return relayAccountRequest;

    const request = (async () => {
      ui.log('Requesting account authorization from MyQRLWallet...', 'info');
      ui.setStatus('yellow', 'Waiting for account approval...');
      try {
        const accounts = await ui.walletRequest(qrl, { method: 'qrl_requestAccounts' });
        if (getActive() !== qrl) return;
        if (!Array.isArray(accounts) || accounts.length !== 1) {
          throw new Error('Wallet returned an invalid account list');
        }
        ui.log(
          `Connected via MyQRLWallet: ${ui.accountForDisplay(accounts[0])}`,
          'success',
          accounts[0]
        );
        ui.setStatus('green', 'Connected via MyQRLWallet');
        ui.showConnectedUI(accounts, getActiveInfo());
      } catch (err) {
        if (getActive() !== qrl) return;
        ui.log(`Account authorization failed: ${err?.message ?? err}`, 'error');
        ui.setStatus('red', 'Account authorization failed');
        const retired = await retireRelaySession('Unable to retire the unauthorized session');
        if (retired) ui.showDisconnectedUI();
      }
    })();

    relayAccountRequest = request;
    try {
      await request;
    } finally {
      if (relayAccountRequest === request) relayAccountRequest = null;
    }
  }

  /**
   * At page load, when the provider has a saved pairing and is looking for its
   * wallet. The wallet stays the active one while the page has no account, so
   * its answer and the answers to requests from before the reload find the page.
   */
  function restoreSaved() {
    ui.log('Found a saved session, checking if your wallet is still reachable...', 'info');
    setActive(qrl, relayInfo);
    ui.syncApprovalWallet(relayInfo);
    if (stillCounts()) {
      ui.showConnectedUI(qrl.getAccounts(), relayInfo);
      // The provider started to reconnect when it was created. Its first status
      // event is still to come, so getStatus() says "disconnected" here.
      ui.updateStatus(status.RECONNECTING);
    } else {
      ui.showSavedPairing(LOOKING);
    }
  }

  function onStatusChanged(next) {
    // The wallet left the channel just now, so it was there until now. A page
    // that lost its own socket cannot tell: it may have slept for hours.
    if (lastStatus === status.CONNECTED && next === status.WAITING) walletSeen.mark();
    lastStatus = next;
    if (getActive() !== qrl) return;
    if (next !== status.CONNECTED && !answeredHere && qrl.hasStoredSession() && !stillCounts()) {
      // The provider looks for the wallet of the saved pairing, also each time
      // the tab comes back into view. A disconnect event ends the search.
      ui.showSavedPairing(LOOKING);
      return;
    }
    // A paired session outlives the wallet app's socket: WAITING with session
    // keys in hand means "wallet app backgrounded", and the code on the page is
    // not waiting for a scan. Actions stay usable: the relay buffers the request
    // and, on mobile, the SDK deep-links the wallet app awake.
    if (next === status.WAITING && qrl.isPaired()) {
      ui.setStatus(
        'yellow',
        qrl.isMobile()
          ? 'Wallet app in background - actions will reopen it'
          : 'Wallet app in background - open MyQRLWallet to answer a request'
      );
      return;
    }
    ui.updateStatus(next);
  }

  function onConnect({ chainId }) {
    walletAnswered();
    if (getActive() === null && heldElsewhere) {
      // The tab that held the pairing is closed.
      setActive(qrl, relayInfo);
      ui.syncApprovalWallet(relayInfo);
    }
    if (getActive() !== qrl) return;
    heldElsewhere = false;
    ui.log(`Wallet connected (chainId: ${chainId})`, 'success');
    ui.updateStatus(status.CONNECTED);
    // A fresh SDK pairing is not authorized until the dApp explicitly asks.
    // Cached reconnects resolve locally without another wallet prompt.
    void authorizeRelayAccount();
  }

  async function onDisconnect({ code, message, reason }) {
    const plan = planDisconnect({
      reason,
      relayActive: getActive() === qrl,
      status: qrl.getStatus(),
      ownCallInFlight: ownCalls > 0,
      hasStoredSession: qrl.hasStoredSession(),
      pairingCounts: stillCounts(),
    });

    if (plan === 'own-call') return;

    if (plan === 'ignore') {
      // The reason belongs to a connection that a new pairing has replaced.
      ui.log(`Ignoring "${message}": a new pairing is in progress.`, 'info');
      return;
    }

    if (plan === 'not-in-use') {
      ui.log(`QRL Connect: ${message}`, 'info');
      // Another wallet's words on the page stay. With no wallet in use, "paired in
      // another tab" has to go: this tab holds the pairing by now, or it is over.
      if (getActive() === null) ui.updateStatus(status.DISCONNECTED);
      return;
    }

    if (plan === 'show-not-restorable' || plan === 'show-owned-elsewhere') {
      // Not restorable: the SDK already dropped the pairing, so show the picker
      // and let the user pair again without reloading the page. Owned elsewhere:
      // another tab owns the pairing and this tab leaves it alone, so nothing
      // here can resume it.
      heldElsewhere = plan === 'show-owned-elsewhere';
      ui.log(message, 'info');
      ui.updateStatus(status.DISCONNECTED);
      ui.showDisconnectedUI();
      ui.setStatus('yellow', message);
      return;
    }

    if (plan === 'show-silent-wallet') {
      // Asleep on another device, or it ended the pairing more than a day ago:
      // from here both look the same. So no account, and no promise that a
      // request would arrive. The saved pairing stays: after a reload, or when
      // this tab comes back into view, the provider looks for the wallet again.
      answeredHere = false;
      ui.log('The wallet of the saved session does not answer.', 'info');
      ui.showSavedPairing(SILENT);
      return;
    }

    ui.log(`Wallet disconnected: ${message} (${code})`, 'error');
    ui.updateStatus(status.DISCONNECTED);

    if (plan === 'show-offline-hint') {
      // The pairing is intact (the reconnect probe gave up on an absent
      // wallet): any action revives it - the request is relay-buffered and, on
      // mobile, deep-links the wallet app awake. Do NOT rotate to a fresh
      // pairing here: that would orphan the wallet side's session.
      ui.setStatus(
        'yellow',
        qrl.isMobile()
          ? 'Wallet app offline - actions will reopen it'
          : 'Wallet app offline - open MyQRLWallet to answer a request'
      );
      ui.log(
        'Wallet unreachable right now; session kept. A request waits for it for up to 5 minutes.',
        'info'
      );
      return;
    }

    // Wallet-initiated disconnect (a terminate cleared the stored session):
    // auto-regenerate QR so user can reconnect.
    // Hide the picker: the user just had a relay session, so the QR is what
    // belongs on screen.
    ui.showDisconnectedUI();
    ui.hidePicker();
    ui.log('Regenerating QR code for reconnection...', 'info');
    try {
      setActive(qrl, relayInfo);
      ui.syncApprovalWallet(relayInfo);
      const uri = await ownCall(() => qrl.getConnectionURI());
      await ui.showQR(uri);
      ui.log(`QR ready. Scan to reconnect (channel: ${qrl.getChannelId()})`, 'info');
      ui.updateStatus(status.WAITING);
    } catch (err) {
      // The old channel is already torn down: hide the stale QR / deep-link /
      // copy affordances so a dead URI cannot be scanned, opened, or copied.
      ui.showDisconnectedUI();
      ui.updateStatus(status.DISCONNECTED);
      ui.log(`Failed to regenerate QR: ${err.message}. Click the wallet again to retry.`, 'error');
    }
  }

  /**
   * The provider clears the authorized account whenever it ends a pairing: in
   * its own reset (inside newConnection or getConnectionURI) and just before the
   * disconnect of a pairing the wallet ended. An empty list therefore says the
   * account is gone and nothing more. It must not reset the page: that would
   * drop the active wallet, and the account request of the next pairing (and the
   * regenerated QR after a wallet-ended pairing) would find nobody to act for.
   */
  function onAccountsChanged(accounts) {
    if (getActive() !== qrl) return;
    if (Array.isArray(accounts) && accounts.length === 0) {
      if (ownCalls > 0) return;
      ui.log('Accounts: none', 'info');
      ui.clearAccount();
      return;
    }
    walletAnswered();
    ui.log(`Accounts: ${ui.accountListForDisplay(accounts)}`, 'success', accounts.join(', '));
    ui.showConnectedUI(accounts, getActiveInfo());
  }

  /** Wire every provider event this flow owns. */
  function attach() {
    qrl.on('connect', onConnect);
    qrl.on('disconnect', onDisconnect);
    qrl.on('accountsChanged', onAccountsChanged);
    qrl.on('statusChanged', onStatusChanged);
    setInterval(noteWallet, NOTE_EVERY_MS);
  }

  /** The user picked another wallet: the saved pairing no longer comes onto the page by itself. */
  function otherWalletChosen() {
    heldElsewhere = false;
  }

  async function connectViaRelay(detail) {
    setActive(qrl, detail.info);
    ui.syncApprovalWallet(detail.info);
    ui.log('Creating connection via QRL Connect (mobile)...', 'info');
    try {
      const uri = await ownCall(() => qrl.getConnectionURI());
      ui.log(`Connection URI generated (channel: ${qrl.getChannelId()})`, 'info');
      if (qrl.isMobile()) {
        const opened = await ui.tryOpenMobileDeepLink(uri, 'connect');
        if (!opened) await ui.showMobileFallback(uri);
      } else {
        await ui.showQR(uri);
      }
      ui.updateStatus(status.WAITING);
    } catch (err) {
      ui.log(`Connection error: ${err.message}`, 'error');
      ui.showDisconnectedUI();
    }
  }

  async function newConnection() {
    if (getActive() !== qrl) return;
    ui.newConnectionBusy(true);
    ui.log('Creating new connection (resetting existing session)...', 'info');
    try {
      const uri = await ownCall(() => qrl.newConnection());
      ui.log(`New connection URI generated (channel: ${qrl.getChannelId()})`, 'info');
      ui.newConnectionPairing();
      if (qrl.isMobile()) {
        const opened = await ui.tryOpenMobileDeepLink(uri, 'newConnection');
        if (!opened) await ui.showMobileFallback(uri);
      } else {
        await ui.showQR(uri);
      }
      ui.updateStatus(status.WAITING);
    } catch (err) {
      ui.log(`New connection error: ${err.message}`, 'error');
    } finally {
      ui.newConnectionBusy(false);
    }
  }

  return {
    attach,
    otherWalletChosen,
    restoreSaved,
    onStatusChanged,
    onConnect,
    onDisconnect,
    onAccountsChanged,
    connectViaRelay,
    newConnection,
    retireRelaySession,
    authorizeRelayAccount,
  };
}
