/**
 * E2E restore harness: a NEW SDK instance built from storage.
 *
 * test-e2e.mjs drives one in-memory provider, so a rejoin there reuses the key
 * the same socket client already holds. A page reload or a browser restart
 * builds a new instance from localStorage instead. This harness shares
 * localStorage and Web Locks between instances (Node has neither), "kills" a
 * tab the way a browser does (socket closed, lock released), and runs the real
 * built SDK against the real relay.
 *
 * The relay must enforce the dApp key binding (a dApp join on a channel with a
 * bound key must present that key). A preflight probe refuses to run against a
 * relay build that does not.
 *
 * Run: npm run build && QRL_CONNECT_TEST_RELAY_MODULE=<file URL of relayServer.js> node test-e2e-restore.mjs
 * Optional: HARNESS_REDELIVERY=on|off (relay redelivery switch for the file, default off;
 * loss scenarios always run with it off, redelivery scenarios with it on),
 * HARNESS_ONLY=<regex of scenario names>, HARNESS_DEBUG=1 (stack traces).
 */

import { createServer } from 'http';
import assert from 'node:assert/strict';
import { io as ioClient } from 'socket.io-client';

const relayModule = process.env.QRL_CONNECT_TEST_RELAY_MODULE;
if (!relayModule) {
  throw new Error('Set QRL_CONNECT_TEST_RELAY_MODULE to the file URL of the built relayServer.js');
}
const { createRelayServer } = await import(relayModule);
// The relay's configuration object, read when a relay is created. Scenarios that
// need short keepalive values set them for their own relay and restore them.
const { CONFIG: RELAY_CONFIG } = await import(new URL('../config/index.js', relayModule).href);
const {
  QRLConnect,
  ConnectionStatus,
  KeyExchange,
  KeyExchangeMessageType,
  MessageType,
  parseConnectionURI,
} = await import('./dist/index.mjs');

const PORT = 3002;
const RELAY_URL = `http://localhost:${PORT}`;
const WALLET_ADDRESS = `Q${'1'.repeat(128)}`;
const TX_HASH = '0x3e306b5a5a37532e1734503f7d2427a86f2c992fbe471f5be403b9f734e661c5';
const OTHER_ADDRESS = `Q${'2'.repeat(128)}`;
const LEGACY_REASON = 'session_not_restorable';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, what, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
}

// ── Browser shims shared by every "tab" in this process ─────────

const storageMap = new Map();
globalThis.localStorage = {
  getItem: (key) => storageMap.get(key) ?? null,
  setItem: (key, value) => {
    storageMap.set(key, String(value));
  },
  removeItem: (key) => {
    storageMap.delete(key);
  },
};

const heldLocks = new Map();

/**
 * One lock manager per tab, all sharing the origin-wide lock table. The
 * callback runs on a later task, a released lock is free only once the request
 * promise has settled, and a killed tab frees only its own locks.
 */
function lockManagerFor(tab) {
  return {
    async request(name, options, callback) {
      await sleep(0);
      if (options.ifAvailable && heldLocks.has(name)) return callback(null);
      let kill;
      const killed = new Promise((resolve) => {
        kill = resolve;
      });
      const entry = {
        tab,
        kill: () => {
          if (heldLocks.get(name) === entry) heldLocks.delete(name);
          kill();
        },
      };
      heldLocks.set(name, entry);
      try {
        return await Promise.race([Promise.resolve(callback({ name, mode: 'exclusive' })), killed]);
      } finally {
        if (heldLocks.get(name) === entry) heldLocks.delete(name);
      }
    },
  };
}

let tabCounter = 0;
// Every dApp a scenario created. A dApp left behind keeps reconnecting to each
// later relay on the same port and takes connection slots away from it, so the
// runner ends all of them after a scenario.
const createdDapps = [];

/** A browser drops a tab's socket and its Web Locks when the page goes away. */
function killTab(provider) {
  const socket = provider.connectionManager.socketClient.socket;
  if (socket) socket.disconnect();
  for (const entry of [...heldLocks.values()]) {
    if (entry.tab === provider.tabId) entry.kill();
  }
}

// ── Relay ───────────────────────────────────────────────────────

let relay;
let relayHttp;

// Relay redelivery switch: HARNESS_REDELIVERY=on runs the file against a relay
// with redelivery on, anything else with it off. A scenario can force a mode.
const FILE_MODE = process.env.HARNESS_REDELIVERY === 'on' ? 'on' : 'off';
let relayMode = FILE_MODE;

async function startRelay() {
  const httpServer = createServer();
  relayHttp = httpServer;
  relay = createRelayServer(httpServer, { redeliveryEnabled: relayMode === 'on' });
  await new Promise((resolve) => httpServer.listen(PORT, resolve));
}

async function stopRelay() {
  relay.destroy();
  await new Promise((resolve) => {
    relay.io.close(() => {
      resolve();
    });
  });
}

/**
 * The relay caps joins per address per minute and keeps every channel binding
 * in memory, so each scenario (and each retry of a looped one) gets a fresh
 * relay. A scenario that needs a relay restart mid-way calls it itself.
 */
async function restartRelay() {
  await stopRelay();
  await startRelay();
}

function rawSocket() {
  return new Promise((resolve, reject) => {
    const socket = ioClient(RELAY_URL, {
      path: '/relay',
      transports: ['websocket'],
      reconnection: false,
    });
    socket.on('connect', () => {
      resolve(socket);
    });
    socket.on('connect_error', reject);
  });
}

function ack(socket, event, payload) {
  return new Promise((resolve) => {
    socket.emit(event, payload, resolve);
  });
}

async function preflightRelayEnforcesBinding() {
  const channelId = '00000000-0000-4000-8000-000000000001';
  const key = Buffer.alloc(1184, 7).toString('base64');
  const first = await rawSocket();
  const second = await rawSocket();
  try {
    const bound = await ack(first, 'join_channel', {
      channelId,
      clientType: 'dapp',
      publicKey: key,
    });
    assert.equal(bound.success, true, 'preflight: first keyed dApp join must succeed');
    await ack(first, 'leave_channel', { channelId });
    const keyless = await ack(second, 'join_channel', { channelId, clientType: 'dapp' });
    assert.equal(
      keyless.success,
      false,
      'preflight: relay accepted a keyless dApp join on a bound channel'
    );
    assert.match(String(keyless.error), /public key required/);
  } finally {
    first.disconnect();
    second.disconnect();
  }
}

// ── Wallet simulator ────────────────────────────────────────────

class Wallet {
  constructor({
    closeOnTerminate,
    terminateDelayMs = 0,
    terminateReply = false,
    redelivery = false,
  }) {
    // A wallet that takes part in relay redelivery: it sends its state in every
    // join, discards numbers it already processed and confirms what it handled.
    this.redelivery = redelivery;
    this.delivery = { epoch: null, last: 0 };
    this.received = 0;
    this.terminateReply = terminateReply;
    this.closeOnTerminate = closeOnTerminate;
    this.terminateDelayMs = terminateDelayMs;
    this.kex = new KeyExchange(false);
    this.methods = [];
    this.terminated = false;
    this.chain = Promise.resolve();
    // While true, JSON-RPC requests are recorded in `held` and left unanswered.
    this.hold = false;
    this.held = [];
  }

  async pair(dapp, issuedUri) {
    const uri = issuedUri ?? (await dapp.getConnectionURI());
    const { cid, capability } = await parseConnectionURI(uri);
    this.channelId = dapp.getChannelId();
    this.socket = await rawSocket();
    const join = await ack(this.socket, 'join_channel', this.joinPayload());
    assert.equal(join.success, true, `wallet join failed: ${join.error}`);
    const pk = Uint8Array.from(Buffer.from(join.channelPublicKey, 'base64'));
    const synack = await this.kex.receiveQR(cid, pk, capability);
    capability.fill(0);
    this.applyJoin(join);
    this.socket.on('message', (data) => {
      this.enqueue(data);
    });
    const ackReceived = new Promise((resolve) => {
      this.onAckFrame = resolve;
    });
    await ack(this.socket, 'message', {
      id: this.channelId,
      clientType: 'wallet',
      message: synack,
    });
    await ackReceived;
    await dapp.once_connected;
  }

  joinPayload() {
    const payload = { channelId: this.channelId, clientType: 'wallet' };
    if (this.redelivery) {
      payload.redelivery = { v: 1, epoch: this.delivery.epoch, last: this.delivery.last };
    }
    return payload;
  }

  /** Apply a join acknowledgement synchronously: state first, then the list. */
  applyJoin(join) {
    if (!this.redelivery) return;
    const state = join.redelivery;
    if (!state) {
      this.delivery = { epoch: null, last: 0 };
      return;
    }
    if (state.epoch !== this.delivery.epoch) {
      this.delivery = { epoch: state.epoch, last: state.through };
    } else {
      this.delivery.last = Math.max(this.delivery.last, state.through);
    }
    for (const envelope of join.bufferedMessages ?? []) this.enqueue(envelope);
  }

  enqueue(data) {
    this.chain = this.chain.then(() => this.onEnvelope(data)).catch(() => undefined);
  }

  async onEnvelope(data) {
    const numbered =
      this.redelivery && data?.deliveryEpoch !== undefined && data?.deliveryNumber !== undefined;
    if (
      numbered &&
      data.deliveryEpoch === this.delivery.epoch &&
      data.deliveryNumber <= this.delivery.last
    ) {
      return;
    }
    try {
      await this.onMessage(data);
    } finally {
      if (numbered && data.deliveryEpoch === this.delivery.epoch) {
        this.delivery.last = Math.max(this.delivery.last, data.deliveryNumber);
        this.socket.emit('delivery_ack', {
          channelId: this.channelId,
          epoch: this.delivery.epoch,
          through: this.delivery.last,
        });
      }
    }
  }

  /** A wallet whose socket died: a new socket joins with the stored state. */
  async reconnect() {
    this.socket?.disconnect();
    this.socket = await rawSocket();
    const join = await ack(this.socket, 'join_channel', this.joinPayload());
    assert.equal(join.success, true, `wallet rejoin failed: ${join.error}`);
    this.applyJoin(join);
    this.socket.on('message', (data) => {
      this.enqueue(data);
    });
    return join;
  }

  async send(plain) {
    const message = await this.kex.encryptMessage(JSON.stringify(plain));
    return ack(this.socket, 'message', { id: this.channelId, clientType: 'wallet', message });
  }

  async onMessage(data) {
    const message = data?.message;
    if (message?.type === KeyExchangeMessageType.ACK) {
      await this.kex.onAck(message);
      this.onAckFrame?.();
      await this.send({
        type: MessageType.WALLET_INFO,
        accounts: [WALLET_ADDRESS],
        chainId: '0x7e7e',
      });
      return;
    }
    if (typeof message !== 'string' || !this.kex.areKeysExchanged()) return;
    this.received++;
    const plain = JSON.parse(await this.kex.decryptMessage(message));
    if (plain.type === MessageType.TERMINATE) {
      this.terminated = true;
      this.terminatedAt = Date.now();
      if (this.terminateDelayMs > 0) await sleep(this.terminateDelayMs);
      if (this.terminateReply) {
        // What the web wallet does with a dApp TERMINATE: it sends its own
        // encrypted TERMINATE and then leaves the channel.
        await this.send({ type: MessageType.TERMINATE });
        this.socket.emit('leave_channel', { channelId: this.channelId });
      }
      if (this.closeOnTerminate)
        await ack(this.socket, 'close_channel', { channelId: this.channelId });
      return;
    }
    if (plain.type !== MessageType.JSONRPC) return;
    this.methods.push(plain.method);
    if (this.hold) {
      this.held.push(plain);
      return;
    }
    await this.answer(plain);
  }

  async answer(plain) {
    const result = plain.method === 'qrl_requestAccounts' ? [WALLET_ADDRESS] : TX_HASH;
    await this.send({ type: MessageType.JSONRPC, jsonrpc: '2.0', id: plain.id, result });
  }

  async releaseHeld() {
    this.hold = false;
    for (const plain of this.held.splice(0)) await this.answer(plain);
  }

  async rejoin() {
    const join = await ack(this.socket, 'join_channel', {
      channelId: this.channelId,
      clientType: 'wallet',
    });
    return join;
  }

  close() {
    this.socket?.disconnect();
  }
}

// ── Scenario plumbing ───────────────────────────────────────────

let scenarioCounter = 0;

function newDapp(storageKey, { autoReconnect = false } = {}) {
  const tab = ++tabCounter;
  Object.defineProperty(globalThis.navigator, 'locks', {
    value: lockManagerFor(tab),
    configurable: true,
  });
  const dapp = new QRLConnect({
    dappMetadata: { name: 'Restore harness', url: 'http://localhost/restore' },
    relayUrl: RELAY_URL,
    chainId: '0x7e7e',
    autoReconnect,
    announceProvider: false,
    storageKey,
  });
  const events = { disconnect: [], errors: [] };
  dapp.on('disconnect', (payload) => events.disconnect.push(payload));
  dapp.on('message', (payload) => {
    if (payload.type === 'error') events.errors.push(payload.data);
  });
  dapp.events = events;
  createdDapps.push(dapp);
  dapp.tabId = tab;
  dapp.once_connected = new Promise((resolve) => {
    if (dapp.getStatus() === ConnectionStatus.CONNECTED) resolve();
    dapp.on('statusChanged', (status) => {
      if (status === ConnectionStatus.CONNECTED) resolve();
    });
  });
  return dapp;
}

/** Pair a dApp with a wallet and authorize the account, so a session is persisted. */
async function pairedSession({
  closeOnTerminate = true,
  terminateDelayMs = 0,
  terminateReply = false,
  redelivery = false,
  storageKey = `harness:${++scenarioCounter}`,
} = {}) {
  const dapp = newDapp(storageKey);
  const wallet = new Wallet({ closeOnTerminate, terminateDelayMs, terminateReply, redelivery });
  await wallet.pair(dapp);
  const accounts = await dapp.request({ method: 'qrl_requestAccounts' });
  assert.deepEqual(accounts, [WALLET_ADDRESS]);
  assert.equal(dapp.hasStoredSession(), true, 'a paired session must be persisted');
  return { dapp, wallet, storageKey };
}

async function reload(old, storageKey) {
  killTab(old);
  const next = newDapp(storageKey, { autoReconnect: true });
  return next;
}

/**
 * What a page that is closing does to a wallet message: the relay hands it to
 * the socket and the page never reads it. The socket stays joined, so the relay
 * buffers nothing and the message is gone for good.
 */
function dropIncoming(dapp) {
  dapp.connectionManager.socketClient.socket.removeAllListeners('message');
}

const WALLET_INFO = {
  type: MessageType.WALLET_INFO,
  accounts: [WALLET_ADDRESS],
  chainId: '0x7e7e',
};

async function walletSeesTombstone(wallet) {
  wallet.socket.emit('leave_channel', { channelId: wallet.channelId });
  const join = await wallet.rejoin();
  return join.terminated === true;
}

const scenarios = [];
const scenario = (name, run, options = {}) => scenarios.push({ name, run, options });

scenario('reload restores the session and reaches CONNECTED', async () => {
  const { dapp, wallet, storageKey } = await pairedSession();
  const restored = await reload(dapp, storageKey);
  await waitFor(
    () => restored.getStatus() === ConnectionStatus.CONNECTED,
    'restored dApp to be CONNECTED'
  );
  assert.equal(restored.isPaired(), true);
  assert.deepEqual(restored.events.errors, []);
  wallet.close();
});

scenario('restore, then a request round-trips through the wallet', async () => {
  const { dapp, wallet, storageKey } = await pairedSession();
  const restored = await reload(dapp, storageKey);
  await waitFor(
    () => restored.getStatus() === ConnectionStatus.CONNECTED,
    'restored dApp to be CONNECTED'
  );
  const hash = await restored.request({
    method: 'qrl_sendTransaction',
    params: [{ from: WALLET_ADDRESS, to: OTHER_ADDRESS, value: '0x1' }],
  });
  assert.equal(hash, TX_HASH);
  wallet.close();
});

scenario('restore, then disconnect() retires the relay channel', async () => {
  const { dapp, wallet, storageKey } = await pairedSession();
  const restored = await reload(dapp, storageKey);
  await waitFor(
    () => restored.getStatus() === ConnectionStatus.CONNECTED,
    'restored dApp to be CONNECTED'
  );
  await restored.disconnect();
  assert.equal(restored.hasStoredSession(), false);
  await waitFor(() => wallet.terminated, 'wallet to receive TERMINATE');
  assert.equal(await walletSeesTombstone(wallet), true, 'relay channel must be tombstoned');
  wallet.close();
});

scenario('restore, then newConnection() pairs a fresh channel', async () => {
  const { dapp, wallet, storageKey } = await pairedSession();
  const oldChannel = dapp.getChannelId();
  const restored = await reload(dapp, storageKey);
  await waitFor(
    () => restored.getStatus() === ConnectionStatus.CONNECTED,
    'restored dApp to be CONNECTED'
  );
  const uri = await restored.newConnection();
  assert.match(uri, /^qrlconnect:\/\/\?q=/);
  assert.notEqual(restored.getChannelId(), oldChannel);
  assert.equal(await walletSeesTombstone(wallet), true, 'previous channel must be tombstoned');
  wallet.close();
});

scenario('restore with the wallet absent, then disconnect() ends cleanly', async () => {
  const { dapp, wallet, storageKey } = await pairedSession();
  wallet.close();
  await sleep(100);
  const restored = await reload(dapp, storageKey);
  await waitFor(
    () => restored.getStatus() === ConnectionStatus.WAITING,
    'restored dApp to wait for the wallet'
  );
  await restored.disconnect();
  assert.equal(restored.hasStoredSession(), false);
  assert.equal(restored.getStatus(), ConnectionStatus.DISCONNECTED);
});

scenario('restore with the wallet absent, then newConnection() works at once', async () => {
  const { dapp, wallet, storageKey } = await pairedSession();
  wallet.close();
  await sleep(100);
  const restored = await reload(dapp, storageKey);
  await waitFor(
    () => restored.getStatus() === ConnectionStatus.WAITING,
    'restored dApp to wait for the wallet'
  );
  const uri = await restored.newConnection();
  assert.match(uri, /^qrlconnect:\/\/\?q=/);
});

scenario(
  'request on a restored page whose join was still pending revives the session',
  async () => {
    const { dapp, wallet, storageKey } = await pairedSession();
    const restored = await reload(dapp, storageKey);
    const hash = await restored.request({
      method: 'qrl_sendTransaction',
      params: [{ from: WALLET_ADDRESS, to: OTHER_ADDRESS, value: '0x1' }],
    });
    assert.equal(hash, TX_HASH);
    wallet.close();
  }
);

const DELAYS_MS = [0, 5, 20, 50, 100, 200, 400, 700];

for (const closeOnTerminate of [true, false]) {
  const wallet = closeOnTerminate
    ? 'wallet closes the channel on TERMINATE'
    : 'wallet only reads TERMINATE';
  scenario(
    `no reload: disconnect() right after a locally refused request, 8 tries, ${wallet}`,
    async () => {
      for (let attempt = 1; attempt <= 8; attempt++) {
        await restartRelay();
        const { dapp, wallet: peer } = await pairedSession({
          closeOnTerminate,
          terminateDelayMs: DELAYS_MS[attempt - 1],
        });
        await assert.rejects(
          dapp.request({ method: 'qrl_signMessage', params: [OTHER_ADDRESS, '0x00'] }),
          /not the authorized account/
        );
        await dapp.disconnect().catch((err) => {
          throw new Error(`attempt ${attempt}: disconnect() failed: ${err.message}`);
        });
        assert.equal(dapp.hasStoredSession(), false);
        peer.close();
      }
    }
  );
}

scenario(
  'restore, a locally refused request, then disconnect() retires the relay channel',
  async () => {
    const { dapp, wallet, storageKey } = await pairedSession();
    const restored = await reload(dapp, storageKey);
    await assert.rejects(
      restored.request({ method: 'qrl_signMessage', params: [OTHER_ADDRESS, '0x00'] }),
      /not the authorized account/
    );
    await restored.disconnect();
    assert.equal(restored.hasStoredSession(), false);
    assert.equal(await walletSeesTombstone(wallet), true, 'relay channel must be tombstoned');
    wallet.close();
  }
);

scenario(
  'no reload: disconnect() when the wallet closes the channel before the dApp close_channel arrives',
  async () => {
    for (const delayMs of [50, 150, 400]) {
      await restartRelay();
      const { dapp, wallet } = await pairedSession({ closeOnTerminate: true });
      // A dApp whose close_channel is late on the wire (busy or throttled page).
      const socket = dapp.connectionManager.socketClient.socket;
      const emit = socket.emit.bind(socket);
      socket.emit = (event, ...args) => {
        if (event !== 'close_channel') return emit(event, ...args);
        setTimeout(() => {
          emit(event, ...args);
        }, delayMs);
        return socket;
      };
      await dapp.disconnect().catch((err) => {
        throw new Error(`close_channel delayed ${delayMs} ms: disconnect() failed: ${err.message}`);
      });
      assert.equal(dapp.hasStoredSession(), false);
      assert.equal(await walletSeesTombstone(wallet), true, 'relay channel must be tombstoned');
      wallet.close();
    }
  }
);

scenario(
  'no reload: disconnect() without any refused request, 8 tries, wallet closes on TERMINATE',
  async () => {
    for (let attempt = 1; attempt <= 8; attempt++) {
      await restartRelay();
      const { dapp, wallet } = await pairedSession({ closeOnTerminate: true });
      await dapp.disconnect().catch((err) => {
        throw new Error(`attempt ${attempt}: disconnect() failed: ${err.message}`);
      });
      wallet.close();
    }
  }
);

scenario(
  'two tabs: the second tab does not take over the stream and the first keeps working',
  async () => {
    const { dapp, wallet, storageKey } = await pairedSession();
    const second = newDapp(storageKey, { autoReconnect: true });
    await sleep(300);
    assert.notEqual(second.getStatus(), ConnectionStatus.CONNECTED);
    const hash = await dapp.request({
      method: 'qrl_sendTransaction',
      params: [{ from: WALLET_ADDRESS, to: OTHER_ADDRESS, value: '0x1' }],
    });
    assert.equal(hash, TX_HASH);
    assert.equal(dapp.getStatus(), ConnectionStatus.CONNECTED);
    wallet.close();
  }
);

scenario(
  'two tabs: disconnect() in the second tab leaves the first tab session intact',
  async () => {
    const { dapp, wallet, storageKey } = await pairedSession();
    const second = newDapp(storageKey, { autoReconnect: true });
    await sleep(300);
    const recordBefore = storageMap.get(storageKey);
    assert.equal(second.getDisconnectReason(), 'owned_by_another_tab');
    assert.equal(second.events.disconnect.at(-1)?.reason, 'owned_by_another_tab');
    await assert.rejects(second.disconnect(), { code: 'owned_by_another_tab' });
    await assert.rejects(second.newConnection(), { code: 'owned_by_another_tab' });
    await assert.rejects(second.getConnectionURI(), { code: 'owned_by_another_tab' });
    await assert.rejects(
      second.request({
        method: 'qrl_sendTransaction',
        params: [{ from: WALLET_ADDRESS, to: OTHER_ADDRESS, value: '0x1' }],
      }),
      { code: 'owned_by_another_tab' }
    );
    assert.equal(storageMap.get(storageKey), recordBefore, 'the owner record is untouched');
    assert.equal(dapp.hasStoredSession(), true, 'the owning tab keeps its stored session');
    const hash = await dapp.request({
      method: 'qrl_sendTransaction',
      params: [{ from: WALLET_ADDRESS, to: OTHER_ADDRESS, value: '0x1' }],
    });
    assert.equal(hash, TX_HASH);
    wallet.close();
  }
);

scenario(
  'wallet away: the probe runs out, the disconnect event says wallet_away and the session is kept',
  async () => {
    const { dapp, wallet, storageKey } = await pairedSession();
    wallet.close();
    await sleep(100);
    const restored = await reload(dapp, storageKey);
    await waitFor(
      () => restored.events.disconnect.some((event) => event.reason === 'wallet_away'),
      'the reconnect probe to give up',
      20000
    );
    assert.equal(restored.getDisconnectReason(), 'wallet_away');
    assert.equal(restored.hasStoredSession(), true);
  }
);

/** Rewrite the stored record as an earlier SDK version wrote it (no dApp key). */
function downgradeStoredRecord(storageKey) {
  const record = JSON.parse(storageMap.get(storageKey));
  for (const key of Object.keys(record)) {
    if (/public/i.test(key)) delete record[key];
  }
  storageMap.set(storageKey, JSON.stringify(record));
}

scenario(
  'earlier-version record on a relay with the key bound: dropped with a coded reason',
  async () => {
    const { dapp, wallet, storageKey } = await pairedSession();
    downgradeStoredRecord(storageKey);
    const restored = await reload(dapp, storageKey);
    await waitFor(
      () => restored.events.disconnect.length > 0,
      'a disconnect event for the unrestorable session'
    );
    assert.equal(restored.events.disconnect[0].reason, LEGACY_REASON);
    assert.equal(restored.getStatus(), ConnectionStatus.DISCONNECTED);
    assert.equal(restored.hasStoredSession(), false);
    await waitFor(
      () => !heldLocks.has(`${storageKey}:aead-owner`),
      'the Web Lock to be released with the dropped session'
    );
    const uri = await restored.newConnection();
    assert.match(uri, /^qrlconnect:\/\/\?q=/);
    wallet.close();
  }
);

scenario(
  'earlier-version record: a request waiting on the restore rejects with the coded error',
  async () => {
    const { dapp, wallet, storageKey } = await pairedSession();
    downgradeStoredRecord(storageKey);
    const restored = await reload(dapp, storageKey);
    await assert.rejects(
      restored.request({
        method: 'qrl_sendTransaction',
        params: [{ from: WALLET_ADDRESS, to: OTHER_ADDRESS, value: '0x1' }],
      }),
      { code: LEGACY_REASON }
    );
    wallet.close();
  }
);

scenario(
  'earlier-version record, newConnection() then disconnect(): no stale reason on the later event',
  async () => {
    const { dapp, wallet, storageKey } = await pairedSession();
    downgradeStoredRecord(storageKey);
    killTab(dapp);
    await sleep(150);
    const restored = newDapp(storageKey, { autoReconnect: false });
    await restored.newConnection();
    await restored.disconnect();
    assert.equal(
      restored.events.disconnect.some((event) => event.reason !== undefined),
      false,
      'no disconnect event may carry a reason here'
    );
    wallet.close();
  }
);

scenario(
  'earlier-version record on a relay with the key bound: disconnect() ends cleanly',
  async () => {
    const { dapp, wallet, storageKey } = await pairedSession();
    downgradeStoredRecord(storageKey);
    const restored = await reload(dapp, storageKey);
    await restored.disconnect();
    assert.equal(restored.hasStoredSession(), false);
    assert.equal(restored.getStatus(), ConnectionStatus.DISCONNECTED);
    const uri = await restored.newConnection();
    assert.match(uri, /^qrlconnect:\/\/\?q=/);
    wallet.close();
  }
);

scenario(
  'earlier-version record, relay restarted (no key bound): the old behaviour still restores',
  async () => {
    const { dapp, wallet, storageKey } = await pairedSession();
    downgradeStoredRecord(storageKey);
    killTab(dapp);
    wallet.close();
    await restartRelay();
    const restored = newDapp(storageKey, { autoReconnect: true });
    await waitFor(
      () => restored.getStatus() === ConnectionStatus.WAITING,
      'restore against the fresh relay'
    );
    assert.equal(restored.hasStoredSession(), true);
    assert.equal(restored.events.disconnect.length, 0);
  }
);

/**
 * Delay the dApp's close_channel on the wire (sendDelayMs), or the relay's
 * acknowledgement of the dApp's TERMINATE message (terminateAckDelayMs), so the
 * wallet's reaction lands while the dApp close is on the wire or before the
 * dApp has called close at all.
 */
function delaySends(dapp, { sendDelayMs = 0, terminateAckDelayMs = 0 }) {
  const socket = dapp.connectionManager.socketClient.socket;
  const emit = socket.emit.bind(socket);
  socket.emit = (event, ...args) => {
    const last = args.length - 1;
    if (event === 'message' && terminateAckDelayMs > 0 && typeof args[last] === 'function') {
      const callback = args[last];
      args[last] = (response) => {
        setTimeout(() => {
          // socket.io drops the acknowledgement of a socket that was torn down.
          if (socket.connected) callback(response);
        }, terminateAckDelayMs);
      };
    }
    if (event === 'close_channel' && sendDelayMs > 0) {
      setTimeout(() => {
        emit(event, ...args);
      }, sendDelayMs);
      return socket;
    }
    return emit(event, ...args);
  };
}

const WALLET_TERMINATE_CASES = [
  ['while the dApp close_channel is on the wire', { sendDelayMs: 300 }, 20],
  ['before the dApp has called close', { terminateAckDelayMs: 300 }, 20],
  ['after the dApp has finished', {}, 1500],
];

scenario(
  'earlier-version record: newConnection() at 0, 5, 20, 60 and 150 ms after load pairs, with no reasoned disconnect and a working request',
  async () => {
    for (const delayMs of [0, 5, 20, 60, 150]) {
      await restartRelay();
      const { dapp, wallet, storageKey } = await pairedSession();
      downgradeStoredRecord(storageKey);
      killTab(dapp);
      const restored = newDapp(storageKey, { autoReconnect: true });
      if (delayMs > 0) await sleep(delayMs);
      const connects = [];
      restored.on('connect', () => connects.push(1));
      // A refusal that arrived before the click is news and is delivered; only
      // events from the click on belong to the pairing in flight.
      const eventsBeforeClick = restored.events.disconnect.length;
      const uri = await restored.newConnection();
      const fresh = new Wallet({ closeOnTerminate: true });
      await fresh.pair(restored, uri);
      assert.deepEqual(await restored.request({ method: 'qrl_requestAccounts' }), [WALLET_ADDRESS]);
      assert.equal(connects.length, 1, `connect fires once (delay ${delayMs} ms)`);
      assert.equal(
        restored.events.disconnect
          .slice(eventsBeforeClick)
          .some((event) => event.reason !== undefined),
        false,
        `no reasoned disconnect after the click (delay ${delayMs} ms): ${JSON.stringify(restored.events.disconnect)}`
      );
      wallet.close();
      fresh.close();
    }
  }
);

for (const [when, delays, replyDelayMs] of WALLET_TERMINATE_CASES) {
  for (const call of ['disconnect', 'newConnection']) {
    scenario(
      `wallet answers TERMINATE with its own TERMINATE and a leave, ${when}: ${call}() succeeds on the first call`,
      async () => {
        const { dapp, wallet } = await pairedSession({
          closeOnTerminate: false,
          terminateReply: true,
          terminateDelayMs: replyDelayMs,
        });
        delaySends(dapp, delays);
        const outcome = await dapp[call]().catch((err) => {
          throw new Error(`${call}() failed: ${err.message}`);
        });
        if (call === 'newConnection') assert.match(outcome, /^qrlconnect:\/\/\?q=/);
        assert.equal(dapp.hasStoredSession(), false);
        await waitFor(() => wallet.terminated, 'wallet to receive TERMINATE');
        assert.equal(await walletSeesTombstone(wallet), true, 'the relay ends with a tombstone');
        wallet.close();
      }
    );
  }
}

for (const connect of ['getConnectionURI', 'newConnection']) {
  scenario(
    `earlier-version record: ${connect}() while the restore join is pending, then a request on the new pairing`,
    async () => {
      const { dapp, wallet, storageKey } = await pairedSession();
      downgradeStoredRecord(storageKey);
      killTab(dapp);
      const restored = newDapp(storageKey, { autoReconnect: true });
      const uri = await restored[connect]();
      const fresh = new Wallet({ closeOnTerminate: true });
      await fresh.pair(restored, uri);
      assert.deepEqual(await restored.request({ method: 'qrl_requestAccounts' }), [WALLET_ADDRESS]);
      const hash = await restored.request({
        method: 'qrl_sendTransaction',
        params: [{ from: WALLET_ADDRESS, to: OTHER_ADDRESS, value: '0x1' }],
      });
      assert.equal(hash, TX_HASH);
      assert.equal(restored.hasStoredSession(), true);
      wallet.close();
      fresh.close();
    }
  );
}

scenario(
  'two tabs: a second tab that disconnects or resets at once cannot retire an owner whose socket is out of the channel',
  async () => {
    const { dapp, wallet, storageKey } = await pairedSession();
    dapp.connectionManager.socketClient.socket.emit('leave_channel', {
      channelId: dapp.getChannelId(),
    });
    await sleep(100);
    const recordBefore = storageMap.get(storageKey);

    const second = newDapp(storageKey, { autoReconnect: true });
    await assert.rejects(second.disconnect(), { code: 'owned_by_another_tab' });
    const third = newDapp(storageKey, { autoReconnect: false });
    await assert.rejects(third.newConnection(), { code: 'owned_by_another_tab' });

    assert.equal(storageMap.get(storageKey), recordBefore, 'the owner record is untouched');
    assert.equal(await walletSeesTombstone(wallet), false, 'the owner channel is not tombstoned');
    wallet.close();
  }
);

scenario(
  'two tabs: a tab constructed before the other paired cannot clear that record',
  async () => {
    const storageKey = `harness:early:${++scenarioCounter}`;
    const early = newDapp(storageKey);
    const { dapp, wallet } = await pairedSession({ storageKey });
    const recordBefore = storageMap.get(storageKey);

    await assert.rejects(early.newConnection(), { code: 'owned_by_another_tab' });
    assert.equal(storageMap.get(storageKey), recordBefore);
    await early.disconnect();
    assert.equal(storageMap.get(storageKey), recordBefore);
    const hash = await dapp.request({
      method: 'qrl_sendTransaction',
      params: [{ from: WALLET_ADDRESS, to: OTHER_ADDRESS, value: '0x1' }],
    });
    assert.equal(hash, TX_HASH);
    wallet.close();
  }
);

const SEND_TX = {
  method: 'qrl_sendTransaction',
  params: [{ from: WALLET_ADDRESS, to: OTHER_ADDRESS, value: '0x1' }],
};

/** Detach the page's message readers: a half-open socket the relay still writes to. */
function detachReaders(dapp) {
  const socket = dapp.connectionManager.socketClient.socket;
  const readers = socket.listeners('message');
  socket.removeAllListeners('message');
  return () => {
    for (const reader of readers) socket.on('message', reader);
  };
}

scenario(
  'a wallet answer lost to a closing page: the reloaded page repeats the request, no teardown, the earlier approval stays listed',
  async () => {
    const { dapp, wallet, storageKey } = await pairedSession();
    dropIncoming(dapp);
    // The old page asks; the wallet answers; the answer reaches a dead listener.
    dapp.request(SEND_TX).catch(() => undefined);
    await waitFor(() => wallet.methods.includes('qrl_sendTransaction'), 'the wallet to see the request');
    await sleep(150);
    const restored = await reload(dapp, storageKey);
    const gaps = [];
    const late = [];
    restored.on('message_gap', (gap) => gaps.push(gap));
    restored.on('late_response', (event) => late.push(event));
    await waitFor(
      () => restored.getStatus() === ConnectionStatus.CONNECTED,
      'restored dApp to be CONNECTED'
    );

    // The page repeats its request; the wallet's answer carries the next number
    // and opens through the look-ahead.
    const hash = await restored.request(SEND_TX);

    assert.equal(hash, TX_HASH);
    assert.equal(gaps.length, 1, 'one gap, one event');
    assert.equal(gaps[0].skipped, 1);
    assert.equal(gaps[0].pendingApprovals.length, 1, 'the earlier approval is listed');
    assert.equal(gaps[0].pendingApprovals[0].method, 'qrl_sendTransaction');
    assert.equal(late.length, 0, 'the earlier approval is not reported as lost');
    assert.equal(restored.getStatus(), ConnectionStatus.CONNECTED);
    assert.equal(restored.isPaired(), true);
    assert.equal(restored.hasStoredSession(), true);
    assert.equal(restored.events.disconnect.length, 0, 'no teardown');
    assert.equal(wallet.terminated, false);
    assert.equal(await restored.request(SEND_TX), TX_HASH, 'the session keeps working');
    wallet.close();
  }
);

scenario(
  'a dropped network loses one wallet message: a pending approval survives the gap, is listed, and its answer resolves it',
  async () => {
    const { dapp, wallet } = await pairedSession();
    const gaps = [];
    dapp.on('message_gap', (gap) => gaps.push(gap));

    wallet.hold = true;
    let settled = false;
    const approval = dapp.request(SEND_TX).finally(() => {
      settled = true;
    });
    await waitFor(() => wallet.held.length === 1, 'the wallet to hold the request');

    // A half-open socket: the relay writes the next wallet message into it.
    const reattach = detachReaders(dapp);
    await wallet.send(WALLET_INFO);
    await sleep(150);
    reattach();
    const statuses = [];
    dapp.on('statusChanged', (status) => statuses.push(status));
    dapp.connectionManager.socketClient.socket.io.engine.close();
    await waitFor(
      () => statuses.length > 0 && dapp.getStatus() === ConnectionStatus.CONNECTED,
      'the dApp to rejoin',
      15000
    );
    await sleep(500);
    assert.equal(gaps.length, 0, 'nothing is noticed until the wallet sends something');

    // The next wallet message reveals the gap.
    await wallet.send(WALLET_INFO);
    await waitFor(() => gaps.length === 1, 'the gap');
    assert.equal(gaps[0].skipped, 1);
    assert.equal(gaps[0].pendingApprovals.length, 1);
    assert.equal(gaps[0].pendingApprovals[0].method, 'qrl_sendTransaction');
    assert.equal(settled, false, 'the approval is still pending');
    assert.equal(dapp.events.disconnect.length, 0, 'no teardown');

    await wallet.releaseHeld();
    assert.equal(await approval, TX_HASH, 'the answer still resolves the approval');
    assert.equal(await dapp.request(SEND_TX), TX_HASH, 'the session keeps working');
    assert.deepEqual(dapp.events.errors, []);
    wallet.close();
  }
);

scenario(
  'a dropped network loses two wallet messages and the wallet then stays silent: nothing is noticed, then one message shows the gap and a read can be repeated',
  async () => {
    const { dapp, wallet } = await pairedSession();
    const gaps = [];
    dapp.on('message_gap', (gap) => gaps.push(gap));

    // Half-open socket: the relay still believes in it and writes to it.
    const reattach = detachReaders(dapp);
    let settled = false;
    dapp
      .request(SEND_TX)
      .catch(() => undefined)
      .finally(() => {
        settled = true;
      });
    await waitFor(() => wallet.methods.includes('qrl_sendTransaction'), 'the wallet to see the request');
    // Lost message 1 is the answer to the approval, lost message 2 is a push.
    await wallet.send(WALLET_INFO);
    await sleep(150);
    reattach();
    dapp.connectionManager.socketClient.socket.io.engine.close();
    await sleep(3000);
    assert.equal(gaps.length, 0, 'with a silent wallet nothing is noticed');
    assert.equal(settled, false, 'the approval stays pending until the wallet sends something');

    await wallet.send(WALLET_INFO);
    await waitFor(() => gaps.length === 1, 'the gap');
    assert.equal(gaps[0].skipped, 2);
    assert.equal(gaps[0].pendingApprovals.length, 1);
    assert.equal(settled, false, 'the approval is not rejected by the gap');
    assert.equal(dapp.events.disconnect.length, 0, 'no teardown');
    assert.equal(wallet.terminated, false);
    assert.equal(await dapp.request({ method: 'qrl_blockNumber' }), TX_HASH, 'a new read works');
    wallet.close();
  }
);

scenario(
  'a lost wallet message on the same socket: a pending read ends with the typed error when the next message shows the gap',
  async () => {
    const { dapp, wallet } = await pairedSession();
    wallet.hold = true;
    const outcome = dapp.request({ method: 'qrl_blockNumber' }).then(
      () => null,
      (err) => err
    );
    await waitFor(() => wallet.held.length === 1, 'the wallet to hold the read');

    const reattach = detachReaders(dapp);
    await wallet.send(WALLET_INFO);
    await sleep(150);
    reattach();
    await wallet.send(WALLET_INFO);

    const err = await outcome;
    assert.ok(err, 'the pending read must reject');
    assert.equal(err.code, 'response_lost');
    assert.equal(err.skipped, 1);
    assert.equal(dapp.isPaired(), true);
    assert.equal(dapp.events.disconnect.length, 0, 'no teardown');
    await wallet.releaseHeld();
    await sleep(150);
    assert.equal(await dapp.request({ method: 'qrl_blockNumber' }), TX_HASH);
    wallet.close();
  }
);

// ── Relay redelivery (RFC-0002) ────────────────────────────────

const REDELIVERY_ON = { relay: 'on' };

scenario(
  'redelivery (a): reload at the answer: the restored page gets late_response, sends nothing, the wallet saw the method once, no message_gap',
  async () => {
    const { dapp, wallet, storageKey } = await pairedSession();
    dropIncoming(dapp);
    dapp.request(SEND_TX).catch(() => undefined);
    await waitFor(() => wallet.methods.includes('qrl_sendTransaction'), 'the wallet to see the request');
    // The answer reached a dead listener: the relay handed it over and keeps it.
    await sleep(150);
    const receivedBefore = wallet.received;
    const restored = await reload(dapp, storageKey);
    const gaps = [];
    const late = [];
    restored.on('message_gap', (gap) => gaps.push(gap));
    const statusAtLate = [];
    restored.on('late_response', (event) => {
      late.push(event);
      statusAtLate.push(restored.getStatus());
    });

    await waitFor(() => late.length === 1, 'the redelivered answer as late_response');
    // The list is drained before the page reports CONNECTED.
    assert.notEqual(statusAtLate[0], ConnectionStatus.CONNECTED);

    assert.equal(late[0].method, 'qrl_sendTransaction');
    assert.equal(late[0].result, TX_HASH);
    assert.equal(late[0].error, undefined);
    assert.deepEqual(gaps, [], 'no gap: nothing was lost');
    await waitFor(() => restored.getStatus() === ConnectionStatus.CONNECTED, 'CONNECTED');
    await sleep(300);
    assert.equal(wallet.received, receivedBefore, 'the restored page sent nothing');
    assert.equal(wallet.methods.filter((m) => m === 'qrl_sendTransaction').length, 1);
    assert.equal(restored.events.disconnect.length, 0);
    assert.equal(restored.isPaired(), true);
    wallet.close();
  },
  REDELIVERY_ON
);

scenario(
  'redelivery (b): a half-open socket: the relay refuses the first rejoin, the retry gets the answer in the list and the pending approval resolves by itself',
  async () => {
    const keepalive = [RELAY_CONFIG.RELAY_PING_INTERVAL_MS, RELAY_CONFIG.RELAY_PING_TIMEOUT_MS];
    // Short keepalive values for this scenario's relay only: the relay reaps a
    // silent socket after about 4.3 s (24 s in production), so the first rejoin
    // and the first retry are refused and the second retry succeeds.
    RELAY_CONFIG.RELAY_PING_INTERVAL_MS = 300;
    RELAY_CONFIG.RELAY_PING_TIMEOUT_MS = 4000;
    try {
      await restartRelay();
      const { dapp, wallet } = await pairedSession();
      const gaps = [];
      dapp.on('message_gap', (gap) => gaps.push(gap));
      wallet.hold = true;
      const approval = dapp.request(SEND_TX);
      await waitFor(() => wallet.held.length === 1, 'the wallet to hold the request');

      // The relay's socket to the dApp stops hearing from the page and swallows
      // what it writes, and it is never told that the client is gone.
      const clientSocket = dapp.connectionManager.socketClient.socket;
      const serverSocket = relay.io.sockets.sockets.get(clientSocket.id);
      assert.ok(serverSocket, 'the relay socket of the dApp');
      const transport = serverSocket.conn.transport;
      transport.removeAllListeners('close');
      transport.removeAllListeners('error');
      transport.send = () => {
        transport.writable = false;
        setImmediate(() => {
          transport.writable = true;
          transport.emit('drain');
          transport.emit('ready');
        });
      };

      // The approval answer is written into the dead socket and lost to the page.
      await wallet.releaseHeld();
      await sleep(100);
      clientSocket.io.engine.close();

      assert.equal(await approval, TX_HASH, 'the approval resolves by itself');
      assert.ok(
        dapp.events.errors.some((text) => /already connected/.test(String(text))),
        'the relay refused the first rejoin'
      );
      assert.deepEqual(gaps, [], 'nothing was lost');
      assert.equal(dapp.events.disconnect.length, 0, 'no teardown');
      assert.equal(wallet.methods.filter((m) => m === 'qrl_sendTransaction').length, 1);
      assert.equal(dapp.isPaired(), true);
      wallet.close();
    } finally {
      [RELAY_CONFIG.RELAY_PING_INTERVAL_MS, RELAY_CONFIG.RELAY_PING_TIMEOUT_MS] = keepalive;
    }
  },
  REDELIVERY_ON
);

scenario(
  'redelivery (c): the wallet direction: a request written to a detached wallet socket is opened once after the wallet rejoins',
  async () => {
    const { dapp, wallet } = await pairedSession({ redelivery: true });
    assert.notEqual(wallet.delivery.epoch, null, 'the wallet negotiated redelivery');
    // The wallet's socket stops reading: the relay hands the request over and keeps it.
    wallet.socket.removeAllListeners('message');
    const before = wallet.methods.length;
    const hash = dapp.request(SEND_TX);
    await sleep(300);
    assert.equal(wallet.methods.length, before, 'the detached wallet saw nothing');

    await wallet.reconnect();

    assert.equal(await hash, TX_HASH);
    assert.deepEqual(wallet.methods.slice(before), ['qrl_sendTransaction'], 'opened once');
    // A further round trip still works and the wallet never saw the request again.
    assert.equal(await dapp.request(SEND_TX), TX_HASH);
    assert.deepEqual(wallet.methods.slice(before), ['qrl_sendTransaction', 'qrl_sendTransaction']);
    assert.equal(dapp.events.disconnect.length, 0);
    wallet.close();
  },
  REDELIVERY_ON
);

scenario(
  'redelivery (d): a relay restart between two wallet messages: the next message is processed under the new epoch',
  async () => {
    const { dapp, wallet } = await pairedSession();
    assert.equal(await dapp.request(SEND_TX), TX_HASH);
    const statuses = [];
    dapp.on('statusChanged', (status) => statuses.push(status));

    // A crash: every connection ends abruptly, so the client sees a transport
    // close and reconnects by itself (a clean server disconnect would not).
    relayHttp.closeAllConnections();
    await restartRelay();
    await waitFor(() => statuses.length > 0, 'the dApp to notice the restart', 15000);
    await waitFor(
      () => dapp.getStatus() === ConnectionStatus.WAITING,
      `the dApp to rejoin the new relay (statuses ${JSON.stringify(statuses)}, now ${dapp.getStatus()}, errors ${JSON.stringify(dapp.events.errors)})`,
      15000
    );
    await wallet.reconnect();
    await waitFor(() => dapp.getStatus() === ConnectionStatus.CONNECTED, 'CONNECTED', 15000);

    // The wallet's next message is number 1 of a new epoch. A filter that kept
    // the old counter would discard it and this request would never settle.
    assert.equal(await dapp.request(SEND_TX), TX_HASH);
    assert.equal(dapp.events.disconnect.length, 0);
    wallet.close();
  },
  REDELIVERY_ON
);

// ── Run ─────────────────────────────────────────────────────────

const TIMEOUT = setTimeout(() => {
  console.error('E2E RESTORE HARNESS TIMED OUT after 420s');
  process.exit(1);
}, 420000);

await startRelay();
await preflightRelayEnforcesBinding();
console.log('relay preflight: a keyless dApp join on a bound channel is refused');

let failed = 0;
// The scenarios that assert a gap depend on a loss the relay must not repair.
const LOSS_SCENARIO = /lost to a closing page|dropped network loses|lost wallet message on the same socket/;
console.log(`harness relay mode for the file: redelivery ${FILE_MODE}`);
const ONLY = process.env.HARNESS_ONLY ? new RegExp(process.env.HARNESS_ONLY) : null;
for (const { name, run, options } of scenarios) {
  if (ONLY && !ONLY.test(name)) continue;
  storageMap.clear();
  heldLocks.clear();
  relayMode = options.relay ?? (LOSS_SCENARIO.test(name) ? 'off' : FILE_MODE);
  await restartRelay();
  try {
    // A scenario that waits for an answer that never comes fails by itself
    // before the whole-harness timeout is reached.
    let timer;
    const limit = new Promise((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('scenario timed out after 45s')), 45000);
    });
    try {
      await Promise.race([run(), limit]);
    } finally {
      clearTimeout(timer);
    }
    console.log(`PASS ${name}`);
  } catch (err) {
    failed++;
    console.log(`FAIL ${name}\n     ${String(err.message).split('\n').slice(0, 6).join('\n     ')}${process.env.HARNESS_DEBUG ? `\n${err.stack}` : ''}`);
  } finally {
    // End every dApp instance: its rejoin retry, reconnect probe, unresponsive
    // timer and resume listeners must not fire into the next scenario's relay.
    for (const dapp of createdDapps.splice(0)) {
      const manager = dapp.connectionManager;
      manager.clearRejoinRetry();
      manager.clearReconnectProbe();
      manager.clearUnresponsiveTimer();
      dapp.teardownResumeListeners();
      manager.socketClient.disconnect();
    }
  }
}
clearTimeout(TIMEOUT);
console.log(`\n${scenarios.length - failed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
