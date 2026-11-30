import { describe, it, expect, vi, beforeEach, assert } from 'vitest';
import { at } from './helpers.js';
import { malformed } from './helpers/malformed.js';
import { KeyExchange, RECV_LOOKAHEAD } from '../src/KeyExchange.js';
import { KeyExchangeMessageType } from '../src/types.js';
import { PAIRING_CAPABILITY_LEN, PROTOCOL_VERSION } from '../src/config.js';
import {
  DIR_WALLET_TX,
  deriveAeadKey,
  kemEncaps,
  seal,
  toBase64,
  transcriptHash,
  zeroize,
} from '../src/PQCrypto.js';

const CID = new Uint8Array(16).map((_, i) => i + 1);

describe('KeyExchange v3', () => {
  let dapp: KeyExchange;
  let wallet: KeyExchange;

  beforeEach(() => {
    dapp = new KeyExchange(true);
    wallet = new KeyExchange(false);
  });

  async function initiateSynAck() {
    const pairing = dapp.initiate();
    return wallet.receiveQR(CID, pairing.publicKey, pairing.capability);
  }

  describe('handshake', () => {
    it('completes the SYNACK/ACK flow end-to-end', async () => {
      const dappKx = vi.fn();
      const walletKx = vi.fn();
      dapp.on('keys_exchanged', dappKx);
      wallet.on('keys_exchanged', walletKx);

      const pairing = dapp.initiate();
      expect(pairing.publicKey.length).toBe(1184);
      expect(pairing.capability.length).toBe(PAIRING_CAPABILITY_LEN);

      const synack = await wallet.receiveQR(CID, pairing.publicKey, pairing.capability);
      expect(synack.type).toBe(KeyExchangeMessageType.SYNACK);
      expect(synack.v).toBe(PROTOCOL_VERSION);
      expect(typeof synack.ct).toBe('string');
      expect(typeof synack.c0).toBe('string');

      const ack = await dapp.onSynAck(CID, synack);
      assert.isNotNull(ack);
      expect(ack.type).toBe(KeyExchangeMessageType.ACK);
      expect(ack.v).toBe(PROTOCOL_VERSION);
      expect(dapp.areKeysExchanged()).toBe(false);
      expect(dappKx).not.toHaveBeenCalled();
      expect(await dapp.exportPersisted()).toBeNull();

      dapp.confirmOriginatorAckDelivered();
      expect(dappKx).toHaveBeenCalledOnce();

      await wallet.onAck(ack);
      expect(walletKx).toHaveBeenCalledOnce();

      expect(dapp.areKeysExchanged()).toBe(true);
      expect(wallet.areKeysExchanged()).toBe(true);
    });

    it('snapshots the public key returned for QR generation', async () => {
      const exposed = dapp.initiate();
      const qrPk = exposed.publicKey.slice();
      const qrCapability = exposed.capability.slice();
      exposed.publicKey.fill(0);
      exposed.capability.fill(0);

      const synack = await wallet.receiveQR(CID, qrPk, qrCapability);
      const ack = await dapp.onSynAck(CID, synack);
      assert.isNotNull(ack);
      dapp.confirmOriginatorAckDelivered();
      await wallet.onAck(ack);

      expect(dapp.areKeysExchanged()).toBe(true);
      expect(wallet.areKeysExchanged()).toBe(true);
    });

    it('is bidirectionally encrypted after handshake', async () => {
      const synack = await initiateSynAck();
      const ack = await dapp.onSynAck(CID, synack);
      assert.isNotNull(ack);
      dapp.confirmOriginatorAckDelivered();
      await wallet.onAck(ack);

      const req = JSON.stringify({ method: 'qrl_chainId' });
      const encReq = await dapp.encryptMessage(req);
      expect(await wallet.decryptMessage(encReq)).toBe(req);

      const resp = JSON.stringify({ result: '0x0' });
      const encResp = await wallet.encryptMessage(resp);
      expect(await dapp.decryptMessage(encResp)).toBe(resp);
    });

    it('assigns distinct nonces to concurrent encrypts (no AES-GCM nonce reuse)', async () => {
      const synack = await initiateSynAck();
      const ack = await dapp.onSynAck(CID, synack);
      assert.isNotNull(ack);
      dapp.confirmOriginatorAckDelivered();
      await wallet.onAck(ack);

      // Fire several encrypts WITHOUT awaiting between them. Before the
      // synchronous seq reservation, all of these read the same sendSeq and
      // sealed under the same nonce.
      const plains = ['m1', 'm2', 'm3', 'm4'];
      const cts = await Promise.all(plains.map((m) => dapp.encryptMessage(m)));

      // All ciphertexts decrypt, in order, on the wallet side: each consumed
      // a unique contiguous seq.
      for (let i = 0; i < plains.length; i++) {
        expect(await wallet.decryptMessage(at(cts, i))).toBe(plains[i]);
      }
      expect(dapp.getSession()?.sendSeq).toBe(1 + plains.length);
    });

    it('answers a retransmitted SYNACK with the cached ACK (lost-ACK recovery)', async () => {
      const synack = await initiateSynAck();

      // dApp completes its side; pretend the wallet never received this ACK
      // (its socket flapped right after sending SYNACK).
      const lostAck = await dapp.onSynAck(CID, synack);
      assert.isNotNull(lostAck);
      expect(wallet.areKeysExchanged()).toBe(false);
      dapp.confirmOriginatorAckDelivered();
      lostAck.c1 = 'mutated-by-consumer';

      // Wallet retransmits the identical SYNACK on rejoin. The dApp ignores
      // it as a duplicate but exposes the cached ACK for the manager to
      // re-send.
      const dup = await dapp.onSynAck(CID, synack);
      expect(dup).toBeNull();
      const cached = dapp.getLastAck();
      assert.isNotNull(cached);
      expect(cached.c1).not.toBe('mutated-by-consumer');
      const cachedBytes = cached.c1;
      cached.c1 = 'second-consumer-mutation';
      expect(dapp.getLastAck()?.c1).toBe(cachedBytes);

      // The re-sent cached ACK finalizes the wallet side.
      const lastAck = dapp.getLastAck();
      assert.isNotNull(lastAck);
      await wallet.onAck(lastAck);
      expect(wallet.areKeysExchanged()).toBe(true);
    });

    it('ignores duplicate SYNACK after handshake', async () => {
      const dappKx = vi.fn();
      dapp.on('keys_exchanged', dappKx);

      const synack = await initiateSynAck();
      const ackA = await dapp.onSynAck(CID, synack);
      dapp.confirmOriginatorAckDelivered();
      const ackB = await dapp.onSynAck(CID, synack);
      expect(ackA).not.toBeNull();
      expect(ackB).toBeNull();
      expect(dappKx).toHaveBeenCalledOnce();
    });

    it('ignores duplicate ACK after handshake', async () => {
      const walletKx = vi.fn();
      wallet.on('keys_exchanged', walletKx);

      const synack = await initiateSynAck();
      const ack = await dapp.onSynAck(CID, synack);
      assert.isNotNull(ack);
      await wallet.onAck(ack);
      await wallet.onAck(ack);
      expect(walletKx).toHaveBeenCalledOnce();
    });

    it('rejects SYNACK with a wrong cid (AEAD tag fail via transcript binding)', async () => {
      const synack = await initiateSynAck();
      const wrongCid = new Uint8Array(16);
      await expect(dapp.onSynAck(wrongCid, synack)).rejects.toThrow();
    });

    it('rejects SYNACK with tampered ct (implicit rejection + AEAD tag fail)', async () => {
      const synack = await initiateSynAck();
      // Decode base64, flip a byte in ct, re-encode, and expect tag fail
      const ctBytes = Uint8Array.from(atob(synack.ct), (c) => c.charCodeAt(0));
      ctBytes[0] = at(ctBytes, 0) ^ 1;
      const mutated = btoa(String.fromCharCode(...ctBytes));
      await expect(dapp.onSynAck(CID, { ...synack, ct: mutated })).rejects.toThrow();
      expect(dapp.areKeysExchanged()).toBe(false);
      expect(dapp.getSession()).toBeNull();
      // The consumed handshake generation is retired. A later valid frame
      // cannot revive the provisional key material.
      await expect(dapp.onSynAck(CID, synack)).resolves.toBeNull();
    });

    it('rejects a relay impersonation built without the QR capability', async () => {
      const pairing = dapp.initiate();
      const attackerCapability = pairing.capability.slice();
      attackerCapability[0] = at(attackerCapability, 0) ^ 1;
      const { ct, ss } = kemEncaps(pairing.publicKey);
      try {
        const attackerHtx = await transcriptHash(
          CID,
          pairing.publicKey,
          ct,
          attackerCapability
        );
        const attackerKey = await deriveAeadKey(ss, attackerHtx, attackerCapability);
        const c0 = await seal(
          attackerKey,
          DIR_WALLET_TX,
          0,
          attackerHtx,
          new TextEncoder().encode('hello/wallet/v1')
        );

        await expect(
          dapp.onSynAck(CID, {
            type: KeyExchangeMessageType.SYNACK,
            ct: toBase64(ct),
            c0: toBase64(c0),
            v: PROTOCOL_VERSION,
          })
        ).rejects.toThrow(/AEAD tag failed/);
      } finally {
        zeroize(ss);
        zeroize(attackerCapability);
        zeroize(pairing.capability);
      }
      expect(dapp.areKeysExchanged()).toBe(false);
      expect(dapp.getSession()).toBeNull();
    });

    it('rejects explicit pre-v3 SYNACK and ACK frames', async () => {
      const synack = await initiateSynAck();
      await expect(dapp.onSynAck(CID, { ...synack, v: 2 })).rejects.toThrow(/protocol v3/);
      expect(dapp.getSession()).toBeNull();

      const validSynAck = await initiateSynAck();
      const ack = await dapp.onSynAck(CID, validSynAck);
      assert.isNotNull(ack);
      dapp.confirmOriginatorAckDelivered();
      await expect(wallet.onAck({ ...ack, v: 2 })).rejects.toThrow(/protocol v3/);
      expect(wallet.getSession()).toBeNull();
    });

    it('rejects oversized ciphertext and wrong-width wallet hello before unbounded decoding', async () => {
      const pairing = dapp.initiate();
      const synack = await wallet.receiveQR(CID, pairing.publicKey, pairing.capability);
      await expect(dapp.onSynAck(CID, { ...synack, ct: `${synack.ct}AAAA` })).rejects.toThrow(
        /1088 bytes/
      );
      expect(dapp.getSession()).toBeNull();

      const nextPairing = dapp.initiate();
      const nextSynack = await wallet.receiveQR(
        CID,
        nextPairing.publicKey,
        nextPairing.capability
      );
      const wrongDecodedWidth = `${nextSynack.c0.slice(0, -2)}AB`;
      await expect(
        dapp.onSynAck(CID, { ...nextSynack, c0: wrongDecodedWidth })
      ).rejects.toThrow(/31 bytes/);
      expect(dapp.getSession()).toBeNull();
    });

    it('retires the responder session after a tampered ACK', async () => {
      const synack = await initiateSynAck();
      const ack = await dapp.onSynAck(CID, synack);
      assert.isNotNull(ack);
      dapp.confirmOriginatorAckDelivered();
      const c1Bytes = Uint8Array.from(atob(ack.c1), (c) => c.charCodeAt(0));
      c1Bytes[0] = at(c1Bytes, 0) ^ 1;
      const tampered = { ...ack, c1: btoa(String.fromCharCode(...c1Bytes)) };

      await expect(wallet.onAck(tampered)).rejects.toThrow();
      expect(wallet.areKeysExchanged()).toBe(false);
      expect(wallet.getSession()).toBeNull();
      await expect(wallet.onAck(ack)).resolves.toBeUndefined();
      expect(wallet.areKeysExchanged()).toBe(false);
    });
  });

  describe('role enforcement', () => {
    it('responder cannot initiate', () => {
      expect(() => wallet.initiate()).toThrow();
    });

    it('originator cannot consume a QR', async () => {
      await expect(
        dapp.receiveQR(CID, new Uint8Array(1184), new Uint8Array(PAIRING_CAPABILITY_LEN))
      ).rejects.toThrow();
    });

    it('responder cannot confirm originator ACK delivery', () => {
      expect(() => { wallet.confirmOriginatorAckDelivered(); }).toThrow(/responder/);
    });
  });

  describe('state', () => {
    it('starts with keys not exchanged and step SYN', () => {
      expect(dapp.areKeysExchanged()).toBe(false);
      expect(dapp.getCurrentStep()).toBe(KeyExchangeMessageType.SYN);
    });

    it('emits step_change through the handshake', async () => {
      const dappSteps: KeyExchangeMessageType[] = [];
      const walletSteps: KeyExchangeMessageType[] = [];
      dapp.on('step_change', (s) => dappSteps.push(s));
      wallet.on('step_change', (s) => walletSteps.push(s));

      const synack = await initiateSynAck();
      await dapp.onSynAck(CID, synack);
      dapp.confirmOriginatorAckDelivered();

      expect(dappSteps).toEqual([KeyExchangeMessageType.SYN, KeyExchangeMessageType.ACK]);
      expect(walletSteps).toEqual([KeyExchangeMessageType.SYNACK]);
    });
  });

  describe('session persistence', () => {
    it('exports and reimports a working session', async () => {
      const synack = await initiateSynAck();
      const ack = await dapp.onSynAck(CID, synack);
      assert.isNotNull(ack);
      dapp.confirmOriginatorAckDelivered();
      await wallet.onAck(ack);

      // Send once so seq counters diverge from the initial value.
      const m1 = await dapp.encryptMessage('{"m":1}');
      expect(await wallet.decryptMessage(m1)).toBe('{"m":1}');

      const persistedDapp = await dapp.exportPersisted();
      const persistedWallet = await wallet.exportPersisted();
      assert.isNotNull(persistedDapp);
      assert.isNotNull(persistedWallet);

      const restoredDapp = new KeyExchange(
        true,
        await KeyExchange.sessionFromPersisted(persistedDapp)
      );
      const restoredWallet = new KeyExchange(
        false,
        await KeyExchange.sessionFromPersisted(persistedWallet)
      );

      const m2 = await restoredDapp.encryptMessage('{"m":2}');
      expect(await restoredWallet.decryptMessage(m2)).toBe('{"m":2}');
      const m3 = await restoredWallet.encryptMessage('{"r":3}');
      expect(await restoredDapp.decryptMessage(m3)).toBe('{"r":3}');
    });

    it('rejects pre-v3 persisted sessions at the low-level hydration boundary', async () => {
      const synack = await initiateSynAck();
      const ack = await dapp.onSynAck(CID, synack);
      assert.isNotNull(ack);
      dapp.confirmOriginatorAckDelivered();
      await wallet.onAck(ack);
      const persisted = await dapp.exportPersisted();
      assert.isNotNull(persisted);
      persisted.protocolVersion = malformed<3>(2);
      await expect(KeyExchange.sessionFromPersisted(persisted)).rejects.toThrow(/pre-v3/);
    });

    it('rejects persisted key material whose decoded fields have the wrong width', async () => {
      const synack = await initiateSynAck();
      const ack = await dapp.onSynAck(CID, synack);
      assert.isNotNull(ack);
      dapp.confirmOriginatorAckDelivered();
      await wallet.onAck(ack);
      const persisted = await dapp.exportPersisted();
      assert.isNotNull(persisted);

      await expect(
        KeyExchange.sessionFromPersisted({ ...persisted, cid: 'AA==' })
      ).rejects.toThrow(/channel id/);
      await expect(
        KeyExchange.sessionFromPersisted({ ...persisted, kAeadRaw: 'AA==' })
      ).rejects.toThrow(/AEAD key/);
      await expect(
        KeyExchange.sessionFromPersisted({ ...persisted, htx: 'AA==' })
      ).rejects.toThrow(/transcript hash/);
      await expect(
        KeyExchange.sessionFromPersisted({ ...persisted, sendDir: 'AA==' })
      ).rejects.toThrow(/send direction/);
      await expect(
        KeyExchange.sessionFromPersisted({ ...persisted, recvDir: 'AA==' })
      ).rejects.toThrow(/receive direction/);
    });

    it('rejects exhausted send and receive counters before cryptographic use', async () => {
      const synack = await initiateSynAck();
      const ack = await dapp.onSynAck(CID, synack);
      assert.isNotNull(ack);
      dapp.confirmOriginatorAckDelivered();
      await wallet.onAck(ack);

      const dappPersisted = await dapp.exportPersisted();
      assert.isNotNull(dappPersisted);
      dappPersisted.sendSeq = Number.MAX_SAFE_INTEGER;
      const exhaustedSender = new KeyExchange(
        true,
        await KeyExchange.sessionFromPersisted(dappPersisted)
      );
      await expect(exhaustedSender.encryptMessage('must not seal')).rejects.toThrow(
        'send counter exhausted'
      );

      const walletPersisted = await wallet.exportPersisted();
      assert.isNotNull(walletPersisted);
      walletPersisted.recvSeq = Number.MAX_SAFE_INTEGER;
      const exhaustedReceiver = new KeyExchange(
        false,
        await KeyExchange.sessionFromPersisted(walletPersisted)
      );
      await expect(exhaustedReceiver.decryptMessage('AA==')).rejects.toThrow(
        'receive counter exhausted'
      );
    });

    it('does not expose mutable references to live session counters or AAD', async () => {
      const synack = await initiateSynAck();
      const ack = await dapp.onSynAck(CID, synack);
      assert.isNotNull(ack);
      dapp.confirmOriginatorAckDelivered();
      await wallet.onAck(ack);

      const exposed = dapp.getSession();
      assert.isNotNull(exposed);
      exposed.sendSeq = 0;
      exposed.htx.fill(0);

      const ciphertext = await dapp.encryptMessage('still-bound');
      await expect(wallet.decryptMessage(ciphertext)).resolves.toBe('still-bound');
      expect(dapp.getSession()?.sendSeq).toBe(2);
    });
  });

  describe('receive look-ahead (dApp side)', () => {
    const recvSeqOf = (kx: KeyExchange): number | undefined => kx.getSession()?.recvSeq;

    async function establish(): Promise<void> {
      const synack = await initiateSynAck();
      const ack = await dapp.onSynAck(CID, synack);
      assert.isNotNull(ack);
      dapp.confirmOriginatorAckDelivered();
      await wallet.onAck(ack);
    }

    /** Wallet messages numbered 1..count, as the wallet would send them. */
    async function walletSends(count: number): Promise<string[]> {
      const out: string[] = [];
      for (let i = 1; i <= count; i++) out.push(await wallet.encryptMessage(`m${i}`));
      return out;
    }

    it('reads the next message after one was lost and reports the skip', async () => {
      await establish();
      const [, m2, m3] = await walletSends(3);
      const skipped = vi.fn();

      await expect(dapp.decryptMessage(m2 ?? '', skipped)).resolves.toBe('m2');

      expect(skipped).toHaveBeenCalledExactlyOnceWith(1);
      expect(recvSeqOf(dapp)).toBe(3);
      const quiet = vi.fn();
      await expect(dapp.decryptMessage(m3 ?? '', quiet)).resolves.toBe('m3');
      expect(quiet).not.toHaveBeenCalled();
      expect(recvSeqOf(dapp)).toBe(4);
    });

    it('accepts a gap of exactly RECV_LOOKAHEAD and refuses one more, without changing state', async () => {
      await establish();
      const sent = await walletSends(RECV_LOOKAHEAD + 3);
      const tooFar = sent[RECV_LOOKAHEAD + 1] ?? '';
      const edge = sent[RECV_LOOKAHEAD] ?? '';
      const skipped = vi.fn();

      await expect(dapp.decryptMessage(tooFar, skipped)).rejects.toThrow();
      expect(skipped).not.toHaveBeenCalled();
      expect(recvSeqOf(dapp)).toBe(1);

      await expect(dapp.decryptMessage(edge, skipped)).resolves.toBe(`m${RECV_LOOKAHEAD + 1}`);
      expect(skipped).toHaveBeenCalledExactlyOnceWith(RECV_LOOKAHEAD);
      expect(recvSeqOf(dapp)).toBe(RECV_LOOKAHEAD + 2);
    });

    it('never accepts a number below the expected one, also after a gap', async () => {
      await establish();
      const sent = await walletSends(4);
      await expect(dapp.decryptMessage(sent[2] ?? '')).resolves.toBe('m3');
      expect(recvSeqOf(dapp)).toBe(4);

      for (const old of [sent[0], sent[1], sent[2]]) {
        await expect(dapp.decryptMessage(old ?? '')).rejects.toThrow();
        expect(recvSeqOf(dapp)).toBe(4);
      }
      await expect(dapp.decryptMessage(sent[3] ?? '')).resolves.toBe('m4');
    });

    it('survives two gaps in a row', async () => {
      await establish();
      const sent = await walletSends(6);
      const skipped = vi.fn();

      await expect(dapp.decryptMessage(sent[1] ?? '', skipped)).resolves.toBe('m2');
      await expect(dapp.decryptMessage(sent[3] ?? '', skipped)).resolves.toBe('m4');
      await expect(dapp.decryptMessage(sent[4] ?? '', skipped)).resolves.toBe('m5');

      expect(skipped.mock.calls).toEqual([[1], [1]]);
      expect(recvSeqOf(dapp)).toBe(6);
    });

    it('counts a junk ciphertext as one failed open that changes nothing', async () => {
      await establish();
      const junk = toBase64(new Uint8Array(40).fill(7));
      const decrypt = vi.spyOn(globalThis.crypto.subtle, 'decrypt');
      const skipped = vi.fn();

      await expect(dapp.decryptMessage(junk, skipped)).rejects.toThrow();

      // One rejection for the caller, RECV_LOOKAHEAD + 1 verifications inside.
      expect(decrypt).toHaveBeenCalledTimes(RECV_LOOKAHEAD + 1);
      expect(skipped).not.toHaveBeenCalled();
      expect(recvSeqOf(dapp)).toBe(1);
      decrypt.mockRestore();
      const [m1] = await walletSends(1);
      await expect(dapp.decryptMessage(m1 ?? '')).resolves.toBe('m1');
    });

    it('binds each candidate number into the nonce and the AAD', async () => {
      await establish();
      const [m1, m2] = await walletSends(2);
      // m2 was sealed for number 2. Presented as the expected number 1 it must
      // not open; it opens only as candidate 2.
      const walletSession = wallet.getSession();
      assert.isNotNull(walletSession);
      const wrongAad = await seal(
        walletSession.key,
        walletSession.sendDir,
        2,
        new Uint8Array(32),
        new TextEncoder().encode('wrong transcript')
      );
      await expect(dapp.decryptMessage(toBase64(wrongAad))).rejects.toThrow();
      await expect(dapp.decryptMessage(m2 ?? '')).resolves.toBe('m2');
      await expect(dapp.decryptMessage(m1 ?? '')).rejects.toThrow();
    });

    it('opens a frame sealed for number N only when the expected number is within 4 below N', async () => {
      await establish();
      const sent = await walletSends(10);
      const frame9 = sent[8] ?? '';

      // Expected 4: N=9 is 5 ahead, beyond the window.
      for (let i = 1; i <= 3; i++) await dapp.decryptMessage(sent[i - 1] ?? '');
      expect(recvSeqOf(dapp)).toBe(4);
      await expect(dapp.decryptMessage(frame9)).rejects.toThrow();
      expect(recvSeqOf(dapp)).toBe(4);

      // Expected 5: N=9 is exactly 4 ahead.
      await dapp.decryptMessage(sent[3] ?? '');
      const skipped = vi.fn();
      await expect(dapp.decryptMessage(frame9, skipped)).resolves.toBe('m9');
      expect(skipped).toHaveBeenCalledExactlyOnceWith(4);

      // Expected 10: N=9 is old.
      await expect(dapp.decryptMessage(frame9)).rejects.toThrow();
      expect(recvSeqOf(dapp)).toBe(10);
    });

    it('ends without a commit when the session is reset between two trial opens', async () => {
      await establish();
      const [, m2] = await walletSends(2);
      const realDecrypt = globalThis.crypto.subtle.decrypt.bind(globalThis.crypto.subtle);
      const decrypt = vi
        .spyOn(globalThis.crypto.subtle, 'decrypt')
        .mockImplementationOnce(async (...args: Parameters<SubtleCrypto['decrypt']>) => {
          // The first trial (number 1) is about to fail; the session goes away.
          dapp.reset();
          return realDecrypt(...args);
        });
      const skipped = vi.fn();

      await expect(dapp.decryptMessage(m2 ?? '', skipped)).rejects.toThrow(
        'session changed while decrypting'
      );

      decrypt.mockRestore();
      expect(skipped).not.toHaveBeenCalled();
      expect(dapp.getSession()).toBeNull();
    });

    it('checkpoints the advanced counter in the persisted session', async () => {
      await establish();
      const [, , m3] = await walletSends(3);
      await dapp.decryptMessage(m3 ?? '');
      const persisted = await dapp.exportPersisted();
      expect(persisted?.recvSeq).toBe(4);
    });

    it('keeps the wallet side strict while the dApp side looks ahead', async () => {
      await establish();
      const [, w2] = await walletSends(2);
      await expect(dapp.decryptMessage(w2 ?? '')).resolves.toBe('m2');
      const m1 = await dapp.encryptMessage('q1');
      const m2 = await dapp.encryptMessage('q2');
      const skipped = vi.fn();

      await expect(wallet.decryptMessage(m2, skipped)).rejects.toThrow();
      expect(skipped).not.toHaveBeenCalled();
      expect(recvSeqOf(wallet)).toBe(1);
      await expect(wallet.decryptMessage(m1)).resolves.toBe('q1');
      await expect(wallet.decryptMessage(m2)).resolves.toBe('q2');
    });

    it('does not try a candidate beyond the last safe integer', async () => {
      await establish();
      const walletSession = wallet.getSession();
      assert.isNotNull(walletSession);
      const dappPersisted = await dapp.exportPersisted();
      assert.isNotNull(dappPersisted);
      dappPersisted.recvSeq = Number.MAX_SAFE_INTEGER - 3;
      const nearEnd = new KeyExchange(true, await KeyExchange.sessionFromPersisted(dappPersisted));

      const atLimit = await seal(
        walletSession.key,
        walletSession.sendDir,
        Number.MAX_SAFE_INTEGER,
        walletSession.htx,
        new TextEncoder().encode('past the limit')
      );
      const lastSafe = await seal(
        walletSession.key,
        walletSession.sendDir,
        Number.MAX_SAFE_INTEGER - 1,
        walletSession.htx,
        new TextEncoder().encode('last safe')
      );

      await expect(nearEnd.decryptMessage(toBase64(atLimit))).rejects.toThrow();
      expect(nearEnd.getSession()?.recvSeq).toBe(Number.MAX_SAFE_INTEGER - 3);
      await expect(nearEnd.decryptMessage(toBase64(lastSafe))).resolves.toBe('last safe');
      expect(nearEnd.getSession()?.recvSeq).toBe(Number.MAX_SAFE_INTEGER);
      await expect(nearEnd.decryptMessage('AA==')).rejects.toThrow('receive counter exhausted');
    });

    it('accepts one of two identical concurrent ciphertexts and never moves the counter back', async () => {
      await establish();
      const [m1] = await walletSends(1);

      const results = await Promise.allSettled([
        dapp.decryptMessage(m1 ?? ''),
        dapp.decryptMessage(m1 ?? ''),
      ]);

      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(recvSeqOf(dapp)).toBe(2);
    });

    it('ends at the highest accepted number when two decrypts overlap', async () => {
      await establish();
      const sent = await walletSends(3);

      const results = await Promise.allSettled([
        dapp.decryptMessage(sent[2] ?? ''),
        dapp.decryptMessage(sent[1] ?? ''),
      ]);

      // m2 commits first (number 2), then m3 (number 3): both open, no skip.
      expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
      expect(recvSeqOf(dapp)).toBe(4);
    });
  });

  describe('reset', () => {
    it('wipes session state', async () => {
      const synack = await initiateSynAck();
      const ack = await dapp.onSynAck(CID, synack);
      assert.isNotNull(ack);
      await wallet.onAck(ack);

      dapp.reset();
      expect(dapp.areKeysExchanged()).toBe(false);
      expect(dapp.getCurrentStep()).toBe(KeyExchangeMessageType.SYN);
      await expect(dapp.encryptMessage('x')).rejects.toThrow();
    });
  });
});
