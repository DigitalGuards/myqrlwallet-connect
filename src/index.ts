export { QRLConnectProvider, QRL_CONNECT_PROVIDER_INFO } from './QRLConnectProvider.js';
export { ConnectionManager } from './ConnectionManager.js';
export { isUserRejection } from './utils/userRejection.js';
export { KeyExchange } from './KeyExchange.js';
export { SocketClient, RelayJoinRefusedError, type RelayJoinRefusalCode } from './SocketClient.js';

export {
  type DAppMetadata,
  type DAppSession,
  type PendingApproval,
  type PendingRequest,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type QRLConnectOptions,
  type QrlConnectTheme,
  type EIP6963ProviderInfoOverride,
  QRL_CONNECT_THEMES,
  isQrlConnectTheme,
  type ProviderEvents,
  type DisconnectReason,
  type RelayMessage,
  type QrlSigningSchemeVersion,
  type QrlSigningResult,
  type QrlSignedResult,
  type QrlSignedResultWithDescriptor,
  type QrlSignedMessageResult,
  type QrlSignedTypedDataResult,
  isQrlSignedResult,
  isQrlSignedMessageResult,
  isQrlSignedTypedDataResult,
  hasSigningDescriptor,
  type QrlSignMessageParams,
  type QrlSignTypedDataParams,
  type QrlTypedDataPayload,
  ConnectionStatus,
  SessionNotRestorableError,
  ResponseLostError,
  RESPONSE_LOST_CODE,
  SessionOwnedByAnotherTabError,
  KeyExchangeMessageType,
  MessageType,
} from './types.js';

export {
  computeMessageDigest,
  computeTypedDataDigest,
  TYPED_DATA_LIMITS,
  encodeType,
  typeHash,
  hashStruct,
  encodeField,
  /**
   * @deprecated Use verifyMessageSignature for a key-only check, or
   * verifyMessageForSigner when signer identity matters.
   */
  verifyMessage,
  verifyMessageSignature,
  verifyMessageForSigner,
  /**
   * @deprecated Use verifyTypedDataSignature for a key-only check, or
   * verifyTypedDataForSigner when signer identity matters.
   */
  verifyTypedData,
  verifyTypedDataSignature,
  verifyTypedDataForSigner,
  ML_DSA_DESCRIPTOR_BYTES,
  ML_DSA_87_PUBLIC_KEY_BYTES,
  ML_DSA_87_SIGNATURE_BYTES,
  bytesToHex,
  hexToBytes,
  concatBytes,
  SCHEME_VERSION_MSG,
  SCHEME_VERSION_TYPED,
  SCHEME_VERSION_TYPED_V2,
  SCHEME_TAG_MSG,
  SCHEME_TAG_TYPED,
  SCHEME_TAG_TYPED_V2,
  DIGEST_LEN,
  typedDataSchemeVersion,
  typedDataSchemeTag,
  type TypedDataSchemeVersion,
  type TypedDataPayload,
  type TypeMap,
  type StructDef,
  type TypedField,
  type Domain,
  type Message,
  type VerifyMessageParams,
  type VerifyMessageForSignerParams,
  type VerifyTypedDataParams,
  type VerifyTypedDataForSignerParams,
} from './signing/index.js';

export {
  type PersistedSession,
  type Session,
  type InitiatedKeyExchange,
  type AckMessage,
  type SynAckMessage,
} from './KeyExchange.js';

export {
  generateConnectionURI,
  parseConnectionURI,
  cidToString,
  cidFromString,
  cidRandom,
  computeFingerprint,
  fingerprintEquals,
  BLOB_LEN,
  CAP_LEN,
  CID_LEN,
  FP_LEN,
  MAX_CONNECTION_URI_LENGTH,
  type ParsedURI,
} from './utils/qrUri.js';
export { isMobileBrowser, getAppStoreUrl, attemptWalletRedirect } from './utils/platform.js';
export {
  RESTRICTED_METHODS,
  UNRESTRICTED_METHODS,
  EXPLICITLY_UNSUPPORTED_METHODS,
  classifyRpcMethod,
  formatQrlAddressFingerprint,
  isCurrentQrlAddress,
  isValidJsonRpcId,
  isValidJsonRpcMethod,
  normalizeRelayUrl,
  qip55AddressFromBytes,
  type RpcMethodPolicy,
  DEFAULT_RELAY_URL,
  MAX_JSON_RPC_ID_LENGTH,
  MAX_JSON_RPC_METHOD_LENGTH,
  MAX_RELAY_URL_LENGTH,
  PAIRING_CAPABILITY_LEN,
  PROTOCOL_VERSION,
  QRL_ADDRESS_BYTES,
  QRL_ADDRESS_HEX_LENGTH,
} from './config.js';

// Convenience alias
export { QRLConnectProvider as QRLConnect } from './QRLConnectProvider.js';
