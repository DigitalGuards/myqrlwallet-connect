import type { PersistedSession } from './KeyExchange.js';
import { isCurrentQrlAddress } from './config.js';

/** dApp metadata shown to user in approval UI */
export interface DAppMetadata {
  name: string;
  url: string;
  icon?: string;
  /**
   * Optional credential-free HTTP(S) "return to dApp" target. HTTPS is
   * required except for explicit loopback development URLs. Sent to the
   * wallet in ORIGINATOR_INFO; after the wallet resolves a restricted request
   * it bounces the user back here so a same-device flow does not strand the
   * user in the wallet.
   */
  redirectUrl?: string;
}

/**
 * Stored session for reconnection.
 *
 * Persists the derived AES-256 session key (not the ML-KEM secret key);
 * the ML-KEM keypair is ephemeral and zeroized after the handshake.
 * Re-pair (generate a new QR) to rotate the session key.
 *
 * v5 checkpoints every seal/open, requires exclusive browser-tab ownership,
 * and proves the AEAD key came from a PQP3 capability-bound handshake.
 * Older records cannot prove all three invariants and are dropped.
 */
export interface DAppSession {
  version: 5;
  channelId: string;
  keyExchange: PersistedSession;
  /**
   * Base64 ML-KEM-768 public key the dApp registered with the relay for this
   * channel. It is public data the relay already holds, and the relay requires
   * every dApp join on the channel to present it. Absent in records written
   * before 5.2.2.
   */
  dappPublicKey?: string;
  dappMetadata: DAppMetadata;
  connectedAccounts: string[];
  chainId: string;
  createdAt: number;
  lastActivity: number;
  /**
   * Relay redelivery receiver state (docs/RFC-0002-RELAY-REDELIVERY.md): the
   * relay epoch and the highest delivery number this record's receive counter
   * accounts for. It is written in the same write as the receive counter. Absent
   * or invalid reads as no state.
   */
  delivery?: { epoch: string; last: number };
}

/** Pending JSON-RPC request awaiting wallet response */
export interface PendingRequest {
  id: string | number;
  method: string;
  params?: unknown[] | undefined;
  /** Immutable postcondition captured before caller-owned params can change. */
  expectedChainId?: string | undefined;
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  timestamp: number;
}

/**
 * Key-exchange wire-message types.
 *
 * v3 note: only SYNACK (wallet to dApp) and ACK (dApp to wallet) are
 * transmitted over the relay. The SYN step is represented by the pairing URI,
 * while the relay carries only the dApp's ML-KEM public key. The URI contains
 * the key fingerprint and a capability that is never uploaded to the relay.
 */
export enum KeyExchangeMessageType {
  SYN = 'key_handshake_SYN',
  SYNACK = 'key_handshake_SYNACK',
  ACK = 'key_handshake_ACK',
}

/** Message types for the relay protocol */
export enum MessageType {
  KEY_EXCHANGE = 'key_exchange',
  JSONRPC = 'jsonrpc',
  WALLET_INFO = 'wallet_info',
  ORIGINATOR_INFO = 'originator_info',
  TERMINATE = 'terminate',
  PING = 'ping',
  READY = 'ready',
}

/** Wire message format sent through the relay */
export interface RelayMessage {
  id: string;
  clientType: 'dapp' | 'wallet';
  message: string | object;
  seq?: number;
  /** Redelivery numbering the relay adds for a receiver that joined with it. */
  deliveryEpoch?: string;
  deliveryNumber?: number;
}

/** Connection state */
export enum ConnectionStatus {
  DISCONNECTED = 'disconnected',
  CONNECTING = 'connecting',
  WAITING = 'waiting',
  KEY_EXCHANGE = 'key_exchange',
  CONNECTED = 'connected',
  RECONNECTING = 'reconnecting',
}

/**
 * A response for a request issued by a PREVIOUS page load. Same-device
 * approvals bounce back via a URL open, which reloads the dApp page and
 * destroys the awaiting promise; the SDK persists in-flight restricted
 * request ids and surfaces their eventual responses through this event.
 */
export interface LateResponse {
  id: string | number;
  method: string;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

/** EIP-1193 provider events */
/**
 * Stable machine-readable reason attached to a `disconnect` event when the
 * cause is known. Match on this value. The message text is for display only.
 *
 * - `session_not_restorable`: the stored pairing cannot be rejoined (the relay
 *   refused the stored channel). The SDK dropped it locally; call
 *   `getConnectionURI()` or `newConnection()` to pair again.
 * - `wallet_away`: the stored pairing is intact and was kept. The wallet did not
 *   rejoin within the probe window, or the relay could not be reached. Any
 *   request, or `resume`, can continue it.
 * - `owned_by_another_tab`: another tab of this site owns the stored pairing.
 *   This tab did not touch it and cannot use it.
 *
 * No `reason` means the disconnect has no more specific cause (an explicit
 * `disconnect()`, a wallet TERMINATE, a failed pairing attempt).
 */
export type DisconnectReason = 'session_not_restorable' | 'wallet_away' | 'owned_by_another_tab';

/** Shown to the user when the stored pairing was dropped. */
export const SESSION_NOT_RESTORABLE_MESSAGE =
  'This pairing can no longer be restored. Connect again.';

/**
 * Thrown by `getConnectionURI()`, `newConnection()`, `disconnect()` and
 * `request()` in a tab that does not own the stored pairing. Match on `code`.
 */
export class SessionOwnedByAnotherTabError extends Error {
  readonly code = 'owned_by_another_tab' satisfies DisconnectReason;

  constructor() {
    super('This site is paired in another tab.');
    this.name = 'SessionOwnedByAnotherTabError';
  }
}

/**
 * Rejects the requests that were waiting on a pairing the SDK just dropped
 * (see `DisconnectReason`). Match on `code`.
 */
export class SessionNotRestorableError extends Error {
  readonly code = 'session_not_restorable' satisfies DisconnectReason;

  constructor() {
    super(SESSION_NOT_RESTORABLE_MESSAGE);
    this.name = 'SessionNotRestorableError';
  }
}

/** Stable `code` of `ResponseLostError`. */
export const RESPONSE_LOST_CODE = 'response_lost';

/**
 * Rejects a read request that was pending when the SDK found that wallet
 * messages never reached this page (see the `message_gap` event). The answer
 * may have been among them. A read is safe to ask again. Approval-bound requests
 * are never rejected for a gap. Match on `code`.
 */
export class ResponseLostError extends Error {
  readonly code = RESPONSE_LOST_CODE;
  /** The RPC method of the rejected request. */
  readonly method: string;
  /** How many wallet messages were skipped. */
  readonly skipped: number;

  constructor(method: string, skipped: number) {
    super(
      `The answer to ${method} may have been lost: ${skipped} wallet message(s) never reached this page. It is safe to ask again.`
    );
    this.name = 'ResponseLostError';
    this.method = method;
    this.skipped = skipped;
  }
}

/** An approval-bound request that is still pending when a gap is found. */
export interface PendingApproval {
  id: string | number;
  method: string;
}

export interface ProviderEvents {
  connect: (info: { chainId: string }) => void;
  disconnect: (error: { code: number; message: string; reason?: DisconnectReason }) => void;
  chainChanged: (chainId: string) => void;
  accountsChanged: (accounts: string[]) => void;
  message: (message: { type: string; data: unknown }) => void;
  statusChanged: (status: ConnectionStatus) => void;
  late_response: (payload: LateResponse) => void;
  /**
   * `skipped` wallet messages never reached this page (the relay handed them to
   * a socket that was closing). The session keeps working. Pending read requests
   * reject with `ResponseLostError`. `pendingApprovals` lists the approval-bound
   * requests that are still pending (including those of an earlier page load):
   * do not send such a request again. Wait for its answer or its `late_response`,
   * and for a transaction check the chain before any new attempt. A wallet_info
   * or chain change among the lost messages is not replayed, so accounts and
   * chain may be stale.
   */
  message_gap: (gap: { skipped: number; pendingApprovals: PendingApproval[] }) => void;
}

/** JSON-RPC request */
export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number;
  method: string;
  params?: unknown[] | undefined;
}

/** JSON-RPC response */
export interface JsonRpcResponse {
  jsonrpc: string;
  id: string | number;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

/**
 * EIP-6963 wallet identity advertised to dApps.
 *
 * `rdns` MUST be unique to this wallet and SHOULD be a reverse-DNS string
 * (per EIP-6963). Defaults work for most consumers - override only when
 * embedding the SDK inside a different branded wallet.
 */
export interface EIP6963ProviderInfoOverride {
  name?: string;
  icon?: string;
  rdns?: string;
}

/**
 * Rich response object returned by `qrl_signMessage` and
 * `qrl_signTypedData`. The signature alone is not enough to
 * verify since ML-DSA-87 public keys cannot be recovered from a signature,
 * so the wallet returns the public key explicitly. Stateless verifiers need
 * the original payload plus the signature fields below.
 */
export interface QrlSignedResult {
  /** 0x-hex of the 4627-byte ML-DSA-87 signature. */
  signature: string;
  /** 0x-hex of the 2592-byte ML-DSA-87 public key. */
  publicKey: string;
  /**
   * 0x-hex of the 3-byte wallet descriptor used to derive `signer`.
   * Optional while older wallet builds are upgraded; bound verification
   * requires it.
   */
  descriptor?: string;
  /** QIP-55 129-character checksummed Q-address derived from descriptor + key. */
  signer: string;
  /** 0x-hex of the 64-byte SHAKE256 digest that was signed. */
  digest: string;
  /** Scheme tag: 'QRL-SIGN-MSG-v1', 'QRL-SIGN-TYPED-v1' or 'QRL-SIGN-TYPED-v2'. */
  schemeVersion: QrlSigningSchemeVersion;
}

/** A current wallet response whose descriptor can be signer-bound. */
export interface QrlSignedResultWithDescriptor extends QrlSignedResult {
  descriptor: string;
}

export type QrlSigningSchemeVersion = 'QRL-SIGN-MSG-v1' | 'QRL-SIGN-TYPED-v1' | 'QRL-SIGN-TYPED-v2';

/** Strict wire shape returned by `qrl_signMessage`. */
export interface QrlSignedMessageResult extends QrlSignedResult {
  schemeVersion: 'QRL-SIGN-MSG-v1';
}

/**
 * Response from `qrl_signTypedData`. It echoes `domain` so a stateless
 * verifier does not need to be told the domain out-of-band. The scheme is
 * v2 when the payload's types reach an `address` field and v1 otherwise;
 * pass `schemeVersion` to `verifyTypedDataForSigner` to have it checked.
 */
export interface QrlSignedTypedDataResult extends QrlSignedResult {
  schemeVersion: 'QRL-SIGN-TYPED-v1' | 'QRL-SIGN-TYPED-v2';
  domain: Record<string, unknown>;
}

/** Every strict signing-result wire shape understood by this SDK. */
export type QrlSigningResult = QrlSignedMessageResult | QrlSignedTypedDataResult;

const SIGNATURE_HEX_BYTES = 4627;
const PUBLIC_KEY_HEX_BYTES = 2592;
const DIGEST_HEX_BYTES = 64;
const MESSAGE_RESULT_KEYS: readonly string[] = [
  'signature',
  'publicKey',
  'signer',
  'digest',
  'schemeVersion',
];
const MESSAGE_RESULT_KEYS_WITH_DESCRIPTOR: readonly string[] = [
  ...MESSAGE_RESULT_KEYS,
  'descriptor',
];
const TYPED_RESULT_KEYS: readonly string[] = [...MESSAGE_RESULT_KEYS, 'domain'];
const TYPED_RESULT_KEYS_WITH_DESCRIPTOR: readonly string[] = [...TYPED_RESULT_KEYS, 'descriptor'];

function isSigningResultRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOwn(record: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function hasExactOwnKeys(record: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Reflect.ownKeys(record);
  return (
    keys.length === expected.length &&
    keys.every((key) => typeof key === 'string' && expected.includes(key))
  );
}

function isFixedHex(value: unknown, bytes: number): value is string {
  return (
    typeof value === 'string' && value.length === bytes * 2 + 2 && /^0x[0-9a-fA-F]+$/.test(value)
  );
}

function isSigningDescriptor(value: unknown): value is string {
  return typeof value === 'string' && /^0x01[0-9a-fA-F]{4}$/.test(value);
}

function hasValidSigningFields(record: Record<string, unknown>): boolean {
  return (
    isFixedHex(record.signature, SIGNATURE_HEX_BYTES) &&
    isFixedHex(record.publicKey, PUBLIC_KEY_HEX_BYTES) &&
    (!hasOwn(record, 'descriptor') || isSigningDescriptor(record.descriptor)) &&
    typeof record.signer === 'string' &&
    isCurrentQrlAddress(record.signer) &&
    isFixedHex(record.digest, DIGEST_HEX_BYTES)
  );
}

/**
 * Validate an unknown value as the exact `qrl_signMessage` result wire shape.
 * This checks structure and fixed widths only. Use `verifyMessageForSigner`
 * with the original message to authenticate the signature and signer binding.
 */
export function isQrlSignedMessageResult(value: unknown): value is QrlSignedMessageResult {
  try {
    if (!isSigningResultRecord(value)) return false;
    const keys = hasOwn(value, 'descriptor')
      ? MESSAGE_RESULT_KEYS_WITH_DESCRIPTOR
      : MESSAGE_RESULT_KEYS;
    return (
      hasExactOwnKeys(value, keys) &&
      value.schemeVersion === 'QRL-SIGN-MSG-v1' &&
      hasValidSigningFields(value)
    );
  } catch {
    return false;
  }
}

/**
 * Validate an unknown value as the exact `qrl_signTypedData` result wire shape.
 * This checks structure and fixed widths only. Use `verifyTypedDataForSigner`
 * with the original payload to authenticate the signature and signer binding.
 */
export function isQrlSignedTypedDataResult(value: unknown): value is QrlSignedTypedDataResult {
  try {
    if (!isSigningResultRecord(value)) return false;
    const keys = hasOwn(value, 'descriptor')
      ? TYPED_RESULT_KEYS_WITH_DESCRIPTOR
      : TYPED_RESULT_KEYS;
    return (
      hasExactOwnKeys(value, keys) &&
      (value.schemeVersion === 'QRL-SIGN-TYPED-v1' ||
        value.schemeVersion === 'QRL-SIGN-TYPED-v2') &&
      isSigningResultRecord(value.domain) &&
      hasValidSigningFields(value)
    );
  } catch {
    return false;
  }
}

/** Validate either exact signing-result wire shape from an unknown value. */
export function isQrlSignedResult(value: unknown): value is QrlSigningResult {
  return isQrlSignedMessageResult(value) || isQrlSignedTypedDataResult(value);
}

/**
 * Strictly validate an unknown signing result and narrow it to one carrying
 * the exact 3-byte ML-DSA descriptor required for signer-bound verification.
 */
export function hasSigningDescriptor(
  result: unknown
): result is QrlSigningResult & QrlSignedResultWithDescriptor {
  try {
    return (
      isQrlSignedResult(result) &&
      hasOwn(result, 'descriptor') &&
      isSigningDescriptor(result.descriptor)
    );
  } catch {
    return false;
  }
}

/**
 * `qrl_signMessage` params: `[signer, messageHex]`. `signer` must equal the
 * dApp's currently-connected account; the wallet rejects mismatches before
 * unlocking. `messageHex` is strict `0x`-prefixed bytes (no UTF-8 strings).
 */
export type QrlSignMessageParams = [string, string];

/**
 * `qrl_signTypedData` params: `[signer, payload]`. A payload whose types
 * reach an `address` field is signed under QRL-SIGN-TYPED-v2, any other
 * under v1.
 */
export interface QrlTypedDataPayload {
  types: Record<string, readonly { name: string; type: string }[]>;
  primaryType: string;
  domain: Record<string, unknown>;
  message: Record<string, unknown>;
}
export type QrlSignTypedDataParams = [string, QrlTypedDataPayload];

/** UI theme preference shared with companion packages such as `@qrlwallet/connect-ui`. */
export type QrlConnectTheme = 'dark' | 'light' | 'system';

/** Supported UI theme preferences. */
export const QRL_CONNECT_THEMES: readonly QrlConnectTheme[] = ['dark', 'light', 'system'];

/** Check whether an unknown value is a supported UI theme preference. */
export function isQrlConnectTheme(value: unknown): value is QrlConnectTheme {
  return QRL_CONNECT_THEMES.some((theme) => theme === value);
}

/** QRL Connect configuration */
export interface QRLConnectOptions {
  dappMetadata: DAppMetadata;
  relayUrl?: string;
  chainId?: string;
  /** Auto-reconnect to stored session on init */
  autoReconnect?: boolean;
  /** Session storage key prefix */
  storageKey?: string;
  /** Enable debug logging */
  debug?: boolean;
  /**
   * Announce the provider via EIP-6963 so dApp wallet pickers can see it
   * alongside the QRL browser extension. Defaults to true in browser
   * environments. Set false to suppress (e.g. when the dApp wires the
   * provider in manually).
   */
  announceProvider?: boolean;
  /** Override the EIP-6963 announce metadata (name / icon / rdns). */
  providerInfo?: EIP6963ProviderInfoOverride;
  /**
   * Preferred UI theme ('dark', 'light', or 'system') exposed via `getTheme()`
   * and `setTheme()` for companion UI packages such as `@qrlwallet/connect-ui`.
   * Adds no DOM dependencies to the core SDK.
   */
  theme?: QrlConnectTheme;
  /**
   * On mobile browsers, deep-link (`qrlconnect://resume`) to foreground the
   * wallet app when a restricted request is made while the wallet is absent
   * from the relay channel. A backgrounded wallet app loses its socket
   * within seconds; the relay buffers the request, and without the redirect
   * it would sit there until the user remembers to switch apps on their
   * own. Defaults to true. Set false when the dApp runs its own
   * "open wallet" UX.
   */
  walletRedirectOnRequest?: boolean;
}
