// showPairingModal(): the one-line integration. Wires a <qrl-pairing-modal>
// to a connect provider using only its public API (getConnectionURI,
// newConnection, disconnect, isMobile, connect/statusChanged events), so
// this package adds no protocol surface.

import { defineQrlPairingModal, isPairingUri, QrlPairingModal } from './element.js';
import { isQrlUiTheme, type QrlUiTheme } from './theme.js';

/**
 * Structural subset of QRLConnectProvider that the modal needs. Kept
 * duck-typed so @qrlwallet/connect stays an optional peer dependency;
 * a compile-time test asserts the real provider satisfies it.
 */
export interface PairingProvider {
  /** Retires any previous pairing and returns a fresh pairing URI. */
  getConnectionURI(): Promise<string>;
  /** Tears down the existing pairing and rotates to a fresh channel/keys. */
  newConnection(): Promise<string>;
  /** Retires the current channel and any unconsumed pairing capability. */
  disconnect(): Promise<void>;
  isMobile(): boolean;
  /** Optional UI theme configured on the provider ('dark', 'light', or 'system'). */
  getTheme?(): QrlUiTheme | undefined;
  on(event: 'connect', listener: (info: { chainId: string }) => void): unknown;
  on(event: 'statusChanged', listener: (status: string) => void): unknown;
  off(event: 'connect', listener: (info: { chainId: string }) => void): unknown;
  off(event: 'statusChanged', listener: (status: string) => void): unknown;
}

export type PairingResult = 'connected' | 'cancelled' | 'redirected';

export interface ShowPairingOptions {
  /** Tear down any existing pairing and rotate channel/keys first. */
  fresh?: boolean;
  /** Shown in the dialog title. Default "MyQRLWallet". */
  walletName?: string;
  /** Get-the-wallet link under the title. Default https://myqrlwallet.com. */
  walletUrl?: string;
  /**
   * Base URL for the "Open web wallet" handoff (the pairing URI travels in
   * the URL fragment). Default https://qrlwallet.com; pass '' to hide the
   * web-wallet action.
   */
  webWalletUrl?: string;
  /**
   * Color theme ('dark', 'light', or 'system'). Overrides `provider.getTheme()`
   * when both are set; defaults to dark when neither is provided.
   */
  theme?: QrlUiTheme;
  /** Where to mount the modal. Default document.body. */
  container?: HTMLElement;
  /**
   * On mobile browsers navigate straight to the qrlconnect:// deep link
   * instead of showing a QR (the wallet app opens in the foreground).
   * Default true.
   */
  mobileRedirect?: boolean;
}

/**
 * Shows the pairing dialog and resolves when the pairing reaches a
 * terminal state: 'connected' (handshake completed), 'cancelled' (user
 * dismissed the dialog), or 'redirected' (mobile deep-link navigation;
 * the page is likely being backgrounded).
 */
export async function showPairingModal(
  provider: PairingProvider,
  options: ShowPairingOptions = {}
): Promise<PairingResult> {
  if (options.theme !== undefined && !isQrlUiTheme(options.theme)) {
    throw new RangeError("showPairingModal theme must be 'dark', 'light', or 'system'");
  }
  const providerTheme = provider.getTheme?.();
  if (providerTheme !== undefined && !isQrlUiTheme(providerTheme)) {
    throw new RangeError("PairingProvider getTheme() must return 'dark', 'light', or 'system'");
  }
  const resolvedTheme = options.theme ?? providerTheme;

  const uri =
    options.fresh === true ? await provider.newConnection() : await provider.getConnectionURI();

  if ((options.mobileRedirect ?? true) && provider.isMobile()) {
    // Never navigate to anything but the wallet's own scheme; a URI this
    // malformed means the provider is broken, so fail loudly.
    if (!isPairingUri(uri)) {
      throw new Error('refusing to redirect: pairing URI does not use the qrlconnect: scheme');
    }
    window.location.href = uri;
    return 'redirected';
  }

  defineQrlPairingModal();
  const modal = new QrlPairingModal();
  modal.setAttribute('uri', uri);
  if (resolvedTheme !== undefined) modal.setAttribute('theme', resolvedTheme);
  if (options.walletName !== undefined) modal.setAttribute('wallet-name', options.walletName);
  if (options.walletUrl !== undefined) modal.setAttribute('wallet-url', options.walletUrl);
  if (options.webWalletUrl !== undefined) {
    modal.setAttribute('web-wallet-url', options.webWalletUrl);
  }
  const container = options.container ?? document.body;

  return new Promise<PairingResult>((resolve) => {
    let settled = false;
    let cancellationInFlight = false;

    const onStatus = (status: string): void => {
      modal.setAttribute('status', status);
    };
    const onConnect = (): void => {
      finish('connected');
    };

    function finish(result: PairingResult): void {
      if (settled) return;
      settled = true;
      provider.off('connect', onConnect);
      provider.off('statusChanged', onStatus);
      modal.remove();
      resolve(result);
    }

    modal.addEventListener('qrl-cancel', () => {
      if (settled || cancellationInFlight) return;
      cancellationInFlight = true;
      modal.setAttribute('status', 'cancelling...');
      void provider
        .disconnect()
        .then(() => {
          finish('cancelled');
        })
        .catch((err: unknown) => {
          cancellationInFlight = false;
          if (!settled) {
            modal.setAttribute(
              'status',
              err instanceof Error ? err.message : 'could not retire the pairing'
            );
          }
        });
    });
    modal.addEventListener('qrl-new-connection', () => {
      modal.setAttribute('status', 'rotating…');
      void provider
        .newConnection()
        .then((fresh) => {
          if (!settled) modal.setAttribute('uri', fresh);
        })
        .catch((err: unknown) => {
          if (!settled) {
            modal.setAttribute(
              'status',
              err instanceof Error ? err.message : 'could not rotate the connection'
            );
          }
        });
    });

    provider.on('statusChanged', onStatus);
    provider.on('connect', onConnect);
    container.appendChild(modal);
  });
}
