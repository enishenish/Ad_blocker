import { describe, expect, it, vi } from 'vitest';
import { BackgroundDeps, createBackgroundController } from '../src/background/controller.js';
import {
  BlockerSettings,
  MAX_NETWORK_LOGS_PER_TAB,
  PopupState,
  STATIC_RULESET_ID,
  TabBlockLogsState,
  TabStats,
} from '../src/shared/types.js';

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
      {
        type: 'REPORT_COSMETIC_COUNT',
        count: 4,
        details: [
          { selector: 'ins.adsbygoogle', count: 3 },
          { selector: '.ad-banner', count: 1 },
        ],
      },
      tabSender,
    );
    expect(ok).toEqual({ ok: true });
    expect(getTabStatsSync(1)?.cosmeticHidden).toBe(4);
    expect(getTabStatsSync(1)?.cosmeticDetails).toEqual([
      { selector: 'ins.adsbygoogle', count: 3 },
      { selector: '.ad-banner', count: 1 },
    ]);

    const badCount = await controller.handleRuntimeMessage(
      { type: 'REPORT_COSMETIC_COUNT', count: Number.NaN },
      tabSender,
    );
    expect(badCount).toEqual({ error: 'INVALID_PAYLOAD' });

    const badDetails = await controller.handleRuntimeMessage(
      {
        type: 'REPORT_COSMETIC_COUNT',
        count: 1,
        details: [{ selector: '', count: 1 }],
      },
      tabSender,
    );
    expect(badDetails).toEqual({ error: 'INVALID_PAYLOAD' });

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
      Array.from({ length: 10 }, (_, idx) =>
        controller.handleRuleMatched({
          tabId: 1,
          ruleId: 1,
          url: `https://doubleclick.net/ad-${idx}.js?secret=1`,
          resourceType: 'script',
          timeStamp: 1000 + idx,
        }),
      ),
    );

    const stats = getTabStatsSync(1);
    expect(stats?.networkBlocked).toBe(10);
    expect(stats?.networkLogs).toHaveLength(10);
    expect(stats?.networkLogs[0].displayUrl).not.toContain('secret=1');
    expect(stats?.networkLogs[0].category).toBe('global_ad');
    expect(stats?.networkLogs[0].resourceType).toBe('script');
  });

  it('caps stored network logs per tab while preserving total networkBlocked count', async () => {
    const { controller, getTabStatsSync } = createHarness();

    for (let i = 0; i < MAX_NETWORK_LOGS_PER_TAB + 15; i += 1) {
      await controller.handleRuleMatched({
        tabId: 1,
        ruleId: 1,
        url: `https://doubleclick.net/item-${i}.js?token=abc`,
        resourceType: 'script',
        timeStamp: 2000 + i,
      });
    }

    const stats = getTabStatsSync(1);
    expect(stats?.networkBlocked).toBe(MAX_NETWORK_LOGS_PER_TAB + 15);
    expect(stats?.networkLogs).toHaveLength(MAX_NETWORK_LOGS_PER_TAB);
    expect(stats?.networkLogs[0].displayUrl).toBe(
      `https://doubleclick.net/item-${MAX_NETWORK_LOGS_PER_TAB + 14}.js`,
    );
  });

  it('restricts GET_TAB_BLOCK_LOGS to extension pages and supports popup summaries', async () => {
    const { controller } = createHarness();
    const tabSender = {
      id: 'ext-id-123',
      url: 'https://news.example.com/article',
      tab: { id: 1, url: 'https://news.example.com/article' } as chrome.tabs.Tab,
    };

    expect(
      await controller.handleRuntimeMessage({ type: 'GET_TAB_BLOCK_LOGS', tabId: 1 }, tabSender),
    ).toEqual({ error: 'FORBIDDEN_SENDER' });

    await controller.handleRuleMatched({
      tabId: 1,
      ruleId: 1,
      url: 'https://doubleclick.net/tag.js?sid=999',
      resourceType: 'script',
      timeStamp: 5000,
    });
    await controller.handleRuntimeMessage(
      {
        type: 'REPORT_COSMETIC_COUNT',
        count: 2,
        details: [{ selector: 'ins.adsbygoogle', count: 2 }],
      },
      tabSender,
    );

    const popupState = (await controller.handleRuntimeMessage(
      { type: 'GET_POPUP_STATE', tabId: 1 },
      { id: 'ext-id-123', url: 'chrome-extension://ext-id-123/popup/index.html' },
    )) as PopupState;
    expect(popupState.currentTab.detailedLoggingAvailable).toBe(true);
    expect(popupState.currentTab.topBlockedDomains).toEqual([
      { label: 'doubleclick.net', category: 'global_ad', count: 1 },
    ]);
    expect(popupState.currentTab.topCosmeticSelectors).toEqual([
      { selector: 'ins.adsbygoogle', count: 2 },
    ]);

    const logsState = (await controller.handleRuntimeMessage(
      { type: 'GET_TAB_BLOCK_LOGS', tabId: 1 },
      { id: 'ext-id-123', url: 'chrome-extension://ext-id-123/logs/index.html' },
    )) as TabBlockLogsState;
    expect(logsState.networkLogs).toHaveLength(1);
    expect(logsState.networkLogs[0].displayUrl).toBe('https://doubleclick.net/tag.js');
    expect(logsState.cosmeticDetails).toEqual([{ selector: 'ins.adsbygoogle', count: 2 }]);
    expect(logsState.openTabs).toEqual([
      {
        tabId: 1,
        title: 'news.example.com',
        hostname: 'news.example.com',
        blockedTotal: 3,
      },
    ]);
  });

  it('falls back to getMatchedRules when networkLogs are empty', async () => {
    const { controller, deps } = createHarness();
    deps.getMatchedRules = vi.fn(async () => ({
      rulesMatchedInfo: [
        {
          rule: { ruleId: 1, rulesetId: STATIC_RULESET_ID },
          tabId: 1,
          timeStamp: 12345,
        },
      ],
    }));

    const logsState = (await controller.handleRuntimeMessage(
      { type: 'GET_TAB_BLOCK_LOGS', tabId: 1 },
      { id: 'ext-id-123', url: 'chrome-extension://ext-id-123/logs/index.html' },
    )) as TabBlockLogsState;

    expect(logsState.networkBlocked).toBe(1);
    expect(logsState.networkLogs).toHaveLength(1);
    expect(logsState.networkLogs[0].source).toBe('matched_rules');
    expect(logsState.networkLogs[0].ruleLabel).toBe('doubleclick.net');
  });

  it('rejects spoofed senders and invalid tabId payloads for GET_TAB_BLOCK_LOGS', async () => {
    const { controller } = createHarness();

    expect(
      await controller.handleRuntimeMessage(
        { type: 'GET_TAB_BLOCK_LOGS', tabId: 1 },
        { id: 'other-extension-id', url: 'chrome-extension://ext-id-123/logs/index.html' },
      ),
    ).toEqual({ error: 'UNAUTHORIZED_SENDER' });

    expect(
      await controller.handleRuntimeMessage(
        { type: 'GET_TAB_BLOCK_LOGS', tabId: 1 },
        { id: 'ext-id-123', url: 'chrome-extension://ext-id-123.evil.com/logs/index.html' },
      ),
    ).toEqual({ error: 'FORBIDDEN_SENDER' });

    const extSender = {
      id: 'ext-id-123',
      url: 'chrome-extension://ext-id-123/logs/index.html',
    };
    for (const badTabId of [-1, 1.5, '1']) {
      expect(
        await controller.handleRuntimeMessage(
          { type: 'GET_TAB_BLOCK_LOGS', tabId: badTabId },
          extSender,
        ),
      ).toEqual({ error: 'INVALID_PAYLOAD' });
    }
  });

  it('enforces sender and detail boundary checks for REPORT_COSMETIC_COUNT', async () => {
    const { controller } = createHarness();

    expect(
      await controller.handleRuntimeMessage(
        { type: 'REPORT_COSMETIC_COUNT', count: 1 },
        { id: 'ext-id-123' },
      ),
    ).toEqual({ error: 'FORBIDDEN_SENDER' });

    expect(
      await controller.handleRuntimeMessage(
        { type: 'REPORT_COSMETIC_COUNT', count: 1 },
        { id: 'ext-id-123', tab: { id: 1, url: 'chrome://extensions/' } as chrome.tabs.Tab },
      ),
    ).toEqual({ error: 'FORBIDDEN_SENDER' });

    expect(
      await controller.handleRuntimeMessage(
        { type: 'REPORT_COSMETIC_COUNT', count: 1 },
        {
          id: 'ext-id-123',
          frameId: 2,
          tab: { id: 1, url: 'https://news.example.com/' } as chrome.tabs.Tab,
        },
      ),
    ).toEqual({ error: 'FORBIDDEN_SENDER' });

    const validSender = {
      id: 'ext-id-123',
      frameId: 0,
      tab: { id: 1, url: 'https://news.example.com/' } as chrome.tabs.Tab,
    };

    const invalidDetailsList: unknown[] = [
      'not-an-array',
      [{ selector: 'ins.adsbygoogle', count: 0 }],
      [{ selector: 'ins.adsbygoogle', count: -1 }],
      [{ selector: 'ins.adsbygoogle', count: 1.5 }],
      [{ selector: 'a'.repeat(201), count: 1 }],
      [
        { selector: 'ins.adsbygoogle', count: 1 },
        { selector: 'ins.adsbygoogle', count: 2 },
      ],
      Array.from({ length: 201 }, (_, i) => ({ selector: `.ad-${i}`, count: 1 })),
    ];

    for (const details of invalidDetailsList) {
      expect(
        await controller.handleRuntimeMessage(
          { type: 'REPORT_COSMETIC_COUNT', count: 1, details },
          validSender,
        ),
      ).toEqual({ error: 'INVALID_PAYLOAD' });
    }
  });
});
