// UI theme values shared across the pairing modal, the approval hint, and
// DOM-free subpaths. No browser globals so Node and SSR callers can import it.

export type QrlUiTheme = 'dark' | 'light' | 'system';

export const QRL_UI_THEMES: readonly QrlUiTheme[] = ['dark', 'light', 'system'];

export function isQrlUiTheme(value: unknown): value is QrlUiTheme {
  return QRL_UI_THEMES.some((theme) => theme === value);
}
