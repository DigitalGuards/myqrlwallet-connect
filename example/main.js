import {
  QRLConnect,
  ConnectionStatus,
  QRL_CONNECT_PROVIDER_INFO,
  verifyMessageForSigner,
  verifyTypedDataForSigner,
  typedDataSchemeVersion,
  isQrlSignedTypedDataResult,
  hasSigningDescriptor,
  isCurrentQrlAddress,
  bytesToHex,
  formatQrlAddressFingerprint,
  getAppStoreUrl,
  isUserRejection,
} from '@qrlwallet/connect';
// The grouping helper also ships from the package index. This example imports
// the dependency-free `/wallets` subpath because it renders its own picker and
// never loads the pairing modal, so the QR encoder stays out of the bundle.
import { groupMyQrlWallet } from '@qrlwallet/connect-ui/wallets';
import { createExtensionSession } from '@qrlwallet/connect-ui/extension';
// DOM-free helpers for the wallet prompt flow: remembers the sent transaction
// so its button stays disabled while the transaction is awaited, and counts
// the requests that wait for the user in the wallet.
import {
  createApprovalRequests,
  createSentTransactions,
  isApprovalMethod,
  trackedProvider,
} from '@qrlwallet/connect-ui/flow';
// The hint that names the wallet a request is waiting for. A wallet prompt
// does not always come to the front: an extension can sit behind a small
// number on its toolbar icon, and a paired wallet is another device.
import {
  approvalWalletFor,
  bindApprovalHint,
  defineQrlApprovalHint,
} from '@qrlwallet/connect-ui/approval';
import QRCode from 'qrcode';
import { canonicalChainId, makeTypedDemoPayload, parseQuanta } from './demo-utils.js';

// ─── Config ──────────────────────────────────────────────
// Local dev override: set VITE_RELAY_URL before `vite` (e.g. via
// start-test-env.sh) to point at your local backend relay instead of prod.
const RELAY_URL = import.meta.env.VITE_RELAY_URL || 'https://qrlwallet.com';
// Web wallet for the fragment-link pairing handoff (VITE_WEB_WALLET_URL
// override for the dev stack).
const WEB_WALLET_URL = (import.meta.env.VITE_WEB_WALLET_URL || 'https://qrlwallet.com').replace(/\/+$/, '');

// ─── DOM refs ────────────────────────────────────────────
const $ = (id) => document.getElementById(id);

// ─── Approval hint ───────────────────────────────────────
// One counter for the wallet in use. Every request that makes the wallet
// prompt goes through walletRequest() (or a tracked provider), so the hint
// is up exactly while a prompt can be waiting: from the moment the request
// goes to the wallet until the wallet answers.
const approvals = createApprovalRequests();
defineQrlApprovalHint();
const approvalHint = $('approval-hint');
bindApprovalHint(approvalHint, approvals);
const walletRequest = (provider, args) =>
  isApprovalMethod(args.method)
    ? approvals.track(() => provider.request(args))
    : provider.request(args);

/**
 * Tells the hint which wallet to name. Call it whenever the active wallet
 * changes, also to none. The count starts over with the wallet: a request
 * that is still open in the wallet before belongs to that wallet, and this
 * page no longer waits for it.
 */
function syncApprovalWallet(info) {
  approvals.reset();
  approvalHint.wallet = info
    ? approvalWalletFor({ uuid: '', icon: '', ...info })
    : { name: '', icon: null, kind: 'extension' };
}
const statusDot       = $('status-dot');
const statusText      = $('status-text');
const qrContainer     = $('qr-container');
const qrCanvas        = $('qr-canvas');
const uriDisplay      = $('uri-display');
const accountInfo     = $('account-info');
const accountAddr     = $('account-address');
const activeWalletEl  = $('active-wallet');
const walletPicker    = $('wallet-picker');
const walletList      = $('wallet-list');
const btnNewConn      = $('btn-new-connection');
const btnDisconnect   = $('btn-disconnect');
const btnSwitchWallet = $('btn-switch-wallet');
const desktopActions  = $('desktop-actions');
const btnOpenWeb      = $('btn-open-web');
const btnOpenDesktop  = $('btn-open-desktop');
const btnCopyUri      = $('btn-copy-uri');
const btnSend         = $('btn-send');
const btnSign         = $('btn-sign');
const btnSignTyped    = $('btn-sign-typed');
const signTypedInput  = $('sign-typed-payload');
const btnRpc          = $('btn-rpc');
const txResult        = $('tx-result');
const signResult      = $('sign-result');
const signTypedResult = $('sign-typed-result');
const rpcResult       = $('rpc-result');
const logArea         = $('log-area');

// ─── Logger ──────────────────────────────────────────────
function log(msg, type = '', detail = '') {
  const entry = document.createElement('div');
  entry.className = `log-entry ${type}`;
  const time = new Date().toLocaleTimeString();
  entry.textContent = `[${time}] ${msg}`;
  entry.title = detail;
  logArea.appendChild(entry);
  logArea.scrollTop = logArea.scrollHeight;
}

// Code 4001 means the request ended at the wallet before anything was
// broadcast. MyQRLWallet relay wallets also use it for failures they report
// themselves (no stored seed, insufficient funds), so the wallet's message is
// shown with it. Any other error keeps the provider's own message.
function failureText(err) {
  if (isUserRejection(err)) {
    const reason = typeof err?.message === 'string' ? err.message.trim() : '';
    return reason ? `Not approved in the wallet: ${reason}` : 'Not approved in the wallet.';
  }
  return `Error: ${err.message}`;
}

function accountForDisplay(account) {
  return typeof account === 'string' ? formatQrlAddressFingerprint(account) : String(account);
}

function accountListForDisplay(accounts) {
  return Array.isArray(accounts) ? accounts.map(accountForDisplay).join(', ') : '';
}

// ─── Status display ──────────────────────────────────────
const STATUS_CONFIG = {
  [ConnectionStatus.DISCONNECTED]:  { color: 'red',    label: 'Disconnected' },
  [ConnectionStatus.CONNECTING]:    { color: 'yellow', label: 'Connecting to relay...' },
  [ConnectionStatus.WAITING]:       { color: 'yellow', label: 'Waiting for wallet scan...' },
  [ConnectionStatus.KEY_EXCHANGE]:  { color: 'yellow', label: 'Exchanging keys...' },
  [ConnectionStatus.CONNECTED]:     { color: 'green',  label: 'Connected' },
  [ConnectionStatus.RECONNECTING]:  { color: 'yellow', label: 'Reconnecting...' },
};

function updateStatus(status) {
  const cfg = STATUS_CONFIG[status] || STATUS_CONFIG[ConnectionStatus.DISCONNECTED];
  statusDot.className = `dot ${cfg.color}`;
  statusText.textContent = cfg.label;
}

// Direct status writer for non-relay flows (e.g. extension), so we don't
// reuse the relay-specific labels in `STATUS_CONFIG`.
function setStatus(color, label) {
  statusDot.className = `dot ${color}`;
  statusText.textContent = label;
}

// ─── EIP-6963 wallet discovery ───────────────────────────
//
// The dApp listens for any wallet that announces itself via EIP-6963 - both
// the official QRL browser extension (rdns: theqrl.org) and our own SDK
// (rdns: com.qrlwallet.connect, announced when QRLConnect is constructed).
// Injected QRL extensions: the upstream QRL Web3 Wallet and the
// MyQRLWallet Extension fork (com.qrlwallet.extension). Both take the
// extension tx shape; everything else EIP-1193-compatible is listed too
// since this example doubles as a diagnostic harness.
//
// MyQRLWallet announces twice, once per transport. The picker shows it as a
// single row via groupMyQrlWallet() from @qrlwallet/connect-ui: the row body
// uses the extension when it is installed, and a secondary action opens the
// relay pairing flow for the phone, web and desktop wallets.
const QRL_EXTENSION_RDNS = new Set(['theqrl.org', 'com.qrlwallet.extension']);
const QRL_CONNECT_RDNS   = QRL_CONNECT_PROVIDER_INFO.rdns;

const discovered = new Map(); // uuid -> { info, provider }

function renderWalletPicker() {
  walletList.innerHTML = '';
  if (discovered.size === 0) {
    const empty = document.createElement('div');
    empty.className = 'wallet-empty';
    empty.textContent = 'No QRL wallets detected. Install the QRL Web3 Wallet extension or use MyQRLWallet on mobile.';
    walletList.appendChild(empty);
    return;
  }
  // groupMyQrlWallet folds the extension and relay announcements into one
  // MyQRLWallet row; every other announced wallet passes through unchanged.
  for (const entry of groupMyQrlWallet(discovered.values())) {
    walletList.appendChild(
      entry.kind === 'myqrlwallet' ? buildMyQrlWalletRow(entry) : buildWalletRow(entry)
    );
  }
}

// Wallet metadata is attacker-controlled: any page script can dispatch
// `eip6963:announceProvider`. Every row below is therefore built with
// createElement + textContent, since HTML interpolation here would be XSS.
function buildWalletRow(entry) {
  const row = document.createElement('button');
  row.className = 'wallet-row';

  const icon = document.createElement('img');
  icon.className = 'wallet-icon';
  icon.src = entry.icon;
  icon.alt = entry.name;

  const name = document.createElement('span');
  name.className = 'wallet-name';
  name.textContent = entry.name;

  const rdns = document.createElement('span');
  rdns.className = 'wallet-rdns';
  rdns.textContent = entry.rdns;

  row.append(icon, name, rdns);
  row.addEventListener('click', () => connectWith(entry.detail));
  return row;
}

// One MyQRLWallet row. The row body takes the extension when it is installed
// and relay pairing otherwise; the extra button always starts relay pairing
// for the phone, web and desktop wallets.
function buildMyQrlWalletRow(entry) {
  const group = document.createElement('div');
  group.className = 'wallet-entry';

  const row = document.createElement('button');
  row.className = 'wallet-row';
  row.setAttribute(
    'aria-label',
    entry.primary === 'extension'
      ? `Connect ${entry.name} browser extension`
      : `Connect ${entry.name} on phone, web or desktop`
  );

  const icon = document.createElement('img');
  icon.className = 'wallet-icon';
  icon.src = entry.icon;
  icon.alt = entry.name;

  const name = document.createElement('span');
  name.className = 'wallet-name';
  name.textContent = entry.name;

  const path = document.createElement('span');
  path.className = 'wallet-path';
  path.textContent = entry.primaryLabel;

  row.append(icon, name, path);
  row.addEventListener('click', () => connectMyQrlWallet(entry, entry.primary));
  group.appendChild(row);

  if (entry.secondary === 'relay') {
    const alt = document.createElement('button');
    alt.className = 'wallet-alt';
    alt.textContent = entry.secondaryLabel;
    alt.setAttribute('aria-label', `${entry.secondaryLabel} to connect ${entry.name}`);
    alt.addEventListener('click', () => connectMyQrlWallet(entry, 'relay'));
    group.appendChild(alt);
  }

  return group;
}

function showPicker() {
  walletPicker.classList.remove('hidden');
}

function hidePicker() {
  walletPicker.classList.add('hidden');
}

// ─── QRLConnect (mobile relay) instance ──────────────────
//
// Constructing it triggers the EIP-6963 announce, so it shows up in our
// own picker alongside any extension provider.
let connectedAccount = null;
let connectedChainId = null;
let userDisconnected = false;
let relayAccountRequest = null;
let typedEdited = false; // becomes true once the user edits the typed-data box
let activeProvider = null;       // The wallet provider currently in use.
let activeProviderInfo = null;   // EIP-6963 info for the active wallet.
let extensionSession = null;
// Send-button state: a send awaiting wallet approval, and a sent transaction
// awaiting its receipt (see "Pending transaction" below).
let sending = false;
let pendingTimer = null;
let pendingAccount = null;
let pendingProvider = null;
const EXTENSION_SESSION_KEY = 'qrlconnect:extension';

function rememberExtension(rdns) {
  try {
    if (rdns) sessionStorage.setItem(EXTENSION_SESSION_KEY, rdns);
    else sessionStorage.removeItem(EXTENSION_SESSION_KEY);
  } catch { /* Session storage is optional. */ }
}

function rememberedExtension() {
  try { return sessionStorage.getItem(EXTENSION_SESSION_KEY); }
  catch { return null; }
}

function disposeExtensionSession() {
  extensionSession?.dispose();
  extensionSession = null;
  rememberExtension(null);
}

const qrl = new QRLConnect({
  dappMetadata: {
    name: 'QRL Connect Test dApp',
    url: location.origin,
    // Return-to-dApp target (WalletConnect-style peer redirect): after the
    // wallet approves a request on mobile, it bounces the user back here
    // instead of stranding them in the wallet app.
    redirectUrl: location.href,
  },
  relayUrl: RELAY_URL,
  debug: true,
  autoReconnect: true,
});

window.addEventListener('eip6963:announceProvider', (event) => {
  const { detail } = event;
  if (!detail?.info?.uuid) return;
  if (discovered.has(detail.info.uuid)) return;
  discovered.set(detail.info.uuid, detail);
  log(`Wallet detected: ${detail.info.name} (${detail.info.rdns})`, 'info');
  renderWalletPicker();
  if (detail.info.rdns === rememberedExtension() && !activeProvider && !qrl.hasStoredSession()) {
    void connectViaExtension(detail, true);
  }
});

// Spec: dispatch requestProvider after listener is registered so any wallet
// that already announced before we listened will re-announce.
window.dispatchEvent(new Event('eip6963:requestProvider'));

// ─── Active-wallet UI helpers ────────────────────────────
function showConnectedUI(accounts, providerInfo) {
  if (!Array.isArray(accounts) || accounts.length !== 1 || !isCurrentQrlAddress(accounts[0])) {
    showDisconnectedUI();
    setStatus('red', 'Wallet returned an invalid QRL address');
    return;
  }
  connectedAccount = accounts?.[0] || null;
  connectedChainId = null;
  // A different account or wallet never inherits the previous send's hold.
  if (pendingTimer !== null && (pendingAccount !== connectedAccount || pendingProvider !== activeProvider)) endPending();
  const provider = activeProvider;
  const account = connectedAccount;
  const extensionState = extensionSession?.getState();
  void provider.request({ method: 'qrl_chainId' }).then(chainId => {
    if (activeProvider !== provider || connectedAccount !== account) return;
    if (provider !== qrl && extensionSession?.getState() !== extensionState) return;
    connectedChainId = canonicalChainId(chainId);
    if (!typedEdited) refreshTypedPlaceholder();
  }).catch(error => log(`Could not read wallet chain: ${error.message}`, 'error'));
  // Reflect the connected account in the local typed-data probe unless edited.
  if (!typedEdited) refreshTypedPlaceholder();
  accountAddr.textContent = connectedAccount
    ? formatQrlAddressFingerprint(connectedAccount)
    : 'Not connected';
  accountAddr.title = connectedAccount || '';
  activeWalletEl.textContent = providerInfo
    ? `${providerInfo.name} (${providerInfo.rdns})`
    : '';
  accountInfo.classList.remove('hidden');
  qrContainer.classList.add('hidden');
  uriDisplay.classList.add('hidden');
  desktopActions.classList.add('hidden');
  hidePicker();
  btnDisconnect.classList.remove('hidden');
  btnSwitchWallet.classList.remove('hidden');
  // "New Connection" only makes sense for the relay flow, not the extension.
  if (providerInfo?.rdns === QRL_CONNECT_RDNS) {
    btnNewConn.classList.remove('hidden');
  } else {
    btnNewConn.classList.add('hidden');
  }
  syncSendButton();
  btnSign.disabled = false;
  btnSignTyped.disabled = false;
  btnRpc.disabled = false;
}

accountAddr.addEventListener('click', async () => {
  if (!connectedAccount) return;
  try {
    await navigator.clipboard.writeText(connectedAccount);
    log('Connected account copied in full.', 'success');
  } catch (err) {
    log(`Account copy failed (${err.message}).`, 'error');
  }
});

function showDisconnectedUI() {
  endPending();
  connectedAccount = null;
  connectedChainId = null;
  activeProvider = null;
  activeProviderInfo = null;
  // Also forgets a request lost with the connection, which never settles.
  syncApprovalWallet(null);
  accountInfo.classList.add('hidden');
  // Disconnected must never display a live-looking connection surface: the
  // QR, code text, and desktop deep-link/copy actions all point at a channel
  // that no longer exists (showQR re-shows them when a fresh URI is ready).
  qrContainer.classList.add('hidden');
  uriDisplay.classList.add('hidden');
  desktopActions.classList.add('hidden');
  btnDisconnect.classList.add('hidden');
  btnNewConn.classList.add('hidden');
  btnSwitchWallet.classList.add('hidden');
  btnSend.disabled = true;
  btnSign.disabled = true;
  btnSignTyped.disabled = true;
  btnRpc.disabled = true;
  showPicker();
}

async function retireRelaySession(context) {
  userDisconnected = true;
  try {
    await qrl.disconnect();
    return true;
  } catch (err) {
    userDisconnected = false;
    log(`${context}: ${err?.message ?? err}. The relay session is still active.`, 'error');
    setStatus('red', 'Disconnect failed - retry required');
    btnDisconnect.classList.remove('hidden');
    return false;
  }
}

async function authorizeRelayAccount() {
  if (activeProvider !== qrl) return;

  const cached = qrl.getAccounts();
  if (cached.length === 1) {
    showConnectedUI(cached, activeProviderInfo);
    return;
  }
  if (relayAccountRequest) return relayAccountRequest;

  const request = (async () => {
    log('Requesting account authorization from MyQRLWallet...', 'info');
    setStatus('yellow', 'Waiting for account approval...');
    try {
      const accounts = await walletRequest(qrl, { method: 'qrl_requestAccounts' });
      if (activeProvider !== qrl) return;
      if (!Array.isArray(accounts) || accounts.length !== 1) {
        throw new Error('Wallet returned an invalid account list');
      }
      log(
        `Connected via MyQRLWallet: ${accountForDisplay(accounts[0])}`,
        'success',
        accounts[0],
      );
      setStatus('green', 'Connected via MyQRLWallet');
      showConnectedUI(accounts, activeProviderInfo);
    } catch (err) {
      if (activeProvider !== qrl) return;
      log(`Account authorization failed: ${err?.message ?? err}`, 'error');
      setStatus('red', 'Account authorization failed');
      const retired = await retireRelaySession('Unable to retire the unauthorized session');
      if (retired) showDisconnectedUI();
    }
  })();

  relayAccountRequest = request;
  try {
    await request;
  } finally {
    if (relayAccountRequest === request) relayAccountRequest = null;
  }
}

// ─── SDK event wiring (relay flow) ───────────────────────
qrl.on('connect', ({ chainId }) => {
  log(`Wallet connected (chainId: ${chainId})`, 'success');
  updateStatus(ConnectionStatus.CONNECTED);
  // A fresh SDK 4 pairing is not authorized until the dApp explicitly asks.
  // Cached reconnects resolve locally without another wallet prompt.
  void authorizeRelayAccount();
});

qrl.on('disconnect', async ({ code, message, reason }) => {
  if (reason === 'session_not_restorable') {
    // The relay refused the stored pairing and the SDK already dropped it.
    // Nothing is left to retire: show the picker so the user can pair again
    // without reloading the page.
    log(message, 'info');
    updateStatus(ConnectionStatus.DISCONNECTED);
    if (activeProvider !== qrl) return;
    userDisconnected = false;
    showDisconnectedUI();
    setStatus('yellow', message);
    return;
  }

  if (reason === 'owned_by_another_tab') {
    // Another tab owns the stored pairing and this tab leaves it alone. There is
    // nothing here for an action to resume.
    log(message, 'info');
    updateStatus(ConnectionStatus.DISCONNECTED);
    if (activeProvider !== qrl) return;
    userDisconnected = false;
    showDisconnectedUI();
    setStatus('yellow', message);
    return;
  }

  log(`Wallet disconnected: ${message} (${code})`, 'error');
  updateStatus(ConnectionStatus.DISCONNECTED);

  if (activeProvider !== qrl) return;

  if (reason === 'wallet_away') {
    // The pairing is intact: any action reopens it.
    setStatus('yellow', 'Wallet app offline - an action (or opening MyQRLWallet) resumes it');
    log('Wallet unreachable right now; session kept. Sending a request reopens the app.', 'info');
    return;
  }

  if (userDisconnected) {
    userDisconnected = false;
    showDisconnectedUI();
    return;
  }

  // The SDK also surfaces DISCONNECTED when its reconnect probe gave up on
  // an absent wallet (app closed or asleep). The session is still stored and
  // any action revives it - the request is relay-buffered and, on mobile,
  // deep-links the wallet app awake. Do NOT rotate to a fresh pairing here:
  // that would orphan the wallet side's session. Only a wallet-initiated
  // terminate (which clears the stored session) falls through to re-pair.
  if (qrl.hasStoredSession()) {
    setStatus('yellow', 'Wallet app offline - an action (or opening MyQRLWallet) resumes it');
    log('Wallet unreachable right now; session kept. Sending a request reopens the app.', 'info');
    return;
  }

  // Wallet-initiated disconnect: auto-regenerate QR so user can reconnect.
  // Hide the picker - we know the user just had a relay session, so the QR
  // is the right thing to show, not a wallet picker on top of it.
  showDisconnectedUI();
  hidePicker();
  log('Regenerating QR code for reconnection...', 'info');
  try {
    activeProvider = qrl;
    activeProviderInfo = {
      name: QRL_CONNECT_PROVIDER_INFO.name,
      rdns: QRL_CONNECT_RDNS,
    };
    syncApprovalWallet(QRL_CONNECT_PROVIDER_INFO);
    const uri = await qrl.getConnectionURI();
    await showQR(uri);
    log(`QR ready. Scan to reconnect (channel: ${qrl.getChannelId()})`, 'info');
    updateStatus(ConnectionStatus.WAITING);
  } catch (err) {
    // The old channel is already torn down: hide the stale QR / deep-link /
    // copy affordances so a dead URI cannot be scanned, opened, or copied.
    showDisconnectedUI();
    updateStatus(ConnectionStatus.DISCONNECTED);
    log(`Failed to regenerate QR: ${err.message}. Click the wallet again to retry.`, 'error');
  }
});

qrl.on('accountsChanged', (accounts) => {
  if (activeProvider !== qrl) return;
  log(`Accounts: ${accountListForDisplay(accounts)}`, 'success', accounts.join(', '));
  showConnectedUI(accounts, activeProviderInfo);
});

qrl.on('chainChanged', (chainId) => {
  if (activeProvider !== qrl) return;
  log(`Chain changed: ${chainId}`, 'info');
  connectedChainId = null;
  try { connectedChainId = canonicalChainId(chainId); } catch { /* Next request rechecks the chain. */ }
  if (!typedEdited) refreshTypedPlaceholder();
});

qrl.on('statusChanged', (status) => {
  if (activeProvider !== qrl) return;
  // A paired session outlives the wallet app's socket: WAITING with session
  // keys in hand means "wallet app backgrounded", not "waiting for a scan".
  // Actions stay usable - the relay buffers the request and, on mobile, the
  // SDK deep-links the wallet app awake.
  if (status === ConnectionStatus.WAITING && qrl.isPaired()) {
    setStatus('yellow', 'Wallet app in background - actions will reopen it');
    return;
  }
  updateStatus(status);
});

// A same-device return redirect reloads this page, destroying the awaiting
// promise; the SDK persists in-flight ids and replays the wallet's answer
// here so the result is not lost.
qrl.on('late_response', ({ method, result, error }) => {
  if (activeProvider !== qrl) return;
  const boxes = {
    qrl_sendTransaction: txResult,
    qrl_signMessage: signResult,
    qrl_signTypedData: signTypedResult,
  };
  const box = boxes[method];
  if (error) {
    log(`[after reload] ${method} failed: ${error.message}`, 'error');
    if (box) {
      box.textContent = failureText(error);
      box.classList.remove('hidden');
    }
    return;
  }
  log(`[after reload] ${method} completed while this page was reloading`, 'success');
  if (!box) return;
  box.style.whiteSpace = 'pre-wrap';
  box.textContent =
    typeof result === 'string'
      ? `tx: ${result} (completed after page reload)`
      : `${JSON.stringify(result, null, 2)}\n(completed after page reload)`;
  box.classList.remove('hidden');
});

// ─── QR rendering helper ─────────────────────────────────
async function showQR(uri) {
  qrContainer.classList.remove('hidden');
  await QRCode.toCanvas(qrCanvas, uri, {
    width: 280,
    margin: 2,
    color: { dark: '#000000', light: '#ffffff' },
  });
  uriDisplay.textContent = uri;
  uriDisplay.classList.remove('hidden');
  // Desktop browsers: offer the web-wallet fragment handoff (the URI travels
  // in the URL fragment, so it never reaches a server; the wallet scrubs it
  // and asks for consent), the qrlconnect:// protocol-handler deep link
  // (opens the MyQRLWallet desktop app if installed) plus a copy button for
  // the wallet's paste-code fallback. Mobile already auto-deep-links.
  btnOpenWeb.href = `${WEB_WALLET_URL}/dapp-sessions#qrlconnect=${encodeURIComponent(uri)}`;
  btnOpenDesktop.href = uri;
  if (!qrl.isMobile()) desktopActions.classList.remove('hidden');
}

// ─── Mobile deep link helper ─────────────────────────────
//
// Resolves true when something handled the qrlconnect:// navigation (the
// page went hidden, so the wallet app opened) and false when the page is
// still visible after the timeout: app not installed (silent failure on
// Android, blocking alert on iOS) or the user dismissed the OS chooser.
// Callers must treat false as "show fallback pairing UI", not as proof
// the app is absent. Mirrors attemptWalletRedirect in the SDK.
const APP_STORE_URL = getAppStoreUrl();

function tryOpenMobileDeepLink(uri, sourceLabel) {
  if (!qrl.isMobile()) return Promise.resolve(false);

  log(`[Mobile] Deep link attempt (${sourceLabel})`, 'info');
  log(`[Mobile] URI: ${uri}`, 'info');

  return new Promise((resolve) => {
    let settled = false;
    let timer;
    const finish = (opened) => {
      if (settled) return;
      settled = true;
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('pagehide', onPageHide);
      clearTimeout(timer);
      resolve(opened);
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        log('[Mobile] Page hidden after deep link attempt (wallet opened)', 'success');
        finish(true);
      }
    };
    const onPageHide = () => {
      log('[Mobile] Page backgrounded after deep link attempt', 'success');
      finish(true);
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('pagehide', onPageHide);

    timer = setTimeout(() => {
      log(`[Mobile] Nothing handled the deep link. Wallet app not installed? Get MyQRLWallet: ${APP_STORE_URL}`, 'error');
      finish(false);
    }, 1800);

    window.location.href = uri;
  });
}

// Fallback pairing UI for a failed mobile deep link: the copy-code actions
// (normally desktop-only) plus the connection URI, so the user can install
// the app or pair via the wallet at qrlwallet.com with the copied code.
async function showMobileFallback(uri) {
  await showQR(uri);
  desktopActions.classList.remove('hidden');
}

// Keep the selected extension through lock and pending approval. The helper's
// passive grant check clears the session when an unlocked wallet removes access.
function showExtensionUnavailable(status) {
  endPending();
  connectedAccount = null;
  connectedChainId = null;
  accountAddr.textContent = 'Account unavailable';
  accountAddr.title = '';
  accountInfo.classList.add('hidden');
  qrContainer.classList.add('hidden');
  uriDisplay.classList.add('hidden');
  desktopActions.classList.add('hidden');
  btnNewConn.classList.add('hidden');
  btnDisconnect.classList.remove('hidden');
  btnSwitchWallet.classList.remove('hidden');
  btnDisconnect.disabled = status === 'disconnecting';
  btnSwitchWallet.disabled = status === 'disconnecting';
  btnSend.disabled = true;
  btnSign.disabled = true;
  btnSignTyped.disabled = true;
  btnRpc.disabled = true;
  if (!typedEdited) refreshTypedPlaceholder();
  if (status === 'locked') showPicker();
  else hidePicker();
}

// ─── Connect dispatch ────────────────────────────────────
async function connectMyQrlWallet(entry, transport) {
  const detail = transport === 'extension' ? entry.extension : entry.relay;
  if (!detail) return;
  await connectWith(detail);
}

async function connectWith(detail) {
  disposeExtensionSession();
  hidePicker();
  if (detail.info.rdns === QRL_CONNECT_RDNS) {
    await connectViaRelay(detail);
  } else {
    await connectViaExtension(detail);
  }
}

async function connectViaRelay(detail) {
  activeProvider = qrl;
  activeProviderInfo = detail.info;
  syncApprovalWallet(activeProviderInfo);
  log('Creating connection via QRL Connect (mobile)...', 'info');
  try {
    const uri = await qrl.getConnectionURI();
    log(`Connection URI generated (channel: ${qrl.getChannelId()})`, 'info');
    if (qrl.isMobile()) {
      const opened = await tryOpenMobileDeepLink(uri, 'connect');
      if (!opened) await showMobileFallback(uri);
    } else {
      await showQR(uri);
    }
    updateStatus(ConnectionStatus.WAITING);
  } catch (err) {
    log(`Connection error: ${err.message}`, 'error');
    showDisconnectedUI();
  }
}

async function connectViaExtension(detail, restore = false) {
  disposeExtensionSession();
  activeProvider = detail.provider;
  activeProviderInfo = detail.info;
  syncApprovalWallet(activeProviderInfo);
  const walletName = detail.info.name;
  let previousState = null;
  // The session sends the connect and permission requests itself, so it gets
  // the tracked provider: those prompts count too.
  const session = createExtensionSession(trackedProvider(detail.provider, approvals), {
    validateAccount: isCurrentQrlAddress,
    onStateChange(state) {
      if (extensionSession !== session) return;
      rememberExtension(state.intent ? detail.info.rdns : null);
      if (state.status === 'connected') {
        const accountsChanged = state.accounts.join(',') !== previousState?.accounts.join(',');
        if (previousState?.status !== 'connected' || accountsChanged) {
          log(`Connected via ${walletName}: ${accountListForDisplay(state.accounts)}`, 'success', state.accounts.join(', '));
          showConnectedUI(state.accounts, detail.info);
          if (!connectedAccount) { disposeExtensionSession(); return; }
        }
        setStatus('green', `Connected via ${walletName}`);
        if (state.chainId !== null) {
          connectedChainId = null;
          try { connectedChainId = canonicalChainId(state.chainId); }
          catch { /* Account actions recheck the chain before use. */ }
          if (!typedEdited) refreshTypedPlaceholder();
        }
      } else if (state.intent || state.status === 'disconnecting') {
        showExtensionUnavailable(state.status);
        if (state.status === 'pending') {
          setStatus('yellow', restore ? `Checking ${walletName}...` : `Waiting for ${walletName} approval...`);
        } else if (state.status === 'locked') {
          setStatus('yellow', 'Wallet locked. Unlock to check access.');
        } else {
          setStatus('yellow', 'Disconnecting...');
        }
      } else {
        disposeExtensionSession();
        showDisconnectedUI();
        if (state.status === 'rejected') {
          log(`${walletName}: connection request rejected or timed out.`, 'error');
          setStatus('red', 'Connection rejected or timed out');
        } else if (state.error) {
          log(`${walletName}: ${state.error.message}`, 'error');
          setStatus('red', state.error.operation === 'disconnect'
            ? 'Disconnected locally. Wallet reported: ' + state.error.message
            : 'Wallet connection failed: ' + state.error.message);
        } else {
          log('Disconnected', 'info');
          setStatus('red', 'Disconnected');
        }
      }
      previousState = state;
    },
  });
  extensionSession = session;
  btnDisconnect.disabled = false;
  btnSwitchWallet.disabled = false;
  log(`${restore ? 'Restoring connection to' : 'Requesting accounts from'} ${walletName}...`, 'info');
  // The extension can keep its original request pending through unlock and
  // approval. The hint helps users find a blocked popup in the toolbar.
  const hintTimer = setTimeout(() => {
    if (restore || extensionSession !== session || session.getState().status !== 'pending') return;
    log(`Open the ${walletName} toolbar icon to unlock and approve the connection.`, 'info');
    setStatus('yellow', `Unlock and approve in ${walletName} (toolbar icon)`);
  }, 3000);
  try {
    await (restore ? session.restore() : session.connect());
  } finally {
    clearTimeout(hintTimer);
  }
}

// ─── Switch wallet (re-open picker) ──────────────────────
btnSwitchWallet.addEventListener('click', async () => {
  disposeExtensionSession();
  if (activeProvider === qrl) {
    const retired = await retireRelaySession('Unable to switch wallets');
    if (!retired) return;
  }
  showDisconnectedUI();
  updateStatus(ConnectionStatus.DISCONNECTED);
});

// ─── New Connection (relay-only, fresh channel) ──────────
btnNewConn.addEventListener('click', async () => {
  if (activeProvider !== qrl) return;
  btnNewConn.disabled = true;
  btnNewConn.textContent = 'Generating...';
  log('Creating new connection (resetting existing session)...', 'info');

  try {
    const uri = await qrl.newConnection();
    log(`New connection URI generated (channel: ${qrl.getChannelId()})`, 'info');
    accountInfo.classList.add('hidden');
    btnDisconnect.classList.add('hidden');
    btnSend.disabled = true;
    btnSign.disabled = true;
    btnSignTyped.disabled = true;
    btnRpc.disabled = true;
    if (qrl.isMobile()) {
      const opened = await tryOpenMobileDeepLink(uri, 'newConnection');
      if (!opened) await showMobileFallback(uri);
    } else {
      await showQR(uri);
    }
    btnNewConn.textContent = 'New Connection';
    btnNewConn.disabled = false;
    updateStatus(ConnectionStatus.WAITING);
  } catch (err) {
    log(`New connection error: ${err.message}`, 'error');
    btnNewConn.textContent = 'New Connection';
    btnNewConn.disabled = false;
  }
});

// ─── Disconnect ──────────────────────────────────────────
btnDisconnect.addEventListener('click', async () => {
  if (extensionSession) {
    await extensionSession.disconnect();
    btnDisconnect.disabled = false;
    btnSwitchWallet.disabled = false;
    return;
  }
  if (activeProvider === qrl) {
    const retired = await retireRelaySession('Unable to disconnect');
    if (!retired) return;
  }
  log('Disconnected', 'info');
  updateStatus(ConnectionStatus.DISCONNECTED);
  showDisconnectedUI();
});

// ─── Desktop wallet actions (deep link + copy) ───────────
// The anchor's href is the qrlconnect:// URI; the OS protocol handler opens
// the MyQRLWallet desktop app (if installed), which stages the URI behind a
// consent modal. The browser stays on this page (no navigation happens).
btnOpenDesktop.addEventListener('click', () => {
  log('[Desktop] Opening in MyQRLWallet via qrlconnect:// protocol handler...', 'info');
  log('[Desktop] Nothing happened? Install the desktop wallet, use the web wallet button, or copy the code and paste it under dApp Sessions.', 'info');
});

btnOpenWeb.addEventListener('click', (e) => {
  // Defensive: the row is hidden until displayQR fills the href, but a
  // stale '#' href must never open a blank self-tab.
  const href = btnOpenWeb.getAttribute('href') || '';
  if (href === '#' || href === '') {
    e.preventDefault();
    return;
  }
  log('[Web] Opening the web wallet with the pairing code in the URL fragment. Approve the connection there.', 'info');
});

// Static label + a single cleared timeout: capturing textContent after the
// await races overlapping clicks and can stick the button on 'Copied!'.
const COPY_URI_LABEL = 'Copy connection code';
let copyUriResetTimer = null;
btnCopyUri.addEventListener('click', async () => {
  const uri = btnOpenDesktop.getAttribute('href') || '';
  if (!uri.startsWith('qrlconnect:')) return;
  try {
    await navigator.clipboard.writeText(uri);
    btnCopyUri.textContent = 'Copied!';
    clearTimeout(copyUriResetTimer);
    copyUriResetTimer = setTimeout(() => {
      btnCopyUri.textContent = COPY_URI_LABEL;
    }, 1500);
    log('[Desktop] Connection code copied. Paste it in the wallet under Settings > dApp Sessions.', 'success');
  } catch (err) {
    log(`[Desktop] Copy failed (${err.message}). Select the code text above and copy manually.`, 'error');
  }
});

// ─── Pending transaction ─────────────────────────────────
// The wallet returns the hash when it broadcasts, before the transaction is
// mined. Show a link to it and keep the send button disabled until the receipt
// arrives or the hold (3 minutes by default) runs out, so a second click cannot
// send a duplicate while the first is still awaited.
const EXPLORER_TX_URL = 'https://shorscan.com/tx/';
const EXPLORER_CHAIN_ID = '0x301825'; // the v3 testnet ShorScan indexes
const SEND_KEY = 'send';
const RECEIPT_POLL_MS = 5000;
const sentTransactions = createSentTransactions();

// One place decides the Send button's state and label.
function syncSendButton() {
  if (sending) {
    btnSend.disabled = true;
    btnSend.textContent = 'Waiting for approval...';
  } else if (pendingTimer !== null) {
    btnSend.disabled = true;
    btnSend.textContent = 'Transaction pending...';
  } else {
    btnSend.disabled = !connectedAccount;
    btnSend.textContent = 'Send Transaction';
  }
}

function endPending() {
  if (pendingTimer !== null) clearInterval(pendingTimer);
  pendingTimer = null;
  pendingAccount = null;
  pendingProvider = null;
  sentTransactions.clear(SEND_KEY);
  syncSendButton();
}

// Result line: a label, then a link to the explorer on the chain it indexes,
// or the bare hash on any other chain.
function renderTxLine(label, hash, chainId) {
  txResult.textContent = `${label} `;
  if (chainId === EXPLORER_CHAIN_ID) {
    const link = document.createElement('a');
    link.href = `${EXPLORER_TX_URL}${hash}`;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = hash;
    txResult.appendChild(link);
  } else {
    txResult.appendChild(document.createTextNode(hash));
  }
  txResult.classList.remove('hidden');
}

function showPendingTransaction(provider, from, chainId) {
  const sent = sentTransactions.get(SEND_KEY);
  if (!sent) return;
  renderTxLine('Pending tx:', sent.hash, chainId);

  if (pendingTimer !== null) clearInterval(pendingTimer);
  pendingAccount = from;
  pendingProvider = provider;
  let readInFlight = false;
  pendingTimer = setInterval(async () => {
    if (activeProvider !== provider || connectedAccount !== from) {
      endPending();
      return;
    }
    if (!sentTransactions.isHeld(SEND_KEY, Date.now())) {
      renderTxLine('Not confirmed after 3 minutes. Check the explorer before sending again:', sent.hash, chainId);
      endPending();
      return;
    }
    if (readInFlight) return;
    readInFlight = true;
    try {
      const receipt = await provider.request({
        method: 'qrl_getTransactionReceipt',
        params: [sent.hash],
      });
      if (receipt && sentTransactions.get(SEND_KEY) === sent) {
        if (receipt.status === '0x0') {
          log(`Transaction reverted: ${sent.hash}`, 'error');
          renderTxLine('Transaction reverted:', sent.hash, chainId);
        } else if (receipt.status === '0x1') {
          log(`Transaction mined: ${sent.hash}`, 'success');
          renderTxLine('Mined tx:', sent.hash, chainId);
        } else {
          log(`Transaction included: ${sent.hash}`, 'info');
          renderTxLine('Included tx (no status in receipt):', sent.hash, chainId);
        }
        endPending();
      }
    } catch {
      // A failed read is retried on the next poll; the hold still ends the wait.
    } finally {
      readInFlight = false;
    }
  }, RECEIPT_POLL_MS);
  syncSendButton();
}

// ─── Send Transaction ────────────────────────────────────
btnSend.addEventListener('click', async () => {
  const to = $('tx-to').value.trim();
  const qrlAmount = $('tx-value').value.trim();

  if (!isCurrentQrlAddress(to)) { log('Enter a valid QRL address', 'error'); return; }
  let weiValue;
  try { weiValue = parseQuanta(qrlAmount); } catch (error) { log(error.message, 'error'); return; }
  const provider = activeProvider;
  const from = connectedAccount;
  if (!provider || !isCurrentQrlAddress(from)) return;

  sending = true;
  syncSendButton();
  txResult.classList.add('hidden');
  log(`Sending ${qrlAmount} QRL to ${accountForDisplay(to)}...`, 'info', to);

  try {
    const chainId = canonicalChainId(await provider.request({ method: 'qrl_chainId' }));
    // The two transports need different tx shapes. The relay wallet
    // estimates gas itself, so it gets the minimal hex shape. The extension
    // feeds the dApp's fields straight into web3 signTransaction: it needs
    // a numeric gas limit under both keys, a decimal-string value, and
    // type "0x2" (its legacy gasPrice branch fails web3 gas validation).
    // Shape device-verified on quantaswap.io, 2026-07-09.
    let txParams;
    if (QRL_EXTENSION_RDNS.has(activeProviderInfo?.rdns)) {
      let gasLimit = 100000;
      try {
        const estimated = await provider.request({
          method: 'qrl_estimateGas',
          params: [{ from, to, value: '0x' + weiValue.toString(16) }],
        });
        gasLimit = Number((BigInt(estimated) * 130n) / 100n);
      } catch {
        // estimation is best-effort; the fallback covers native transfers
      }
      txParams = {
        from,
        to,
        chainId,
        value: weiValue.toString(),
        gas: gasLimit,
        gasLimit,
        type: '0x2',
      };
    } else {
      txParams = {
        from,
        to,
        chainId,
        value: '0x' + weiValue.toString(16),
      };
    }

    if (activeProvider !== provider || connectedAccount !== from) throw new Error('Wallet changed before sending');
    const txHash = await walletRequest(provider, {
      method: 'qrl_sendTransaction',
      params: [txParams],
    });

    log(`Transaction sent: ${txHash}`, 'success');
    if (sentTransactions.record(SEND_KEY, txHash, Date.now())) {
      showPendingTransaction(provider, from, chainId);
    } else {
      txResult.textContent = `tx: ${txHash}`;
      txResult.classList.remove('hidden');
    }
  } catch (err) {
    log(`Transaction failed: ${err.message}`, 'error');
    txResult.textContent = failureText(err);
    txResult.classList.remove('hidden');
  } finally {
    sending = false;
    syncSendButton();
  }
});

// ─── Sign helpers ────────────────────────────────────────
const SHORT_HEX = (s) => (typeof s === 'string' && s.length > 24 ? `${s.slice(0, 12)}...${s.slice(-8)}` : s);

function renderSignResultCard(box, result, verifyOk) {
  box.replaceChildren();
  box.style.whiteSpace = 'pre-wrap';
  box.title = typeof result.signer === 'string' ? result.signer : '';
  const lines = [
    `${verifyOk ? '✓ verified locally' : '✗ LOCAL VERIFY FAILED'}`,
    `schemeVersion : ${result.schemeVersion}`,
    `signer        : ${accountForDisplay(result.signer)}`,
    `digest        : ${SHORT_HEX(result.digest)}`,
    `publicKey     : ${SHORT_HEX(result.publicKey)}`,
    `signature     : ${SHORT_HEX(result.signature)}`,
  ];
  if (result.domain) {
    lines.push(`domain        : ${JSON.stringify(result.domain)}`);
  }
  box.textContent = lines.join('\n');
  box.classList.remove('hidden');
}

// ─── Sign Message (qrl_signMessage v1) ───────────────────
btnSign.addEventListener('click', async () => {
  const message = $('sign-message').value.trim();
  if (!message) { log('Enter a message to sign', 'error'); return; }
  const provider = activeProvider;
  const signer = connectedAccount;
  if (!provider || !isCurrentQrlAddress(signer)) return;

  btnSign.disabled = true;
  btnSign.textContent = 'Waiting for approval...';
  signResult.classList.add('hidden');
  log(`Requesting qrl_signMessage for: "${message}"`, 'info');

  // params[1] is strict 0x-hex bytes; the dApp UTF-8-encodes here so the
  // wallet receives a single canonical form.
  const messageHex = bytesToHex(new TextEncoder().encode(message));

  try {
    const result = await walletRequest(provider, {
      method: 'qrl_signMessage',
      params: [signer, messageHex],
    });
    log('Wallet returned a signed-message response', 'success');

    const ok = isCurrentQrlAddress(result.signer) && result.signer.toLowerCase() === signer.toLowerCase() && verifyMessageForSigner({
      expectedSigner: signer,
      descriptor: result.descriptor,
      signature: result.signature,
      publicKey: result.publicKey,
      messageBytes: messageHex,
    });
    log(`Local signer-bound verification: ${ok ? 'OK' : 'FAILED'}`, ok ? 'success' : 'error');
    renderSignResultCard(signResult, result, ok);
  } catch (err) {
    log(`qrl_signMessage failed: ${err.message}`, 'error');
    signResult.textContent = failureText(err);
    signResult.classList.remove('hidden');
  } finally {
    btnSign.disabled = activeProvider !== qrl && !connectedAccount;
    btnSign.textContent = 'Sign Message';
  }
});

// The default payload carries QIP-55 address fields, so it signs under
// QRL-SIGN-TYPED-v2; an address-free payload signs under v1.
function refreshTypedPlaceholder() {
  signTypedInput.value = JSON.stringify(makeTypedDemoPayload(connectedAccount, connectedChainId), null, 2);
}
refreshTypedPlaceholder();

// Manual edits survive account or chain changes.
signTypedInput.addEventListener('input', () => { typedEdited = true; });

// ─── Sign Typed Data (qrl_signTypedData v1/v2) ───────────
btnSignTyped.addEventListener('click', async () => {
  const provider = activeProvider;
  const signer = connectedAccount;
  if (!provider || !isCurrentQrlAddress(signer)) return;

  let payload;
  let scheme;
  try {
    payload = JSON.parse(signTypedInput.value);
    // Validates the payload's shape and types and picks the scheme. The
    // provider encodes every value before sending, so bad values fail there.
    scheme = typedDataSchemeVersion(payload);
  } catch (error) {
    signTypedResult.textContent = `Invalid typed data: ${error.message}\nNo signing request was sent.`;
    signTypedResult.classList.remove('hidden');
    log(`Invalid typed data: ${error.message}`, 'error');
    return;
  }

  btnSignTyped.disabled = true;
  btnSignTyped.textContent = 'Waiting for approval...';
  signTypedResult.classList.add('hidden');
  log(`Requesting qrl_signTypedData (${scheme}) for ${payload.primaryType}`, 'info');

  try {
    const result = await walletRequest(provider, {
      method: 'qrl_signTypedData',
      params: [signer, payload],
    });
    log('Wallet returned a signed typed-data response', 'success');

    // Check the exact wire shape and the descriptor first, then verify.
    const ok = isQrlSignedTypedDataResult(result) && hasSigningDescriptor(result) && isCurrentQrlAddress(result.signer) && result.signer.toLowerCase() === signer.toLowerCase() && verifyTypedDataForSigner({
      expectedSigner: signer,
      descriptor: result.descriptor,
      signature: result.signature,
      publicKey: result.publicKey,
      payload,
      schemeVersion: result.schemeVersion,
    });
    log(`Local signer-bound verification: ${ok ? 'OK' : 'FAILED'}`, ok ? 'success' : 'error');
    renderSignResultCard(signTypedResult, result, ok);
  } catch (err) {
    log(`qrl_signTypedData failed: ${err.message}`, 'error');
    signTypedResult.textContent = failureText(err);
    signTypedResult.classList.remove('hidden');
  } finally {
    btnSignTyped.disabled = !activeProvider || (activeProvider !== qrl && !connectedAccount);
    btnSignTyped.textContent = 'Sign Typed Data';
  }
});

// ─── Read-only RPC ───────────────────────────────────────
btnRpc.addEventListener('click', async () => {
  const method = $('rpc-method').value;
  let params = undefined;

  if (method === 'qrl_getBalance' && connectedAccount) {
    params = [connectedAccount, 'latest'];
  }

  btnRpc.disabled = true;
  rpcResult.classList.add('hidden');
  log(`Calling ${method}...`, 'info');

  try {
    const result = await activeProvider.request({ method, params });
    const display =
      typeof result === 'string'
        ? accountForDisplay(result)
        : JSON.stringify(result, null, 2);
    rpcResult.title = typeof result === 'string' && display !== result ? result : '';
    log(`${method} => ${display}`, 'success');
    rpcResult.textContent = display;
    rpcResult.classList.remove('hidden');
  } catch (err) {
    log(`${method} failed: ${err.message}`, 'error');
    rpcResult.textContent = failureText(err);
    rpcResult.classList.remove('hidden');
  } finally {
    btnRpc.disabled = activeProvider !== qrl && !connectedAccount;
  }
});

// ─── Init ────────────────────────────────────────────────
log(`Relay: ${RELAY_URL}`, 'info');
log(`Platform: ${navigator.userAgent.includes('Mobile') ? 'Mobile' : 'Desktop'}`, 'info');

// Auto-reconnect to a stored relay session if one is present.
//
// hasStoredSession() is presence-only (a saved localStorage record within
// its TTL), NOT proof the wallet is still reachable. The SDK's reconnect()
// (fired in the QRLConnect constructor) reads the relay roster; a wallet
// that stays absent past the probe window surfaces a 'disconnect', which our
// handler above keeps as a revivable "wallet offline" state rather than
// forcing a fresh pairing.
if (qrl.hasStoredSession()) {
  log('Found a saved session, checking if your wallet is still reachable...', 'info');
  activeProvider = qrl;
  activeProviderInfo = {
    name: QRL_CONNECT_PROVIDER_INFO.name,
    rdns: QRL_CONNECT_RDNS,
  };
  syncApprovalWallet(QRL_CONNECT_PROVIDER_INFO);
  hidePicker();
  // The stored session carries the paired accounts: show the connected
  // surface right away so actions stay usable while the wallet app is
  // asleep. A tapped action re-joins the channel, gets buffered by the
  // relay, and on mobile deep-links the wallet app awake.
  const cachedAccounts = qrl.getAccounts();
  if (cachedAccounts.length > 0) {
    showConnectedUI(cachedAccounts, activeProviderInfo);
  }
  // Reflect the SDK's actual current status. reconnect() already ran in the
  // constructor (before our statusChanged listener was attached), so read it
  // directly instead of assuming RECONNECTING.
  updateStatus(qrl.getStatus());
} else {
  log('No stored session. Pick a wallet to start.', 'info');
}
