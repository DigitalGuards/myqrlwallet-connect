# @qrlwallet/connect-ui

Shared wallet connection helpers and the MyQRLWallet pairing dialog, for dApps using [`@qrlwallet/connect`](https://github.com/DigitalGuards/myqrlwallet-connect).

- `<qrl-pairing-modal>`: shadow-DOM custom element with built-in `'dark'`, `'light'`, and `'system'` themes (dark QRL Blue by default), plus CSS custom-property overrides.
- `showPairingModal(provider)`: one-line helper that wires the modal to a connect provider and resolves when pairing finishes.
- `createExtensionSession(provider, handlers)`: extension approval, restore, lock recovery, and explicit permission revocation.
- `createStepAutoStart(options)` and `createSentTransactions(options)` from `@qrlwallet/connect-ui/flow`: open the wallet by itself when a step becomes the user's turn, and hold a step's button while its own transaction is awaited.
- `<qrl-approval-hint>` from `@qrlwallet/connect-ui/approval`: names the wallet a request is waiting for when its prompt has not come to the front. `createApprovalRequests()` and `trackedProvider()` from `@qrlwallet/connect-ui/flow` switch it on by themselves for the requests sent through them.
- Zero framework dependencies; works in React, Vue, Svelte and plain HTML alike. Only runtime dependency is the `qrcode` encoder.
- Relay UI consumes the SDK's public API. Extension sessions consume EIP-1193 account and permission methods. Relay keys and protocol live in `@qrlwallet/connect`.

## Install

```bash
npm install @qrlwallet/connect @qrlwallet/connect-ui
```

## Quick start

```ts
import { QRLConnect } from '@qrlwallet/connect';
import { showPairingModal } from '@qrlwallet/connect-ui';

const provider = new QRLConnect({
  dappMetadata: { name: 'My dApp', url: location.origin },
  autoReconnect: true,
});

const result = await showPairingModal(provider);
// 'connected'  -> handshake completed, start using provider.request()
// 'cancelled'  -> user dismissed the dialog
// 'redirected' -> mobile browser navigated to the wallet deep link

if (result === 'connected') {
  const accounts = await provider.request({ method: 'qrl_requestAccounts' });
}
```

`showPairingModal` always obtains a fresh pairing URI. The provider tombstones
any prior channel before rotating its key and PQP3 capability. The `fresh`
option remains for integrations that explicitly want to call
`newConnection()`; both entry points retire older pairing material. Inside the
modal the New connection action rotates in place.

Cancelling is also a protocol action: the helper awaits `provider.disconnect()`
before resolving `"cancelled"` or removing the modal. This makes the displayed
URI unusable instead of leaving an unconsumed bearer capability alive until
relay expiry.

### Options

| Option           | Default                   | Meaning                                                                                                 |
| ---------------- | ------------------------- | ------------------------------------------------------------------------------------------------------- |
| `fresh`          | `false`                   | Use the explicit `newConnection()` rotation entry point                                                 |
| `walletName`     | `"MyQRLWallet"`           | Dialog title branding                                                                                   |
| `walletUrl`      | `https://myqrlwallet.com` | Get-the-wallet link under the title (app downloads; intentionally a different host than `webWalletUrl`) |
| `webWalletUrl`   | `https://qrlwallet.com`   | Base URL for the "Open web wallet" action; pass `''` to hide it                                         |
| `theme`          | `provider.getTheme()`     | `'dark'`, `'light'`, or `'system'` (defaults to dark when unset on both options and provider)           |
| `container`      | `document.body`           | Mount point for the modal element                                                                       |
| `mobileRedirect` | `true`                    | On mobile browsers navigate straight to the `qrlconnect://` deep link instead of showing a QR           |

## Using the element directly

If you manage the pairing lifecycle yourself (as the existing dApps do with their `useQrlWallet`-style hooks), render the element and feed it attributes:

```ts
import { defineQrlPairingModal } from '@qrlwallet/connect-ui';

defineQrlPairingModal();
```

```html
<qrl-pairing-modal uri="qrlconnect://pair?..." status="waiting" theme="light"></qrl-pairing-modal>
```

Attributes: `uri`, `status`, `wallet-name`, `wallet-url`, `web-wallet-url` (absent = default web wallet, empty string = hide the action), `theme` (`dark`, `light`, or `system`). Events (bubbling, composed): `qrl-new-connection` when the user asks for a fresh pairing, `qrl-cancel` when the dialog is dismissed (header close button, Cancel action, Escape, or backdrop click). When using the element directly, handle `qrl-cancel` by awaiting `provider.disconnect()` before removal. The element renders nothing outside its own box: mount and remove it to show and hide.

### The web-wallet handoff link

"Open web wallet" opens `<web-wallet-url>/dapp-sessions#qrlconnect=<encodeURIComponent(uri)>` in a new tab; the wallet reads the fragment, scrubs it from the address bar, and asks the user to approve. The URI travels in the URL fragment so it never reaches any server. If you build this link yourself, the `encodeURIComponent` step is mandatory: an un-encoded URI truncates at its first `&` or `#`. Requires a wallet deployment that reads the fragment; older deployments ignore it entirely (no pairing starts, and the URI lingers in the address bar), which is why the wallet ingress ships first.

PQP3 pairing URIs contain a 32-byte bearer capability. Never log them, place
them in local storage, include them in analytics or error reporting, or put
them in a normal query string. The fragment handoff above is safe only when
the wallet page reads and scrubs it immediately. A copied URI remains usable
until its relay channel is paired, cancelled, rotated, or expired.

## One MyQRLWallet row in the wallet picker

MyQRLWallet announces itself twice over EIP-6963: the browser extension announces
`com.qrlwallet.extension`, and `@qrlwallet/connect` announces
`com.qrlwallet.connect` for relay pairing with the phone, web and desktop
wallets. A picker that lists announcements as it receives them therefore shows
MyQRLWallet twice.

`groupMyQrlWallet()` folds the pair into one entry. It is pure data: no DOM, no
framework, no protocol surface, and it ships from the dependency-free
`@qrlwallet/connect-ui/wallets` subpath as well as the package index.

```ts
import { groupMyQrlWallet } from '@qrlwallet/connect-ui';

for (const entry of groupMyQrlWallet(announcements)) {
  if (entry.kind === 'myqrlwallet') {
    // One row: name "MyQRLWallet", the wallet mark as its icon.
    renderRow(entry.name, entry.icon, entry.primaryLabel, () =>
      connect(entry.primary === 'extension' ? entry.extension : entry.relay)
    );
    if (entry.secondary === 'relay') {
      // Extra button, e.g. "Use phone or desktop app".
      renderAction(entry.secondaryLabel, () => connect(entry.relay));
    }
  } else {
    renderRow(entry.name, entry.icon, entry.rdns, () => connect(entry.detail));
  }
}
```

The input is any iterable of EIP-6963 `announceProvider` details (only
`detail.info` is read; your own detail object travels through untouched on the
generic type). Output preserves announcement order, with the merged entry
sitting where the first MyQRLWallet announcement was, and every other wallet
passed through as `{ kind: 'wallet', uuid, name, icon, rdns, detail }`.

The merged entry:

| Field                 | Meaning                                                                                   |
| --------------------- | ----------------------------------------------------------------------------------------- |
| `kind`                | Always `'myqrlwallet'`                                                                    |
| `uuid`                | uuid of the announcement the primary click uses, so an existing uuid lookup keeps working |
| `name`                | `"MyQRLWallet"`, overridable                                                              |
| `icon`                | The relay announcement's icon (the wallet mark), falling back to the extension's          |
| `extension` / `relay` | The announcements themselves; each present only when that transport announced             |
| `primary`             | `'extension'` when the extension announced, otherwise `'relay'`                           |
| `primaryLabel`        | Plain secondary line: `"Browser extension"` or `"Phone, web or desktop"`                  |
| `secondary`           | `'relay'` when both transports announced, otherwise `null`                                |
| `secondaryLabel`      | `"Use phone or desktop app"` when `secondary` is set, otherwise `null`                    |

Options: `icon` overrides the row icon (for a locally hosted mark), `name`
overrides the display name.

Also exported: `resolveMyQrlWalletEntry(details, options?)` returns just the
merged entry (or `null`) for pickers that keep their own list shape,
`isMyQrlWalletRdns(rdns)` for filtering, and the constants
`MYQRLWALLET_EXTENSION_RDNS`, `MYQRLWALLET_CONNECT_RDNS`, `MYQRLWALLET_NAME`,
`MYQRLWALLET_EXTENSION_LABEL`, `MYQRLWALLET_RELAY_LABEL` and
`MYQRLWALLET_RELAY_ACTION_LABEL`.

Render the row as one button with the extra action as a second, separately
focusable button, so keyboard and screen-reader users reach both paths and the
accessible name of each says which one it takes.

## Extension sessions

Use `createExtensionSession` with the extension provider from an EIP-6963
announcement. It is exported from the package index and the DOM-free
`@qrlwallet/connect-ui/extension` subpath. Relay providers continue to use the
SDK and pairing modal APIs.

```ts
import { createExtensionSession } from '@qrlwallet/connect-ui/extension';
import { isCurrentQrlAddress } from '@qrlwallet/connect';

const session = createExtensionSession(detail.provider, {
  validateAccount: isCurrentQrlAddress, // Optional QIP-55 checksum validation.
  revokeTimeoutMs: 10_000, // Optional revocation deadline in milliseconds.
  onStateChange(state) {
    renderConnection(state);
    setAccountActionsEnabled(state.status === 'connected');
    if (state.error) showWalletError(state.error.message);
  },
});

// Connect keeps its original request pending through unlock and approval.
connectButton.addEventListener('click', () => {
  void session.connect();
});

// Only an explicit Disconnect button requests permission revocation.
disconnectButton.addEventListener('click', () => {
  void session.disconnect();
});

// On page restoration, use the remembered extension's new announcement:
// await session.restore();

// Component teardown or switching providers performs local cleanup.
// session.dispose();
```

The buttons, render function, and error function above belong to your dApp. Create one session
for the selected extension and dispose the previous helper when selecting a
different provider. Persist the selected wallet's identifier only while
`state.intent` is true, and rediscover its provider before calling `restore()`.
The reference example uses session storage for this intent across page reloads.
The intent belongs to one tab, while a pairing saved by the SDK is shared by every
tab of your site. When a tab finds both, restore the extension and leave the saved
pairing alone: another tab may be using it.

The helper installs `accountsChanged`, `chainChanged`, and `disconnect`
listeners before requesting or probing accounts. Old listeners and pending
replies are guarded by session generation, including when the same provider
is selected again. New account events take precedence over older probe or
request responses. Provider `connect` events do not grant account access.

| State           | Meaning and dApp behavior                                                                                                                                        |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `idle`          | No connection intent yet.                                                                                                                                        |
| `pending`       | Awaiting `qrl_requestAccounts` or the `qrl_accounts` restore probe. Disable account actions.                                                                     |
| `connected`     | Valid accounts are available. Enable account actions.                                                                                                            |
| `locked`        | Accounts are empty. Keep the provider, subscriptions, and intent; disable account actions while the wallet is locked or the passive grant check is inconclusive. |
| `rejected`      | Connect returned code `4001`, including dismissal or approval timeout. Show rejection and allow another Connect click.                                           |
| `error`         | Another request or invalid provider payload failed. Inspect `state.error` and allow a retry.                                                                     |
| `disconnecting` | Explicit revocation is pending; account actions are disabled and old events are ignored.                                                                         |
| `disconnected`  | Local cleanup finished, the wallet removed access, or the provider emitted a permanent disconnect. Intent is false. Inspect `state.error` for failures.          |

`accountsChanged([])` after connection enters `locked` and probes `qrl_accounts`.
An empty response retains the provider, listeners, and intent. Valid accounts
restore `connected`; code `4100` ends the session quietly as `disconnected`,
with `intent: false` and `error: null`. Other probe failures keep the locked
state. `restore()` also treats `4100` as a quiet disconnect. A newer account
event always wins over an older probe response or rejection.

MyQRLWallet extension 1.3.0 returns `[]` for every origin while locked. The
helper therefore cannot distinguish a lock from removed access while the
wallet is locked, by design. When unlocked, `qrl_accounts` returns the granted
accounts or `4100` for an ungranted origin. Lock/unlock account events recover
the connection without another click.

A fresh locked `connect()` waits for its original approval promise even if
unlock emits previously granted accounts; it has no retry loop or extra
timeout. Repeated Connect calls share that pending request. `connect()` can
supersede a pending restore. Provider `disconnect` code `1013` is recoverable
and preserves the session and its state. Other disconnect codes end the session.

The default account check requires uppercase `Q` followed by exactly 128 hex
digits, the QRL 2.0 text form. An invalid account rejects the entire list.
`handlers.validateAccount` optionally adds a check for every account in a
request, event, or probe. Pass the SDK's `isCurrentQrlAddress` to validate
mixed-case QIP-55 checksums; the UI helper has no runtime dependency on the SDK.

`disconnect()` revokes this origin's existing grant and ends the session.
A wallet prompt still open at that moment stays open in the wallet. If the user
approves it later, the wallet holds a grant the page has no intent for, and a
later `connect()` returns it without a new prompt. Wallets that reject an origin's
pending account requests on `wallet_revokePermissions` close that gap
(MyQRLWallet extension: planned).

**Revocation happens only on explicit `disconnect()`.** It sends
`wallet_revokePermissions` with `params: [{ qrl_accounts: {} }]`. Code `-32601`
uses local cleanup as a compatibility fallback. Every other revocation error,
including `4200`, appears in the final disconnected state's `error`; local
cleanup still completes.

Revocation waits up to `DEFAULT_EXTENSION_REVOKE_TIMEOUT_MS` (10,000 ms), exported
from both the package index and `/extension`. Set `handlers.revokeTimeoutMs` to
override it with a number from 1 to 2,147,483,647 (the largest delay `setTimeout`
honours); any other value throws a `RangeError` when creating the helper. At the deadline, `disconnect()` resolves
as `disconnected` with `intent: false` and an error whose `operation` is
`disconnect`, whose `code` is `null`, and whose message says the wallet did not
confirm the disconnect. A Connect or Restore queued on the same helper proceeds
after the revocation reply or deadline. Another Disconnect during revocation
drops that queued request.

The deadline ends the local wait. The wallet request can still complete later,
and its late success or failure is ignored by the retired generation. If a late
revocation removes a newer Connect's grant, the current `accountsChanged([])`
handler enters `locked` and probes `qrl_accounts`; `4100` then ends the session
as `disconnected`. An empty probe retains locked intent as described above.
Each helper keeps its own state; entry points and replacement helpers share no
coordination state. When revoking before replacement, await `disconnect()` before
calling `dispose()`.
Locking preserves subscriptions. Permanent provider disconnect and `dispose()`
perform local cleanup; an earlier explicit Disconnect can still finish its
revocation.

`getState()` returns an immutable snapshot with `status`, `accounts`,
`chainId`, `intent`, and `error`. `chainId` is the most recent `chainChanged`
value, initially `null`; a dApp can separately request `qrl_chainId` when it
needs the initial chain. Errors contain `operation`, numeric `code` (or
`null`), `message`, and the original `cause`. `connect()`, `restore()`, and
`disconnect()` resolve to the current snapshot and report provider failures
through state. Pending `connect()` and `restore()` calls also settle on local
Disconnect, permanent provider disconnect, failure, supersession, or `dispose()`,
even if the provider never answers. Pending `disconnect()` and calls queued
behind revocation also settle on disposal. `onStateChange` runs synchronously
and should not throw.
`dispose()` is terminal, clears local state and the revocation deadline timer,
removes listeners, and silences callbacks. Revocation success, failure, and
expiry also clear the timer. Subsequent calls on a disposed helper return its
disconnected snapshot.

Exported types: `ExtensionSession`, `ExtensionSessionProvider`,
`ExtensionSessionEvent`, `ExtensionSessionStatus`, `ExtensionSessionState`,
`ExtensionSessionError`, and `ExtensionSessionHandlers`.

### Browser regression test

After building the SDK, UI, and example, run
`node scripts/extension-session-browser.mjs` with `QRL_EXTENSION_DIR` pointing
to an unpacked MyQRLWallet extension build. Set `QRL_EXTENSION_SOURCE` to its
source checkout containing the public E2E fixture. The test imports Playwright
from `PLAYWRIGHT_MODULE` (defaults to `playwright/test`); `CHROMIUM_EXECUTABLE` can
select an installed Chromium. `QRL_BROWSER_REPORT` optionally selects the JSON
report path. It uses a temporary browser profile, a public test account, and
a local RPC fixture. It exercises pending locked approval, late approval after
page Disconnect followed by Connect reusing the grant, lock/unlock and reload
recovery, page revocation, and extension-side disconnect followed by reload.
Revocation checks cover both
`qrl_accounts` returning `4100` and the extension's connected-sites view.

## Step flows (`@qrlwallet/connect-ui/flow`)

For a dApp with steps that wait on the user (lock funds, then claim), two
controllers keep the wallet prompt predictable. Both are framework-free, render
nothing and use no timers: the dApp passes its own clock in milliseconds and
calls them from its own state changes and tick.

### `createStepAutoStart(options)`

Opens the wallet by itself, once, when a step turns into the user's turn.

```typescript
import { createStepAutoStart } from '@qrlwallet/connect-ui/flow';

const autoStart = createStepAutoStart({
  fresh: createdInThisPageSession,
  onHolding: (keys) => renderHoldHint(keys),
});

autoStart.update({
  candidates: [
    { key: 'lock', busyKey: 'lock', run: sendLock, blocked: !walletReady, holdMs: 0 },
    { key: 'claim', busyKey: 'claim', run: sendClaim, blocked: !walletReady, holdMs: 180_000 },
  ],
  ready: chainStateLoaded,
  busy: currentBusyKey, // string | null
  now: Date.now(),
});

autoStart.dispose(); // on teardown
```

- A step starts at most once per key. A step the user started by hand
  (`busy === busyKey`) never starts automatically afterwards. The button is the retry.
- The first `ready` reading is a baseline: opening a link never opens a wallet.
  `fresh: true` makes that first reading count, for a flow the user just created.
- A step waits `holdMs` after it turns actionable, then starts while nothing is
  busy, it is not `blocked` and the page is in the foreground
  (`document.visibilityState === 'visible' && document.hasFocus()`). When the page
  returns to the foreground, a due step starts.
- A step that waited longer than `expiryMs` (default 600 000) is left to its button.
- `holding()` returns the keys inside their hold window; `onHolding` fires when that set changes.
- Pass `isForeground` to replace the foreground test and `clock` (default `Date.now`, same timebase as `now`) for the time read when the page returns to the foreground, for example in tests. Mark a step busy before or inside its `run`: one start per `update` is the most the controller makes.
- Leave refund, discard and other irreversible actions out of `candidates`.

### `createSentTransactions(options)`

Remembers the hash a wallet returned for a step.

```typescript
import { createSentTransactions } from '@qrlwallet/connect-ui/flow';

const sent = createSentTransactions({ holdMs: 180_000 });

const hash = await provider.request({ method: 'qrl_sendTransaction', params: [tx] });
sent.record('lock', hash, Date.now()); // ignores anything that is not 0x + 64 hex digits

const pending = sent.get('lock'); // { hash, at } or undefined
if (pending) showLink(`https://shorscan.com/tx/${pending.hash}`);
button.disabled = sent.isHeld('lock', Date.now()); // true for holdMs after record
sent.clear('lock'); // when the step is done or the receipt arrived
```

Exported types: `StepAutoStart`, `StepAutoStartCandidate`, `StepAutoStartOptions`,
`StepAutoStartUpdate`, `SentTransaction`, `SentTransactions` and `SentTransactionsOptions`.

## Approval hint (`@qrlwallet/connect-ui/approval`)

A wallet does not always come to the front when a dApp sends a request. An
extension can sit behind a small number on its toolbar icon, and a paired phone
or desktop wallet is another device. A page cannot open or raise a wallet.
`<qrl-approval-hint>` says, where the user is looking, which wallet to open.

```ts
import { approvalWalletFor, defineQrlApprovalHint } from '@qrlwallet/connect-ui/approval';

defineQrlApprovalHint();
const hint = document.createElement('qrl-approval-hint');
hint.wallet = approvalWalletFor(announcement.info); // the EIP-6963 info of the connected wallet
container.append(hint);

hint.pending = true; // a wallet request is open
try {
  await provider.request({ method: 'qrl_sendTransaction', params: [tx] });
} finally {
  hint.pending = false; // a hash, a signature, a rejection or an error
}
```

With several wallet requests open at once, count them and clear `pending` when the last one settles. The request counter below does that for you.

### Showing the hint for every request

Set `pending` by hand and the hint covers the calls you remembered. Count the requests where they are sent and it covers every prompting request that goes through the tracked provider: taking an order, signing, sending, switching chains.

```ts
import {
  bindApprovalHint,
  approvalWalletFor,
  defineQrlApprovalHint,
  QrlApprovalHint,
} from '@qrlwallet/connect-ui/approval';
import { createApprovalRequests, trackedProvider } from '@qrlwallet/connect-ui/flow';

const approvals = createApprovalRequests(); // one per wallet connection
const provider = trackedProvider(announcement.provider, approvals);
// Send every wallet request through `provider` from here on, for example
// new BrowserProvider(provider) with ethers.

defineQrlApprovalHint();
const hint = new QrlApprovalHint();
hint.wallet = approvalWalletFor(announcement.info);
document.body.append(hint);
bindApprovalHint(hint, approvals); // returns the function that ends the binding
```

- A request is open from the moment it goes to the wallet until the wallet answers. Reads, simulations and the wait for a receipt never count, so the hint is up only while a prompt can be waiting.
- `trackedProvider` counts the methods a wallet prompts for on Ethereum and QRL (`isApprovalMethod(method)`, a fixed list; method names are case-sensitive). Everything else passes straight through, and the result is still the whole provider, with its events and flags. A method that is not on the list, or a request sent around the tracked provider, shows no hint.
- Call `approvals.reset()` when the wallet connection ends (disconnect, another account or transport): a request lost with the connection never settles.
- For a request that does not go through a provider object, wrap it yourself: `approvals.track(() => send())`.
- In React, read the counter with `useSyncExternalStore(approvals.subscribe, approvals.pending)` and pass the result to the element's `pending`.

In markup: `<qrl-approval-hint wallet-name="MyQRLWallet" kind="paired" pending></qrl-approval-hint>`.

| Attribute                            | Meaning                                                                                                                                             |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pending`                            | Present while a wallet request is open. The hint shows once it has been present for `delay-ms` and goes when it is removed.                         |
| `wallet-name`, `wallet-icon`, `kind` | The wallet. `kind` is `extension` (in this browser, the default) or `paired` (reached through relay pairing). The `wallet` property sets all three. |
| `delay-ms`                           | Milliseconds before the hint shows. Default 2500, so a prompt that opens by itself never flashes it.                                                |
| `theme`                              | `'dark'` (default), `'light'`, or `'system'` (follows `prefers-color-scheme`). Also available as the `theme` property.                              |

The element sets `shown` on itself while the hint is visible.

- `approvalWalletFor(info)` reads the wallet from an EIP-6963 announcement. The relay announcement of `@qrlwallet/connect` reads as a paired MyQRLWallet.
- `approvalHintText(wallet)` returns `{ title, detail }` for dApps that render their own hint. Both helpers are plain functions and are also exported from `@qrlwallet/connect-ui/wallets`, which has no DOM code and can be imported during server-side rendering.
- The wallet's name is rendered as text. Control and direction-override characters are removed from it. Its icon is rendered only when it is an image data URI of a sane size (`isApprovalIcon`); anything else gets a neutral wallet glyph.
- The element only informs. It makes no focus, window or wallet calls, and it should stay that way: a page that raises a wallet window can also take the user's keys and clicks with it.
- It uses the theme properties below and has no backdrop. The ring around the icon stands still under `prefers-reduced-motion`.

## Theming

Both `<qrl-pairing-modal>` and `<qrl-approval-hint>` ship three built-in presets controlled by the `theme` attribute or `.theme` property (or `theme` on `QRLConnect` / `showPairingModal`):

- `dark` (default when `theme` is omitted): deep navy card, sky-blue mark, ice-blue links.
- `light`: white card, deep maritime ink, high-contrast cerulean links, light native `color-scheme`, and a soft daylight shadow.
- `system`: follows `@media (prefers-color-scheme: light)` automatically.

To customize individual tokens in any preset, set CSS custom properties on the element or any ancestor:

| Property                   | Dark default / Light default                     | Role                                    |
| -------------------------- | ------------------------------------------------ | --------------------------------------- |
| `--qrl-modal-accent`       | `hsl(199 78% 55%)` / `hsl(206 90% 38%)`          | Brand mark icon and keyboard focus      |
| `--qrl-modal-bg`           | `hsl(222 38% 9%)` / `#ffffff`                    | Card background                         |
| `--qrl-modal-fg`           | `hsl(210 30% 96%)` / `hsl(216 58% 9%)`           | Primary text                            |
| `--qrl-modal-muted`        | `hsl(215 15% 66%)` / `hsl(214 19% 40%)`          | Secondary text                          |
| `--qrl-modal-link`         | `hsl(196 60% 78%)` / `hsl(203 92% 31%)`          | Links and button hover accents          |
| `--qrl-modal-border`       | `hsl(220 30% 17%)` / `hsl(214 27% 89%)`          | Card, section and button borders        |
| `--qrl-modal-radius`       | `12px`                                           | Card corner radius                      |
| `--qrl-modal-backdrop`     | `rgb(0 0 0 / 70%)` / `rgb(10 21 38 / 38%)`       | Backdrop overlay                        |
| `--qrl-modal-shadow`       | Dark / daylight elevation shadow                 | Card and light approval-hint shadow     |
| `--qrl-modal-color-scheme` | `dark` / `light`                                 | Native control and scrollbar scheme     |
| `--qrl-modal-font`         | Instrument Sans Variable, then system sans-serif | Body font family                        |
| `--qrl-modal-heading-font` | Sora Variable, then body font                    | Heading font family                     |
| `--qrl-modal-width`        | `24rem`                                          | Maximum dialog width                    |
| `--qrl-modal-z`            | `2147483000`                                     | Backdrop z-index                        |

Fonts use the host page's installed font faces and fall back to system fonts. The kit makes no font requests. On short screens, the dialog scrolls within the viewport and keeps its actions reachable. QR codes retain black modules on a white background in every theme.

The public properties inherit from ancestors as well as accepting element overrides:

```css
:root {
  --qrl-modal-bg: hsl(var(--popover));
  --qrl-modal-fg: hsl(var(--foreground));
  --qrl-modal-link: hsl(var(--identity-accent));
  --qrl-modal-font: var(--font-sans);
}
```

## Accessibility

`role="dialog"` with `aria-modal`, labelled title, focus moved into the dialog on open and restored on close, Tab focus trap, Escape to dismiss, `aria-live` status line.

## Why a separate package

The core SDK keeps a small, auditable, crypto-fenced surface. UI code and the QR encoder dependency deliberately live here instead, so dApps that build their own pairing UI never pull them in.

## License

MIT
