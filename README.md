# @qrlwallet/connect

Connect your dApp to QRL Wallet. Users scan a QR code (desktop) or tap a button (mobile) to pair their wallet, then approve transactions right from the app.

## Version 5 migration

Version 5 requires QIP-55 addresses: `Q` followed by 128 hexadecimal characters.
Account validation and message-signature verification use the complete 64-byte
address. Applications using legacy 20-byte addresses must remain on version 4
until their network and wallet support QIP-55.

`qrl_signTypedData` signs payloads with QIP-55 address fields under
`QRL-SIGN-TYPED-v2` (one 64-byte word per value); address-free payloads keep
`QRL-SIGN-TYPED-v1`. See docs/JSON-RPC-REFERENCE.md.
The private v3 network is a test network; its availability does not establish
compatibility with legacy deployments or contracts.

## How it works

1. Your dApp generates a connection URI and shows it as a QR code
2. User scans with the QRL Wallet app (or taps a deep link on mobile)
3. An encrypted channel is established through our relay server
4. Your dApp sends JSON-RPC requests, the wallet prompts for approval
5. Signed results come back to your dApp

All application traffic is end-to-end encrypted with ML-KEM-768 (FIPS 203)
key encapsulation and AES-256-GCM. PQP3 adds a fresh 32-byte pairing
capability to every QR/deep link. The relay serves the dApp public key, but it
never receives that capability or application plaintext.

## Install

```bash
npm install @qrlwallet/connect
```

Package installation and source builds require Node.js 20.19.0 or newer because
the direct cryptography dependencies use that engine floor. Browser execution
requires Web Crypto.

Want a ready-made pairing dialog (QR code, deep link, copy-code fallback) instead of building your own? Add the framework-free [`@qrlwallet/connect-ui`](ui/) web component.

## Quick start

```typescript
import { QRLConnect, attemptWalletRedirect, getAppStoreUrl } from '@qrlwallet/connect';

const qrl = new QRLConnect({
  dappMetadata: {
    name: 'My QRL dApp',
    url: 'https://mydapp.com',
  },
});

// Get the connection URI
const uri = await qrl.getConnectionURI();

// Desktop: render as QR code (use any QR library)
// Mobile: try to open the wallet app, with a fallback for when it is
// not installed (a bare `window.location.href = uri` fails at the
// unknown protocol: silently on Android, blocking alert on iOS)
if (qrl.isMobile()) {
  const opened = await attemptWalletRedirect(uri);
  if (!opened) {
    // Wallet app not installed (or the user dismissed the chooser):
    // show your QR / copy-code pairing UI plus an install link.
    console.log('Get MyQRLWallet:', getAppStoreUrl());
  }
} else {
  // render uri as QR code
}

// Listen for connection
qrl.on('connect', ({ chainId }) => {
  console.log('Wallet connected on chain', chainId);
});

qrl.on('accountsChanged', (accounts) => {
  console.log('Connected accounts:', accounts);
});

qrl.on('statusChanged', (status) => {
  console.log('Connection status:', status);
});

// Use as an EIP-1193 provider
const accounts = await qrl.request({ method: 'qrl_requestAccounts' });

const txHash = await qrl.request({
  method: 'qrl_sendTransaction',
  params: [
    {
      from: accounts[0],
      to: 'Q22222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222',
      value: '0x2386F26FC10000', // 0.01 QRL
    },
  ],
});
```

## Configuration

```typescript
const qrl = new QRLConnect({
  // Required
  dappMetadata: {
    name: 'QuantaPool',
    url: 'https://quantapool.com',
    icon: 'https://quantapool.com/icon.png', // optional
    redirectUrl: 'https://quantapool.com/return', // optional
  },

  // Optional
  relayUrl: 'https://qrlwallet.com', // default relay
  chainId: '0x0', // QRL chain ID
  autoReconnect: true, // reconnect on page load (default: true)
  walletRedirectOnRequest: true, // mobile: deep-link the wallet app awake
  // for approval requests (default: true)
  theme: 'light', // optional UI theme ('dark' | 'light' | 'system') for @qrlwallet/connect-ui
  debug: false, // console logging
});
```

`dappMetadata.url` and optional `redirectUrl` are canonicalized
credential-free HTTP(S) URLs. HTTPS is required except on an explicit
`localhost`, `.localhost`, `127.0.0.1`, or `[::1]` development hostname. A
custom app scheme is not accepted as a return target.

## API

### `QRLConnect`

The main class. Creates a connection manager and EIP-1193 provider.

| Method                        | Description                                                         |
| ----------------------------- | ------------------------------------------------------------------- |
| `getConnectionURI()`          | Retires any prior pairing and returns a fresh `qrlconnect://` URI   |
| `request({ method, params })` | Send a JSON-RPC request to the wallet                               |
| `isMobile()`                  | Check if the user is on a mobile browser                            |
| `getAppStoreUrl()`            | Get the app store link for QRL Wallet                               |
| `isConnected()`               | Whether the wallet is connected                                     |
| `isPaired()`                  | Whether a pairing exists, even while the wallet app is backgrounded |
| `isWalletPresent()`           | Whether the wallet is currently live in the relay channel           |
| `getAccounts()`               | The accounts of the pairing, after a reload the saved ones (see [Sessions](#sessions)) |
| `getStatus()`                 | Current connection status                                           |
| `hasStoredSession()`          | Whether this browser has a saved pairing. Says nothing about the wallet (see [Sessions](#sessions)) |
| `newConnection()`             | Reset current pairing and generate a new channel/URI                |
| `disconnect()`                | End the session                                                     |
| `getChannelId()`              | Get the current relay channel ID (useful for debugging)             |
| `getTheme()`                  | Get the configured UI theme (`'dark'`, `'light'`, `'system'`, or `undefined`) |
| `setTheme(theme)`             | Update or clear the UI theme preference                             |

### Events

| Event             | Payload             | Description                                      |
| ----------------- | ------------------- | ------------------------------------------------ |
| `connect`         | `{ chainId }`       | Wallet connected                                 |
| `disconnect`      | `{ code, message, reason? }` | Wallet disconnected (see `reason` below)  |
| `accountsChanged` | `string[]`          | Account list changed                             |
| `chainChanged`    | `string`            | Chain switched                                   |
| `statusChanged`   | `ConnectionStatus`  | Intermediate lifecycle states (see values below) |
| `connection_lost` | (none)              | Emitted after 5 failed reconnection attempts     |
| `message_gap`     | `{ skipped, pendingApprovals }` | Wallet messages never reached this page (see below) |

#### `ConnectionStatus` values

| Value          | Meaning                                                                                          |
| -------------- | ------------------------------------------------------------------------------------------------ |
| `disconnected` | No active connection                                                                             |
| `connecting`   | Connecting to relay server                                                                       |
| `waiting`      | Waiting for the wallet: a first scan, or (when `isPaired()`) a backgrounded wallet app to return |
| `key_exchange` | Post-quantum key exchange in progress                                                            |
| `connected`    | Wallet connected, ready for requests                                                             |
| `reconnecting` | Attempting to restore a previous session                                                         |

### Supported RPC methods

**Require user approval:**
`qrl_requestAccounts`, `qrl_sendTransaction`, `qrl_signTransaction`, `qrl_signMessage`, `qrl_signTypedData`, `wallet_switchQrlChain`

`qrl_signMessage` and `qrl_signTypedData` use SHAKE256 plus native ML-DSA-87 ctx and return a rich `{ signature, publicKey, descriptor, signer, digest, schemeVersion }` object (typed data also echoes `domain`). Typed data with QIP-55 address fields is signed under `QRL-SIGN-TYPED-v2`, address-free typed data under `QRL-SIGN-TYPED-v1`.

`request()` returns `unknown`. First validate the exact response shape with
`isQrlSignedMessageResult` or `isQrlSignedTypedDataResult`, then require
`hasSigningDescriptor`. PQP3 authenticates the paired transport session. It
does not prove that the returned ML-DSA signature is valid or that its public
key belongs to the claimed signer. Authentication and authorization flows must
call `verifyMessageForSigner` or `verifyTypedDataForSigner` (pass the
response's `schemeVersion`) with the original challenge or payload and the
expected QIP-55 Q + 128 hex address.

The lower-level `verifyMessageSignature` / `verifyTypedDataSignature` helpers
verify only the supplied key and signature; they do not prove that the key
belongs to a claimed signer. The old `verifyMessage` / `verifyTypedData` names
remain as deprecated aliases. `descriptor` remains optional in the response
type for older-wallet compatibility. Strict shape guards accept its absence,
while `hasSigningDescriptor` and both bound verifiers fail closed.

Approval-bound calls are serialized. Unknown methods and direct node mutation
surfaces such as `qrl_sendRawTransaction` and `wallet_addQrlChain` are rejected
locally. Signing and transaction calls also fail locally until exactly one
account has been approved by `qrl_requestAccounts`. Their signer or `from`
field must exactly match that approved address.

**Auto-proxied (no approval needed):**
`qrl_chainId`, `qrl_blockNumber`, `qrl_getBalance`,
`qrl_getTransactionCount`, `qrl_getBlockByNumber`,
`qrl_getTransactionReceipt`, `qrl_call`, `qrl_estimateGas`, `qrl_gasPrice`,
`qrl_getCode`, `qrl_getLogs`, `net_version`, and `net_listening`.

`qrl_accounts` is a wallet-local authorization read. It returns `[]` until
`qrl_requestAccounts` succeeds and is never forwarded to hosted node RPC.
An account string is not proof of control. For authentication, request a fresh
challenge with `qrl_signMessage` and verify it with `verifyMessageForSigner`.

## Messages the relay kept for you (5.5.0)

When the relay has redelivery on (it is a switch there) and your page runs 5.5.0, a
wallet message that was lost on its way to your page arrives after the rejoin. There is nothing to call. A page that reloads
at the moment the wallet answers a request that needed approval gets the answer as a
`late_response`. A page
whose network dropped (the production relay needs up to about 24 s to notice)
rejoins by itself, and a pending approval then resolves without a second prompt.
The library confirms each message only after it has stored its receive counter, so
the relay can drop it. A page on an older relay behaves as in 5.4.0, including the
section below. Details are in [RFC-0002](docs/RFC-0002-RELAY-REDELIVERY.md).

When the relay still believes in your previous socket it refuses the rejoin of a
paired session ("A dapp participant is already connected"). The library retries
after 2, 4, 8, 16 and 30 seconds. If all of them are refused each path ends as in
5.4.0: the automatic rejoin after a socket reconnect stays `reconnecting` and emits
no event, and an explicit join (a stored or resumed session, a request's join) ends
disconnected with `reason: 'wallet_away'`, session kept. 5.5.0 adds no event, status
or reason. `disconnect()` and `newConnection()` cancel a waiting retry. A request
that arrives while a join is in flight waits for its answer.

## Lost wallet messages

The relay hands a message to the dApp's socket without waiting for the dApp to
confirm it, and keeps none for a socket it still believes in. A message handed
to a socket that is closing (a page reload within a fraction of a second, a
network that dropped before the relay noticed, which takes the production relay
up to about 24 s: ping every 4 s, 20 s to answer) never reaches the page. The
SDK reads the next wallet message even when up to 4 messages before it were
lost, so the session keeps working. A gap of 5 or more lost messages still ends
the session as before. The SDK finds a gap only when the wallet sends its next
message. A lost answer to an approval stays pending until its timeout; the gap
report tells the page which approvals that concerns.

When the SDK finds a gap it resends nothing and does this:

- It emits `message_gap` with `{ skipped, pendingApprovals }`. `pendingApprovals`
  lists the approval-bound requests (a transaction, a signature,
  `qrl_requestAccounts`, a chain switch) that are still pending, including those
  of an earlier page load (those are listed until the request timeout of 5
  minutes has passed). Do not send such a request again: the wallet may still
  be showing its prompt. Wait for its answer or its `late_response`, and for a
  transaction check the chain (the sender's nonce or the transaction by hash)
  before any new attempt. Accounts and chain may be stale after a gap, because a
  lost `wallet_info` is not replayed.
- It rejects a pending read request, except the one the message that revealed the
  gap answers, with `ResponseLostError`. A read is safe to ask again. The late
  answer to a rejected read is dropped.
- An approval-bound request is never rejected for a gap. It stays pending until
  its answer or its timeout, and the next approval-bound request waits behind it.

```typescript
import { ResponseLostError } from '@qrlwallet/connect';

provider.on('message_gap', ({ skipped, pendingApprovals }) => {
  // Tell the user that an approval is still pending: pendingApprovals.
  // Re-read the accounts and the chain if the page depends on them.
});

try {
  await provider.request({ method: 'qrl_getBalance', params: [account, 'latest'] });
} catch (error) {
  if (error instanceof ResponseLostError) {
    // error.code === 'response_lost', error.method, error.skipped
    // A read: ask again.
  }
}
```

## Requests the wallet did not go through with

`isUserRejection(error)` is true when a `provider.request(...)` failed at the
wallet with code 4001, before anything was broadcast. That covers a user
pressing Reject, and on MyQRLWallet relay wallets it also covers failures the
wallet reports itself with 4001 (no stored seed, a failed signature, the node
refusing the broadcast with "Insufficient funds"). The reason is in
`error.message`, so show it to the user. The helper reads EIP-1193 code 4001 on
the error, on `info.error` (ethers v6), on `innerError` (web3.js) and on
`cause`, plus the ethers code `ACTION_REJECTED`. It never matches message text
and never throws.

```typescript
import { isUserRejection } from '@qrlwallet/connect';

try {
  await provider.request({ method: 'qrl_sendTransaction', params: [tx] });
} catch (error) {
  showMessage(
    isUserRejection(error) ? `Not approved in the wallet: ${error.message}` : 'Request failed.',
  );
}
```

## Opening the wallet by itself

Multi-step flows (lock, then claim) can open the wallet when a step becomes the
user's turn. `@qrlwallet/connect-ui/flow` ships the controller and a store for
the sent transaction, both framework-free. `createStepAutoStart` starts a step at
most once, treats the first reading as a baseline (opening a link never opens a
wallet), waits for the foreground, and leaves the button as the retry.
`createSentTransactions` keeps a pending transaction's link and holds that
step's button so a second click cannot send a duplicate. See the
[`@qrlwallet/connect-ui` README](ui/README.md#step-flows-qrlwalletconnect-uiflow) for the
full description.

```typescript
import { createStepAutoStart, createSentTransactions } from '@qrlwallet/connect-ui/flow';

const autoStart = createStepAutoStart();
const sent = createSentTransactions();

// Call on every state change and from the dApp's own one-second tick.
autoStart.update({
  candidates: [
    { key: 'lock', busyKey: 'lock', run: sendLock, blocked: !walletReady, holdMs: 0 },
  ],
  ready: chainStateLoaded,
  busy: currentBusyKey,
  now: Date.now(),
});
```

## Address display

Use `formatQrlAddressFingerprint(address)` for compact QRL account labels. It
preserves checksum case and shows the first, exact middle, and final 8 hex
characters. Keep the complete raw address in links, clipboard values, QR codes,
RPC requests, and signing payloads.

```typescript
const label = formatQrlAddressFingerprint(account);
// Q11111111...33333333...55555555
```

## Sessions

Established v5 sessions persist in `localStorage` for 7 days. When a user
returns to your dApp, the SDK can automatically reconnect without requiring a
new QR scan. Pairing capabilities are never persisted. An exclusive Web Lock
gives one browser tab ownership of the persisted key and AEAD counters. A
second tab cannot restore or use that stream. Browsers without Web Locks use a
memory-only session and require a fresh pairing after reload.

The record also holds the dApp's ML-KEM public key for the channel. The relay
requires every dApp join of a channel to present that key, so a restored
session, `disconnect()`, `newConnection()` and the automatic rejoin all send it.
A session stored by a version before 5.3.0 has no key. If the relay refuses it
for that reason, the SDK drops it locally, releases its Web Lock, emits
`disconnect` with `reason: 'session_not_restorable'`, and is ready for
`getConnectionURI()` or `newConnection()` on the same provider. The relay then
never hears from this browser about the old channel. A wallet that is still
joined ends its side on its own stale-session timer, and the relay removes the
channel when it expires. The other reasons are `wallet_away` (the wallet is not
there; the pairing is kept and a request waits for the wallet) and `owned_by_another_tab` (another tab owns the pairing;
this tab waits for the lock answer before it joins, closes or writes anything,
and rejects with `SessionOwnedByAnotherTabError` when it is not granted). A
`disconnect` event with a reason can arrive in a tab that was never connected.
`statusChanged` fires only when the status changes. While `newConnection()`, `getConnectionURI()` or `disconnect()` is running, a `session_not_restorable` refusal produces the plain `disconnect` event without a reason. Branch on `reason`, or on
the `code` of `SessionNotRestorableError` and `SessionOwnedByAnotherTabError`.
The message text is for display only.

Malformed handshake frames and ambiguous relay acknowledgements retire the
affected pairing. A fresh QR starts a new key, channel, and request generation;
pending work from the prior wallet is rejected locally, and the old relay
channel must be tombstoned before the new bearer capability is issued.

A paired session also survives the wallet app being backgrounded or closed. On the same device at most one of the two apps is ever foregrounded, so the wallet's socket being absent is the normal steady state of a mobile flow, not an error:

- `request()` still works while the wallet is away: the relay buffers the encrypted request for up to 5 minutes and the wallet drains it when it re-joins.
- On mobile browsers, an approval-needing request also fires a `qrlconnect://` deep link that brings the wallet app to the foreground (disable with `walletRedirectOnRequest: false`). `qrl_requestAccounts` never redirects: dApps call it on page load without a user gesture.
- Use `isPaired()` to tell "wallet away, session intact" apart from "never paired" when `getStatus()` is not `connected`.

### Show an account only after the wallet has answered

The browser and the wallet each keep their own copy of a pairing, and the wallet
can end it while your page is closed: the user disconnected there, or the two
have not met for too long. The relay passes that on for a day at most. So after a
reload `hasStoredSession()` and `getAccounts()` tell you about the last visit. If
the page shows that account as connected, its buttons may lead nowhere.

- **At page load** say that you are looking for the wallet, and show no account yet.
- **`connect`**, or `accountsChanged` with an account, is the wallet's answer. Show
  the account now. `getAccounts()` has it, so there is nothing to ask again.
- **`disconnect` with `reason: 'wallet_away'`** comes after 12 seconds without the
  wallet. If it has not answered on this page, say so and offer
  `newConnection()`. The SDK looks again when the page is reloaded, when its tab
  comes back into view, when the browser is online again, and for a request.
- **On a phone** the wallet app sleeps behind your page and cannot answer. There
  you can show the saved account at once if the wallet was last there less than 24
  hours ago, because the next request opens the app. The SDK does not store that
  time: note it when `connect` fires.

```typescript
const DAY = 24 * 60 * 60 * 1000;
let mayShowAccount = false;

if (qrl.hasStoredSession()) {
  const [saved] = qrl.getAccounts();
  const lastThere = Number(localStorage.getItem('wallet-last-there') ?? 0);
  mayShowAccount = Boolean(saved) && qrl.isMobile() && Date.now() - lastThere < DAY;
  if (mayShowAccount) showAccount(saved);
  else showLookingForWallet();
}

qrl.on('connect', () => {
  mayShowAccount = true;
  localStorage.setItem('wallet-last-there', String(Date.now()));
  const [account] = qrl.getAccounts();
  if (account) showAccount(account);
  else requestAccount(); // a new pairing: qrl_requestAccounts
});

qrl.on('disconnect', ({ reason }) => {
  if (reason === 'wallet_away') {
    // The pairing is kept. An account on the page stays: its requests wait for the wallet.
    if (!mayShowAccount) showWalletDoesNotAnswer();
  } else if (reason === 'owned_by_another_tab' || !qrl.hasStoredSession()) {
    // Another tab has the pairing, or it is over.
    mayShowAccount = false;
    showConnectButton();
  }
});
```

[`example/relay-flow.js`](example/relay-flow.js) is a complete version with tests. It
also ignores the `disconnect` event that your own `getConnectionURI()`,
`newConnection()` or `disconnect()` call causes.

How long the wallet keeps a pairing after your page has left: the web wallet
(3.6.0 and later) up to 24 hours, or until it is logged out. The phone app 1.6.0
and the desktop wallet 1.5.0 end it after 90 seconds.

### Recommended lifecycle

- Use `hasStoredSession()` on page load to decide whether to look for the wallet of the last visit, and show its account when the wallet has answered
- Keep a single `QRLConnect` instance for the page lifetime
- Use `newConnection()` when the user explicitly wants to pair a different wallet
- Use `statusChanged` for UI state transitions instead of relying on internals
- On a `disconnect` event, check `hasStoredSession()`: while a session is stored, do not re-pair by yourself. The wallet may only be asleep. Offer `newConnection()` and let the user decide. The exception is `reason: 'owned_by_another_tab'`: the stored session belongs to another tab, so do not re-pair from this tab
- A `disconnect` event with `reason: 'session_not_restorable'` means the stored pairing was dropped; show the connect UI and pair again

## How the relay works

The relay is a lightweight Socket.IO server that routes encrypted messages between your dApp and the wallet. It runs at `wss://qrlwallet.com/relay`.

- Messages are end-to-end encrypted with AES-256-GCM keyed from an ML-KEM-768 handshake (the relay sees only ciphertext)
- Max 2 participants per channel
- Messages are buffered for up to 5 minutes if the wallet is temporarily offline (e.g., app backgrounded)
- Channels auto-expire after 30 minutes of inactivity

## Self-hosting the relay

The relay is part of [myqrlwallet-backend](https://github.com/DigitalGuards/myqrlwallet-backend). To use your own:

```typescript
const qrl = new QRLConnect({
  dappMetadata: { name: 'My dApp', url: 'https://mydapp.com' },
  relayUrl: 'https://my-relay-server.com',
});
```

Relay URLs must use HTTPS. Plain HTTP is accepted only for an explicit
`localhost`, `.localhost`, `127.0.0.1`, or `[::1]` development endpoint. Relay
URLs identify an origin only: credentials, paths, query strings, and fragments
are rejected before the URL can be logged, connected, or embedded in a QR.

## Development

```bash
# Build (CJS + ESM + .d.ts)
npm run build

# Watch mode (rebuilds on change)
npm run dev

# Type-check
npm run typecheck

# Type-check tests
npm run typecheck:test

# Unit tests (vitest)
npm test

# Lint
npm run lint

# E2E test (starts a local relay, simulates dApp + wallet handshake)
node test-e2e.mjs
```

CI runs `node scripts/audit-gate.mjs` after the SDK install and `node scripts/audit-gate.mjs --dir ui` after the UI install; both read `audit-allowlist.json` at the repository root. The gate blocks high and critical production advisories unless a matching, dated exception in `audit-allowlist.json` explains why the advisory cannot reach users.

## Running the example dApp

The `example/` directory contains a Vite test dApp with QR code generation, transaction sending, message signing, and read-only RPC calls.

> **Want to try it without any setup?** The same example is hosted live at [shorscan.com/dapp-example](https://shorscan.com/dapp-example): it pairs with the production relay and MyQRLWallet mobile app out of the box.

```bash
# 1. Build the SDK first (the example links to it locally)
npm run build

# 2. Install example dependencies
cd example && npm install

# 3. Start the dev server (opens http://localhost:5174)
npm run dev
```

The example connects to the production relay at `wss://qrlwallet.com/relay` by default. To use a local relay, start `myqrlwallet-backend` and change `RELAY_URL` in `example/main.js`.

## Security

- Private keys and seeds never leave the wallet
- All relay traffic is end-to-end encrypted with **AES-256-GCM** bound to a
  **transcript hash** derived from the full handshake
  (`"pq-pair/v3" || cid || pk || ct || capability`)
- Session keys are established with **ML-KEM-768** (FIPS 203, NIST Level 3),
  with the public key uploaded to the relay and pinned by a full 32-byte
  capability-bound fingerprint in the QR
- The PQP3 capability is a bearer secret. Do not log, persist, cache, or send
  a pairing URI to analytics. Retire the channel when a pairing UI is cancelled
- Ciphertext tampering is detected exclusively at the AES-GCM tag;
  ML-KEM's implicit rejection is NOT used for authentication
- PIN or biometric authentication required for every transaction
- dApp name and URL are displayed as unverified, dApp-supplied metadata
- Unknown RPC methods are rejected locally before a relay round trip

## License

MIT
