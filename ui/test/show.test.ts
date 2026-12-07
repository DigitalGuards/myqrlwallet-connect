import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import type { QRLConnectProvider } from '@qrlwallet/connect';
import { showPairingModal, type PairingProvider } from '../src/show.js';
import { QRL_PAIRING_MODAL_TAG } from '../src/element.js';

import type { QrlUiTheme } from '../src/theme.js';

interface PairingEvents {
  connect: { chainId: string };
  statusChanged: string;
}

class FakeProvider implements PairingProvider {
  uri = 'qrlconnect://pair?cid=first';
  mobile = false;
  theme: QrlUiTheme | undefined = undefined;
  activeUris = new Set<string>();
  private readonly listeners: {
    [Event in keyof PairingEvents]: Set<(value: PairingEvents[Event]) => void>;
  } = {
    connect: new Set(),
    statusChanged: new Set(),
  };

  getConnectionURI(): Promise<string> {
    this.activeUris.clear();
    this.activeUris.add(this.uri);
    return Promise.resolve(this.uri);
  }

  newConnection(): Promise<string> {
    this.uri = 'qrlconnect://pair?cid=rotated';
    this.activeUris.clear();
    this.activeUris.add(this.uri);
    return Promise.resolve(this.uri);
  }

  disconnect(): Promise<void> {
    this.activeUris.clear();
    return Promise.resolve();
  }

  isMobile(): boolean {
    return this.mobile;
  }

  getTheme(): QrlUiTheme | undefined {
    return this.theme;
  }

  on<Event extends keyof PairingEvents>(
    event: Event,
    listener: (value: PairingEvents[Event]) => void
  ): this {
    this.listeners[event].add(listener);
    return this;
  }

  off<Event extends keyof PairingEvents>(
    event: Event,
    listener: (value: PairingEvents[Event]) => void
  ): this {
    this.listeners[event].delete(listener);
    return this;
  }

  emit<Event extends keyof PairingEvents>(event: Event, value: PairingEvents[Event]): void {
    for (const listener of this.listeners[event]) listener(value);
  }

  listenerCount(event: keyof PairingEvents): number {
    return this.listeners[event].size;
  }
}

const flush = async (): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, 20));
};

const findModal = (): Element | null => document.querySelector(QRL_PAIRING_MODAL_TAG);

describe('showPairingModal', () => {
  it('accepts the SDK provider interface', () => {
    // Compile-time contract enforced by `npm run typecheck` and `typecheck:test`.
    expectTypeOf<QRLConnectProvider>().toExtend<PairingProvider>();
  });

  beforeEach(() => {
    document.body.innerHTML = '';
  });

  afterEach(() => {
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('mounts the modal with the provider URI and resolves on connect', async () => {
    const provider = new FakeProvider();
    const result = showPairingModal(provider);
    await flush();
    const modal = findModal();
    expect(modal?.getAttribute('uri')).toBe('qrlconnect://pair?cid=first');
    provider.emit('connect', { chainId: '0x539' });
    await expect(result).resolves.toBe('connected');
    expect(findModal()).toBeNull();
    expect(provider.listenerCount('connect')).toBe(0);
    expect(provider.listenerCount('statusChanged')).toBe(0);
  });

  it('reflects statusChanged events on the modal', async () => {
    const provider = new FakeProvider();
    const result = showPairingModal(provider);
    await flush();
    provider.emit('statusChanged', 'waiting');
    expect(findModal()?.getAttribute('status')).toBe('waiting');
    provider.emit('connect', { chainId: '0x539' });
    await result;
  });

  it('resolves cancelled when the user dismisses the dialog', async () => {
    const provider = new FakeProvider();
    const disconnect = vi.spyOn(provider, 'disconnect');
    const result = showPairingModal(provider);
    await flush();
    const oldUri = provider.uri;
    expect(provider.activeUris.has(oldUri)).toBe(true);
    findModal()?.dispatchEvent(new CustomEvent('qrl-cancel'));
    await expect(result).resolves.toBe('cancelled');
    expect(disconnect).toHaveBeenCalledOnce();
    expect(provider.activeUris.has(oldUri)).toBe(false);
    expect(findModal()).toBeNull();
  });

  it('waits for channel retirement before resolving cancellation', async () => {
    const provider = new FakeProvider();
    let finishRetirement!: () => void;
    vi.spyOn(provider, 'disconnect').mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishRetirement = () => {
            provider.activeUris.clear();
            resolve();
          };
        })
    );
    const settled = vi.fn();
    const result = showPairingModal(provider);
    void result.then(settled);
    await flush();

    findModal()?.dispatchEvent(new CustomEvent('qrl-cancel'));
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();
    expect(findModal()).not.toBeNull();

    finishRetirement();
    await expect(result).resolves.toBe('cancelled');
    expect(settled).toHaveBeenCalledWith('cancelled');
  });

  it('rotates the URI on qrl-new-connection', async () => {
    const provider = new FakeProvider();
    const result = showPairingModal(provider);
    await flush();
    findModal()?.dispatchEvent(new CustomEvent('qrl-new-connection'));
    await flush();
    expect(findModal()?.getAttribute('uri')).toBe('qrlconnect://pair?cid=rotated');
    provider.emit('connect', { chainId: '0x539' });
    await result;
  });

  it('starts from a fresh connection when options.fresh is set', async () => {
    const provider = new FakeProvider();
    const spy = vi.spyOn(provider, 'newConnection');
    const result = showPairingModal(provider, { fresh: true });
    await flush();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(findModal()?.getAttribute('uri')).toBe('qrlconnect://pair?cid=rotated');
    provider.emit('connect', { chainId: '0x539' });
    await result;
  });

  it('resolves cancelled when the modal is removed from the DOM externally', async () => {
    const provider = new FakeProvider();
    const result = showPairingModal(provider);
    await flush();
    const modal = findModal();
    if (!(modal instanceof HTMLElement)) throw new Error('modal not mounted');
    modal.remove();
    await expect(result).resolves.toBe('cancelled');
    expect(provider.listenerCount('connect')).toBe(0);
    expect(provider.listenerCount('statusChanged')).toBe(0);
  });

  it('refuses the mobile redirect for a non-qrlconnect URI', async () => {
    const provider = new FakeProvider();
    provider.uri = 'javascript:alert(1)';
    provider.mobile = true;
    await expect(showPairingModal(provider)).rejects.toThrow('qrlconnect: scheme');
    expect(findModal()).toBeNull();
  });

  it('shows the modal on mobile when mobileRedirect is disabled', async () => {
    const provider = new FakeProvider();
    provider.mobile = true;
    const result = showPairingModal(provider, { mobileRedirect: false });
    await flush();
    expect(findModal()).not.toBeNull();
    provider.emit('connect', { chainId: '0x539' });
    await expect(result).resolves.toBe('connected');
  });

  it('passes wallet branding options through to the element', async () => {
    const provider = new FakeProvider();
    const result = showPairingModal(provider, {
      walletName: 'TestWallet',
      walletUrl: 'https://example.org',
    });
    await flush();
    expect(findModal()?.getAttribute('wallet-name')).toBe('TestWallet');
    expect(findModal()?.getAttribute('wallet-url')).toBe('https://example.org');
    provider.emit('connect', { chainId: '0x539' });
    await result;
  });

  it('passes webWalletUrl through, including the empty-string opt-out', async () => {
    const provider = new FakeProvider();
    const result = showPairingModal(provider, { webWalletUrl: '' });
    await flush();
    expect(findModal()?.getAttribute('web-wallet-url')).toBe('');
    provider.emit('connect', { chainId: '0x539' });
    await result;
  });

  it('forwards theme from provider.getTheme() and lets options.theme override it', async () => {
    const provider = new FakeProvider();
    provider.theme = 'light';
    const first = showPairingModal(provider);
    await flush();
    expect(findModal()?.getAttribute('theme')).toBe('light');
    provider.emit('connect', { chainId: '0x539' });
    await first;

    const second = showPairingModal(provider, { theme: 'dark' });
    await flush();
    expect(findModal()?.getAttribute('theme')).toBe('dark');
    provider.emit('connect', { chainId: '0x539' });
    await second;
  });
});
