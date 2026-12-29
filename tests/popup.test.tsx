// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PopupApp } from '../src/popup/PopupApp.js';
import { THEME_STORAGE_KEY } from '../src/shared/theme.js';
import type { PopupState, PopupToBackgroundMessage } from '../src/shared/types.js';

function createState(overrides?: Partial<PopupState>): PopupState {
  return {
    enabled: true,
    dnrSyncFailed: false,
    allowlist: ['example.com'],
    totalBlockedCount: 42,
    currentTab: {
      tabId: 7,
      hostname: 'news.example.com',
      supported: true,
      allowlisted: true,
      networkBlocked: 3,
      cosmeticHidden: 2,
      detailedLoggingAvailable: true,
      topBlockedDomains: [{ label: 'doubleclick.net', category: 'global_ad', count: 3 }],
      topCosmeticSelectors: [{ selector: 'ins.adsbygoogle', count: 2 }],
    },
    ...overrides,
  };
}

let container: HTMLDivElement | null = null;
let root: Root | null = null;

async function renderPopup(search = ''): Promise<void> {
  if (root) {
    await act(async () => {
      root?.unmount();
    });
  }
  document.body.innerHTML = '';
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<PopupApp search={search} />);
  });
}

describe('popup UI', () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    window.localStorage.clear();
    delete document.documentElement.dataset.theme;
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    container = null;
    vi.unstubAllGlobals();
  });

  it('renders state, handles toggles, shows reload banner, and toggles dark/light theme', async () => {
    let state = createState();
    const sendMessage = vi.fn(async (msg: PopupToBackgroundMessage) => {
      if (msg.type === 'REMOVE_ALLOWLIST_DOMAIN') {
        state = createState({
          allowlist: [],
          currentTab: { ...state.currentTab, allowlisted: false },
        });
      } else if (msg.type === 'SET_GLOBAL_ENABLED') {
        state = createState({ enabled: msg.enabled });
      }
      return state;
    });
    const tabsCreate = vi.fn(async () => undefined);

    vi.stubGlobal('chrome', {
      runtime: {
        sendMessage,
        getURL: (p: string) => `chrome-extension://ext-id-123/${p}`,
      },
      tabs: {
        reload: vi.fn(async () => undefined),
        create: tabsCreate,
      },
    });

    await renderPopup('?tabId=7');

    expect(sendMessage).toHaveBeenCalledWith({ type: 'GET_POPUP_STATE', tabId: 7 });
    expect(document.getElementById('status-badge')?.textContent).toContain('このサイトを許可中');
    expect(document.getElementById('site-hint')?.textContent).toContain('サブドメイン含む');
    expect(document.getElementById('current-domain')?.textContent).toBe('news.example.com');
    expect(document.getElementById('page-blocked-total')?.textContent).toBe('5');
    expect(document.getElementById('total-blocked-count')?.textContent).toBe('42');
    expect(document.getElementById('blocked-preview-list')?.textContent).toContain('doubleclick.net');
    expect(document.getElementById('blocked-preview-list')?.textContent).toContain('ins.adsbygoogle');

    // Theme defaults to dark (no data-theme) and toggles to light + persists
    expect(document.documentElement.dataset.theme).toBeUndefined();
    const themeBtn = document.getElementById('theme-toggle-btn') as HTMLButtonElement;
    await act(async () => {
      themeBtn.click();
    });
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe('light');

    await act(async () => {
      themeBtn.click();
    });
    expect(document.documentElement.dataset.theme).toBeUndefined();
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe('dark');

    await act(async () => {
      document.getElementById('open-logs-btn')?.click();
    });
    await vi.waitFor(() => {
      expect(tabsCreate).toHaveBeenCalledWith({
        url: 'chrome-extension://ext-id-123/logs/index.html?tabId=7',
      });
    });

    const removeBtn = document.querySelector<HTMLButtonElement>('.remove-btn');
    expect(removeBtn).not.toBeNull();
    await act(async () => {
      removeBtn?.click();
    });
    await vi.waitFor(() => {
      expect(document.getElementById('status-badge')?.textContent).toContain('保護中');
    });
    expect(document.getElementById('reload-banner')?.classList.contains('hidden')).toBe(false);
  });

  it('escapes untrusted strings against XSS and renders fallback, sync-failed, and unsupported states', async () => {
    const xssPayload = '<img src=x onerror=alert(1)><script>alert(1)</script>';

    vi.stubGlobal('chrome', {
      runtime: {
        sendMessage: vi.fn(async () =>
          createState({
            dnrSyncFailed: true,
            allowlist: [xssPayload],
            currentTab: {
              tabId: 7,
              hostname: xssPayload,
              supported: true,
              allowlisted: false,
              networkBlocked: 2,
              cosmeticHidden: 0,
              detailedLoggingAvailable: false,
              topBlockedDomains: [],
              topCosmeticSelectors: [{ selector: xssPayload, count: 1 }],
            },
          }),
        ),
        getURL: (p: string) => `chrome-extension://ext-id-123/${p}`,
      },
      tabs: { reload: vi.fn(async () => undefined), create: vi.fn(async () => undefined) },
    });

    await renderPopup('?tabId=7');

    expect(document.querySelectorAll('img')).toHaveLength(0);
    expect(document.querySelectorAll('script')).toHaveLength(0);
    expect(document.getElementById('status-badge')?.textContent).toContain('ルール未適用');
    expect(document.getElementById('current-domain')?.textContent).toBe(xssPayload);
    expect(document.getElementById('allowlist-items')?.textContent).toContain(xssPayload);

    vi.stubGlobal('chrome', {
      runtime: {
        sendMessage: vi.fn(async () =>
          createState({
            currentTab: {
              tabId: 7,
              hostname: 'example.com',
              supported: true,
              allowlisted: false,
              networkBlocked: 3,
              cosmeticHidden: 0,
              detailedLoggingAvailable: false,
              topBlockedDomains: [],
              topCosmeticSelectors: [],
            },
          }),
        ),
        getURL: (p: string) => `chrome-extension://ext-id-123/${p}`,
      },
      tabs: { reload: vi.fn(async () => undefined), create: vi.fn(async () => undefined) },
    });

    await renderPopup('?tabId=7');
    expect(document.getElementById('blocked-preview-empty')?.textContent).toContain(
      '詳細ログの取得が制限されています',
    );

    vi.stubGlobal('chrome', {
      runtime: {
        sendMessage: vi.fn(async () =>
          createState({
            currentTab: {
              tabId: null,
              hostname: null,
              supported: false,
              allowlisted: false,
              networkBlocked: 0,
              cosmeticHidden: 0,
              detailedLoggingAvailable: true,
              topBlockedDomains: [],
              topCosmeticSelectors: [],
            },
          }),
        ),
        getURL: (p: string) => `chrome-extension://ext-id-123/${p}`,
      },
      tabs: { reload: vi.fn(async () => undefined), create: vi.fn(async () => undefined) },
    });

    await renderPopup();
    expect(document.getElementById('blocked-preview-empty')?.textContent).toBe('対象外のページです');
  });

  it('disables reset button, hides reload banner on failed toggle, and drops out-of-order responses', async () => {
    let resolveSlowToggle!: (val: PopupState) => void;
    let shouldFailToggle = true;

    vi.stubGlobal('chrome', {
      runtime: {
        sendMessage: vi.fn((msg: PopupToBackgroundMessage) => {
          if (msg.type === 'GET_POPUP_STATE') {
            return Promise.resolve(
              createState({
                allowlist: [],
                currentTab: { ...createState().currentTab, allowlisted: false },
              }),
            );
          }
          if (msg.type === 'TOGGLE_ALLOWLIST') {
            if (shouldFailToggle) {
              return Promise.resolve({ error: 'FAIL' });
            }
            return new Promise<PopupState>((resolve) => {
              resolveSlowToggle = resolve;
            });
          }
          if (msg.type === 'RESET_TOTAL_COUNT') {
            return Promise.resolve(createState({ totalBlockedCount: 0, allowlist: [] }));
          }
          return Promise.resolve(createState());
        }),
        getURL: (p: string) => `chrome-extension://ext-id-123/${p}`,
      },
      tabs: { reload: vi.fn(async () => undefined), create: vi.fn(async () => undefined) },
    });

    await renderPopup('?tabId=7');
    const allowlistToggle = document.getElementById('allowlist-toggle') as HTMLInputElement;
    expect((document.getElementById('reset-total-btn') as HTMLButtonElement).disabled).toBe(false);

    // Failed toggle must show error, disable reset button, and keep reload banner hidden
    await act(async () => {
      allowlistToggle.click();
    });
    await vi.waitFor(() => {
      expect(document.getElementById('status-badge')?.textContent).toContain('通信エラー');
    });
    expect((document.getElementById('reset-total-btn') as HTMLButtonElement).disabled).toBe(true);
    expect(document.getElementById('reload-banner')?.classList.contains('hidden')).toBe(true);

    // Out-of-order response: slow TOGGLE_ALLOWLIST resolving after fast RESET_TOTAL_COUNT must be ignored
    shouldFailToggle = false;
    await renderPopup('?tabId=7');
    const slowToggle = document.getElementById('allowlist-toggle') as HTMLInputElement;
    const resetBtn = document.getElementById('reset-total-btn') as HTMLButtonElement;

    await act(async () => {
      slowToggle.click();
    });
    await act(async () => {
      resetBtn.click();
    });
    await vi.waitFor(() => {
      expect(document.getElementById('total-blocked-count')?.textContent).toBe('0');
    });

    await act(async () => {
      resolveSlowToggle(createState({ totalBlockedCount: 999 }));
    });
    expect(document.getElementById('total-blocked-count')?.textContent).toBe('0');
    expect(document.getElementById('reload-banner')?.classList.contains('hidden')).toBe(true);
  });
});
