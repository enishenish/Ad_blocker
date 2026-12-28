// @vitest-environment happy-dom
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { initLogsPage } from '../src/logs/main.js';
import { PopupToBackgroundMessage, TabBlockLogsState } from '../src/shared/types.js';

const logsHtml = fs.readFileSync(
  path.resolve(process.cwd(), 'src/logs/index.html'),
  'utf8',
);

function loadLogsBody(): void {
  const match = logsHtml.match(/<body>([\s\S]*)<\/body>/i);
  const bodyMarkup = match ? match[1].replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '') : '';
  document.body.innerHTML = bodyMarkup;
}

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

describe('blocked logs detail page', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('loads tab logs, filters by category and search, and switches tabs', async () => {
    loadLogsBody();

    const sendMessage = vi.fn(async (msg: PopupToBackgroundMessage) => {
      if (msg.type === 'GET_TAB_BLOCK_LOGS') {
        return msg.tabId === 9 ? tab9State : tab7State;
      }
      throw new Error(`Unexpected message: ${msg.type}`);
    });

    vi.stubGlobal('chrome', {
      runtime: { sendMessage },
    });

    await initLogsPage(document, '?tabId=7');

    expect(sendMessage).toHaveBeenCalledWith({ type: 'GET_TAB_BLOCK_LOGS', tabId: 7 });
    expect(document.getElementById('log-domain')?.textContent).toBe('news.example.com');
    expect(document.querySelectorAll('#network-log-list tr')).toHaveLength(2);
    expect(document.querySelectorAll('#cosmetic-detail-list li')).toHaveLength(2);

    const categoryFilter = document.getElementById('category-filter') as HTMLSelectElement;
    categoryFilter.value = 'tracker';
    categoryFilter.dispatchEvent(new Event('change'));
    expect(document.querySelectorAll('#network-log-list tr')).toHaveLength(1);
    expect(document.getElementById('network-log-list')?.textContent).toContain('google-analytics.com');
    expect(document.getElementById('cosmetic-section')?.classList.contains('hidden')).toBe(true);

    categoryFilter.value = 'cosmetic';
    categoryFilter.dispatchEvent(new Event('change'));
    expect(document.getElementById('network-section')?.classList.contains('hidden')).toBe(true);
    expect(document.getElementById('cosmetic-section')?.classList.contains('hidden')).toBe(false);

    const searchInput = document.getElementById('search-input') as HTMLInputElement;
    searchInput.value = 'adsbygoogle';
    searchInput.dispatchEvent(new Event('input'));
    expect(document.querySelectorAll('#cosmetic-detail-list li')).toHaveLength(1);

    categoryFilter.value = 'all';
    categoryFilter.dispatchEvent(new Event('change'));
    searchInput.value = '';
    searchInput.dispatchEvent(new Event('input'));

    const tabSelect = document.getElementById('tab-select') as HTMLSelectElement;
    tabSelect.value = '9';
    tabSelect.dispatchEvent(new Event('change'));

    await vi.waitFor(() => {
      expect(document.getElementById('log-domain')?.textContent).toBe('blog.example.jp');
    });
    expect(document.getElementById('network-log-list')?.textContent).toContain('microad.jp');
  });

  it('escapes XSS, clears stale logs after failed tab switch, and drops out-of-order responses (L6)', async () => {
    loadLogsBody();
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

    await initLogsPage(document, '?tabId=7');

    expect(document.querySelectorAll('img')).toHaveLength(0);
    expect(document.querySelectorAll('script')).toHaveLength(0);
    expect(document.getElementById('log-status-badge')?.textContent).toBe('ルール未適用');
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

    loadLogsBody();
    await initLogsPage(document, '?tabId=7');
    expect(document.querySelectorAll('#network-log-list tr')).toHaveLength(2);

    const tabSelect = document.getElementById('tab-select') as HTMLSelectElement;
    tabSelect.value = '9';
    tabSelect.dispatchEvent(new Event('change'));
    await vi.waitFor(() => {
      expect(document.getElementById('log-status-badge')?.textContent).toBe('通信エラー');
    });

    const searchInput = document.getElementById('search-input') as HTMLInputElement;
    searchInput.value = 'doubleclick';
    searchInput.dispatchEvent(new Event('input'));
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

    loadLogsBody();
    const initialLoad = initLogsPage(document, '?tabId=7');
    const refreshSelect = document.getElementById('tab-select') as HTMLSelectElement;
    const opt9 = document.createElement('option');
    opt9.value = '9';
    refreshSelect.appendChild(opt9);
    refreshSelect.value = '9';
    refreshSelect.dispatchEvent(new Event('change'));

    await vi.waitFor(() => {
      expect(document.getElementById('log-domain')?.textContent).toBe('blog.example.jp');
    });
    resolveSlowTab7(tab7State);
    await initialLoad;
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

    loadLogsBody();
    await initLogsPage(document, '?tabId=7');
    expect(document.getElementById('log-domain')?.textContent).toBe('news.example.com');
    const pendingSelect = document.getElementById('tab-select') as HTMLSelectElement;
    pendingSelect.value = '9';
    pendingSelect.dispatchEvent(new Event('change'));
    expect(document.getElementById('log-domain')?.textContent).toBe('-');
    expect(document.getElementById('log-total-count')?.textContent).toBe('0');
    expect(document.getElementById('log-status-badge')?.textContent).toBe('読み込み中...');

    resolveTab9Pending(tab9State);
    await vi.waitFor(() => {
      expect(document.getElementById('log-domain')?.textContent).toBe('blog.example.jp');
    });
  });
});
