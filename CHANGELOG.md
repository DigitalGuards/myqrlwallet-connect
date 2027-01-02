# Changelog

All notable changes to `@qrlwallet/connect` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- The example shows the account of a pairing saved by an earlier visit only
  after the wallet has answered. Until now it showed the old address and active
  buttons for a wallet that had ended the pairing long ago. On a phone, where the
  wallet app sleeps behind the browser, the saved account still shows at once
  when the wallet was there less than 24 hours ago.
- README, "Sessions": the rule behind it, with a code sample, and how long the
  wallet keeps a pairing. The advice to treat a stored session as a wallet that
  any request brings back is gone.

### Fixed

- The example asks the wallets to announce themselves when its script is
  complete. A browser extension answers at once and is restored in that moment;
  until now this ran too early and left a `ReferenceError` in the console.
- A tab of the example that uses a browser extension keeps it over a reload, also
  while another tab is paired with MyQRLWallet. Until now the tab was back at the
  list of wallets.

## [connect-ui 0.7.1] - 2026-12-09

### Fixed

- `@qrlwallet/connect-ui` 0.7.1: `createSentTransactions` records the 64-byte
  transaction hashes (`0x` plus 128 hex digits) of QRL 2.0 networks built from
  the current node, such as Testnet v3 (chain 3151910). Until now it ignored
  them, so a dApp showed no pending link and did not hold the send button.
  32-byte hashes are recorded as before.
- The example links sends on ShorScan for chain 3151910 (`0x301826`), the
  network ShorScan indexes, and its typed-data card starts on that chain.

## [5.6.0] - 2026-12-07

### Added

- A theme preference for companion UI packages. `QRLConnect` takes an optional
  `theme` option (`'dark'`, `'light'` or `'system'`), and the provider gains
  `getTheme()` and `setTheme(theme)`. The library only stores the value; it adds
  no DOM dependency. `QrlConnectTheme`, `QRL_CONNECT_THEMES` and
  `isQrlConnectTheme` are exported. An unknown value throws a `RangeError`.

### Companion release: `@qrlwallet/connect-ui` 0.7.0

- Built-in light and system themes for the pairing modal and the approval hint:
  a `theme` attribute and property (`dark`, `light`, `system`) on both elements,
  and a `theme` option on `showPairingModal`, which falls back to the provider's
  `getTheme()`. `system` follows the visitor's light or dark setting. Dark stays
  the default, and explicit `--qrl-modal-*` properties win in every theme.
- New public properties `--qrl-modal-shadow` and `--qrl-modal-color-scheme`.
  The approval hint now also follows `--qrl-modal-bg`, `--qrl-modal-border` and
  `--qrl-modal-shadow` when a page sets them.
- `QrlUiTheme`, `QRL_UI_THEMES` and `isQrlUiTheme` are exported from the main
  entry, `wallets` and `approval`. Works with `@qrlwallet/connect` 4.0.0 and later;
  without `getTheme()` the modal stays dark unless a theme is passed.

## [5.5.0] - 2026-12-01

### Added

- Relay redelivery, receiver part (RFC-0002, `docs/RFC-0002-RELAY-REDELIVERY.md`). The
  join carries `redelivery: { v: 1, epoch, last }`. A relay that has redelivery on
  numbers every message per direction, keeps it after handing it over and lists
  everything above the receiver's `last` at the next join. The library discards a
  number it already processed before any open (no failure count), moves `last`
  together with the receive counter in one task on the persistence queue, and sends
  `delivery_ack { channelId, epoch, through }` only after that write has returned.
  A lost answer arrives after the rejoin (a pending approval resolves, or a reloaded
  page gets a `late_response`, with no second prompt and no `message_gap`) only when
  the relay and the library both have this feature and the relay's switch is on.
  Nothing for an integrator to call. An old relay, or one with the switch off,
  behaves as in 5.4.0.
- A join claim and every confirmation cover only frames whose checkpoint write has
  returned. A numbered frame that arrives before the join answer was applied on the
  current transport is dropped before the queue (the relay keeps it). A join list is
  validated as a whole (identity, stamp, order) before any of it is queued. Frames
  from a join list carry no presence effect. A numbered envelope whose body the
  library cannot use (not a string or an object) consumes its number in queue order,
  is confirmed and is never opened. A join answer that the library could not apply
  (a retirement was running, or the session changed) is not applied at all: its list
  reaches nobody and numbered frames stay with the relay until a regular join applies
  its answer. A `disconnect()` or `newConnection()` that fails and leaves the session
  in place joins again at once.
- The stored session carries an optional `delivery: { epoch, last }` field in the
  same write as the receive counter. The record stays version 5. Older records and
  invalid values read as no state.

### Changed

- The rejoin of a paired session that the relay refuses with "A dapp participant is
  already connected" (the relay still believes in the previous dApp socket for up to
  about 24 s after a dropped network) is retried after 2, 4, 8, 16 and 30 seconds
  and never starts a second schedule. When the schedule is used up each path ends as
  in 5.4.0: the automatic rejoin after a socket reconnect stays reconnecting and
  emits no event, and an explicit join (a stored or resumed session, a request's
  join) ends disconnected with reason `wallet_away`, session kept. 5.5.0 adds no
  event, status or reason. A fresh pairing keeps its rotation to a new channel.
  `disconnect()` and `newConnection()` cancel a waiting retry, and nothing is
  scheduled while one of them retires the channel.
- A request waits for a join that is in flight and no encrypted message leaves a
  socket whose join the relay has not acknowledged. A request during a refused join
  window rejects as before; the session, the stored record and any pending approval
  stay.
- The AEAD open of a received message runs inside the persistence queue together
  with the checkpoint of the receive counter.

### Security

- The acceptance rule of 5.4.0 is unchanged: the expected receive number or one of
  the next 4, never a lower one, two failed opens end the session. A failed open
  changes no key or counter state; its delivery number is consumed and confirmed.
  `KeyExchange` and `PQCrypto` are untouched. The delivery epoch and number are not
  authenticated and enter no nonce, associated data or key. They only make the
  receiver drop a frame it already processed before it opens it, and tell the relay
  what it may delete. The send number is still stored before every encrypted send.
  `delivery_ack` is a relay event outside the encrypted channel and consumes no send
  number.

## [5.4.0] - 2026-11-30

### Added

- `message_gap` provider event with `{ skipped, pendingApprovals }`, emitted when
  the SDK finds that wallet messages never reached this page. `pendingApprovals`
  lists the approval-bound requests (`{ id, method }`) that are still pending,
  including those of an earlier page load (those are listed until the request
  timeout of 5 minutes has passed). Do not send such a request again:
  wait for its answer or its `late_response`, and for a transaction check the
  chain before any new attempt. Accounts and chain may be stale after a gap, since
  a lost `wallet_info` is not replayed.
- `ResponseLostError` (exported, with the constant `RESPONSE_LOST_CODE`). Its
  stable `code` is `'response_lost'`, and it carries `method` and `skipped`. It
  rejects a read request that is pending when a gap is found, except the request
  that the revealing message answers. A read is safe to ask again, and the late
  answer to a rejected read is dropped. An approval-bound request is never
  rejected for a gap: it stays pending until its answer or its timeout and the
  queue of approval-bound requests stays blocked behind it, so no second prompt
  reaches the user. Nothing is resent.
- `PendingApproval` type.

### Changed

- A message the relay handed to a closing socket (a page reload within about a
  hundred milliseconds of it, a network that dropped before the relay's ping
  gave up) no longer ends the session. Such a message desynced the receive
  counter for good: the next wallet message failed to open, the one after it was
  the second failure, and the SDK tore the session down. The dApp side now also
  tries the next 4 numbers when the expected one fails, and continues after the
  first that opens.
- `disconnect()` that runs while the SDK ends a desynced session itself resolves
  in the plain disconnected state. It no longer fails with "Unable to retire the
  relay channel" for a channel the SDK had already ended, also when the relay did
  not confirm that tombstone. A desync that is found while `disconnect()` or
  `newConnection()` is retiring the channel is left to that retirement. When the
  retirement ends without retiring, the SDK runs the desync teardown so the
  session does not stay connected. A `disconnect()` whose own close is not
  confirmed still fails as before.
- `KeyExchange.decryptMessage` takes an optional second argument, a callback that
  receives the number of skipped messages. Without it nothing changes for the
  caller.

### Security

- Receive acceptance rule, dApp side: a ciphertext opens when it authenticates
  under the expected receive number or under one of the next 4 numbers (`RECV_LOOKAHEAD`),
  tried in ascending order. A number below the expected one is never tried, so a
  replayed or reordered-backwards ciphertext stays refused. The nonce and the
  associated data use the candidate number exactly as the normal path does, a
  failed attempt changes no state, and the counter moves to the accepted number
  plus one and is checkpointed before the plaintext is acted on. One failure
  counts toward the two-failure teardown only after every candidate failed. The
  wallet side keeps accepting only the expected number. The relay can already
  drop a message. It can now also make the dApp skip up to 4 messages at a time
  without ending the session, and the SDK reports each skip.

## [5.3.0] - 2026-11-30

### Fixed

- A paired session could not be restored after a page reload or a browser
  restart. The relay binds the dApp's ML-KEM public key to a channel and
  requires every later dApp join of that channel to present it. The SDK sent
  the key only for the pairing made in the current page, so a session rebuilt
  from storage rejoined without it and the relay refused: the dApp showed the
  wallet as offline, requests failed with "Not connected to QRL Wallet", and
  `disconnect()` failed with "Unable to retire the relay channel". The stored
  session now carries the key, and every dApp join of a channel presents that
  channel's key: the first join, the restore, the join that retires the
  channel in `disconnect()` and `newConnection()`, and the automatic rejoin
  after a socket reconnect. The record stays version 5. Records written by
  earlier versions still load. A stored key that is not a canonical ML-KEM-768
  public key counts as absent. A tab hands the stored key to its socket client
  only after it owns the session.
- A session stored by an earlier version has no key. When the relay still holds
  a key for its channel, the relay refuses the join and the session cannot be
  restored. The SDK now drops that session locally, releases its Web Lock, ends
  in the disconnected state, and `newConnection()` and `getConnectionURI()` work
  at once on the same provider. A refusal that arrives while a retirement or a
  new pairing is running counts as nothing left to retire, and the new pairing
  keeps its lock. `disconnect()` and `newConnection()` on such a session end
  without an error. The relay never hears from this browser about that channel:
  it keeps the channel, a wallet that is still joined ends its side on its own
  stale-session timer (measured at 90 to 105 seconds after the dApp socket left),
  and the relay removes the channel on its own expiry. For `dapp_key_mismatch`
  the relay holds a different key than the stored one, which this browser cannot
  resolve, so a new pairing is the only way forward. If the relay was restarted
  and holds no key for the channel, the earlier record restores as before.
- `disconnect()` and `newConnection()` could fail with "Unable to retire the
  relay channel" on a session that had never been reloaded. When the wallet
  answered the dApp's TERMINATE by closing the channel before the dApp's own
  close reached the relay, the relay told the dApp the channel was closed and
  the dApp's own close then found nothing to close. The channel was retired
  all the same. A close that the relay itself reports during the retirement now
  counts as retired.
- A relay channel that cannot be retired is handled in the SDK. A refusal on
  the dApp key binding is permanent: the local session is dropped, the Web Lock
  is released, and `newConnection()` continues to the new pairing. Any other
  failure (network, timeout, a live participant) is transient: the stored
  session and the tab's ownership are kept, the call rejects with "Unable to
  retire the relay channel" (or "...previous relay channel"), and a later
  `disconnect()` can still tombstone the channel.
- `disconnect()` and `newConnection()` no longer fail with "Unable to retire the
  relay channel" when the wallet answers the dApp's TERMINATE with its own
  TERMINATE and a leave. The wallet's goodbye used to reach the dApp while its
  own close was in flight, tear the socket down with the pending acknowledgement
  and abort the retirement. A goodbye that arrives during a retirement is now
  left to the retirement, which still ends with the relay tombstone, and it
  counts as nothing left to retire when the wallet ended its side.
- A `session_not_restorable` refusal that is delivered while `newConnection()`,
  `getConnectionURI()` or `disconnect()` is running no longer produces a
  reasoned `disconnect` event. The caller already chose to leave the old
  pairing, and an app that reset its page on that event cancelled the new
  pairing's account request. The caller gets the plain `disconnect` that a
  reset has always produced. The example also ignores a reasoned event that
  arrives after the provider has left the disconnected state.
- The example no longer starts a second pairing from its `disconnect` handler
  while its own `newConnection()`, `getConnectionURI()` or `disconnect()` call
  is running. That second call rejected, the failure path reset the page, and
  the page then skipped the account request of the new pairing: New Connection
  ended with an empty account field. The relay flow of the example moved to
  `example/relay-flow.js` and is tested through the real provider.
- A tab that does not own the stored session no longer changes it.
  `disconnect()` and `newConnection()` wait for the lock answer before any join,
  close or storage write, including while the tab's own restore is still
  deciding, and reject with `SessionOwnedByAnotherTabError` when another tab
  owns the session. A tab that was constructed before another tab paired no
  longer removes that tab's record: its `newConnection()` rejects the same way
  and its `disconnect()` leaves the record alone.
- Dropping a session also removes the foreground and online listeners of that
  session, and a failed pairing attempt that leaves nothing stored removes them
  too. `getConnectionURI()` and `newConnection()` arm them again, also when a
  refusal arrived during the call.

### Added

- The `disconnect` event carries an optional `reason`, also readable with
  `getDisconnectReason()` while the status is `disconnected`. Match on `reason`
  and on the `code` of the errors below. The message text is for display only.
  - `session_not_restorable`: the relay refused the stored pairing and the SDK
    dropped it, released its Web Lock and cleared its storage. Pair again with
    `getConnectionURI()` or `newConnection()` on the same provider.
  - `wallet_away`: the pairing is intact and kept. The wallet did not rejoin
    within the probe window, or the relay could not be reached. Any request
    resumes it.
  - `owned_by_another_tab`: another tab of the site owns the stored pairing.
    This tab does not change the record or the relay channel.
  - No `reason`: an explicit `disconnect()`, a wallet TERMINATE, or a failed
    pairing attempt.

  A `disconnect` event with a `reason` can arrive in a tab that was never
  connected, because the tab was already `disconnected` when the reason became
  known. `statusChanged` fires only when the status changes.
- Requests that were waiting on a dropped pairing reject with
  `SessionNotRestorableError` (`code` `session_not_restorable`). In a tab that
  does not own the pairing, `request()`, `getConnectionURI()`, `newConnection()`
  and `disconnect()` reject with `SessionOwnedByAnotherTabError` (`code`
  `owned_by_another_tab`) before they touch the relay or storage.
- `RelayJoinRefusedError`, with `code` set to `dapp_key_required` or
  `dapp_key_mismatch`, is what `SocketClient.joinChannel()` rejects with when
  the relay refuses a dApp join on the key binding. The relay answers with text
  only, so the SDK recognises the two messages in one place.
- `SocketClient.setChannelPublicKey(channelId, key)` and
  `getChannelPublicKey(channelId)`. `setPublicKey()` keeps working and applies
  to a channel that has no key of its own.
- `test-e2e-restore.mjs` (`npm run test:e2e:restore`) builds new SDK instances
  from shared storage and per-tab Web Locks against a real relay build, and
  refuses to run against a relay that does not enforce the key binding.
- The example dApp shows a plain line for each reason. For
  `session_not_restorable` it also shows the wallet picker, so the user can pair
  again without a page reload.

### Compatibility

- The provider events and call results of `newConnection()` while connected,
  of `disconnect()` followed by `getConnectionURI()`, and of an app that calls
  `getConnectionURI()` from its `disconnect` handler during its own
  `newConnection()` are the same as in 5.2.1. The order of `statusChanged`,
  `accountsChanged`, `disconnect` (plain, without a reason) and `connect` is
  unchanged, `getConnectionURI()` inside the handler rejects with "Connection
  lifecycle transition is already in progress" as before, the outer call
  resolves, and `qrl_requestAccounts` reaches the wallet after the new pairing.
  An app that reacts to that plain `disconnect` by starting a pairing, and
  clears its own state when that second call fails, can strand its page without
  an account request on 5.2.1 and on this version alike. The example did this
  and is fixed (see Fixed). Such an app should ignore `disconnect` events while
  its own `getConnectionURI()`, `newConnection()` or `disconnect()` call runs.

- `getConnectionURI()` in a tab without ownership used to throw "This QRL
  Connect session is active in another browser tab". It now throws
  `SessionOwnedByAnotherTabError` ("This site is paired in another tab.").
- `request()` in that situation, and after a dropped pairing, used to reject
  with "Not connected to QRL Wallet". It now rejects with
  `SessionOwnedByAnotherTabError` or `SessionNotRestorableError`.
- Sessions stored by earlier versions are dropped on the first load when the
  relay still holds a key for their channel.

No protocol, message format or parity vector changes.

## [5.2.1] - 2026-11-18

### Fixed

- `getAppStoreUrl()` returned an App Store link with a number that Apple's
  catalogue does not know, so an iPhone user who followed a dApp's "get the
  app" link reached a page that does not exist. It now returns the MyQRLWallet
  listing (`id6758100237`). The Play Store link was already right.

## [connect-ui 0.6.1] - 2026-11-16

### Fixed

- `@qrlwallet/connect-ui` 0.6.1: `trackedProvider` no longer throws for a
  provider with locked properties (a frozen provider object, or a property
  defined as not writable and not configurable), and counts such a provider
  like any other. A method read twice from a tracked provider is the same
  function, a method the provider replaces at runtime is picked up, and a
  property written through the tracked provider lands on the provider.

## [connect-ui 0.6.0] - 2026-11-16

### Added

- `@qrlwallet/connect-ui` 0.6.0: the approval hint knows by itself when a
  wallet request is open.
  - `createApprovalRequests()` (from `@qrlwallet/connect-ui/flow` and the
    package index) counts wallet requests where they are sent: open from the
    moment a request goes to the wallet until the wallet answers. Reads,
    simulations and the wait for a receipt never count.
  - `trackedProvider(provider, approvals)` wraps an EIP-1193 provider's
    `request` for the methods a wallet prompts for, on Ethereum and QRL
    (`isApprovalMethod`), and stays the whole provider otherwise.
    `approvals.reset()` forgets requests lost with a connection.
  - `bindApprovalHint(hint, approvals)` (from `@qrlwallet/connect-ui/approval`)
    keeps a `<qrl-approval-hint>` in step with that counter.
- The example dApp names the wallet a request is waiting for: its connect,
  send and sign requests go through the request counter, and the hint shows
  at the top right.

## [5.2.0] - 2026-11-16 (connect-ui 0.5.0)

### Added

- `@qrlwallet/connect` 5.2.0: `isUserRejection(error)` is true when a request
  ended at the wallet with code 4001 before anything was broadcast. On
  MyQRLWallet relay wallets that includes failures the wallet reports itself
  with 4001 (no stored seed, insufficient funds), so show `error.message`. It
  reads the code on the error, on `info.error` (ethers v6), on `innerError`
  (web3.js) and on `cause`, plus the ethers code `ACTION_REJECTED`. It matches
  machine signals only, never message text, and never throws.
- `@qrlwallet/connect-ui` 0.5.0: the `@qrlwallet/connect-ui/flow` entry point
  (also exported from the package index), framework-free and DOM-free:
  - `createStepAutoStart(options)` opens the wallet by itself, once, when a
    step of the user's turns actionable. A step already actionable on the first
    reading is only a baseline, a step the user started by hand never starts
    again, and the button stays the retry. Hold windows, a ten-minute expiry,
    foreground-only start and `dispose()` are included. The dApp's own tick
    drives it; there are no timers inside.
  - `createSentTransactions(options)` remembers the hash a wallet returned for
    a step, so a dApp can link the pending transaction and keep that step's
    button disabled for `holdMs` (default 180 000) while it is awaited.
- `@qrlwallet/connect-ui` 0.5.0: the `@qrlwallet/connect-ui/approval` entry
  point (also exported from the package index). `<qrl-approval-hint>` names the
  wallet a request is waiting for, with the wallet's own icon, once the request
  has been open for `delay-ms` (default 2500): an extension can sit behind a
  small number on its toolbar icon, and a paired wallet is another device. The
  dApp sets `pending` while a wallet request is open. The element only informs;
  it makes no focus, window or wallet calls. `approvalWalletFor(info)` reads
  the wallet from an EIP-6963 announcement, `approvalHintText(wallet)` gives
  the wording to dApps that render their own.
- The example dApp shows "Not approved in the wallet: <reason>" when a request
  ends with code 4001. After a send it links the pending transaction on
  ShorScan (v3 testnet only; other chains show the bare hash), keeps the send
  button disabled until the receipt arrives or three minutes pass, and reports
  a reverted receipt and an unconfirmed transaction.
- `@qrlwallet/connect-ui` 0.4.0: `createExtensionSession(provider, handlers)`
  manages EIP-6963 extension providers with typed state, pending approval,
  passive restore, lock/unlock recovery, and guarded event subscriptions.
  Exported from the package index and the DOM-free `/extension` subpath.
- Extension `disconnect()` revokes this origin's existing grant and ends the
  session. An open wallet prompt stays open. Later approval leaves a grant the
  page has no intent for; a later `connect()` returns it without a new prompt.
  Wallets that reject the origin's pending account requests on
  `wallet_revokePermissions` close that gap (MyQRLWallet extension: planned).
  Code `-32601` falls back to local cleanup; other errors appear in state.
- Each extension helper keeps its own state, with no module-level coordination
  across the package index and `/extension` entry points in ESM or CommonJS.
- Extension accounts require the QRL 2.0 text form (`Q` plus 128 hex digits).
  Optional `handlers.validateAccount` accepts the SDK's `isCurrentQrlAddress`
  for checksum validation without a runtime SDK dependency in the UI helper.

### Fixed

- `@qrlwallet/connect-ui` 0.4.0 bounds extension revocation with the exported
  `DEFAULT_EXTENSION_REVOKE_TIMEOUT_MS` (10,000 ms). The existing helper's second
  argument accepts `revokeTimeoutMs` from 1 to 2,147,483,647 ms (the `setTimeout` maximum).
  At the deadline, Disconnect settles as `disconnected` with an error explaining
  that the wallet did not confirm the disconnect, and queued Connect or Restore
  calls proceed. Generation guards ignore late replies; account events still
  reflect a late revocation removing a newer grant. Disposal and every revocation
  completion clear the deadline timer.
- Empty account events probe `qrl_accounts`: `[]` retains locked intent,
  accounts restore the connection, and `4100` quietly clears the session.
  Restore also treats `4100` as a quiet disconnect. Newer account events take
  precedence over older probe replies and failures. Locked wallets conceal
  whether the origin has a grant by design.
- Pending Connect and Restore calls settle when retired, including on
  disconnect, failure, supersession, and disposal with an unanswered provider
  request. Recoverable provider disconnect code `1013` preserves session state.
- A second Disconnect during revocation drops a queued Connect or Restore.
  Disposal also settles a pending Disconnect when the provider never answers.
- The reference dApp uses the SDK checksum validator, retains locked intent
  across reloads, recovers on unlock, and shows Disconnected when the extension
  removes access. A locked Connect awaits its original approval request.
- Extension lifecycle unit tests and a headless Chromium regression harness
  cover both disconnect directions and recovery with a real extension build.
  The SDK public API, relay pairing, and existing UI exports are unchanged.

## [5.1.2] - 2026-10-17

No public API change. Existing integrations keep working unchanged.

### Changed

- Three errors now carry the underlying error as `cause`: a failed base45
  decode in `parseConnectionURI`, request params that cannot be serialized to
  JSON, and a failure to persist the AEAD counters. Their messages are
  unchanged.
- The compatibility re-exports `verifyMessage` and `verifyTypedData` carry
  `@deprecated` JSDoc pointing to `verifyMessageSignature` /
  `verifyMessageForSigner` and `verifyTypedDataSignature` /
  `verifyTypedDataForSigner`, so editors flag them.

### Internal

- The SDK and the pairing UI now pass the full strict type-aware lint rule set
  with no exceptions; CI rejects any new finding, including findings hidden by
  bulk-suppression files or a TypeScript no-check directive in any letter
  case.
- The end-to-end harness covers the QIP-55 typed-data round trip and runs all
  of its reconnect and desync scenarios again.

## [5.1.1] - 2026-10-13

### Fixed

- Typed-data validation no longer runs in quadratic time on long field types.
  The array-suffix scan in `baseTypeName` used the regex `(\[\d*\])+$`, which a
  dApp-supplied field type such as `uint8` followed by thousands of `[]` drove
  into minutes of work before the 128-character cap applied. Field types are
  now length-checked first and the scan is linear. Results are identical for
  every type within the cap: canonical vectors, schemes and digests are
  unchanged.
- Error messages built from untrusted typed-data input echo at most a short
  prefix plus the length.

### Changed

- `encodeType`, `typeHash`, `hashStruct` and `encodeField` now reject a type
  map in which any struct, reachable or not, has a field type longer than 128
  characters (`field type too long`). They previously accepted such maps when
  the long type sat in a struct the primary type does not reach.
  `computeTypedDataDigest` and `typedDataSchemeVersion` are unaffected, since
  payload validation already rejected those maps.

## [5.1.0] - 2026-10-05

### Added

- Typed-data signing for QIP-55 addresses: scheme `QRL-SIGN-TYPED-v2`. Every
  atomic value occupies one 64-byte slot (one QRVM word), so a 64-byte address
  fits; `uintN` is zero-extended and `intN` sign-extended over 512 bits, `bool`
  and `address` are left-padded, `bytesN` right-padded. Strings, `bytes`,
  arrays, structs and type hashes stay 64-byte SHAKE256 digests. A payload
  uses v2 exactly when an `address` type is reachable from `QRLDomain` or the
  primary type; address-free payloads keep their v1 digests. The scheme
  string is in the digest preimage and the ML-DSA-87 ctx.
- `typedDataSchemeVersion(payload)`, `typedDataSchemeTag(version)`,
  `SCHEME_VERSION_TYPED_V2`, `SCHEME_TAG_TYPED_V2` and the
  `TypedDataSchemeVersion` type.
- `verifyTypedDataSignature` / `verifyTypedDataForSigner` accept an optional
  `schemeVersion` (pass the wallet response's) and reject a response whose
  claimed scheme differs from the one the payload selects.
  `isQrlSignedTypedDataResult` accepts `QRL-SIGN-TYPED-v2`.
- `scripts/typed-data-reference.py`: an independent reference implementation
  that recomputes the canonical vectors.

### Changed

- `qrl_signTypedData` requests are sent to the wallet again. The provider
  encodes the payload locally first, so a malformed payload still fails before
  using the relay. Wallets without v2 reject address-bearing payloads and
  still sign address-free ones under v1.
- `hashStruct` and `encodeField` default to the scheme their type map selects
  (v2 when any struct has an address field); pass a scheme to override.

## [5.0.3] - 2026-09-26 (connect-ui 0.3.0)

### Security

- Require `@theqrl/mldsa87` ^2.2.0. It rejects weak ML-DSA-87 public keys
  (all-zero t1) and invalid secret keys, and bounds the signing loop. The SDK
  verifies ML-DSA-87 signatures during pairing and signing, so a weak key
  presented by a peer is now refused by the library. Development dependency
  `@theqrl/wallet.js` moves to ^6.3.0 with the same validation. No API,
  protocol, session or wire change.

### Added

- `@qrlwallet/connect-ui` 0.3.0: `groupMyQrlWallet()` and
  `resolveMyQrlWalletEntry()` fold the two MyQRLWallet EIP-6963 announcements
  (`com.qrlwallet.extension` from the browser extension, `com.qrlwallet.connect`
  from this SDK) into a single wallet-picker entry, so a dApp lists MyQRLWallet
  once. The entry names the transport a click uses and exposes relay pairing as
  a secondary action when the extension is installed. Also exported:
  `isMyQrlWalletRdns()` and the rdns, name and label constants. Pure data, no
  DOM. The helpers ship from the package index and from a new dependency-free
  `@qrlwallet/connect-ui/wallets` subpath for pickers that do not load the
  pairing modal. Peer range on `@qrlwallet/connect` is unchanged. No SDK,
  protocol, session or crypto change.
- The dApp example groups its picker with the new helper: one MyQRLWallet row
  with a "Use phone or desktop app" action when the extension is announced.

## [5.0.2] - 2026-09-24 (connect-ui 0.2.3)

### Changed

- Rebrand to the QRL Blue palette. The EIP-6963 `icon` in
  `QRL_CONNECT_PROVIDER_INFO` is now an optimized SVG data URI of the
  MyQRLWallet mark instead of the old raster icon. `@qrlwallet/connect-ui`'s
  default modal theme (`--qrl-modal-*` custom properties) moves from the
  charcoal, ember, and champagne palette to deep navy, QRL sky blue, and ice
  blue; the modal's header icon is now the MyQRLWallet mark. No protocol,
  session, or public API change.

## [4.0.0] - 2026-08-03

### Changed

- **BREAKING: PQP3 / package 4.0.0.** Pairing URIs now contain
  `PQP3 || cid || fp || capability`, where `fp` and the handshake transcript
  bind a fresh 32-byte QR-only capability. PQP1 and PQP2 URIs are rejected.
  The capability is never uploaded to the relay or persisted.
- **BREAKING: explicit single-account authorization.** A fresh pairing exposes
  no account. Only a successful `qrl_requestAccounts` response can bind the
  session account. Transaction `from` and signing `signer` values must match
  that exact address. `wallet_addQrlChain` and RPC methods absent from the
  hosted proxy surface are no longer forwarded.
- Stored dApp sessions move to `version: 5`; older records force a fresh
  pairing. The SDK package moves to 4.0.0. `@qrlwallet/connect-ui` moves to
  0.2.0, requires SDK `>=4.0.0 <5`, and retires a pending pairing before its
  cancellation resolves.

### Security

- RPC forwarding now uses closed, module-private allowlists. Raw transaction
  broadcast, removed signing methods, and unknown future signing methods fail
  before the relay round trip, even if a consumer mutates the exported method
  discovery sets.
- Approval-bound RPC calls are serialized by request id. A second signing,
  transaction, or chain-management request is sent only after the first one is
  answered or rejected. Params are snapshotted at the provider boundary, and a
  lifecycle generation barrier cancels requests still waiting for a channel
  rejoin when the session is reset, lost, terminated, or disconnected.
- Authenticated and restored account lists must use the current Q + 40 hex
  address format and contain at most one explicitly approved address. They are
  returned and emitted as copies so consumer mutation cannot rewrite the
  provider's internal authorization state. `WALLET_INFO` cannot grant or
  silently switch authorization.
- `wallet_switchQrlChain` resolves only when the wallet's reported chain state
  matches the requested chain id. A bare success response on the old chain is
  rejected.
- Typed-data encoding now has deterministic limits for type count, graph and
  array depth, array length, dynamic bytes, field count, and encoded values.
  Prototype-sensitive identifiers are rejected before hashing.
- Message and typed-data signing validate the current 41-character Q-address
  format locally. Opaque signed messages are capped at 16 KiB before relay use.
- New bound verification helpers validate the ML-DSA signature and derive the
  expected current Q + 40 hex signer from the exact 3-byte descriptor and
  2592-byte public key. Explicitly named key-only helpers are available, and
  their older ambiguous names remain as deprecated aliases for compatibility.
- Unknown-safe signing-result guards enforce exact field sets, fixed ML-DSA
  widths, current Q + 40 signer shape, and method-specific scheme tags before
  a dApp passes the original payload to a bound verifier. DApp display names
  reject the same C0, C1, line-separator, zero-width, and bidirectional control
  characters as the wallet approval boundary.
- Persisted AEAD sessions require an exclusive Web Lock. Only one tab can own
  a key/counter stream, counters are refreshed after lock acquisition, and a
  persistence failure tombstones the relay channel before any ciphertext or
  decrypted plaintext can proceed. Browsers without Web Locks use memory-only
  sessions. Stored metadata, chain ids, key material, counters, and timestamps
  are bounded and validated before hydration.
- Handshake authentication failures retire and tombstone the pairing, and
  abandoned generations zeroize live ML-KEM secret keys. AEAD counter
  exhaustion is rejected before cryptographic use. Relay sends and joins have
  bounded acknowledgement windows. Relay tombstones require an explicit close
  confirmation, while browser-tab ownership is released only after the durable
  local session record is invalidated.
- Originator handshake completion is published only after the relay
  acknowledges the final ACK. No encrypted metadata or persistent session can
  be created from a provisional one-sided handshake. Cancelling a pairing UI
  retires its unconsumed bearer capability and channel first.
- Auto-rejoin drains validated buffered ciphertexts exactly once and persists
  every advanced receive counter before returning to `CONNECTED`. Encryption
  failure after a reserved send counter retires the session instead of leaving
  an unrecoverable sequence gap.
- Relay URLs, QR URI shape, Socket.IO acknowledgements, JSON-RPC envelopes,
  error objects, ids, method names, and fixed-width base64 fields now have
  closed validation and deterministic bounds. Relay identity is origin-only,
  and dApp and redirect metadata URLs are canonicalized under the same HTTPS
  boundary before storage or transmission.
- Patched vulnerable development-only transitive dependencies and pinned the
  audited esbuild release used by the build and test toolchain.

## [3.2.0] - 2026-07-09

### Added

- **`attemptWalletRedirect(uri, timeoutMs?)`**: attempts a `qrlconnect://`
  deep link and resolves `true` once the page hides (something handled it)
  or `false` after the timeout. Heuristic by design: treat `false` as "show
  fallback pairing UI", never as proof the app is absent. Only the
  `qrlconnect:` scheme navigates; anything else resolves `false`.

## [3.1.0] - 2026-06-11

Maturity hardening release: hardened TypeScript, a fenced crypto boundary, and
two protocol-adjacent robustness fixes. No wire-format changes; outputs are
byte-identical (parity vectors and KATs unchanged).

### Security

- **AEAD counter checkpointing (nonce-reuse fix)**: the session's
  `sendSeq`/`recvSeq` are now persisted before every encrypted send and after
  every successful decrypt. Previously counters were only persisted at the
  handshake and on `wallet_info`, so reloading a page mid-session could restore
  a stale `sendSeq` and reuse an AES-256-GCM nonce under the same key. Stored
  sessions bump to `version: 3`; v2 records are dropped (one-time forced
  re-pair) because their counters cannot be trusted.
- **Wire-input validation**: relay envelopes, SYNACK payloads, decrypted
  JSON-RPC responses, `wallet_info` payloads, and stored localStorage sessions
  are now validated with runtime guards instead of type assertions. Malformed
  input is dropped with a warning.
- **Request-id collision fix**: JSON-RPC request ids are now
  `<8-hex-random>-<counter>` strings. A bare counter restarts at 1 on page
  reload while the relay buffers messages for 5 minutes, so a stale buffered
  response could be delivered to a fresh request with the same small id.
- **All randomness through the CSPRNG boundary**: the `Math.random` UUID
  fallback is gone; channel ids and EIP-6963 uuids come from
  `crypto.getRandomValues` via `src/crypto/`.

### Added

- **Lost-ACK handshake recovery**: the dApp now answers a retransmitted
  SYNACK (sent by the wallet when its socket flapped before the original
  ACK arrived) with its cached ACK instead of ignoring it, so a transport
  drop mid-handshake converges instead of stalling half-open. Pairs with
  the wallet-side SYNACK retransmit (myqrlwallet-frontend PR #192).

### Changed

- **Crypto primitive boundary**: all cryptographic implementations (ML-KEM-768
  via `@noble/post-quantum`, SHAKE256 via `@noble/hashes`, ML-DSA-87 verify via
  `@theqrl/mldsa87`, AES-256-GCM / HKDF-SHA-256 / SHA-256 / CSPRNG via
  WebCrypto) are accessed exclusively through `src/crypto/primitives.ts`. An
  ESLint fence forbids crypto imports, `subtle`, `getRandomValues`,
  `randomUUID`, and `Math.random` everywhere else in `src/`.
- **Hardened TypeScript**: `noUncheckedIndexedAccess`,
  `exactOptionalPropertyTypes`, `noImplicitOverride`, `noImplicitReturns`,
  `noFallthroughCasesInSwitch`, `noUnusedLocals/Parameters`, and
  `isolatedModules` are now on. ESLint runs the type-checked strict + stylistic
  presets with type assertions banned (`consistent-type-assertions: never`),
  `no-explicit-any`/`no-non-null-assertion` at error, and `ts-ignore` comments
  forbidden. Tests are linted with targeted relaxations.
- `DAppSession.version` is now `3` (see Security above).

### Removed

- `uuid` dependency (channel ids now come from the crypto boundary).

## [3.0.0] - 2026-06-03

Major release. Post-quantum signing surface, EIP-6963 wallet announcement, and a
connection-resilience overhaul. The signing change is breaking: all legacy
Ethereum signing methods are removed.

### Removed (BREAKING)

- Removed `personal_sign` and the previous `qrl_sign`. There is no EIP-191
  preamble, no Keccak256 message hashing, and no `EIP712Domain` typed data.
  dApps must migrate to `qrl_signMessage` / `qrl_signTypedData`.

### Added

- **Post-quantum signing methods**
  - `qrl_signMessage`: opaque message signing.
  - `qrl_signTypedData`: structured-data signing over QRL Structured Types with a
    `QRLDomain` separator (not `EIP712Domain`).
  - Digests use SHAKE256; signatures use ML-DSA-87 (Dilithium5) with a native
    `ctx` domain-separation tag.
  - Both return a rich result object (`QrlSignedResult` /
    `QrlSignedTypedDataResult`).
- **New `signing/` module exported from the package root**: `computeMessageDigest`,
  `computeTypedDataDigest`, `encodeType`, `typeHash`, `hashStruct`, `encodeField`,
  `verifyMessage`, `verifyTypedData`, byte helpers (`bytesToHex`, `hexToBytes`,
  `concatBytes`), and scheme constants (`SCHEME_VERSION_MSG`,
  `SCHEME_VERSION_TYPED`, `SCHEME_TAG_MSG`, `SCHEME_TAG_TYPED`, `DIGEST_LEN`).
- **New public types**: `QrlSignedResult`, `QrlSignedTypedDataResult`,
  `QrlSignMessageParams`, `QrlSignTypedDataParams`, `QrlTypedDataPayload`.
- **Cross-repo parity vectors** (`src/signing/__fixtures__/canonical.json`) run as
  part of `npm test` so SDK and wallet stay byte-compatible.
- **EIP-6963 provider announcement**: `QRLConnectProvider` announces itself
  (`QRL_CONNECT_PROVIDER_INFO`, `EIP6963ProviderInfoOverride`) so it coexists with
  the QRL browser extension in dApp wallet pickers.
- **Connection resilience**
  - Reconnect liveness probe (`RECONNECT_WALLET_PROBE_MS`, 12s): a dApp no longer
    claims "reconnecting" to a wallet that is gone; it terminates the session
    honestly instead.
  - Foreground/resume handling: re-arms on `visibilitychange` / `online` /
    `pageshow` (debounced) so a backgrounded dApp tab recovers.
  - Consumes relay channel roster + `terminated` state on auto-reconnect;
    `resume()` re-joins the channel after the probe tears it down.
  - `redirectUrl` in `DAppMetadata` for same-device peer-redirect
    (return-to-dApp after approval).

### Changed

- `SocketClient` join result now surfaces channel `participants` (counterparty
  roster) and a `terminated` flag.
- Example dApp reworked into an EIP-6963 wallet picker; signs a realistic
  QuantaPool `StakeIntent` typed-data payload; honest reconnect UX; peer-redirect
  demo.
- Expanded `docs/JSON-RPC-REFERENCE.md` to cover the new signing methods.

### Fixed

- `disconnect()` performs a full teardown (clears `pendingRestore`, `keyExchange`,
  and resume listeners) so no phantom reconnect can revive a dead channel.
- `clear keyExchange` on session terminate so `resume()` cannot revive a dead
  channel.
- Negative-hex `BigInt` crash and defensive input guards in the signing path.

### Security

- The signing surface is end-to-end post-quantum (ML-DSA-87 / SHAKE256). No
  classical-crypto fallback remains.

## [2.0.0] - 2026-04-22

### Changed

- PQP2 QR format: the public key is delivered via the relay rather than embedded
  in the QR (smaller, scannable codes).

### Added

- Connection watchdog and disconnect-correctness handling. (#9)

## [0.1.0] - 2026-03-04

- Initial published release of `@qrlwallet/connect`.
