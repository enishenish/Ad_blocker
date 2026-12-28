import { describe, expect, it, vi } from 'vitest';
import { BackgroundDeps, createBackgroundController } from '../src/background/controller.js';
import { SETTINGS_KEY } from '../src/shared/storage.js';
import {
  BlockerSettings,
  ContentStateResponse,
  MAX_COSMETIC_COUNT,
  MAX_NETWORK_LOGS_PER_TAB,
  PopupState,
  STATIC_RULESET_ID,
  TabBlockLogsState,
  TabStats,
} from '../src/shared/types.js';

const EXT_ID = 'ext-id-123';
const POPUP_SENDER = { id: EXT_ID, url: `chrome-extension://${EXT_ID}/popup/index.html` };
const LOGS_SENDER = { id: EXT_ID, url: `chrome-extension://${EXT_ID}/logs/index.html` };
const CONTENT_SENDER = {
  id: EXT_ID,
  frameId: 0,
  url: 'https://news.example.com/article',
  tab: { id: 1, url: 'https://news.example.com/article', incognito: false } as chrome.tabs.Tab,
};

function makeTab(id: number, url: string, overrides?: Partial<chrome.tabs.Tab>): chrome.tabs.Tab {
  return {
    id,
    index: id - 1,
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
    url,
    ...overrides,
  } as chrome.tabs.Tab;
}

function createHarness(initial?: {
  settings?: BlockerSettings;
  totalBlockedCount?: number;
  tabs?: chrome.tabs.Tab[];
  hasFeedbackListener?: boolean;
}) {
  let settings: BlockerSettings = initial?.settings ?? { enabled: true, allowlist: [] };
  let totalBlockedCount = initial?.totalBlockedCount ?? 0;
  let persistedDnrSyncFailed = false;
  const tabStatsMap = new Map<number, TabStats>();
  const tabs: chrome.tabs.Tab[] = initial?.tabs ?? [makeTab(1, 'https://news.example.com/article')];

  const makeDeps = (overrides?: Partial<BackgroundDeps>): BackgroundDeps => ({
    runtimeId: EXT_ID,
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
    getDnrSyncFailed: vi.fn(async () => persistedDnrSyncFailed),
    setDnrSyncFailed: vi.fn(async (failed) => {
      persistedDnrSyncFailed = failed;
    }),
    syncDnrRules: vi.fn(async () => undefined),
    hasFeedbackListener: () => initial?.hasFeedbackListener ?? true,
    setExtensionActionOptions: vi.fn(async () => undefined),
    getTab: vi.fn(async (tabId) => tabs.find((t) => t.id === tabId) ?? null),
    queryTabs: vi.fn(async (query) =>
      query.active ? tabs.filter((t) => t.active) : [...tabs],
    ),
    sendTabMessage: vi.fn(async () => undefined),
    setBadgeText: vi.fn(async () => undefined),
    setBadgeBackgroundColor: vi.fn(async () => undefined),
    ...overrides,
  });

  const deps = makeDeps();

  return {
    controller: createBackgroundController(deps),
    deps,
    tabs,
    recreateController: (overrides?: Partial<BackgroundDeps>) =>
      createBackgroundController(makeDeps(overrides)),
    getSettingsSync: () => settings,
    setSettingsSync: (next: BlockerSettings) => {
      settings = next;
    },
    getTotalBlockedSync: () => totalBlockedCount,
    getTabStatsSync: (tabId: number) => tabStatsMap.get(tabId),
    getPersistedDnrFailedSync: () => persistedDnrSyncFailed,
  };
}

describe('background controller security and concurrency', () => {
  it('rejects messages from unauthorized extension IDs and missing sender URLs', async () => {
    const { controller } = createHarness();
    expect(
      await controller.handleRuntimeMessage(
        { type: 'GET_POPUP_STATE' },
        { id: 'other-extension-id', url: `chrome-extension://${EXT_ID}/popup/index.html` },
      ),
    ).toEqual({ error: 'UNAUTHORIZED_SENDER' });

    expect(
      await controller.handleRuntimeMessage({ type: 'GET_POPUP_STATE' }, { id: EXT_ID }),
    ).toEqual({ error: 'FORBIDDEN_SENDER' });
  });

  it('forbids management messages originating from content script tabs', async () => {
    const { controller, getSettingsSync } = createHarness();

    expect(
      await controller.handleRuntimeMessage(
        { type: 'SET_GLOBAL_ENABLED', enabled: false },
        CONTENT_SENDER,
      ),
    ).toEqual({ error: 'FORBIDDEN_SENDER' });
    expect(
      await controller.handleRuntimeMessage(
        { type: 'TOGGLE_ALLOWLIST', domain: 'evil.example', allowlisted: true },
        CONTENT_SENDER,
      ),
    ).toEqual({ error: 'FORBIDDEN_SENDER' });
    expect(getSettingsSync().enabled).toBe(true);
  });

  it('returns only shouldHide to content scripts and never leaks the allowlist', async () => {
    const { controller, deps } = createHarness({
      settings: { enabled: true, allowlist: ['secret-site.example'] },
    });

    const res = (await controller.handleRuntimeMessage(
      { type: 'GET_CONTENT_STATE' },
      CONTENT_SENDER,
    )) as ContentStateResponse;
    expect(res).toEqual({ shouldHide: true });
    expect('allowlist' in res).toBe(false);

    await controller.handleRuntimeMessage(
      { type: 'SET_GLOBAL_ENABLED', enabled: false, tabId: 1 },
      POPUP_SENDER,
    );
    expect(deps.sendTabMessage).toHaveBeenCalledWith(1, {
      type: 'APPLY_CONTENT_STATE',
      shouldHide: false,
    });
  });

  it('validates cosmetic count reports, selectors, sender frame, and rate limits', async () => {
    const { controller, getTabStatsSync } = createHarness();

    const ok = await controller.handleRuntimeMessage(
      {
        type: 'REPORT_COSMETIC_COUNT',
        count: 4,
        details: [
          { selector: 'ins.adsbygoogle', count: 3 },
          { selector: '.ad-banner', count: 1 },
        ],
      },
      CONTENT_SENDER,
    );
    expect(ok).toEqual({ ok: true });
    expect(getTabStatsSync(1)?.cosmeticHidden).toBe(4);
    expect(getTabStatsSync(1)?.cosmeticDetails).toEqual([
      { selector: 'ins.adsbygoogle', count: 3 },
      { selector: '.ad-banner', count: 1 },
    ]);

    // Missing frameId / mismatched URL / unsupported tab URL / subframe
    const badSenders = [
      { id: EXT_ID },
      { id: EXT_ID, tab: makeTab(1, 'chrome://extensions/'), url: 'chrome://extensions/', frameId: 0 },
      { id: EXT_ID, tab: makeTab(1, 'https://news.example.com/'), url: 'https://news.example.com/' },
      { id: EXT_ID, tab: makeTab(1, 'https://news.example.com/'), url: 'https://other.example/', frameId: 0 },
      { id: EXT_ID, tab: makeTab(1, 'https://news.example.com/'), url: 'https://news.example.com/', frameId: 2 },
    ];
    for (const sender of badSenders) {
      expect(
        await controller.handleRuntimeMessage({ type: 'REPORT_COSMETIC_COUNT', count: 1 }, sender),
      ).toEqual({ error: 'FORBIDDEN_SENDER' });
    }

    // Numeric & detail bounds
    for (const badCount of [Number.NaN, -1, 1.5, MAX_COSMETIC_COUNT + 1]) {
      expect(
        await controller.handleRuntimeMessage(
          { type: 'REPORT_COSMETIC_COUNT', count: badCount },
          CONTENT_SENDER,
        ),
      ).toEqual({ error: 'INVALID_PAYLOAD' });
    }

    const invalidDetailsList: unknown[] = [
      'not-an-array',
      [{ selector: 'ins.adsbygoogle', count: 0 }],
      [{ selector: 'ins.adsbygoogle', count: -1 }],
      [{ selector: 'ins.adsbygoogle', count: 1.5 }],
      [{ selector: 'ins.adsbygoogle', count: 5 }], // exceeds total count=1
      [{ selector: '.unknown-evil-selector', count: 1 }],
      [{ selector: 'a'.repeat(201), count: 1 }],
      [
        { selector: 'ins.adsbygoogle', count: 1 },
        { selector: 'ins.adsbygoogle', count: 1 },
      ],
      Array.from({ length: 201 }, (_, i) => ({ selector: `.ad-${i}`, count: 1 })),
    ];
    for (const details of invalidDetailsList) {
      expect(
        await controller.handleRuntimeMessage(
          { type: 'REPORT_COSMETIC_COUNT', count: 1, details },
          CONTENT_SENDER,
        ),
      ).toEqual({ error: 'INVALID_PAYLOAD' });
    }
    expect(
      await controller.handleRuntimeMessage(
        {
          type: 'REPORT_COSMETIC_COUNT',
          count: 0,
          details: [{ selector: 'ins.adsbygoogle', count: 1 }],
        },
        CONTENT_SENDER,
      ),
    ).toEqual({ error: 'INVALID_PAYLOAD' });

    expect(
      await controller.handleRuntimeMessage(
        { type: 'TOGGLE_ALLOWLIST', domain: 'https://bad domain/path', allowlisted: true },
        POPUP_SENDER,
      ),
    ).toEqual({ error: 'INVALID_PAYLOAD' });

    // Rate limit enforcement
    let sawRateLimited = false;
    for (let i = 0; i < 35; i += 1) {
      const res = await controller.handleRuntimeMessage(
        { type: 'REPORT_COSMETIC_COUNT', count: 0 },
        CONTENT_SENDER,
      );
      if ('error' in res && res.error === 'RATE_LIMITED') {
        sawRateLimited = true;
        break;
      }
    }
    expect(sawRateLimited).toBe(true);
  });

  it('removes parent allowlist domain when toggling off protection on a subdomain', async () => {
    const { controller, getSettingsSync } = createHarness({
      settings: { enabled: true, allowlist: ['example.com', 'other.jp'] },
    });

    const state = (await controller.handleRuntimeMessage(
      { type: 'TOGGLE_ALLOWLIST', domain: 'news.example.com', allowlisted: false },
      POPUP_SENDER,
    )) as PopupState;

    expect(getSettingsSync().allowlist).toEqual(['other.jp']);
    expect(state.currentTab.allowlisted).toBe(false);
  });

  it('coalesces concurrent network block events per tab without losing counts (L3)', async () => {
    const { controller, deps, getTabStatsSync } = createHarness();

    await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        controller.handleRuleMatched({
          tabId: 1,
          ruleId: 1,
          url: `https://doubleclick.net/user/1/ad-${idx}.js?secret=1`,
          resourceType: 'script',
          timeStamp: 1000 + idx,
        }),
      ),
    );

    const stats = getTabStatsSync(1);
    expect(stats?.networkBlocked).toBe(10);
    expect(stats?.networkLogs).toHaveLength(10);
    expect(stats?.networkLogs[0].displayUrl).toBe('https://doubleclick.net');
    expect(stats?.networkLogs[0].category).toBe('global_ad');
    expect(stats?.networkLogs[0].resourceType).toBe('script');
    expect('url' in (stats as object)).toBe(false);
    // Burst coalescing writes far fewer times than 10 individual events
    expect((deps.setTabStats as ReturnType<typeof vi.fn>).mock.calls.length).toBeLessThan(10);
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
    expect(stats?.networkLogs[0].displayUrl).toBe('https://doubleclick.net');
  });

  it('isolates incognito tabs from normal lists, lookups, logs, and totals (M1)', async () => {
    const { controller, getTabStatsSync, getTotalBlockedSync } = createHarness({
      tabs: [
        makeTab(1, 'https://news.example.com/article', { incognito: false }),
        makeTab(2, 'https://secret.example.org/private', { incognito: true, active: false }),
      ],
    });

    await controller.handleRuleMatched({
      tabId: 2,
      ruleId: 1,
      url: 'https://doubleclick.net/ad.js',
      resourceType: 'script',
    });
    expect(getTabStatsSync(2)).toBeUndefined();
    expect(getTotalBlockedSync()).toBe(0);

    const logs = (await controller.handleRuntimeMessage(
      { type: 'GET_TAB_BLOCK_LOGS', tabId: 2 },
      LOGS_SENDER,
    )) as TabBlockLogsState;
    expect(logs.tabId).toBeNull();
    expect(logs.openTabs.map((t) => t.tabId)).toEqual([1]);
    expect('url' in logs).toBe(false);

    expect(
      await controller.handleRuntimeMessage(
        { type: 'REPORT_COSMETIC_COUNT', count: 2 },
        {
          id: EXT_ID,
          frameId: 0,
          url: 'https://secret.example.org/private',
          tab: makeTab(2, 'https://secret.example.org/private', { incognito: true }),
        },
      ),
    ).toEqual({ error: 'FORBIDDEN_SENDER' });
  });

  it('deletes stats when navigating to unsupported URL and strips raw url from responses (M2)', async () => {
    const { controller, deps, getTabStatsSync } = createHarness();
    await controller.handleRuleMatched({
      tabId: 1,
      ruleId: 1,
      url: 'https://doubleclick.net/ad.js?secret=1',
      resourceType: 'script',
    });
    expect(getTabStatsSync(1)?.networkBlocked).toBe(1);

    await controller.handleTabUpdated(1, 'chrome://settings/?q=password');
    expect(deps.deleteTabStats).toHaveBeenCalledWith(1);
    expect(getTabStatsSync(1)).toBeUndefined();
  });

  it('serializes settings updates, handles DNR failures with retry, and syncs storage.onChanged (M3)', async () => {
    const { controller, deps, getSettingsSync, setSettingsSync } = createHarness();

    await Promise.all([
      controller.handleRuntimeMessage(
        { type: 'TOGGLE_ALLOWLIST', domain: 'a.example', allowlisted: true, tabId: 1 },
        POPUP_SENDER,
      ),
      controller.handleRuntimeMessage(
        { type: 'TOGGLE_ALLOWLIST', domain: 'b.example', allowlisted: true, tabId: 1 },
        POPUP_SENDER,
      ),
    ]);
    expect(getSettingsSync().allowlist).toEqual(['a.example', 'b.example']);

    // Simulate persistent DNR failure -> retries once, reports dnrSyncFailed: true, badge '!'
    deps.syncDnrRules = vi.fn(async () => {
      throw new Error('DNR_FAIL');
    });
    const failedState = (await controller.handleRuntimeMessage(
      { type: 'SET_GLOBAL_ENABLED', enabled: false, tabId: 1 },
      POPUP_SENDER,
    )) as PopupState;
    expect(deps.syncDnrRules).toHaveBeenCalledTimes(2);
    expect(failedState.dnrSyncFailed).toBe(true);
    expect(deps.setBadgeText).toHaveBeenCalledWith({ tabId: 1, text: '!' });

    // Recovery via storage.onChanged
    deps.syncDnrRules = vi.fn(async () => undefined);
    setSettingsSync({ enabled: true, allowlist: ['news.example.com'] });
    await controller.handleStorageChanged({ [SETTINGS_KEY]: { newValue: {} } }, 'sync');
    const recovered = (await controller.handleRuntimeMessage(
      { type: 'GET_POPUP_STATE', tabId: 1 },
      POPUP_SENDER,
    )) as PopupState;
    expect(recovered.dnrSyncFailed).toBe(false);
    expect(deps.sendTabMessage).toHaveBeenLastCalledWith(1, {
      type: 'APPLY_CONTENT_STATE',
      shouldHide: false,
    });
  });

  it('prevents stat resurrection after tab close and preserves state across SW restarts (M3/M4)', async () => {
    const { controller, deps, recreateController, getTabStatsSync, getPersistedDnrFailedSync } =
      createHarness();

    let enteredGetTab!: () => void;
    const getTabEntered = new Promise<void>((resolve) => {
      enteredGetTab = resolve;
    });
    let releaseGetTab!: () => void;
    const paused = new Promise<void>((resolve) => {
      releaseGetTab = resolve;
    });
    deps.getTab = vi.fn(async () => {
      enteredGetTab();
      await paused;
      return makeTab(1, 'https://news.example.com/article');
    });

    const inFlightMatch = controller.handleRuleMatched({
      tabId: 1,
      ruleId: 1,
      url: 'https://doubleclick.net/late.js',
      resourceType: 'script',
    });
    await getTabEntered;
    const removePromise = controller.handleTabRemoved(1);
    releaseGetTab();
    await Promise.all([inFlightMatch, removePromise]);
    expect(deps.getTab).toHaveBeenCalledWith(1);
    expect(getTabStatsSync(1)).toBeUndefined();

    // Populate tab 1 with generation 1, network block 1, cosmetic 2, then simulate SW restart
    deps.getTab = vi.fn(async () => makeTab(1, 'https://other.example/page'));
    await controller.handleTabUpdated(1, 'https://other.example/page');
    await controller.handleRuleMatched({
      tabId: 1,
      ruleId: 1,
      url: 'https://doubleclick.net/ad.js',
      resourceType: 'script',
    });
    await controller.handleRuntimeMessage(
      { type: 'REPORT_COSMETIC_COUNT', count: 2 },
      {
        id: EXT_ID,
        frameId: 0,
        url: 'https://other.example/page',
        tab: makeTab(1, 'https://other.example/page'),
      },
    );
    expect(getTabStatsSync(1)?.generation).toBe(1);

    // Trigger persistent DNR failure before SW restart
    deps.syncDnrRules = vi.fn(async () => {
      throw new Error('DNR_FAIL');
    });
    await controller.handleRuntimeMessage(
      { type: 'SET_GLOBAL_ENABLED', enabled: true, tabId: 1 },
      POPUP_SENDER,
    );
    expect(getPersistedDnrFailedSync()).toBe(true);

    // Restart SW on the same session store while DNR still fails
    const restartedFailing = recreateController({
      getTab: vi.fn(async () => makeTab(1, 'https://other.example/page')),
      syncDnrRules: vi.fn(async () => {
        throw new Error('STILL_FAILING');
      }),
    });
    const popupAfterRestartFail = (await restartedFailing.handleRuntimeMessage(
      { type: 'GET_POPUP_STATE', tabId: 1 },
      POPUP_SENDER,
    )) as PopupState;
    expect(popupAfterRestartFail.dnrSyncFailed).toBe(true);
    expect(popupAfterRestartFail.currentTab.networkBlocked).toBe(1);
    expect(popupAfterRestartFail.currentTab.cosmeticHidden).toBe(2);

    // Restart SW again once DNR recovers -> clears dnrSyncFailed and preserves tab stats
    const restartedOk = recreateController({
      getTab: vi.fn(async () => makeTab(1, 'https://other.example/page')),
      syncDnrRules: vi.fn(async () => undefined),
    });
    const popupAfterRecovery = (await restartedOk.handleRuntimeMessage(
      { type: 'GET_POPUP_STATE', tabId: 1 },
      POPUP_SENDER,
    )) as PopupState;
    expect(popupAfterRecovery.dnrSyncFailed).toBe(false);
    expect(getPersistedDnrFailedSync()).toBe(false);
    expect(popupAfterRecovery.currentTab.networkBlocked).toBe(1);
    expect(popupAfterRecovery.currentTab.cosmeticHidden).toBe(2);
  });

  it('discards late cosmetic/network reports from retired same-host documentId (Low M4)', async () => {
    const { controller, getTabStatsSync } = createHarness();

    await controller.handleRuntimeMessage(
      { type: 'GET_CONTENT_STATE' },
      { ...CONTENT_SENDER, documentId: 'doc-1' },
    );
    await controller.handleRuntimeMessage(
      { type: 'REPORT_COSMETIC_COUNT', count: 3 },
      { ...CONTENT_SENDER, documentId: 'doc-1' },
    );
    expect(getTabStatsSync(1)?.cosmeticHidden).toBe(3);

    // Same-host navigation -> new documentId doc-2 retires doc-1
    await controller.handleTabUpdated(1, 'https://news.example.com/article-2');
    await controller.handleRuntimeMessage(
      { type: 'GET_CONTENT_STATE' },
      { ...CONTENT_SENDER, documentId: 'doc-2' },
    );
    await controller.handleRuntimeMessage(
      { type: 'REPORT_COSMETIC_COUNT', count: 9 },
      { ...CONTENT_SENDER, documentId: 'doc-1' },
    );
    expect(getTabStatsSync(1)?.cosmeticHidden).toBe(0);

    await controller.handleRuleMatched({
      tabId: 1,
      ruleId: 1,
      url: 'https://doubleclick.net/old.js',
      resourceType: 'script',
      documentId: 'doc-1',
    });
    expect(getTabStatsSync(1)?.networkBlocked).toBe(0);
  });

  it('separates total count resets by generation (I1) and supports fallback badge', async () => {
    const { controller, deps, getTotalBlockedSync, setSettingsSync } = createHarness({
      totalBlockedCount: 10,
      hasFeedbackListener: false,
    });
    void setSettingsSync;

    let enteredSetTotal!: () => void;
    const setTotalEntered = new Promise<void>((resolve) => {
      enteredSetTotal = resolve;
    });
    let releaseSetTotal!: () => void;
    const setGate = new Promise<void>((resolve) => {
      releaseSetTotal = resolve;
    });
    const origSetTotal = deps.setTotalBlockedCount;
    let firstWrite = true;
    deps.setTotalBlockedCount = vi.fn(async (count) => {
      if (firstWrite) {
        firstWrite = false;
        enteredSetTotal();
        await setGate;
      }
      await origSetTotal(count);
    });

    await controller.initialize();
    expect(deps.setExtensionActionOptions).toHaveBeenCalledWith({
      displayActionCountAsBadgeText: true,
    });

    await controller.handleRuleMatched({
      tabId: 1,
      ruleId: 1,
      url: 'https://doubleclick.net/ad.js',
      resourceType: 'script',
    });
    const flushPromise = controller.handleRuntimeMessage({ type: 'GET_POPUP_STATE' }, POPUP_SENDER);
    await setTotalEntered;
    const resetPromise = controller.handleRuntimeMessage({ type: 'RESET_TOTAL_COUNT' }, POPUP_SENDER);
    // A brand-new event arriving during the reset wait must be preserved (0 -> 1)
    await controller.handleRuleMatched({
      tabId: 1,
      ruleId: 1,
      url: 'https://doubleclick.net/after-reset.js',
      resourceType: 'script',
    });
    releaseSetTotal();
    await Promise.all([flushPromise, resetPromise]);

    const afterPopup = (await controller.handleRuntimeMessage(
      { type: 'GET_POPUP_STATE' },
      POPUP_SENDER,
    )) as PopupState;
    expect(afterPopup.totalBlockedCount).toBe(1);
    expect(getTotalBlockedSync()).toBe(1);

    // Slow pre-reset event whose getTab finishes AFTER reset must NOT flip 0 back to 1
    let enteredSlowGetTab!: () => void;
    const slowGetTabEntered = new Promise<void>((resolve) => {
      enteredSlowGetTab = resolve;
    });
    let releaseSlowGetTab!: () => void;
    const slowGate = new Promise<void>((resolve) => {
      releaseSlowGetTab = resolve;
    });
    deps.getTab = vi.fn(async () => {
      enteredSlowGetTab();
      await slowGate;
      return makeTab(1, 'https://news.example.com/article');
    });

    const slowPreReset = controller.handleRuleMatched({
      tabId: 1,
      ruleId: 1,
      url: 'https://doubleclick.net/pre-reset.js',
      resourceType: 'script',
    });
    await slowGetTabEntered;
    const slowResetPromise = controller.handleRuntimeMessage(
      { type: 'RESET_TOTAL_COUNT' },
      POPUP_SENDER,
    );
    releaseSlowGetTab();
    await Promise.all([slowPreReset, slowResetPromise]);

    deps.getTab = vi.fn(async () => makeTab(1, 'https://news.example.com/article'));
    const finalPopup = (await controller.handleRuntimeMessage(
      { type: 'GET_POPUP_STATE' },
      POPUP_SENDER,
    )) as PopupState;
    expect(finalPopup.totalBlockedCount).toBe(0);
  });

  it('restricts GET_TAB_BLOCK_LOGS to extension pages and supports popup summaries & fallback', async () => {
    const { controller, deps } = createHarness();

    expect(
      await controller.handleRuntimeMessage({ type: 'GET_TAB_BLOCK_LOGS', tabId: 1 }, CONTENT_SENDER),
    ).toEqual({ error: 'FORBIDDEN_SENDER' });
    expect(
      await controller.handleRuntimeMessage(
        { type: 'GET_TAB_BLOCK_LOGS', tabId: 1 },
        { id: EXT_ID, url: `chrome-extension://${EXT_ID}.evil.com/logs/index.html` },
      ),
    ).toEqual({ error: 'FORBIDDEN_SENDER' });
    for (const badTabId of [-1, 1.5, '1']) {
      expect(
        await controller.handleRuntimeMessage(
          { type: 'GET_TAB_BLOCK_LOGS', tabId: badTabId },
          LOGS_SENDER,
        ),
      ).toEqual({ error: 'INVALID_PAYLOAD' });
    }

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
      CONTENT_SENDER,
    );

    const popupState = (await controller.handleRuntimeMessage(
      { type: 'GET_POPUP_STATE', tabId: 1 },
      POPUP_SENDER,
    )) as PopupState;
    expect(popupState.currentTab.detailedLoggingAvailable).toBe(true);
    expect('url' in popupState.currentTab).toBe(false);
    expect(popupState.currentTab.topBlockedDomains).toEqual([
      { label: 'doubleclick.net', category: 'global_ad', count: 1 },
    ]);
    expect(popupState.currentTab.topCosmeticSelectors).toEqual([
      { selector: 'ins.adsbygoogle', count: 2 },
    ]);

    const logsState = (await controller.handleRuntimeMessage(
      { type: 'GET_TAB_BLOCK_LOGS', tabId: 1 },
      LOGS_SENDER,
    )) as TabBlockLogsState;
    expect(logsState.networkLogs).toHaveLength(1);
    expect(logsState.networkLogs[0].displayUrl).toBe('https://doubleclick.net');
    expect(logsState.cosmeticDetails).toEqual([{ selector: 'ins.adsbygoogle', count: 2 }]);

    // Fallback to getMatchedRules on a fresh tab
    deps.getMatchedRules = vi.fn(async () => ({
      rulesMatchedInfo: [
        { rule: { ruleId: 1, rulesetId: STATIC_RULESET_ID }, tabId: 1, timeStamp: 12345 },
      ],
    }));
    await controller.handleTabUpdated(1, 'https://news.example.com/article');
    const fallbackLogs = (await controller.handleRuntimeMessage(
      { type: 'GET_TAB_BLOCK_LOGS', tabId: 1 },
      LOGS_SENDER,
    )) as TabBlockLogsState;
    expect(fallbackLogs.networkLogs[0].source).toBe('matched_rules');
    expect(fallbackLogs.networkLogs[0].ruleLabel).toBe('doubleclick.net');
  });
});
