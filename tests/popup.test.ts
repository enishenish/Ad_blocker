// @vitest-environment happy-dom
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { initPopup } from '../src/popup/main.js';
import { PopupState, PopupToBackgroundMessage } from '../src/shared/types.js';

const popupHtml = fs.readFileSync(
  path.resolve(process.cwd(), 'src/popup/index.html'),
  'utf8',
);

function loadPopupBody(): void {
  const match = popupHtml.match(/<body>([\s\S]*)<\/body>/i);
  const bodyMarkup = match ? match[1].replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '') : '';
  document.body.innerHTML = bodyMarkup;
}

function createState(overrides?: Partial<PopupState>): PopupState {
  return {
    enabled: true,
    allowlist: ['example.com'],
    totalBlockedCount: 42,
    currentTab: {
      tabId: 7,
      url: 'https://news.example.com/article',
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

describe('popup UI', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('renders state, handles toggles, and shows reload banner when removing parent allowlist domain', async () => {
    loadPopupBody();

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

    await initPopup(document, '?tabId=7');

    expect(sendMessage).toHaveBeenCalledWith({ type: 'GET_POPUP_STATE', tabId: 7 });
    expect(document.getElementById('status-badge')?.textContent).toBe('このサイトを許可中');
    expect(document.getElementById('current-domain')?.textContent).toBe('news.example.com');
    expect(document.getElementById('page-blocked-total')?.textContent).toBe('5');
    expect(document.getElementById('total-blocked-count')?.textContent).toBe('42');
    expect(document.getElementById('blocked-preview-list')?.textContent).toContain('doubleclick.net');
    expect(document.getElementById('blocked-preview-list')?.textContent).toContain('ins.adsbygoogle');

    document.getElementById('open-logs-btn')?.click();
    await vi.waitFor(() => {
      expect(tabsCreate).toHaveBeenCalledWith({
        url: 'chrome-extension://ext-id-123/logs/index.html?tabId=7',
      });
    });

    // Removing parent domain "example.com" while viewing "news.example.com" shows reload banner
    const removeBtn = document.querySelector<HTMLButtonElement>('.remove-btn');
    expect(removeBtn).not.toBeNull();
    removeBtn?.click();
    await vi.waitFor(() => {
      expect(document.getElementById('status-badge')?.textContent).toBe('保護中');
    });
    expect(document.getElementById('reload-banner')?.classList.contains('hidden')).toBe(false);
  });

  it('escapes untrusted strings against XSS and renders fallback/unsupported states', async () => {
    loadPopupBody();
    const xssPayload = '<img src=x onerror=alert(1)><script>alert(1)</script>';

    vi.stubGlobal('chrome', {
      runtime: {
        sendMessage: vi.fn(async () =>
          createState({
            allowlist: [xssPayload],
            currentTab: {
              tabId: 7,
              url: 'https://example.com/',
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

    await initPopup(document, '?tabId=7');

    expect(document.querySelectorAll('img')).toHaveLength(0);
    expect(document.querySelectorAll('script')).toHaveLength(0);
    expect(document.getElementById('current-domain')?.textContent).toBe(xssPayload);
    expect(document.getElementById('allowlist-items')?.textContent).toContain(xssPayload);

    // Fallback text when detailed logging is unavailable and no preview items exist
    vi.stubGlobal('chrome', {
      runtime: {
        sendMessage: vi.fn(async () =>
          createState({
            currentTab: {
              tabId: 7,
              url: 'https://example.com/',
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

    loadPopupBody();
    await initPopup(document, '?tabId=7');
    expect(document.getElementById('blocked-preview-empty')?.textContent).toContain(
      '詳細ログの取得が制限されています',
    );

    // Unsupported page state
    vi.stubGlobal('chrome', {
      runtime: {
        sendMessage: vi.fn(async () =>
          createState({
            currentTab: {
              tabId: null,
              url: 'chrome://extensions/',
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

    loadPopupBody();
    await initPopup(document);
    expect(document.getElementById('blocked-preview-empty')?.textContent).toBe('対象外のページです');
  });
});
