# RFC-0002: Relay redelivery with receiver confirmation

Status: implemented in `@qrlwallet/connect` 5.5.0 (receiver part) and in the relay
(behind a switch). The wallet's receiver part is a separate change.

## Problem

The relay hands a message to a receiver's socket without waiting for the receiver
to confirm it. A message written to a socket that is closing (a page reload) or
half open (a network that dropped before the relay's keepalive noticed) is gone:
the relay forgets it once the operating system accepted the write. The sender's
counter is then ahead of the receiver's for good. The dApp side tolerates a gap of
up to 4 numbers since 5.4.0 and reports it, but the lost message itself is not
recovered, and a pending approval waits for an answer that never comes.

## Idea

The relay numbers every message it accepts per direction, keeps it after handing
it over, and drops it only when the receiver confirms that it processed it. A
receiver that rejoins tells the relay the highest number it processed and gets
everything above it again, in order. Senders change nothing.

## Wire additions

Everything is an addition. A peer or relay that does not know it ignores it.

| Where | Field or event | Meaning |
|---|---|---|
| `join_channel` request | `redelivery: { v: 1, epoch: string or null, last: integer >= 0 }` | The receiver supports redelivery and states what it processed. `null` and `0` when it has no state. |
| `join_channel` acknowledgement | `redelivery: { v: 1, epoch: string, through: integer >= 0 }` | Redelivery is active for this socket. `through` is the highest number the relay holds as confirmed. Absent when the relay or the switch is old or off, on a tombstone, or when the request carried none. |
| `join_channel` acknowledgement | `bufferedMessages` | With `redelivery`: every retained message above `through`, ascending, numbered, at most 50. Without it: as before. |
| `message`, relay to receiver | `deliveryEpoch`, `deliveryNumber` | Added only for a receiver that joined with `redelivery`. |
| `delivery_ack`, receiver to relay | `{ channelId, epoch, through }` | Cumulative confirmation. An event outside the encrypted channel. |

`epoch` is opaque and matches `^[A-Za-z0-9_-]{1,64}$`. It belongs to the relay's
channel record: a relay restart or the expiry of an idle record gives a new epoch.
Numbers are integers up to 2^48.

## Receiver rules

The library implements them in `SocketClient` (join payload, acknowledgement,
`confirmDelivery`) and `ConnectionManager` (state, filter, one-task checkpoint).

- **C1.** State per channel: `epoch` (or null) and `last`. Born with the channel,
  discarded with it. Every join sends it, from memory or from the stored session.
- **C2.** An acknowledgement without `redelivery` means legacy until the next join:
  process as before, send no confirmation, reset the state to none. A malformed
  `redelivery` field fails the join like any malformed acknowledgement.
- **C3.** An acknowledgement with `redelivery`: if its epoch differs from the
  state, the state becomes (epoch, through). If it is equal, `last` becomes the
  maximum of both. This happens synchronously inside the acknowledgement callback,
  and the listed messages are queued there, before any `message` event that
  follows the acknowledgement. In Node and in browsers a packet parsed in the same
  tick as the acknowledgement can otherwise overtake the list.
- **C3a.** A list is validated as a whole before any of it is queued: every entry
  is a wallet envelope of this channel, numbered in the acknowledged epoch,
  strictly ascending and above `through`. A list that fails validation fails the
  join, and nothing of it is handled or confirmed. Frames from a list are old by
  definition and carry no presence effect (the wallet is not known to be here
  because of them).
- **C3c.** A join answer has four outcomes for the receiver: applied (state applied,
  list queued), legacy (no `redelivery`: state none, the list handled as before),
  not applied (a retirement is running, or the socket, channel or session does not
  match, or applying failed) and invalid (C3a). A not-applied answer applies no
  state and hands its list to nobody, because applying the state while skipping the
  list would let later live numbers move `last` past unprocessed entries. Numbered
  live frames stay dropped (C3b) until a regular join applies its answer, so a
  retirement that ends without ending the session is followed by a regular join at
  once. A socket counts as joined for a send only after the relay acknowledged the
  join on the current transport, never because a channel id is set.
- **C3b.** While no join answer has been applied on the current transport (it
  arrived after the join timed out, or its list was dropped), numbered `message`
  events are dropped before the queue, unmarked and unconfirmed. The relay keeps
  them and lists them at the next join. Frames without the fields are handled as
  before.
- **C4.** The first step of the queued handler: an envelope with both fields, the
  current epoch and a number at or below `last` is dropped. No presence effect, no
  open, no failure count. A repeated delivery costs nothing.
- **C5.** Any other envelope is handled as before. One without the fields, or of
  another epoch, never changes `last` and is never confirmed.
- **C6.** `last` moves to the number of a numbered envelope of the current epoch.
  For a successful open it moves together with the receive counter. For a failed
  open (counted as before), a handshake message or a ciphertext ignored before the
  handshake it moves when the handling ends. A failed open consumes its number (mark
  and durable number), so a copy of that frame that the relay lists again, because
  the confirmation could not be sent, is filtered and cannot add to the failure
  count.
  Amendment: an envelope with a valid stamp of the current epoch whose body is not
  a string or an object consumes its number in queue order (marked, wire value at
  once, confirmed, never opened, no failure count), so it is not listed at every
  later join. Unnumbered malformed envelopes are still dropped.
- **C7.** One snapshot. The open, the move of `last` and the storage write run as
  one task on the persistence queue. No stored record holds an advanced receive
  counter without the matching `last`, or the reverse. The send number is still
  stored before every encrypted send.
- **C8.** The confirmation is sent only after that write has returned, and never
  after a failed checkpoint. The receiver keeps two numbers: the in-memory mark
  that the filter (C4) uses, and a durable number that advances only when the
  handling is complete, which for a ciphertext means after its write returned. Only
  the durable number goes on the wire, in the join claim and in confirmations,
  because the relay treats a same-epoch claim as a confirmation. A rejoin while a
  checkpoint is awaiting therefore claims the previous number. Confirmations are coalesced: one is sent only when it
  moves what the relay already holds.
- **C9.** The stored session carries an optional `delivery: { epoch, last }` in the
  same write as the counters. The record version is unchanged. A missing or
  invalid field reads as none.

A crash before the write leaves the old counter and the old `last`, so the repeat
opens with the old counter. A crash after the write is covered by `last` in the
next join. A crash after the write and before the plaintext is acted on loses the
plaintext, as it did before.

## Relay rules (summary)

The relay numbers every accepted message per direction, keeps up to 50 entries per
direction, for at most 5 minutes, within its byte budgets, and evicts the oldest
first. It releases an entry only when a `delivery_ack` from the socket holding that
role covers a number that was handed over, or when the receiver's next join claims
it. A join without a valid claim is a legacy join: the relay returns pending
entries in the old form and releases every handed entry, so an old receiver never
sees a message twice. A claim ahead of the relay's own numbering is invalid. A
sender is refused only where it was refused before.

## Compatibility

| Relay | Library | Wallet | To dApp | To wallet |
|---|---|---|---|---|
| old | any | any | as before | as before |
| new | old | old | as before | as before |
| new | new | old | redelivery | as before |
| new | old | new | as before (5.4.0 look-ahead) | redelivery |
| new | new | new | redelivery | redelivery |
| new, switch off | any | any | as before | as before |

## Failures

| Case | Result |
|---|---|
| Message lost to a closing or half-open socket | Listed at the next join. The pending request resolves, or `late_response` fires after a reload. No second prompt, no `message_gap`. |
| Lost confirmation | The relay keeps the entry until a later confirmation, the next join, 5 minutes or byte pressure. The filter drops the repeat. |
| Duplicate delivery | Dropped by C4 before any open. |
| Relay restart | New epoch on the first join. The receiver adopts it and processes the new numbers from 1. |
| Retention overflow or expiry | Today's behavior: the look-ahead of up to 4 numbers with `message_gap`, else two failed opens and a teardown. |
| Receiver storage failure | No confirmation for that frame, fail-closed teardown as before. |
| A message that never arrives on a connection that stays up | Not recovered until the next join. The relay lists unconfirmed entries only in a join answer, and nothing on a live connection asks for one. A working connection delivers late and loses nothing, so this needs a transport that drops a frame and keeps the connection. |

## Rejoin retry

The relay keeps a dead socket's role until its keepalive gives up (production: 4 s
interval plus 20 s timeout), and refuses a same-role join meanwhile with "A dapp
participant is already connected". Since 5.5.0 the library retries the rejoin of a
paired session that met this refusal after 2, 4, 8, 16 and 30 seconds (cumulative
2, 6, 14, 30 and 60 seconds). When the schedule is used up each path ends as in 5.4.0: the automatic rejoin
after a socket reconnect stays reconnecting with no event, and an explicit join
ends disconnected with reason `wallet_away`, session kept. The count is never reset
by the end of a schedule, only by a successful join or a cancel. A fresh pairing keeps
its rotation to a new channel and has no retry. `disconnect()` and
`newConnection()` cancel a waiting retry.

## Security argument

- The relay already decides which ciphertext frames a receiver sees, in which order
  and how often.
- Epoch, number, `through` and `last` are unauthenticated. They let the receiver
  drop a frame before opening it and let the relay learn what it may delete.
- A dropped frame changes no state, which equals a frame the relay never delivered.
- A wrong epoch or a low `through` lets more frames pass the filter. They then meet
  the unchanged AEAD rules: a replay fails the open and counts as before, and the
  acceptance rule (the expected number or one of the next 4, never lower) is
  unchanged.
- A high number or `through` makes the receiver drop more, which is a drop.
- No value enters a nonce, associated data or key derivation, and no frame is
  accepted because of a number.
- `last` and `through` tell the relay how many frames a receiver processed, which
  it can already infer from what it delivered.
- A party that takes a vacant receiver slot can confirm and so delete retained
  entries. It could already empty the buffer by joining.
