import { describe, expect, it } from 'vitest';
import {
  canonicalChainId,
  makeTypedDemoPayload,
  parseQuanta,
  planDisconnect,
  QRL_ZERO_ADDRESS,
} from './demo-utils.js';

describe('example transaction values', () => {
  it.each([
    ['0', 0n],
    ['0.000000000000000001', 1n],
    ['0.123456789012345678', 123456789012345678n],
    ['9007199254740993', 9007199254740993000000000000000000n],
  ])('preserves the exact amount %s', (text, expected) => {
    expect(parseQuanta(text)).toBe(expected);
  });
  it.each([
    '-1',
    '-0',
    '1e18',
    'Infinity',
    'NaN',
    '0.1234567890123456789',
    '',
    '1.',
    '.1',
    '9'.repeat(100),
  ])('rejects invalid amount %s', (value) => {
    expect(() => parseQuanta(value)).toThrow();
  });
});

describe('example network and typed-data probe', () => {
  it('uses full-width addresses and the connected chain', () => {
    const account = `Q${'a'.repeat(128)}`;
    const payload = makeTypedDemoPayload(account, '0x7e7e', 0);
    expect(payload.domain.chainId).toBe('32382');
    expect(payload.domain.verifyingContract).toBe(QRL_ZERO_ADDRESS);
    expect(QRL_ZERO_ADDRESS).toHaveLength(129);
    expect(payload.message.account).toBe(account);
    expect(makeTypedDemoPayload(account, '0x2a', 0).domain.chainId).toBe('42');
  });
  it('uses the QRL v2.0 RC1 Testnet example profile before connecting', () => {
    expect(makeTypedDemoPayload(null, null, 0).domain.chainId).toBe('32382');
  });
  it.each(['0x0', '1337', '', null, '0x' + 'f'.repeat(65)])(
    'rejects an invalid wallet chain %s',
    (value) => {
      expect(() => canonicalChainId(value)).toThrow();
    }
  );
});

describe('planDisconnect', () => {
  const base = {
    reason: undefined,
    relayActive: true,
    status: 'disconnected',
    ownCallInFlight: false,
    hasStoredSession: false,
  };

  it('ignores every event while the example\'s own pairing call runs', () => {
    for (const reason of [undefined, 'session_not_restorable', 'owned_by_another_tab', 'wallet_away']) {
      expect(planDisconnect({ ...base, reason, ownCallInFlight: true })).toBe('own-call');
    }
  });

  it('resets the page for a dropped pairing and for another tab, with different lines', () => {
    expect(planDisconnect({ ...base, reason: 'session_not_restorable' })).toBe('show-not-restorable');
    expect(planDisconnect({ ...base, reason: 'owned_by_another_tab' })).toBe('show-owned-elsewhere');
  });

  it('ignores a reason that arrives after a new pairing has started', () => {
    for (const status of ['connecting', 'waiting', 'key_exchange', 'connected', 'reconnecting']) {
      expect(planDisconnect({ ...base, reason: 'session_not_restorable', status })).toBe('ignore');
      expect(planDisconnect({ ...base, reason: 'owned_by_another_tab', status })).toBe('ignore');
    }
  });

  it('never shows the resume hint for another tab, even with a stored session', () => {
    expect(
      planDisconnect({ ...base, reason: 'owned_by_another_tab', hasStoredSession: true })
    ).toBe('show-owned-elsewhere');
  });

  it('keeps the resume hint for a wallet that is away', () => {
    expect(planDisconnect({ ...base, reason: 'wallet_away', hasStoredSession: true })).toBe(
      'show-offline-hint'
    );
    expect(planDisconnect({ ...base, hasStoredSession: true })).toBe('show-offline-hint');
  });

  it('regenerates after a wallet-initiated disconnect and reports other pages as status only', () => {
    expect(planDisconnect(base)).toBe('regenerate');
    expect(planDisconnect({ ...base, relayActive: false })).toBe('status-only');
  });
});
