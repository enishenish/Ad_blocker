import { describe, expect, it, vi } from 'vitest';
import { BackgroundDeps, createBackgroundController } from '../src/background/controller.js';
import { SETTINGS_KEY } from '../src/shared/storage.js';
import { createDeferred } from './helpers/deferred.js';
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
      targetHostname: 'news.example.com',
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
      targetHostname: 'news.example.com',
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

  it('discards late cosmetic/network reports from retired same-host documentId and keeps SPA/subframes (Low M4)', async () => {
    const { controller, recreateController, getTabStatsSync } = createHarness();

    await controller.handleRuntimeMessage(
      { type: 'GET_CONTENT_STATE' },
      { ...CONTENT_SENDER, documentId: 'doc-1' },
    );
    await controller.handleRuntimeMessage(
      { type: 'REPORT_COSMETIC_COUNT', count: 3 },
      { ...CONTENT_SENDER, documentId: 'doc-1' },
    );
    expect(getTabStatsSync(1)?.cosmeticHidden).toBe(3);

    // SPA URL-only update (isNavigation=false) preserves stats and active documentId
    await controller.handleTabUpdated(1, 'https://news.example.com/step-2', false, false);
    expect(getTabStatsSync(1)?.cosmeticHidden).toBe(3);
    expect(getTabStatsSync(1)?.documentId).toBe('doc-1');

    // SPA pushState in Chrome ALSO emits status='loading' (isNavigation=true) on the same host
    await controller.handleTabUpdated(1, 'https://news.example.com/step-3', false, true);
    expect(getTabStatsSync(1)?.cosmeticHidden).toBe(3);
    expect(getTabStatsSync(1)?.documentId).toBe('doc-1');

    // Same-host full navigation -> new documentId doc-2 retires doc-1 and resets stats
    await controller.handleTabUpdated(1, 'https://news.example.com/article-2', false, true);
    await controller.handleRuntimeMessage(
      { type: 'GET_CONTENT_STATE' },
      { ...CONTENT_SENDER, documentId: 'doc-2' },
    );
    // Late stale doc-1 report arrives BEFORE doc-2's valid report -> must NOT pollute doc-2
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
      frameId: 0,
    });
    expect(getTabStatsSync(1)?.networkBlocked).toBe(0);

    // Legitimate doc-2 cosmetic + top-level and subframe network requests ALL count
    await controller.handleRuntimeMessage(
      { type: 'REPORT_COSMETIC_COUNT', count: 4 },
      { ...CONTENT_SENDER, documentId: 'doc-2' },
    );
    await controller.handleRuleMatched({
      tabId: 1,
      ruleId: 1,
      url: 'https://doubleclick.net/top.js',
      resourceType: 'script',
      documentId: 'doc-2',
      frameId: 0,
    });
    await controller.handleRuleMatched({
      tabId: 1,
      ruleId: 1,
      url: 'https://doubleclick.net/sub.js',
      resourceType: 'script',
      documentId: 'subframe-doc-9',
      frameId: 5,
    });
    expect(getTabStatsSync(1)?.cosmeticHidden).toBe(4);
    expect(getTabStatsSync(1)?.networkBlocked).toBe(2);

    // SW restart + same-host nav with doc-3 rejects late doc-2 report
    const restarted = recreateController();
    await restarted.handleRuntimeMessage(
      { type: 'GET_CONTENT_STATE' },
      { ...CONTENT_SENDER, documentId: 'doc-3' },
    );
    await restarted.handleRuntimeMessage(
      { type: 'REPORT_COSMETIC_COUNT', count: 9 },
      { ...CONTENT_SENDER, documentId: 'doc-2' },
    );
    expect(getTabStatsSync(1)?.cosmeticHidden).toBe(0);
    expect(getTabStatsSync(1)?.documentId).toBe('doc-3');
  });

  it('verifies live DNR state when dnrSyncState persistence failed and keeps badges synced (M3)', async () => {
    const { recreateController } = createHarness();

    // Simulate SW restart where persisted dnrSyncFailed is false (e.g., storage.session write failed),
    // but live DNR rules actually do not match settings.
    const setBadgeTextFail = vi.fn(async () => undefined);
    const restartedFail = recreateController({
      getDnrSyncFailed: vi.fn(async () => false),
      verifyDnrSynced: vi.fn(async () => false),
      syncDnrRules: vi.fn(async () => {
        throw new Error('DNR_STILL_BROKEN');
      }),
      setBadgeText: setBadgeTextFail,
    });

    await restartedFail.handleTabUpdated(1, 'https://news.example.com/article', false, true);
    expect(setBadgeTextFail).toHaveBeenCalledWith({ tabId: 1, text: '!' });

    const popupFail = (await restartedFail.handleRuntimeMessage(
      { type: 'GET_POPUP_STATE', tabId: 1 },
      POPUP_SENDER,
    )) as PopupState;
    expect(popupFail.dnrSyncFailed).toBe(true);

    // Another restart once DNR recovers -> clears '!' badge via broadcastContentState
    const setBadgeTextOk = vi.fn(async () => undefined);
    const restartedRecover = recreateController({
      getDnrSyncFailed: vi.fn(async () => false),
      verifyDnrSynced: vi.fn(async () => false),
      syncDnrRules: vi.fn(async () => undefined),
      setBadgeText: setBadgeTextOk,
    });

    const logsRecovered = (await restartedRecover.handleRuntimeMessage(
      { type: 'GET_TAB_BLOCK_LOGS', tabId: 1 },
      LOGS_SENDER,
    )) as TabBlockLogsState;
    expect(logsRecovered.dnrSyncFailed).toBe(false);
    expect(setBadgeTextOk).toHaveBeenCalledWith({ tabId: 1, text: '' });
  });

  it('preserves full counts and newest 100 logs on >100 bursts and isolates epochs (L3)', async () => {
    const { controller, deps, getTabStatsSync } = createHarness();

    await Promise.all(
      Array.from({ length: 115 }, (_, idx) =>
        controller.handleRuleMatched({
          tabId: 1,
          ruleId: 1,
          url: `https://doubleclick.net/burst-${idx + 1}.js`,
          resourceType: 'script',
          timeStamp: 10000 + idx + 1,
        }),
      ),
    );
    const popupAfterBurst = (await controller.handleRuntimeMessage(
      { type: 'GET_POPUP_STATE', tabId: 1 },
      POPUP_SENDER,
    )) as PopupState;

    const stats = getTabStatsSync(1);
    expect(stats?.networkBlocked).toBe(115);
    expect(popupAfterBurst.totalBlockedCount).toBe(115);
    expect(stats?.networkLogs).toHaveLength(MAX_NETWORK_LOGS_PER_TAB);
    expect(stats?.networkLogs[0].timestamp).toBe(10115);

    // Pre-navigation paused drain must NOT consume a post-navigation batch
    let enteredFirstGetTab!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      enteredFirstGetTab = resolve;
    });
    let releaseFirstGetTab!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirstGetTab = resolve;
    });
    let firstCall = true;
    deps.getTab = vi.fn(async () => {
      if (firstCall) {
        firstCall = false;
        enteredFirstGetTab();
        await firstGate;
      }
      return makeTab(1, 'https://other.example/page-2');
    });

    const preNavMatch = controller.handleRuleMatched({
      tabId: 1,
      ruleId: 1,
      url: 'https://doubleclick.net/pre.js',
      resourceType: 'script',
      timeStamp: 20001,
    });
    await firstEntered;
    const navPromise = controller.handleTabUpdated(1, 'https://other.example/page-2', false, true);
    const postNavMatch = controller.handleRuleMatched({
      tabId: 1,
      ruleId: 1,
      url: 'https://doubleclick.net/post.js',
      resourceType: 'script',
      timeStamp: 20002,
    });
    releaseFirstGetTab();
    await Promise.all([preNavMatch, navPromise, postNavMatch]);

    expect(getTabStatsSync(1)?.networkBlocked).toBe(1);
    expect(getTabStatsSync(1)?.networkLogs[0].timestamp).toBe(20002);
  });

  it('pins flush generations so multiple queued flushes before reset never eat post-reset deltas (I1)', async () => {
    const { controller, deps, getTotalBlockedSync } = createHarness({
      totalBlockedCount: 10,
    });
    // Hydrate up front so subsequent buildPopupState calls queue flushes synchronously
    await controller.initialize();

    let enteredFirstWrite!: () => void;
    const firstWriteEntered = new Promise<void>((resolve) => {
      enteredFirstWrite = resolve;
    });
    let releaseFirstWrite!: () => void;
    const firstWriteGate = new Promise<void>((resolve) => {
      releaseFirstWrite = resolve;
    });
    const origSetTotal = deps.setTotalBlockedCount;
    let first = true;
    deps.setTotalBlockedCount = vi.fn(async (count) => {
      if (first) {
        first = false;
        enteredFirstWrite();
        await firstWriteGate;
      }
      await origSetTotal(count);
    });

    await controller.handleRuleMatched({
      tabId: 1,
      ruleId: 1,
      url: 'https://doubleclick.net/a.js',
      resourceType: 'script',
    });
    const flush1 = controller.handleRuntimeMessage({ type: 'GET_POPUP_STATE' }, POPUP_SENDER);
    await firstWriteEntered;
    // Queue a second pre-reset flush while flush1 is paused (already hydrated -> queues immediately)
    const flush2 = controller.handleRuntimeMessage({ type: 'GET_POPUP_STATE' }, POPUP_SENDER);
    await Promise.resolve();
    const resetPromise = controller.handleRuntimeMessage({ type: 'RESET_TOTAL_COUNT' }, POPUP_SENDER);
    // Post-reset event arriving while reset is waiting must survive as 1 (not 0)
    await controller.handleRuleMatched({
      tabId: 1,
      ruleId: 1,
      url: 'https://doubleclick.net/post-reset.js',
      resourceType: 'script',
    });
    releaseFirstWrite();
    await Promise.all([flush1, flush2, resetPromise]);

    const finalState = (await controller.handleRuntimeMessage(
      { type: 'GET_POPUP_STATE' },
      POPUP_SENDER,
    )) as PopupState;
    expect(finalState.totalBlockedCount).toBe(1);
    expect(getTotalBlockedSync()).toBe(1);
  });

  it('avoids settings/tab queue deadlock during SW wake-up concurrent save and tab update', async () => {
    const { recreateController, getSettingsSync } = createHarness();

    let enteredSave!: () => void;
    const saveEntered = new Promise<void>((resolve) => {
      enteredSave = resolve;
    });
    let releaseSave!: () => void;
    const saveGate = new Promise<void>((resolve) => {
      releaseSave = resolve;
    });
    let currentSettings: BlockerSettings = { enabled: true, allowlist: [] };
    const freshController = recreateController({
      getSettings: vi.fn(async () => ({ ...currentSettings, allowlist: [...currentSettings.allowlist] })),
      saveSettings: vi.fn(async (next) => {
        if (next.enabled === false) {
          enteredSave();
          await saveGate;
        }
        currentSettings = { enabled: next.enabled, allowlist: [...next.allowlist].sort() };
        return currentSettings;
      }),
    });

    const firstSave = freshController.handleRuntimeMessage(
      { type: 'SET_GLOBAL_ENABLED', enabled: false, tabId: 1 },
      POPUP_SENDER,
    );
    await saveEntered;

    const tabUpdate = freshController.handleTabUpdated(1, 'https://news.example.com/new', false, true);
    const contentGet = freshController.handleRuntimeMessage(
      { type: 'GET_CONTENT_STATE' },
      { ...CONTENT_SENDER, documentId: 'doc-wake' },
    );
    const secondSave = freshController.handleRuntimeMessage(
      { type: 'SET_GLOBAL_ENABLED', enabled: true, tabId: 1 },
      POPUP_SENDER,
    );

    releaseSave();
    const results = await Promise.all([firstSave, tabUpdate, contentGet, secondSave]);
    expect((results[3] as PopupState).enabled).toBe(true);
    expect(currentSettings.enabled).toBe(true);
    void getSettingsSync;
  });

  it('hydrates DNR failure state on first REPORT_COSMETIC_COUNT and retires persisted docId on SW restart', async () => {
    const { controller, recreateController, getTabStatsSync } = createHarness();

    // Populate tab 1 with doc-1 before simulated SW restart
    await controller.handleRuntimeMessage(
      { type: 'GET_CONTENT_STATE' },
      { ...CONTENT_SENDER, documentId: 'doc-1' },
    );
    expect(getTabStatsSync(1)?.documentId).toBe('doc-1');

    // Restart with DNR failing -> first event is REPORT_COSMETIC_COUNT -> badge must be '!'
    const badgeFail = vi.fn(async () => undefined);
    const restartedFail = recreateController({
      getDnrSyncFailed: vi.fn(async () => true),
      syncDnrRules: vi.fn(async () => {
        throw new Error('DNR_STILL_FAIL');
      }),
      setBadgeText: badgeFail,
    });
    await restartedFail.handleRuntimeMessage(
      { type: 'REPORT_COSMETIC_COUNT', count: 2 },
      { ...CONTENT_SENDER, documentId: 'doc-1' },
    );
    expect(badgeFail).toHaveBeenCalledWith({ tabId: 1, text: '!' });
    const logsState = (await restartedFail.handleRuntimeMessage(
      { type: 'GET_TAB_BLOCK_LOGS', tabId: 1 },
      LOGS_SENDER,
    )) as TabBlockLogsState;
    expect(logsState.dnrSyncFailed).toBe(true);

    // Same-host full navigation after SW restart retires persisted doc-1 when doc-2 connects
    await restartedFail.handleTabUpdated(1, 'https://news.example.com/next', false, true);
    await restartedFail.handleRuntimeMessage(
      { type: 'GET_CONTENT_STATE' },
      { ...CONTENT_SENDER, documentId: 'doc-2' },
    );
    await restartedFail.handleRuleMatched({
      tabId: 1,
      ruleId: 1,
      url: 'https://doubleclick.net/old.js',
      resourceType: 'script',
      documentId: 'doc-1',
      frameId: 0,
    });
    await restartedFail.handleRuleMatched({
      tabId: 1,
      ruleId: 1,
      url: 'https://doubleclick.net/new.js',
      resourceType: 'script',
      documentId: 'doc-2',
      frameId: 0,
    });
    expect(getTabStatsSync(1)?.networkBlocked).toBe(1);
  });

  it('buckets mixed stale/valid and reset-crossing bursts accurately (Low L3)', async () => {
    const { controller, recreateController, getTabStatsSync } = createHarness();

    // Active doc is doc-2; doc-1 is retired
    await controller.handleRuntimeMessage(
      { type: 'GET_CONTENT_STATE' },
      { ...CONTENT_SENDER, documentId: 'doc-1' },
    );
    await controller.handleTabUpdated(1, 'https://news.example.com/article-2', false, true);
    await controller.handleRuntimeMessage(
      { type: 'GET_CONTENT_STATE' },
      { ...CONTENT_SENDER, documentId: 'doc-2' },
    );

    const mixedBurst: Promise<void>[] = [];
    for (let i = 0; i < 15; i += 1) {
      mixedBurst.push(
        controller.handleRuleMatched({
          tabId: 1,
          ruleId: 1,
          url: `https://doubleclick.net/stale-${i}.js`,
          resourceType: 'script',
          documentId: 'doc-1',
          frameId: 0,
        }),
      );
    }
    for (let i = 0; i < 100; i += 1) {
      mixedBurst.push(
        controller.handleRuleMatched({
          tabId: 1,
          ruleId: 1,
          url: `https://doubleclick.net/valid-${i}.js`,
          resourceType: 'script',
          documentId: 'doc-2',
          frameId: 0,
        }),
      );
    }
    await Promise.all(mixedBurst);

    const popup = (await controller.handleRuntimeMessage(
      { type: 'GET_POPUP_STATE', tabId: 1 },
      POPUP_SENDER,
    )) as PopupState;
    expect(getTabStatsSync(1)?.networkBlocked).toBe(100);
    expect(popup.totalBlockedCount).toBe(100);

    // SW restart with doc-2 persisted -> 1 stale doc-1 event queued right after reset must leave total at 0
    const restarted = recreateController();
    await restarted.handleRuntimeMessage({ type: 'RESET_TOTAL_COUNT' }, POPUP_SENDER);
    await restarted.handleRuleMatched({
      tabId: 1,
      ruleId: 1,
      url: 'https://doubleclick.net/stale-after-reset.js',
      resourceType: 'script',
      documentId: 'doc-1',
      frameId: 0,
    });
    const afterStale = (await restarted.handleRuntimeMessage(
      { type: 'GET_POPUP_STATE', tabId: 1 },
      POPUP_SENDER,
    )) as PopupState;
    expect(afterStale.totalBlockedCount).toBe(0);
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

    // Fallback to getMatchedRules on a fresh tab (cross-host reset clears prior debug logs)
    deps.getMatchedRules = vi.fn(async () => ({
      rulesMatchedInfo: [
        { rule: { ruleId: 1, rulesetId: STATIC_RULESET_ID }, tabId: 1, timeStamp: 12345 },
      ],
    }));
    await controller.handleTabUpdated(1, 'https://fresh.example.com/article');
    const fallbackLogs = (await controller.handleRuntimeMessage(
      { type: 'GET_TAB_BLOCK_LOGS', tabId: 1 },
      LOGS_SENDER,
    )) as TabBlockLogsState;
    expect(fallbackLogs.networkLogs[0].source).toBe('matched_rules');
    expect(fallbackLogs.networkLogs[0].ruleLabel).toBe('doubleclick.net');
  });

  it('deduplicates self-originated storage.onChanged while preserving external sync, A->B->A, deletion, retry, and cold-start sync', async () => {
    // 1. Self-save + matching onChanged syncs DNR and broadcasts only once
    const { deps, controller } = createHarness();
    await controller.handleRuntimeMessage(
      { type: 'TOGGLE_ALLOWLIST', domain: 'example.com', allowlisted: true, tabId: 1 },
      POPUP_SENDER,
    );
    expect(deps.syncDnrRules).toHaveBeenCalledTimes(1);
    expect(deps.sendTabMessage).toHaveBeenCalledTimes(1);

    await controller.handleStorageChanged(
      { [SETTINGS_KEY]: { newValue: { enabled: true, allowlist: ['example.com'] } } },
      'sync',
    );
    expect(deps.syncDnrRules).toHaveBeenCalledTimes(1);
    expect(deps.sendTabMessage).toHaveBeenCalledTimes(1);

    // 2. External write with different settings DOES sync and broadcast
    await deps.saveSettings({ enabled: false, allowlist: ['example.com'] });
    await controller.handleStorageChanged(
      { [SETTINGS_KEY]: { newValue: { enabled: false, allowlist: ['example.com'] } } },
      'sync',
    );
    expect(deps.syncDnrRules).toHaveBeenCalledTimes(2);
    expect(deps.sendTabMessage).toHaveBeenCalledTimes(2);

    // 3. Rapid A -> B -> A transition with interleaved onChanged applies final state accurately
    await controller.handleRuntimeMessage(
      { type: 'SET_GLOBAL_ENABLED', enabled: true, tabId: 1 },
      POPUP_SENDER,
    );
    await controller.handleRuntimeMessage(
      { type: 'SET_GLOBAL_ENABLED', enabled: false, tabId: 1 },
      POPUP_SENDER,
    );
    // Final stored value is false; stale onChanged for intermediate true is conservatively re-synced
    await controller.handleStorageChanged(
      { [SETTINGS_KEY]: { newValue: { enabled: true, allowlist: ['example.com'] } } },
      'sync',
    );
    expect(deps.syncDnrRules).toHaveBeenLastCalledWith({
      enabled: false,
      allowlist: ['example.com'],
    });
    expect(deps.syncDnrRules).toHaveBeenCalledTimes(5);

    // 4. Deletion notification (newValue: undefined) always re-syncs
    await controller.handleStorageChanged(
      { [SETTINGS_KEY]: { oldValue: { enabled: false, allowlist: ['example.com'] } } },
      'sync',
    );
    expect(deps.syncDnrRules).toHaveBeenCalledTimes(6);

    // 5. Prior DNR failure forces retry on subsequent matching onChanged
    const retryMock = createHarness();
    retryMock.deps.syncDnrRules = vi
      .fn()
      .mockRejectedValueOnce(new Error('DNR_FAIL_1'))
      .mockRejectedValueOnce(new Error('DNR_FAIL_2'))
      .mockResolvedValue(undefined);
    await retryMock.controller.handleRuntimeMessage(
      { type: 'SET_GLOBAL_ENABLED', enabled: false, tabId: 1 },
      POPUP_SENDER,
    );
    expect(retryMock.deps.syncDnrRules).toHaveBeenCalledTimes(2);
    await retryMock.controller.handleStorageChanged(
      { [SETTINGS_KEY]: { newValue: { enabled: false, allowlist: [] } } },
      'sync',
    );
    expect(retryMock.deps.syncDnrRules).toHaveBeenCalledTimes(3);

    // 6. Cold-start SW (fresh controller, lastSyncedSettingsKey === null) always syncs
    const coldMock = createHarness();
    await coldMock.controller.handleStorageChanged(
      { [SETTINGS_KEY]: { newValue: { enabled: true, allowlist: [] } } },
      'sync',
    );
    expect(coldMock.deps.syncDnrRules).toHaveBeenCalledTimes(1);
    expect(coldMock.deps.sendTabMessage).toHaveBeenCalledTimes(1);
  });

  it('does not skip storage.onChanged when verifyDnrSynced reports mismatch', async () => {
    const { deps, controller } = createHarness();
    deps.verifyDnrSynced = vi.fn(async () => false);

    await controller.handleRuntimeMessage(
      { type: 'SET_GLOBAL_ENABLED', enabled: false, tabId: 1 },
      POPUP_SENDER,
    );
    expect(deps.syncDnrRules).toHaveBeenCalledTimes(1);

    await controller.handleStorageChanged(
      { [SETTINGS_KEY]: { newValue: { enabled: false, allowlist: [] } } },
      'sync',
    );
    expect(deps.verifyDnrSynced).toHaveBeenCalledTimes(1);
    expect(deps.syncDnrRules).toHaveBeenCalledTimes(2);
  });

  it('broadcasts final OFF state to a new tab after interleaved external ON -> OFF during self-save (P1)', async () => {
    const { controller, deps, tabs, setSettingsSync } = createHarness({
      settings: { enabled: true, allowlist: [] },
    });
    const sendTab1Started = createDeferred<void>();
    const sendTab1Gate = createDeferred<void>();
    let pausedOnce = false;
    const baseSendTabMessage = deps.sendTabMessage;
    deps.sendTabMessage = vi.fn(async (tabId, message) => {
      if (!pausedOnce && tabId === 1) {
        pausedOnce = true;
        sendTab1Started.resolve();
        await sendTab1Gate.promise;
      }
      return baseSendTabMessage(tabId, message);
    });

    const toggleOff = controller.handleRuntimeMessage(
      { type: 'SET_GLOBAL_ENABLED', enabled: false, tabId: 1 },
      POPUP_SENDER,
    );
    await sendTab1Started.promise;

    // External ON fires while SET_GLOBAL_ENABLED(false) is paused in sendTabMessage
    setSettingsSync({ enabled: true, allowlist: [] });
    const onChangedOn = controller.handleStorageChanged(
      { [SETTINGS_KEY]: { newValue: { enabled: true, allowlist: [] } } },
      'sync',
    );

    // A newly opened tab reads the transient ON state
    const tab2 = makeTab(2, 'https://other.example.com/page', { active: false });
    tabs.push(tab2);
    const tab2State = (await controller.handleRuntimeMessage(
      { type: 'GET_CONTENT_STATE' },
      { id: EXT_ID, frameId: 0, url: tab2.url!, tab: tab2 },
    )) as ContentStateResponse;
    expect(tab2State.shouldHide).toBe(true);

    // External OFF returns storage to the same key as the paused self-save
    setSettingsSync({ enabled: false, allowlist: [] });
    const onChangedOff = controller.handleStorageChanged(
      { [SETTINGS_KEY]: { newValue: { enabled: false, allowlist: [] } } },
      'sync',
    );

    sendTab1Gate.resolve();
    await Promise.all([toggleOff, onChangedOn, onChangedOff]);

    expect(deps.sendTabMessage).toHaveBeenCalledWith(2, {
      type: 'APPLY_CONTENT_STATE',
      shouldHide: false,
      targetHostname: 'other.example.com',
    });

    // After initialize(), matching storage.onChanged must still broadcast APPLY_CONTENT_STATE
    const initHarness = createHarness({ settings: { enabled: false, allowlist: [] } });
    await initHarness.controller.initialize();
    expect(initHarness.deps.sendTabMessage).not.toHaveBeenCalled();

    await initHarness.controller.handleStorageChanged(
      { [SETTINGS_KEY]: { newValue: { enabled: false, allowlist: [] } } },
      'sync',
    );
    expect(initHarness.deps.syncDnrRules).toHaveBeenCalledTimes(1);
    expect(initHarness.deps.sendTabMessage).toHaveBeenCalledWith(1, {
      type: 'APPLY_CONTENT_STATE',
      shouldHide: false,
      targetHostname: 'news.example.com',
    });
  });

  it('updates fallback badge option when external enable interleaves with TOGGLE_ALLOWLIST (P2)', async () => {
    const { controller, deps, getSettingsSync, setSettingsSync } = createHarness({
      settings: { enabled: false, allowlist: [] },
      hasFeedbackListener: false,
    });
    await controller.initialize();
    expect(deps.setExtensionActionOptions).toHaveBeenLastCalledWith({
      displayActionCountAsBadgeText: false,
    });

    const getSettingsStarted = createDeferred<void>();
    const getSettingsGate = createDeferred<void>();
    let pausedOnce = false;
    deps.getSettings = vi.fn(async () => {
      if (!pausedOnce) {
        pausedOnce = true;
        getSettingsStarted.resolve();
        await getSettingsGate.promise;
      }
      const current = getSettingsSync();
      return { ...current, allowlist: [...current.allowlist] };
    });

    const toggleAllow = controller.handleRuntimeMessage(
      { type: 'TOGGLE_ALLOWLIST', domain: 'example.com', allowlisted: true, tabId: 1 },
      POPUP_SENDER,
    );
    await getSettingsStarted.promise;

    // External ON arrives before TOGGLE_ALLOWLIST reads settings
    setSettingsSync({ enabled: true, allowlist: [] });
    const onChangedOn = controller.handleStorageChanged(
      { [SETTINGS_KEY]: { newValue: { enabled: true, allowlist: [] } } },
      'sync',
    );

    getSettingsGate.resolve();
    await Promise.all([toggleAllow, onChangedOn]);

    expect(deps.setExtensionActionOptions).toHaveBeenLastCalledWith({
      displayActionCountAsBadgeText: true,
    });
  });

  it('attaches targetHostname to APPLY_CONTENT_STATE during cross-domain navigation so stale host allowlist does not leak to new host (P2)', async () => {
    const { controller, deps, tabs } = createHarness({
      settings: { enabled: true, allowlist: [] },
      tabs: [makeTab(1, 'https://a.example/page')],
    });
    const badgeStarted = createDeferred<void>();
    const badgeGate = createDeferred<void>();
    let pausedOnce = false;
    deps.setBadgeBackgroundColor = vi.fn(async () => {
      if (!pausedOnce) {
        pausedOnce = true;
        badgeStarted.resolve();
        await badgeGate.promise;
      }
    });

    const toggleAllow = controller.handleRuntimeMessage(
      { type: 'TOGGLE_ALLOWLIST', domain: 'a.example', allowlisted: true, tabId: 1 },
      POPUP_SENDER,
    );
    await badgeStarted.promise;

    // Tab 1 navigates to unprotected host B while badge update for host A is still pending
    tabs[0] = makeTab(1, 'https://b.example/page');
    badgeGate.resolve();
    await toggleAllow;

    expect(deps.sendTabMessage).toHaveBeenCalledWith(1, {
      type: 'APPLY_CONTENT_STATE',
      shouldHide: false,
      targetHostname: 'a.example',
    });
  });

  it('rejects malformed allowlist entries in storage.onChanged without colliding with valid multi-domain keys (P3)', async () => {
    const { controller, deps, tabs, setSettingsSync } = createHarness({
      settings: { enabled: true, allowlist: ['a.example'] },
      tabs: [makeTab(1, 'https://a.example/page')],
    });
    const sendTab1Started = createDeferred<void>();
    const sendTab1Gate = createDeferred<void>();
    let pausedOnce = false;
    const baseSendTabMessage = deps.sendTabMessage;
    deps.sendTabMessage = vi.fn(async (tabId, message) => {
      if (!pausedOnce && tabId === 1) {
        pausedOnce = true;
        sendTab1Started.resolve();
        await sendTab1Gate.promise;
      }
      return baseSendTabMessage(tabId, message);
    });

    const toggleAllowB = controller.handleRuntimeMessage(
      { type: 'TOGGLE_ALLOWLIST', domain: 'b.example', allowlisted: true, tabId: 1 },
      POPUP_SENDER,
    );
    await sendTab1Started.promise;

    // External malformed write with comma-joined single string while self-save is paused
    setSettingsSync({ enabled: true, allowlist: ['a.example,b.example'] });
    const onChangedMalformed = controller.handleStorageChanged(
      { [SETTINGS_KEY]: { newValue: { enabled: true, allowlist: ['a.example,b.example'] } } },
      'sync',
    );

    // Newly opened tab on b.example reads malformed settings (not allowlisted)
    const tab2 = makeTab(2, 'https://b.example/page', { active: false });
    tabs.push(tab2);
    const tab2State = (await controller.handleRuntimeMessage(
      { type: 'GET_CONTENT_STATE' },
      { id: EXT_ID, frameId: 0, url: tab2.url!, tab: tab2 },
    )) as ContentStateResponse;
    expect(tab2State.shouldHide).toBe(true);

    // Restore valid 2-element allowlist and fire matching onChanged
    setSettingsSync({ enabled: true, allowlist: ['a.example', 'b.example'] });
    const onChangedRestored = controller.handleStorageChanged(
      { [SETTINGS_KEY]: { newValue: { enabled: true, allowlist: ['a.example', 'b.example'] } } },
      'sync',
    );

    sendTab1Gate.resolve();
    await Promise.all([toggleAllowB, onChangedMalformed, onChangedRestored]);

    expect(deps.sendTabMessage).toHaveBeenCalledWith(2, {
      type: 'APPLY_CONTENT_STATE',
      shouldHide: false,
      targetHostname: 'b.example',
    });
  });

  it('recovers cold-start matched rules when generation is 0 and filters by minTimeStamp after navigation or host change', async () => {
    const { controller, deps, tabs, getTabStatsSync } = createHarness();
    const earlyTimeStamp = Date.now() - 25;
    const getMatchedRulesSpy = vi.fn(
      async (details: { tabId: number; minTimeStamp?: number }) => ({
        rulesMatchedInfo:
          details.minTimeStamp === undefined || earlyTimeStamp >= details.minTimeStamp
            ? [{ rule: { ruleId: 1, rulesetId: STATIC_RULESET_ID }, tabId: 1, timeStamp: earlyTimeStamp }]
            : [],
      }),
    );
    deps.getMatchedRules = getMatchedRulesSpy;

    // 1. Cold start (no observed tabs.onUpdated yet): generation === 0 and navigationTime === 0
    await controller.handleRuntimeMessage(
      { type: 'GET_CONTENT_STATE' },
      { ...CONTENT_SENDER, documentId: 'doc-cold' },
    );
    expect(getTabStatsSync(1)?.generation).toBe(0);
    expect(getTabStatsSync(1)?.navigationTime).toBe(0);

    const coldLogs = (await controller.handleRuntimeMessage(
      { type: 'GET_TAB_BLOCK_LOGS', tabId: 1 },
      LOGS_SENDER,
    )) as TabBlockLogsState;
    expect(getMatchedRulesSpy).toHaveBeenCalledWith({ tabId: 1 });
    expect(coldLogs.networkBlocked).toBe(1);
    expect(coldLogs.networkLogs[0].ruleLabel).toBe('doubleclick.net');

    // 2. Observed same-host full navigation (new documentId doc-2 -> generation >= 1): minTimeStamp filters out pre-navigation match
    await controller.handleTabUpdated(1, 'https://news.example.com/page-2', false, true);
    await controller.handleRuntimeMessage(
      { type: 'GET_CONTENT_STATE' },
      { ...CONTENT_SENDER, documentId: 'doc-2' },
    );
    const navLogs = (await controller.handleRuntimeMessage(
      { type: 'GET_TAB_BLOCK_LOGS', tabId: 1 },
      LOGS_SENDER,
    )) as TabBlockLogsState;
    const navCall = getMatchedRulesSpy.mock.lastCall?.[0];
    expect(navCall).toEqual({ tabId: 1, minTimeStamp: expect.any(Number) });
    expect(navCall?.minTimeStamp).toBeGreaterThan(earlyTimeStamp);
    expect(navLogs.networkBlocked).toBe(0);
    expect(navLogs.networkLogs).toHaveLength(0);

    // 3. Host change without handleTabUpdated: generation increments and filters out prior-host match
    tabs[0] = makeTab(1, 'https://other.example.com/page');
    const hostChangeLogs = (await controller.handleRuntimeMessage(
      { type: 'GET_TAB_BLOCK_LOGS', tabId: 1 },
      LOGS_SENDER,
    )) as TabBlockLogsState;
    expect(getTabStatsSync(1)?.generation).toBe(2);
    const hostChangeCall = getMatchedRulesSpy.mock.lastCall?.[0];
    expect(hostChangeCall).toEqual({ tabId: 1, minTimeStamp: expect.any(Number) });
    expect(hostChangeCall?.minTimeStamp).toBeGreaterThan(earlyTimeStamp);
    expect(hostChangeLogs.networkBlocked).toBe(0);
    expect(hostChangeLogs.networkLogs).toHaveLength(0);

    // 4. Missed tabs.onUpdated across host change where B's GET_CONTENT_STATE arrives BEFORE log fetch
    const hostReset = createHarness({ tabs: [makeTab(1, 'https://a.example/page')] });
    const hostATimeStamp = Date.now() - 25;
    const hostResetMatchedSpy = vi.fn(
      async (details: { tabId: number; minTimeStamp?: number }) => ({
        rulesMatchedInfo:
          details.minTimeStamp === undefined || hostATimeStamp >= details.minTimeStamp
            ? [{ rule: { ruleId: 1, rulesetId: STATIC_RULESET_ID }, tabId: 1, timeStamp: hostATimeStamp }]
            : [],
      }),
    );
    hostReset.deps.getMatchedRules = hostResetMatchedSpy;

    await hostReset.controller.handleRuntimeMessage(
      { type: 'GET_CONTENT_STATE' },
      { id: EXT_ID, frameId: 0, url: 'https://a.example/page', tab: hostReset.tabs[0], documentId: 'doc-a' },
    );
    await hostReset.controller.handleRuleMatched({
      tabId: 1,
      ruleId: 1,
      url: 'https://doubleclick.net/a.js',
      resourceType: 'script',
      timeStamp: hostATimeStamp,
      documentId: 'doc-a',
      frameId: 0,
    });
    expect(hostReset.getTabStatsSync(1)?.networkBlocked).toBe(1);
    expect(hostReset.getTabStatsSync(1)?.networkLogs).toHaveLength(1);

    // Navigate to host B without emitting handleTabUpdated
    hostReset.tabs[0] = makeTab(1, 'https://b.example/page');
    await hostReset.controller.handleRuntimeMessage(
      { type: 'GET_CONTENT_STATE' },
      { id: EXT_ID, frameId: 0, url: 'https://b.example/page', tab: hostReset.tabs[0], documentId: 'doc-b' },
    );
    const resetStats = hostReset.getTabStatsSync(1);
    expect(resetStats?.hostname).toBe('b.example');
    expect(resetStats?.documentId).toBe('doc-b');
    expect(resetStats?.generation).toBe(1);
    expect(resetStats?.navigationTime).toBeGreaterThan(hostATimeStamp);
    expect(resetStats?.networkBlocked).toBe(0);
    expect(resetStats?.networkLogs).toHaveLength(0);

    const hostBLogs = (await hostReset.controller.handleRuntimeMessage(
      { type: 'GET_TAB_BLOCK_LOGS', tabId: 1 },
      LOGS_SENDER,
    )) as TabBlockLogsState;
    const hostBCall = hostResetMatchedSpy.mock.lastCall?.[0];
    expect(hostBCall).toEqual({ tabId: 1, minTimeStamp: expect.any(Number) });
    expect(hostBCall?.minTimeStamp).toBeGreaterThan(hostATimeStamp);
    expect(hostBLogs.networkBlocked).toBe(0);
    expect(hostBLogs.networkLogs).toHaveLength(0);

    // Stale doc-a rule match arriving after GET_CONTENT_STATE on B must be ignored
    await hostReset.controller.handleRuleMatched({
      tabId: 1,
      ruleId: 1,
      url: 'https://doubleclick.net/stale-a.js',
      resourceType: 'script',
      timeStamp: hostATimeStamp,
      documentId: 'doc-a',
      frameId: 0,
    });
    expect(hostReset.getTabStatsSync(1)?.networkBlocked).toBe(0);
  });

  it('preserves tab counts and documentId across SPA pushState loading notifications', async () => {
    const { controller, getTabStatsSync } = createHarness();
    await controller.handleRuntimeMessage(
      { type: 'GET_CONTENT_STATE' },
      { ...CONTENT_SENDER, documentId: 'doc-spa' },
    );
    await controller.handleRuleMatched({
      tabId: 1,
      ruleId: 1,
      url: 'https://doubleclick.net/initial.js',
      resourceType: 'script',
      documentId: 'doc-spa',
      frameId: 0,
    });
    await controller.handleRuntimeMessage(
      { type: 'REPORT_COSMETIC_COUNT', count: 2 },
      { ...CONTENT_SENDER, documentId: 'doc-spa' },
    );

    // Chrome emits status='loading' (isNavigation=true) on history.pushState
    await controller.handleTabUpdated(1, 'https://news.example.com/spa-step-2', false, true);
    await controller.handleRuleMatched({
      tabId: 1,
      ruleId: 1,
      url: 'https://doubleclick.net/spa-ad.js',
      resourceType: 'script',
      documentId: 'doc-spa',
      frameId: 0,
    });
    await controller.handleRuntimeMessage(
      { type: 'REPORT_COSMETIC_COUNT', count: 3 },
      { ...CONTENT_SENDER, documentId: 'doc-spa' },
    );

    expect(getTabStatsSync(1)?.documentId).toBe('doc-spa');
    expect(getTabStatsSync(1)?.networkBlocked).toBe(2);
    expect(getTabStatsSync(1)?.cosmeticHidden).toBe(3);
  });

  it('times out unresponsive tabs during broadcast so settings updates never hang', async () => {
    const tab2 = makeTab(2, 'https://other.example/page', { active: false });
    const { deps, tabs } = createHarness({
      settings: { enabled: true, allowlist: [] },
      tabs: [makeTab(1, 'https://stuck.example/alert'), tab2],
    });
    deps.broadcastTimeoutMs = 20;
    const deliveredToTab2: boolean[] = [];
    deps.sendTabMessage = vi.fn((tabId, msg) => {
      if (tabId === 1) {
        return new Promise<void>(() => undefined);
      }
      deliveredToTab2.push(msg.shouldHide);
      return Promise.resolve();
    });
    const controller = createBackgroundController(deps);
    void tabs;

    const offState = (await controller.handleRuntimeMessage(
      { type: 'SET_GLOBAL_ENABLED', enabled: false, tabId: 2 },
      POPUP_SENDER,
    )) as PopupState;
    expect(offState.enabled).toBe(false);
    expect(deliveredToTab2).toEqual([false]);

    // Follow-up setting change must not stay blocked behind tab 1
    const onState = (await controller.handleRuntimeMessage(
      { type: 'SET_GLOBAL_ENABLED', enabled: true, tabId: 2 },
      POPUP_SENDER,
    )) as PopupState;
    expect(onState.enabled).toBe(true);
    expect(deliveredToTab2).toEqual([false, true]);
  });

  it('supports packaged fallback mode with null badge reset, refreshed logs, and total count', async () => {
    const { controller, deps, getTotalBlockedSync } = createHarness({
      hasFeedbackListener: false,
      totalBlockedCount: 0,
    });
    let matchCount = 1;
    deps.getMatchedRules = vi.fn(async () => ({
      rulesMatchedInfo: Array.from({ length: matchCount }, (_, idx) => ({
        rule: { ruleId: idx + 1, rulesetId: STATIC_RULESET_ID },
        tabId: 1,
        timeStamp: 1000 + idx * 100,
      })),
    }));

    // Badge clears per-tab override with null in protected mode so DNR badge count displays
    await controller.handleTabActivated(1);
    expect(deps.setBadgeText).toHaveBeenCalledWith({ tabId: 1, text: null });

    const firstPopup = (await controller.handleRuntimeMessage(
      { type: 'GET_POPUP_STATE', tabId: 1 },
      POPUP_SENDER,
    )) as PopupState;
    expect(firstPopup.currentTab.networkBlocked).toBe(1);
    expect(firstPopup.totalBlockedCount).toBe(1);
    expect(getTotalBlockedSync()).toBe(1);

    // Additional matches must refresh matched_rules logs and advance totalBlockedCount
    matchCount = 3;
    const logsState = (await controller.handleRuntimeMessage(
      { type: 'GET_TAB_BLOCK_LOGS', tabId: 1 },
      LOGS_SENDER,
    )) as TabBlockLogsState;
    expect(logsState.networkBlocked).toBe(3);
    expect(logsState.networkLogs).toHaveLength(3);

    const secondPopup = (await controller.handleRuntimeMessage(
      { type: 'GET_POPUP_STATE', tabId: 1 },
      POPUP_SENDER,
    )) as PopupState;
    expect(secondPopup.totalBlockedCount).toBe(3);
    expect(getTotalBlockedSync()).toBe(3);
  });

  it('revives a bfcache-restored documentId on GET_CONTENT_STATE and retires the previous doc', async () => {
    const { controller, getTabStatsSync } = createHarness();
    await controller.handleRuntimeMessage(
      { type: 'GET_CONTENT_STATE' },
      { ...CONTENT_SENDER, documentId: 'doc-1' },
    );
    // Navigate to doc-2 (retires doc-1)
    await controller.handleRuntimeMessage(
      { type: 'GET_CONTENT_STATE' },
      { ...CONTENT_SENDER, documentId: 'doc-2' },
    );
    await controller.handleRuleMatched({
      tabId: 1,
      ruleId: 1,
      url: 'https://doubleclick.net/doc2.js',
      resourceType: 'script',
      documentId: 'doc-2',
      frameId: 0,
    });
    expect(getTabStatsSync(1)?.networkBlocked).toBe(1);

    // Back-forward cache restores doc-1 -> doc-1 becomes active again, doc-2 is retired
    await controller.handleRuntimeMessage(
      { type: 'GET_CONTENT_STATE' },
      { ...CONTENT_SENDER, documentId: 'doc-1' },
    );
    expect(getTabStatsSync(1)?.documentId).toBe('doc-1');
    expect(getTabStatsSync(1)?.networkBlocked).toBe(0);

    await controller.handleRuleMatched({
      tabId: 1,
      ruleId: 1,
      url: 'https://doubleclick.net/late-doc2.js',
      resourceType: 'script',
      documentId: 'doc-2',
      frameId: 0,
    });
    expect(getTabStatsSync(1)?.networkBlocked).toBe(0);

    await controller.handleRuleMatched({
      tabId: 1,
      ruleId: 1,
      url: 'https://doubleclick.net/bfcache-doc1.js',
      resourceType: 'script',
      documentId: 'doc-1',
      frameId: 0,
    });
    await controller.handleRuntimeMessage(
      { type: 'REPORT_COSMETIC_COUNT', count: 2 },
      { ...CONTENT_SENDER, documentId: 'doc-1' },
    );
    expect(getTabStatsSync(1)?.networkBlocked).toBe(1);
    expect(getTabStatsSync(1)?.cosmeticHidden).toBe(2);
  });

  it('prevents double-counting between getMatchedRules fallback and in-flight/late debug events', async () => {
    // Case A: debug event arrives while getMatchedRules is in flight
    const harnessA = createHarness();
    const matchTsA = Date.now();
    const matchedStarted = createDeferred<void>();
    const matchedGate = createDeferred<void>();
    harnessA.deps.getMatchedRules = vi.fn(async () => {
      matchedStarted.resolve();
      await matchedGate.promise;
      return {
        rulesMatchedInfo: [
          { rule: { ruleId: 1, rulesetId: STATIC_RULESET_ID }, tabId: 1, timeStamp: matchTsA },
        ],
      };
    });

    const popupPromiseA = harnessA.controller.handleRuntimeMessage(
      { type: 'GET_POPUP_STATE', tabId: 1 },
      POPUP_SENDER,
    );
    await matchedStarted.promise;
    const rulePromiseA = harnessA.controller.handleRuleMatched({
      tabId: 1,
      ruleId: 1,
      url: 'https://doubleclick.net/race.js',
      resourceType: 'script',
      timeStamp: matchTsA,
    });
    matchedGate.resolve();
    await Promise.all([popupPromiseA, rulePromiseA]);
    expect(harnessA.getTabStatsSync(1)?.networkBlocked).toBe(1);

    // Case B: fallback records match before late debug event arrives for the same ruleId/timeStamp
    const harnessB = createHarness();
    const matchTsB = Date.now();
    harnessB.deps.getMatchedRules = vi.fn(async () => ({
      rulesMatchedInfo: [
        { rule: { ruleId: 1, rulesetId: STATIC_RULESET_ID }, tabId: 1, timeStamp: matchTsB },
      ],
    }));

    const popupB = (await harnessB.controller.handleRuntimeMessage(
      { type: 'GET_POPUP_STATE', tabId: 1 },
      POPUP_SENDER,
    )) as PopupState;
    expect(popupB.currentTab.networkBlocked).toBe(1);

    await harnessB.controller.handleRuleMatched({
      tabId: 1,
      ruleId: 1,
      url: 'https://doubleclick.net/late.js',
      resourceType: 'script',
      timeStamp: matchTsB + 10,
    });
    expect(harnessB.getTabStatsSync(1)?.networkBlocked).toBe(1);
    expect(harnessB.getTabStatsSync(1)?.networkLogs).toHaveLength(1);
    expect(harnessB.getTabStatsSync(1)?.networkLogs[0].source).toBe('debug');

    // A genuinely new second block still increments to 2
    await harnessB.controller.handleRuleMatched({
      tabId: 1,
      ruleId: 2,
      url: 'https://googlesyndication.com/second.js',
      resourceType: 'script',
      timeStamp: matchTsB + 20,
    });
    expect(harnessB.getTabStatsSync(1)?.networkBlocked).toBe(2);
  });
});
