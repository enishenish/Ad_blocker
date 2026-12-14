import {
  extractHostname,
  isHostAllowlisted,
  isSupportedPageUrl,
  normalizeDomain,
} from '../shared/domain.js';
import {
  deleteTabStats,
  getSettings,
  getTabStats,
  getTotalBlockedCount,
  resetTotalBlockedCount,
  saveSettings,
  setTabStats,
  setTotalBlockedCount,
} from '../shared/storage.js';
import {
  BlockerSettings,
  PopupState,
  RuntimeMessage,
  STATIC_RULESET_ID,
  TabStats,
} from '../shared/types.js';
import { syncDnrRules } from './dnrManager.js';

let pendingTotalIncrement = 0;
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let flushPromise: Promise<void> = Promise.resolve();

async function flushPendingTotalCount(): Promise<void> {
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }

  const runFlush = async (): Promise<void> => {
    const delta = pendingTotalIncrement;
    if (delta <= 0) {
      return;
    }
    pendingTotalIncrement = 0;
    const current = await getTotalBlockedCount();
    await setTotalBlockedCount(current + delta);
  };

  flushPromise = flushPromise.then(runFlush, runFlush);
  await flushPromise;
}

function scheduleTotalCountFlush(): void {
  pendingTotalIncrement += 1;
  if (flushTimer !== null) {
    return;
  }
  flushTimer = setTimeout(() => {
    void flushPendingTotalCount();
  }, 500);
}

function createEmptyTabStats(tabId: number, url: string): TabStats {
  return {
    tabId,
    url,
    hostname: extractHostname(url),
    networkBlocked: 0,
    cosmeticHidden: 0,
    navigationTime: Date.now(),
  };
}

async function getOrCreateTabStats(tabId: number, url: string): Promise<TabStats> {
  const existing = await getTabStats(tabId);
  if (existing && existing.url === url) {
    return existing;
  }
  const fresh = createEmptyTabStats(tabId, url);
  await setTabStats(fresh);
  return fresh;
}

async function updateBadgeForTab(
  tabId: number,
  url: string | undefined,
  settings: BlockerSettings,
  stats: TabStats | null,
): Promise<void> {
  try {
    if (!settings.enabled) {
      await chrome.action.setBadgeText({ tabId, text: 'OFF' });
      await chrome.action.setBadgeBackgroundColor({ tabId, color: '#64748b' });
      return;
    }

    if (!isSupportedPageUrl(url)) {
      await chrome.action.setBadgeText({ tabId, text: '' });
      return;
    }

    const hostname = extractHostname(url);
    if (isHostAllowlisted(hostname, settings.allowlist)) {
      await chrome.action.setBadgeText({ tabId, text: '許可' });
      await chrome.action.setBadgeBackgroundColor({ tabId, color: '#f59e0b' });
      return;
    }

    const total = (stats?.networkBlocked ?? 0) + (stats?.cosmeticHidden ?? 0);
    const text = total > 0 ? (total > 999 ? '999+' : String(total)) : '';
    await chrome.action.setBadgeText({ tabId, text });
    if (text) {
      await chrome.action.setBadgeBackgroundColor({ tabId, color: '#059669' });
    }
  } catch {
    // Tab may have been closed before badge update completed.
  }
}

async function syncFallbackBadgeOption(enabled: boolean): Promise<void> {
  const hasFeedbackListener = Boolean(chrome.declarativeNetRequest.onRuleMatchedDebug);
  try {
    await chrome.declarativeNetRequest.setExtensionActionOptions({
      displayActionCountAsBadgeText: hasFeedbackListener ? false : enabled,
    });
  } catch {
    // Ignore if unsupported in the current Chrome environment.
  }
}

async function broadcastContentState(settings: BlockerSettings): Promise<void> {
  const tabs = await chrome.tabs.query({});
  const message: RuntimeMessage = {
    type: 'APPLY_CONTENT_STATE',
    enabled: settings.enabled,
    allowlist: settings.allowlist,
  };

  await Promise.all(
    tabs.map(async (tab) => {
      if (tab.id === undefined) {
        return;
      }
      const stats = await getTabStats(tab.id);
      await updateBadgeForTab(tab.id, tab.url, settings, stats);
      if (!isSupportedPageUrl(tab.url)) {
        return;
      }
      try {
        await chrome.tabs.sendMessage(tab.id, message);
      } catch {
        // Content script may not be injected yet (e.g. discarded tab).
      }
    }),
  );
}

async function buildPopupState(requestedTabId?: number): Promise<PopupState> {
  await flushPendingTotalCount();

  const [settings, totalBlockedCount] = await Promise.all([
    getSettings(),
    getTotalBlockedCount(),
  ]);

  let targetTab: chrome.tabs.Tab | undefined;
  if (typeof requestedTabId === 'number') {
    try {
      targetTab = await chrome.tabs.get(requestedTabId);
    } catch {
      targetTab = undefined;
    }
  } else {
    const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
    targetTab = active;
  }

  const tabId = targetTab?.id ?? null;
  const url = targetTab?.url ?? '';
  const supported = isSupportedPageUrl(url);
  const hostname = extractHostname(url);
  const allowlisted = isHostAllowlisted(hostname, settings.allowlist);

  let networkBlocked = 0;
  let cosmeticHidden = 0;

  if (tabId !== null && supported) {
    const stats = await getOrCreateTabStats(tabId, url);
    networkBlocked = stats.networkBlocked;
    cosmeticHidden = stats.cosmeticHidden;

    if (typeof chrome.declarativeNetRequest.getMatchedRules === 'function') {
      try {
        const matched = await chrome.declarativeNetRequest.getMatchedRules({
          tabId,
          minTimeStamp: stats.navigationTime,
        });
        const matchedCount = matched.rulesMatchedInfo.filter(
          (info) => info.rule.rulesetId === STATIC_RULESET_ID,
        ).length;
        if (matchedCount > networkBlocked) {
          networkBlocked = matchedCount;
          await setTabStats({ ...stats, networkBlocked });
        }
      } catch {
        // getMatchedRules may not be available in all contexts.
      }
    }
  }

  return {
    enabled: settings.enabled,
    allowlist: settings.allowlist,
    totalBlockedCount,
    currentTab: {
      tabId,
      url,
      hostname,
      supported,
      allowlisted,
      networkBlocked,
      cosmeticHidden,
    },
  };
}

async function initialize(): Promise<void> {
  const settings = await getSettings();
  await syncDnrRules(settings);
  await syncFallbackBadgeOption(settings.enabled);

  const tabs = await chrome.tabs.query({});
  await Promise.all(
    tabs.map(async (tab) => {
      if (tab.id === undefined) {
        return;
      }
      const stats = await getTabStats(tab.id);
      await updateBadgeForTab(tab.id, tab.url, settings, stats);
    }),
  );
}

chrome.runtime.onInstalled.addListener(() => {
  void initialize();
});

chrome.runtime.onStartup.addListener(() => {
  void initialize();
});

if (chrome.declarativeNetRequest.onRuleMatchedDebug) {
  chrome.declarativeNetRequest.onRuleMatchedDebug.addListener((info) => {
    if (info.rule.rulesetId !== STATIC_RULESET_ID || info.request.tabId < 0) {
      return;
    }

    const tabId = info.request.tabId;
    scheduleTotalCountFlush();

    void (async () => {
      const [settings, tab] = await Promise.all([
        getSettings(),
        chrome.tabs.get(tabId).catch(() => null),
      ]);
      const url = tab?.url ?? '';
      const current = await getOrCreateTabStats(tabId, url);
      const updated: TabStats = {
        ...current,
        networkBlocked: current.networkBlocked + 1,
      };
      await setTabStats(updated);
      await updateBadgeForTab(tabId, url, settings, updated);
    })();
  });
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status !== 'loading' && !changeInfo.url) {
    return;
  }
  const url = changeInfo.url ?? tab.url ?? '';
  void (async () => {
    const settings = await getSettings();
    const fresh = createEmptyTabStats(tabId, url);
    await setTabStats(fresh);
    await updateBadgeForTab(tabId, url, settings, fresh);
  })();
});

chrome.tabs.onActivated.addListener(({ tabId }) => {
  void (async () => {
    const [settings, tab, stats] = await Promise.all([
      getSettings(),
      chrome.tabs.get(tabId).catch(() => null),
      getTabStats(tabId),
    ]);
    await updateBadgeForTab(tabId, tab?.url, settings, stats);
  })();
});

chrome.tabs.onRemoved.addListener((tabId) => {
  void deleteTabStats(tabId);
});

chrome.runtime.onMessage.addListener(
  (message: RuntimeMessage, sender, sendResponse): boolean => {
    if (!message || typeof message !== 'object' || !('type' in message)) {
      return false;
    }

    void (async () => {
      switch (message.type) {
        case 'GET_POPUP_STATE': {
          const state = await buildPopupState(message.tabId);
          sendResponse(state);
          break;
        }
        case 'SET_GLOBAL_ENABLED': {
          const current = await getSettings();
          const saved = await saveSettings({
            ...current,
            enabled: message.enabled,
          });
          await syncDnrRules(saved);
          await syncFallbackBadgeOption(saved.enabled);
          await broadcastContentState(saved);
          sendResponse(await buildPopupState());
          break;
        }
        case 'TOGGLE_ALLOWLIST': {
          const domain = normalizeDomain(message.domain);
          const current = await getSettings();
          const nextAllowlist = message.allowlisted
            ? [...current.allowlist, domain]
            : current.allowlist.filter((item) => item !== domain);
          const saved = await saveSettings({
            ...current,
            allowlist: nextAllowlist,
          });
          await syncDnrRules(saved);
          await broadcastContentState(saved);
          sendResponse(await buildPopupState());
          break;
        }
        case 'REMOVE_ALLOWLIST_DOMAIN': {
          const domain = normalizeDomain(message.domain);
          const current = await getSettings();
          const saved = await saveSettings({
            ...current,
            allowlist: current.allowlist.filter((item) => item !== domain),
          });
          await syncDnrRules(saved);
          await broadcastContentState(saved);
          sendResponse(await buildPopupState());
          break;
        }
        case 'RESET_TOTAL_COUNT': {
          pendingTotalIncrement = 0;
          if (flushTimer !== null) {
            clearTimeout(flushTimer);
            flushTimer = null;
          }
          await resetTotalBlockedCount();
          sendResponse(await buildPopupState());
          break;
        }
        case 'REPORT_COSMETIC_COUNT': {
          const tabId = sender.tab?.id;
          const url = sender.tab?.url ?? '';
          if (typeof tabId === 'number' && tabId >= 0) {
            const [settings, current] = await Promise.all([
              getSettings(),
              getOrCreateTabStats(tabId, url),
            ]);
            const nextCount = Math.max(0, Math.floor(message.count));
            const updated: TabStats = {
              ...current,
              cosmeticHidden: nextCount,
            };
            await setTabStats(updated);
            await updateBadgeForTab(tabId, url, settings, updated);
          }
          sendResponse({ ok: true });
          break;
        }
        case 'APPLY_CONTENT_STATE': {
          sendResponse({ ok: true });
          break;
        }
      }
    })();

    return true;
  },
);

void initialize();
