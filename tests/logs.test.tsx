// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LogsApp } from '../src/logs/LogsApp.js';
import { THEME_STORAGE_KEY } from '../src/shared/theme.js';
import type { PopupToBackgroundMessage, TabBlockLogsState } from '../src/shared/types.js';

const tab7State: TabBlockLogsState = {
  enabled: true,
  dnrSyncFailed: false,
  detailedLoggingAvailable: true,
  tabId: 7,
  hostname: 'news.example.com',
  supported: true,
  allowlisted: false,
  networkBlocked: 2,
  cosmeticHidden: 3,
  networkLogs: [
    {
      id: '1',
      timestamp: 1700000000000,
      ruleId: 1,
      category: 'global_ad',
      ruleLabel: 'doubleclick.net',
      host: 'doubleclick.net',
      displayUrl: 'https://doubleclick.net',
      resourceType: 'script',
      source: 'debug',
    },
    {
      id: '2',
      timestamp: 1700000001000,
      ruleId: 80,
      category: 'tracker',
      ruleLabel: 'google-analytics.com',
      host: 'google-analytics.com',
      displayUrl: 'https://google-analytics.com',
      resourceType: 'xmlhttprequest',
      source: 'debug',
    },
  ],
  cosmeticDetails: [
    { selector: 'ins.adsbygoogle', count: 2 },
    { selector: '.ad-banner', count: 1 },
  ],
  openTabs: [
    { tabId: 7, title: 'News', hostname: 'news.example.com', blockedTotal: 5 },
    { tabId: 9, title: 'Blog', hostname: 'blog.example.jp', blockedTotal: 1 },
  ],
};

const tab9State: TabBlockLogsState = {
  ...tab7State,
  tabId: 9,
  hostname: 'blog.example.jp',
  networkBlocked: 1,
  cosmeticHidden: 0,
  networkLogs: [
    {
      id: '3',
      timestamp: 1700000002000,
      ruleId: 40,
      category: 'japan_ad',
      ruleLabel: 'microad.jp',
      host: 'microad.jp',
      displayUrl: 'https://microad.jp',
      resourceType: 'script',
      source: 'debug',
    },
  ],
  cosmeticDetails: [],
};

let container: HTMLDivElement | null = null;
let root: Root | null = null;

async function renderLogs(search = ''): Promise<void> {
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
    root?.render(<LogsApp search={search} />);
  });
}

function setSelectValue(el: HTMLSelectElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

function setInputValue(el: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('blocked logs detail page', () => {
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

  it('loads tab logs, filters by category and search, switches tabs, and toggles theme', async () => {
    const sendMessage = vi.fn(async (msg: PopupToBackgroundMessage) => {
      if (msg.type === 'GET_TAB_BLOCK_LOGS') {
        return msg.tabId === 9 ? tab9State : tab7State;
      }
      throw new Error(`Unexpected message: ${msg.type}`);
    });

    vi.stubGlobal('chrome', {
      runtime: { sendMessage },
    });

    await renderLogs('?tabId=7');

    expect(sendMessage).toHaveBeenCalledWith({ type: 'GET_TAB_BLOCK_LOGS', tabId: 7 });
    expect(document.getElementById('log-domain')?.textContent).toBe('news.example.com');
    expect(document.querySelectorAll('#network-log-list tr')).toHaveLength(2);
    expect(document.querySelectorAll('#cosmetic-detail-list li')).toHaveLength(2);

    const themeBtn = document.getElementById('theme-toggle-btn') as HTMLButtonElement;
    expect(document.documentElement.dataset.theme).toBeUndefined();
    await act(async () => {
      themeBtn.click();
    });
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe('light');

    const categoryFilter = document.getElementById('category-filter') as HTMLSelectElement;
    await act(async () => {
      setSelectValue(categoryFilter, 'tracker');
    });
    expect(document.querySelectorAll('#network-log-list tr')).toHaveLength(1);
    expect(document.getElementById('network-log-list')?.textContent).toContain('google-analytics.com');
    expect(document.getElementById('cosmetic-section')?.classList.contains('hidden')).toBe(true);

    await act(async () => {
      setSelectValue(categoryFilter, 'cosmetic');
    });
    expect(document.getElementById('network-section')?.classList.contains('hidden')).toBe(true);
    expect(document.getElementById('cosmetic-section')?.classList.contains('hidden')).toBe(false);

    const searchInput = document.getElementById('search-input') as HTMLInputElement;
    await act(async () => {
      setInputValue(searchInput, 'adsbygoogle');
    });
    expect(document.querySelectorAll('#cosmetic-detail-list li')).toHaveLength(1);

    await act(async () => {
      setSelectValue(categoryFilter, 'all');
      setInputValue(searchInput, '');
    });

    const tabSelect = document.getElementById('tab-select') as HTMLSelectElement;
    await act(async () => {
      setSelectValue(tabSelect, '9');
    });

    await vi.waitFor(() => {
      expect(document.getElementById('log-domain')?.textContent).toBe('blog.example.jp');
    });
    expect(document.getElementById('network-log-list')?.textContent).toContain('microad.jp');
  });

  it('escapes XSS, clears stale logs after failed tab switch, and drops out-of-order responses (L6)', async () => {
    const xssPayload = '<img src=x onerror=alert(1)><script>alert(1)</script>';

    vi.stubGlobal('chrome', {
      runtime: {
        sendMessage: vi.fn(async () => ({
          ...tab7State,
          dnrSyncFailed: true,
          detailedLoggingAvailable: false,
          hostname: xssPayload,
          networkLogs: [
            {
              id: 'xss',
              timestamp: 1700000000000,
              ruleId: 1,
              category: 'global_ad',
              ruleLabel: xssPayload,
              host: xssPayload,
              displayUrl: xssPayload,
              resourceType: 'script',
              source: 'matched_rules',
            },
          ],
          cosmeticDetails: [{ selector: xssPayload, count: 1 }],
          openTabs: [
            { tabId: 7, title: xssPayload, hostname: xssPayload, blockedTotal: 2 },
          ],
        })),
      },
    });

    await renderLogs('?tabId=7');

    expect(document.querySelectorAll('img')).toHaveLength(0);
    expect(document.querySelectorAll('script')).toHaveLength(0);
    expect(document.getElementById('log-status-badge')?.textContent).toContain('ルール未適用');
    expect(document.getElementById('fallback-notice')?.classList.contains('hidden')).toBe(false);

    // Tab switch failure must clear old logs so searching afterwards never re-displays them
    let shouldFailTab9 = true;
    let resolveSlowTab7!: (val: TabBlockLogsState) => void;
    vi.stubGlobal('chrome', {
      runtime: {
        sendMessage: vi.fn(async (msg: PopupToBackgroundMessage) => {
          if (msg.type === 'GET_TAB_BLOCK_LOGS' && msg.tabId === 9 && shouldFailTab9) {
            return { error: 'TAB_ERROR' };
          }
          if (msg.type === 'GET_TAB_BLOCK_LOGS' && msg.tabId === 7) {
            return tab7State;
          }
          return tab9State;
        }),
      },
    });

    await renderLogs('?tabId=7');
    expect(document.querySelectorAll('#network-log-list tr')).toHaveLength(2);

    const tabSelect = document.getElementById('tab-select') as HTMLSelectElement;
    await act(async () => {
      setSelectValue(tabSelect, '9');
    });
    await vi.waitFor(() => {
      expect(document.getElementById('log-status-badge')?.textContent).toContain('通信エラー');
    });

    const searchInput = document.getElementById('search-input') as HTMLInputElement;
    await act(async () => {
      setInputValue(searchInput, 'doubleclick');
    });
    expect(document.querySelectorAll('#network-log-list tr')).toHaveLength(0);

    // Out-of-order response discarding: slow tab 7 response arriving after fast tab 9 must be ignored
    shouldFailTab9 = false;
    vi.stubGlobal('chrome', {
      runtime: {
        sendMessage: vi.fn((msg: PopupToBackgroundMessage) => {
          if (msg.type === 'GET_TAB_BLOCK_LOGS' && msg.tabId === 7) {
            return new Promise<TabBlockLogsState>((resolve) => {
              resolveSlowTab7 = resolve;
            });
          }
          return Promise.resolve(tab9State);
        }),
      },
    });

    await renderLogs('?tabId=7');
    const refreshSelect = document.getElementById('tab-select') as HTMLSelectElement;
    const opt9 = document.createElement('option');
    opt9.value = '9';
    refreshSelect.appendChild(opt9);
    await act(async () => {
      setSelectValue(refreshSelect, '9');
    });

    await vi.waitFor(() => {
      expect(document.getElementById('log-domain')?.textContent).toBe('blog.example.jp');
    });
    await act(async () => {
      resolveSlowTab7(tab7State);
    });
    expect(document.getElementById('log-domain')?.textContent).toBe('blog.example.jp');

    // Loading state while switching tabs clears heading and counters immediately
    let resolveTab9Pending!: (val: TabBlockLogsState) => void;
    vi.stubGlobal('chrome', {
      runtime: {
        sendMessage: vi.fn((msg: PopupToBackgroundMessage) => {
          if (msg.type === 'GET_TAB_BLOCK_LOGS' && msg.tabId === 9) {
            return new Promise<TabBlockLogsState>((resolve) => {
              resolveTab9Pending = resolve;
            });
          }
          return Promise.resolve(tab7State);
        }),
      },
    });

    await renderLogs('?tabId=7');
    expect(document.getElementById('log-domain')?.textContent).toBe('news.example.com');
    const pendingSelect = document.getElementById('tab-select') as HTMLSelectElement;
    await act(async () => {
      setSelectValue(pendingSelect, '9');
    });
    expect(document.getElementById('log-domain')?.textContent).toBe('-');
    expect(document.getElementById('log-total-count')?.textContent).toBe('0');
    expect(document.getElementById('log-status-badge')?.textContent).toContain('読み込み中...');

    await act(async () => {
      resolveTab9Pending(tab9State);
    });
    await vi.waitFor(() => {
      expect(document.getElementById('log-domain')?.textContent).toBe('blog.example.jp');
    });
  });

  it('shows placeholder and clears stale tabId URL when refreshed tab has been closed', async () => {
    let tab7Closed = false;
    window.history.replaceState(null, '', '/logs/index.html?tabId=7');

    vi.stubGlobal('chrome', {
      runtime: {
        sendMessage: vi.fn(async (msg: PopupToBackgroundMessage) => {
          if (msg.type === 'GET_TAB_BLOCK_LOGS' && msg.tabId === 7 && tab7Closed) {
            return {
              ...tab7State,
              tabId: null,
              hostname: null,
              supported: false,
              networkBlocked: 0,
              cosmeticHidden: 0,
              networkLogs: [],
              cosmeticDetails: [],
              openTabs: [{ tabId: 9, title: 'Blog', hostname: 'blog.example.jp', blockedTotal: 1 }],
            };
          }
          if (msg.type === 'GET_TAB_BLOCK_LOGS' && msg.tabId === 9) {
            return {
              ...tab9State,
              openTabs: [{ tabId: 9, title: 'Blog', hostname: 'blog.example.jp', blockedTotal: 1 }],
            };
          }
          return tab7State;
        }),
      },
    });

    await renderLogs('?tabId=7');
    expect(document.getElementById('log-domain')?.textContent).toBe('news.example.com');

    tab7Closed = true;
    await act(async () => {
      (document.getElementById('refresh-btn') as HTMLButtonElement).click();
    });

    await vi.waitFor(() => {
      expect(document.getElementById('log-domain')?.textContent).toBe('対象外のページ');
    });
    const tabSelect = document.getElementById('tab-select') as HTMLSelectElement;
    expect(tabSelect.value).toBe('');
    expect(window.location.search).toBe('');

    // Selecting the sole remaining tab must work cleanly and update URL
    await act(async () => {
      setSelectValue(tabSelect, '9');
    });
    await vi.waitFor(() => {
      expect(document.getElementById('log-domain')?.textContent).toBe('blog.example.jp');
    });
    expect(window.location.search).toBe('?tabId=9');
  });
});
