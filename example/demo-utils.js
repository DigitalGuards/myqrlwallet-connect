export const QRL_ZERO_ADDRESS = `Q${'0'.repeat(128)}`;
export const DEFAULT_DEMO_CHAIN_ID = '3151909';

/** Convert a decimal QRL amount without rounding through floating point. */
export function parseQuanta(value) {
  if (typeof value !== 'string' || value.length > 100 || !/^\d+(?:\.\d{1,18})?$/.test(value)) {
    throw new Error('Enter a non-negative decimal amount with at most 18 decimal places');
  }
  const [whole, fraction = ''] = value.split('.');
  const amount = BigInt(whole) * 10n ** 18n + BigInt(fraction.padEnd(18, '0'));
  if (amount >= 1n << 256n) throw new Error('Amount exceeds the transaction limit');
  return amount;
}

/** Keep the chain returned by the connected wallet in canonical hex form. */
export function canonicalChainId(value) {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]{1,64}$/.test(value) || BigInt(value) === 0n) {
    throw new Error('Wallet returned an invalid chain ID');
  }
  return `0x${BigInt(value).toString(16)}`;
}

/**
 * Typed data with QIP-55 address fields, so the wallet signs it under
 * QRL-SIGN-TYPED-v2. The zero contract is an undeployed placeholder.
 */
export function makeTypedDemoPayload(account, chainId, now = Date.now()) {
  return {
    types: {
      QRLDomain: [
        { name: 'name', type: 'string' },
        { name: 'version', type: 'string' },
        { name: 'chainId', type: 'uint256' },
        { name: 'verifyingContract', type: 'address' },
      ],
      ExampleIntent: [
        { name: 'account', type: 'address' },
        { name: 'amount', type: 'uint256' },
        { name: 'deadline', type: 'uint64' },
      ],
    },
    primaryType: 'ExampleIntent',
    domain: {
      name: 'QRL Connect typed-data demo',
      version: '1',
      chainId: chainId ? BigInt(canonicalChainId(chainId)).toString() : DEFAULT_DEMO_CHAIN_ID,
      verifyingContract: QRL_ZERO_ADDRESS,
    },
    message: {
      account: account || QRL_ZERO_ADDRESS,
      amount: '1000000000000000000',
      deadline: String(Math.floor(now / 1000) + 3600),
    },
  };
}

/**
 * What the example does with a provider `disconnect` event. Pure so the order
 * of the checks can be tested.
 *
 * An event that arrives while the example's own getConnectionURI,
 * newConnection or disconnect call is running is that call's own doing and is
 * ignored. A reason that arrives when the provider is no longer disconnected
 * belongs to a connection that was already replaced.
 */
export function planDisconnect({ reason, relayActive, status, ownCallInFlight, hasStoredSession }) {
  if (ownCallInFlight) return 'own-call';
  if (reason === 'session_not_restorable' || reason === 'owned_by_another_tab') {
    if (status !== 'disconnected') return 'ignore';
    if (!relayActive) return 'status-only';
    return reason === 'owned_by_another_tab' ? 'show-owned-elsewhere' : 'show-not-restorable';
  }
  if (!relayActive) return 'status-only';
  if (reason === 'wallet_away' || hasStoredSession) return 'show-offline-hint';
  return 'regenerate';
}
