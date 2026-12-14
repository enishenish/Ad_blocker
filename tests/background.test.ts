import { describe, expect, it, vi } from 'vitest';
import { BackgroundDeps, createBackgroundController } from '../src/background/controller.js';
import { BlockerSettings, PopupState, TabStats } from '../src/shared/types.js';

function createHarness(initial?: {
  settings?: BlockerSettings;
  totalBlockedCount?: number;
  tabs?: chrome.tabs.Tab[];
}) {
  let settings: BlockerSettings = initial?.settings ?? { enabled: true, allowlist: [] };
  let totalBlockedCount = initial?.totalBlockedCount ?? 0;
  const tabStatsMap = new Map<number, TabStats>();
  const tabs: chrome.tabs.Tab[] = initial?.tabs ?? [
    {
      id: 1,
      index: 0,
      windowId: 1,
      highlighted: true,
      active: true,
      pinned: false,
      incognito: false,
      selected: true,
      discarded: false,
      autoDiscardable: true,
      frozen: false,
      groupId: -1,
      url: 'https://news.example.com/article',
    } as chrome.tabs.Tab,
  ];

  const deps: BackgroundDeps = {
    runtimeId: 'ext-id-123',
    getSettings: vi.fn(async () => ({ ...settings, allowlist: [...settings.allowlist] })),
    saveSettings: vi.fn(async (next) => {
      settings = { enabled: next.enabled, allowlist: [...next.allowlist].sort() };
      return settings;
    }),
    getTotalBlockedCount: vi.fn(async () => totalBlockedCount),
    setTotalBlockedCount: vi.fn(async (count) => {
      totalBlockedCount = count;
    }),
    resetTotalBlockedCount: vi.fn(async () => {
      totalBlockedCount = 0;
    }),
    getTabStats: vi.fn(async (tabId) => tabStatsMap.get(tabId) ?? null),
    setTabStats: vi.fn(async (stats) => {
      tabStatsMap.set(stats.tabId, { ...stats });
    }),
    deleteTabStats: vi.fn(async (tabId) => {
      tabStatsMap.delete(tabId);
    }),
    syncDnrRules: vi.fn(async () => undefined),
    hasFeedbackListener: () => true,
    setExtensionActionOptions: vi.fn(async () => undefined),
    getTab: vi.fn(async (tabId) => tabs.find((t) => t.id === tabId) ?? null),
    queryTabs: vi.fn(async (query) =>
      query.active ? tabs.filter((t) => t.active) : [...tabs],
    ),
    sendTabMessage: vi.fn(async () => undefined),
    setBadgeText: vi.fn(async () => undefined),
    setBadgeBackgroundColor: vi.fn(async () => undefined),
  };

  return {
    controller: createBackgroundController(deps),
    deps,
    getSettingsSync: () => settings,
    getTabStatsSync: (tabId: number) => tabStatsMap.get(tabId),
  };
}

describe('background controller security and concurrency', () => {
  it('rejects messages from unauthorized extension IDs', async () => {
    const { controller } = createHarness();
    const res = await controller.handleRuntimeMessage(
      { type: 'GET_POPUP_STATE' },
      { id: 'other-extension-id' },
    );
    expect(res).toEqual({ error: 'UNAUTHORIZED_SENDER' });
  });

  it('forbids management messages originating from content script tabs', async () => {
    const { controller, getSettingsSync } = createHarness();
    const tabSender = {
      id: 'ext-id-123',
      url: 'https://evil.example/',
      tab: { id: 1, url: 'https://evil.example/' } as chrome.tabs.Tab,
    };

    expect(
      await controller.handleRuntimeMessage({ type: 'SET_GLOBAL_ENABLED', enabled: false }, tabSender),
    ).toEqual({ error: 'FORBIDDEN_SENDER' });
    expect(
      await controller.handleRuntimeMessage(
        { type: 'TOGGLE_ALLOWLIST', domain: 'evil.example', allowlisted: true },
        tabSender,
      ),
    ).toEqual({ error: 'FORBIDDEN_SENDER' });
    expect(getSettingsSync().enabled).toBe(true);
  });

  it('validates cosmetic count reports from content scripts and rejects invalid domains', async () => {
    const { controller, getTabStatsSync } = createHarness();
    const tabSender = {
      id: 'ext-id-123',
      tab: { id: 1, url: 'https://news.example.com/article' } as chrome.tabs.Tab,
    };

    const ok = await controller.handleRuntimeMessage(
      { type: 'REPORT_COSMETIC_COUNT', count: 4 },
      tabSender,
    );
    expect(ok).toEqual({ ok: true });
    expect(getTabStatsSync(1)?.cosmeticHidden).toBe(4);

    const badCount = await controller.handleRuntimeMessage(
      { type: 'REPORT_COSMETIC_COUNT', count: Number.NaN },
      tabSender,
    );
    expect(badCount).toEqual({ error: 'INVALID_PAYLOAD' });

    const badDomain = await controller.handleRuntimeMessage(
      { type: 'TOGGLE_ALLOWLIST', domain: 'https://bad domain/path', allowlisted: true },
      { id: 'ext-id-123' },
    );
    expect(badDomain).toEqual({ error: 'INVALID_PAYLOAD' });
  });

  it('removes parent allowlist domain when toggling off protection on a subdomain', async () => {
    const { controller, getSettingsSync } = createHarness({
      settings: { enabled: true, allowlist: ['example.com', 'other.jp'] },
    });

    const state = (await controller.handleRuntimeMessage(
      { type: 'TOGGLE_ALLOWLIST', domain: 'news.example.com', allowlisted: false },
      { id: 'ext-id-123' },
    )) as PopupState;

    expect(getSettingsSync().allowlist).toEqual(['other.jp']);
    expect(state.currentTab.allowlisted).toBe(false);
  });

  it('serializes concurrent network block events per tab without losing counts', async () => {
    const { controller, getTabStatsSync } = createHarness();

    await Promise.all(
      Array.from({ length: 10 }, () => controller.handleRuleMatched(1)),
    );

    expect(getTabStatsSync(1)?.networkBlocked).toBe(10);
  });
});
