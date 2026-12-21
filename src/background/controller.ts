import { getDnrRuleMetaById } from '../rules/networkDomains.js';
import {
  extractHostname,
  isHostAllowlisted,
  isSupportedPageUrl,
  isValidDomain,
  normalizeDomain,
  removeMatchingAllowlistEntries,
  sanitizeBlockedUrl,
} from '../shared/domain.js';
import {
  BlockedDomainSummary,
  BlockerSettings,
  CosmeticBlockDetail,
  MAX_COSMETIC_DETAILS_PER_TAB,
  MAX_NETWORK_LOGS_PER_TAB,
  MessageErrorResponse,
  NetworkBlockLogEntry,
  OpenTabOption,
  PopupState,
  RuntimeMessage,
  STATIC_RULESET_ID,
  TabBlockLogsState,
  TabStats,
} from '../shared/types.js';

export interface MatchedRuleEvent {
  tabId: number;
  ruleId: number;
  url?: string;
  resourceType?: string;
  timeStamp?: number;
}

export interface BackgroundDeps {
  runtimeId: string;
  getSettings: () => Promise<BlockerSettings>;
  saveSettings: (settings: BlockerSettings) => Promise<BlockerSettings>;
  getTotalBlockedCount: () => Promise<number>;
  setTotalBlockedCount: (count: number) => Promise<void>;
  resetTotalBlockedCount: () => Promise<void>;
  getTabStats: (tabId: number) => Promise<TabStats | null>;
  setTabStats: (stats: TabStats) => Promise<void>;
  deleteTabStats: (tabId: number) => Promise<void>;
  syncDnrRules: (settings: BlockerSettings) => Promise<void>;
  hasFeedbackListener: () => boolean;
  setExtensionActionOptions: (options: { displayActionCountAsBadgeText: boolean }) => Promise<void>;
  getMatchedRules?: (details: {
    tabId: number;
    minTimeStamp: number;
  }) => Promise<chrome.declarativeNetRequest.RulesMatchedDetails>;
  getTab: (tabId: number) => Promise<chrome.tabs.Tab | null>;
  queryTabs: (queryInfo: chrome.tabs.QueryInfo) => Promise<chrome.tabs.Tab[]>;
  sendTabMessage: (tabId: number, message: RuntimeMessage) => Promise<void>;
  setBadgeText: (details: chrome.action.BadgeTextDetails) => Promise<void>;
  setBadgeBackgroundColor: (details: chrome.action.BadgeColorDetails) => Promise<void>;
}

function isValidOptionalTabId(value: unknown): value is number | undefined {
  return value === undefined || (typeof value === 'number' && Number.isInteger(value) && value >= 0);
}

function createEmptyTabStats(tabId: number, url: string): TabStats {
  return {
    tabId,
    url,
    hostname: extractHostname(url),
    networkBlocked: 0,
    cosmeticHidden: 0,
    navigationTime: Date.now(),
    networkLogs: [],
    cosmeticDetails: [],
  };
}

function summarizeTopBlockedDomains(
  logs: readonly NetworkBlockLogEntry[],
  limit = 4,
): BlockedDomainSummary[] {
  const counts = new Map<string, BlockedDomainSummary>();
  for (const entry of logs) {
    const label = entry.ruleLabel || entry.host || `rule-${entry.ruleId}`;
    const existing = counts.get(label);
    if (existing) {
      existing.count += 1;
    } else {
      counts.set(label, { label, category: entry.category, count: 1 });
    }
  }
  return Array.from(counts.values())
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))
    .slice(0, limit);
}

const MAX_COSMETIC_DETAILS_INPUT = 200;

function parseCosmeticDetails(raw: unknown): CosmeticBlockDetail[] | null {
  if (raw === undefined) {
    return [];
  }
  if (!Array.isArray(raw) || raw.length > MAX_COSMETIC_DETAILS_INPUT) {
    return null;
  }

  const sanitized: CosmeticBlockDetail[] = [];
  const seenSelectors = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') {
      return null;
    }
    const candidate = item as { selector?: unknown; count?: unknown };
    if (
      typeof candidate.selector !== 'string' ||
      candidate.selector.trim().length === 0 ||
      candidate.selector.length > 200
    ) {
      return null;
    }
    const trimmedSelector = candidate.selector.trim();
    if (seenSelectors.has(trimmedSelector)) {
      return null;
    }
    if (
      typeof candidate.count !== 'number' ||
      !Number.isFinite(candidate.count) ||
      !Number.isInteger(candidate.count) ||
      candidate.count < 1
    ) {
      return null;
    }
    seenSelectors.add(trimmedSelector);
    sanitized.push({
      selector: trimmedSelector,
      count: candidate.count,
    });
  }

  sanitized.sort((a, b) => b.count - a.count || a.selector.localeCompare(b.selector));
  return sanitized.slice(0, MAX_COSMETIC_DETAILS_PER_TAB);
}

export function createBackgroundController(deps: BackgroundDeps) {
  let pendingTotalIncrement = 0;
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  let flushPromise: Promise<void> = Promise.resolve();
  let logSeq = 0;
  const tabQueues = new Map<number, Promise<unknown>>();

  function enqueueTabUpdate<T>(tabId: number, task: () => Promise<T>): Promise<T> {
    const previous = tabQueues.get(tabId) ?? Promise.resolve();
    const next = previous.then(task, task).finally(() => {
      if (tabQueues.get(tabId) === next) {
        tabQueues.delete(tabId);
      }
    });
    tabQueues.set(tabId, next);
    return next;
  }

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
      const current = await deps.getTotalBlockedCount();
      await deps.setTotalBlockedCount(current + delta);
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

  async function getOrCreateTabStats(tabId: number, url: string): Promise<TabStats> {
    const existing = await deps.getTabStats(tabId);
    if (existing && (existing.url === url || url === '')) {
      return existing;
    }
    const fresh = createEmptyTabStats(tabId, url);
    await deps.setTabStats(fresh);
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
        await deps.setBadgeText({ tabId, text: 'OFF' });
        await deps.setBadgeBackgroundColor({ tabId, color: '#64748b' });
        return;
      }

      if (!isSupportedPageUrl(url)) {
        await deps.setBadgeText({ tabId, text: '' });
        return;
      }

      const hostname = extractHostname(url);
      if (isHostAllowlisted(hostname, settings.allowlist)) {
        await deps.setBadgeText({ tabId, text: '許可' });
        await deps.setBadgeBackgroundColor({ tabId, color: '#f59e0b' });
        return;
      }

      const total = (stats?.networkBlocked ?? 0) + (stats?.cosmeticHidden ?? 0);
      const text = total > 0 ? (total > 999 ? '999+' : String(total)) : '';
      await deps.setBadgeText({ tabId, text });
      if (text) {
        await deps.setBadgeBackgroundColor({ tabId, color: '#059669' });
      }
    } catch {
      // Tab may have been closed before badge update completed.
    }
  }

  async function syncFallbackBadgeOption(enabled: boolean): Promise<void> {
    try {
      await deps.setExtensionActionOptions({
        displayActionCountAsBadgeText: deps.hasFeedbackListener() ? false : enabled,
      });
    } catch {
      // Ignore if unsupported in the current Chrome environment.
    }
  }

  async function broadcastContentState(settings: BlockerSettings): Promise<void> {
    const tabs = await deps.queryTabs({});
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
        const stats = await deps.getTabStats(tab.id);
        await updateBadgeForTab(tab.id, tab.url, settings, stats);
        if (!isSupportedPageUrl(tab.url)) {
          return;
        }
        try {
          await deps.sendTabMessage(tab.id, message);
        } catch {
          // Content script may not be injected yet (e.g. discarded tab).
        }
      }),
    );
  }

  async function updateSettingsAndSync(
    updater: (current: BlockerSettings) => BlockerSettings,
    options?: { syncFallbackBadge?: boolean; tabId?: number },
  ): Promise<PopupState> {
    const current = await deps.getSettings();
    const saved = await deps.saveSettings(updater(current));
    await deps.syncDnrRules(saved);
    if (options?.syncFallbackBadge) {
      await syncFallbackBadgeOption(saved.enabled);
    }
    await broadcastContentState(saved);
    return buildPopupState(options?.tabId);
  }

  function buildNetworkLogEntry(
    ruleId: number,
    options: {
      url?: string;
      resourceType?: string;
      timeStamp?: number;
      source: 'debug' | 'matched_rules';
    },
  ): NetworkBlockLogEntry {
    const meta = getDnrRuleMetaById(ruleId);
    const category = meta?.category ?? 'url_filter';
    const ruleLabel = meta?.label ?? `rule-${ruleId}`;
    const sanitized = sanitizeBlockedUrl(options.url);
    const host = sanitized.host || (category !== 'url_filter' ? ruleLabel : '');
    const displayUrl = sanitized.displayUrl || meta?.urlFilter || `rule #${ruleId}`;
    logSeq += 1;
    const timestamp =
      typeof options.timeStamp === 'number' && Number.isFinite(options.timeStamp)
        ? options.timeStamp
        : Date.now();

    return {
      id: `${timestamp}-${logSeq}`,
      timestamp,
      ruleId,
      category,
      ruleLabel,
      host,
      displayUrl,
      resourceType: options.resourceType || 'other',
      source: options.source,
    };
  }

  async function syncMatchedRulesFallback(tabId: number, stats: TabStats): Promise<TabStats> {
    if (!deps.getMatchedRules) {
      return stats;
    }

    try {
      const matched = await deps.getMatchedRules({
        tabId,
        minTimeStamp: stats.navigationTime,
      });
      const staticMatches = matched.rulesMatchedInfo.filter(
        (info) => info.rule.rulesetId === STATIC_RULESET_ID,
      );
      if (staticMatches.length === 0) {
        return stats;
      }

      let changed = false;
      let nextBlocked = stats.networkBlocked;
      let nextLogs = stats.networkLogs;

      if (staticMatches.length > nextBlocked) {
        nextBlocked = staticMatches.length;
        changed = true;
      }

      if (nextLogs.length === 0) {
        const sortedMatches = [...staticMatches].sort((a, b) => b.timeStamp - a.timeStamp);
        nextLogs = sortedMatches.slice(0, MAX_NETWORK_LOGS_PER_TAB).map((info) =>
          buildNetworkLogEntry(info.rule.ruleId, {
            timeStamp: info.timeStamp,
            source: 'matched_rules',
          }),
        );
        changed = true;
      }

      if (changed) {
        const updated: TabStats = {
          ...stats,
          networkBlocked: nextBlocked,
          networkLogs: nextLogs,
        };
        await deps.setTabStats(updated);
        return updated;
      }
    } catch {
      // getMatchedRules may not be available in all contexts.
    }

    return stats;
  }

  async function resolveTabSnapshot(
    targetTab: chrome.tabs.Tab | null,
    settings: BlockerSettings,
  ): Promise<{
    tabId: number | null;
    url: string;
    supported: boolean;
    hostname: string | null;
    allowlisted: boolean;
    stats: TabStats | null;
  }> {
    const tabId = targetTab?.id ?? null;
    const url = targetTab?.url ?? '';
    const supported = isSupportedPageUrl(url);
    const hostname = extractHostname(url);
    const allowlisted = isHostAllowlisted(hostname, settings.allowlist);

    let stats: TabStats | null = null;
    if (tabId !== null && supported) {
      stats = await enqueueTabUpdate(tabId, async () => {
        const current = await getOrCreateTabStats(tabId, url);
        return syncMatchedRulesFallback(tabId, current);
      });
    }

    return { tabId, url, supported, hostname, allowlisted, stats };
  }

  async function buildPopupState(requestedTabId?: number): Promise<PopupState> {
    await flushPendingTotalCount();

    const [settings, totalBlockedCount] = await Promise.all([
      deps.getSettings(),
      deps.getTotalBlockedCount(),
    ]);

    let targetTab: chrome.tabs.Tab | null = null;
    if (typeof requestedTabId === 'number') {
      targetTab = await deps.getTab(requestedTabId);
    } else {
      const [active] = await deps.queryTabs({ active: true, currentWindow: true });
      targetTab = active ?? null;
    }

    const snapshot = await resolveTabSnapshot(targetTab, settings);
    const stats = snapshot.stats;

    return {
      enabled: settings.enabled,
      allowlist: settings.allowlist,
      totalBlockedCount,
      currentTab: {
        tabId: snapshot.tabId,
        url: snapshot.url,
        hostname: snapshot.hostname,
        supported: snapshot.supported,
        allowlisted: snapshot.allowlisted,
        networkBlocked: stats?.networkBlocked ?? 0,
        cosmeticHidden: stats?.cosmeticHidden ?? 0,
        detailedLoggingAvailable: deps.hasFeedbackListener(),
        topBlockedDomains: stats ? summarizeTopBlockedDomains(stats.networkLogs, 4) : [],
        topCosmeticSelectors: stats ? stats.cosmeticDetails.slice(0, 3) : [],
      },
    };
  }

  async function buildTabBlockLogs(requestedTabId?: number): Promise<TabBlockLogsState> {
    await flushPendingTotalCount();

    const [settings, allTabs] = await Promise.all([
      deps.getSettings(),
      deps.queryTabs({}),
    ]);

    const supportedTabs = allTabs.filter(
      (tab): tab is chrome.tabs.Tab & { id: number } =>
        typeof tab.id === 'number' && isSupportedPageUrl(tab.url),
    );

    const openTabs: OpenTabOption[] = await Promise.all(
      supportedTabs.map(async (tab) => {
        const stats = await deps.getTabStats(tab.id);
        const hostname = extractHostname(tab.url);
        const blockedTotal = (stats?.networkBlocked ?? 0) + (stats?.cosmeticHidden ?? 0);
        return {
          tabId: tab.id,
          title: tab.title?.trim() || hostname || tab.url || `Tab ${tab.id}`,
          hostname,
          blockedTotal,
        };
      }),
    );

    let targetTab: chrome.tabs.Tab | null = null;
    if (typeof requestedTabId === 'number') {
      targetTab = await deps.getTab(requestedTabId);
    } else {
      targetTab =
        supportedTabs.find((tab) => tab.active) ?? supportedTabs[0] ?? null;
    }

    const snapshot = await resolveTabSnapshot(targetTab, settings);
    const stats = snapshot.stats;

    return {
      enabled: settings.enabled,
      detailedLoggingAvailable: deps.hasFeedbackListener(),
      tabId: snapshot.tabId,
      url: snapshot.url,
      hostname: snapshot.hostname,
      supported: snapshot.supported,
      allowlisted: snapshot.allowlisted,
      networkBlocked: stats?.networkBlocked ?? 0,
      cosmeticHidden: stats?.cosmeticHidden ?? 0,
      networkLogs: stats?.networkLogs ?? [],
      cosmeticDetails: stats?.cosmeticDetails ?? [],
      openTabs,
    };
  }

  async function initialize(): Promise<void> {
    const settings = await deps.getSettings();
    await deps.syncDnrRules(settings);
    await syncFallbackBadgeOption(settings.enabled);

    const tabs = await deps.queryTabs({});
    await Promise.all(
      tabs.map(async (tab) => {
        if (tab.id === undefined) {
          return;
        }
        const stats = await deps.getTabStats(tab.id);
        await updateBadgeForTab(tab.id, tab.url, settings, stats);
      }),
    );
  }

  function handleRuleMatched(event: MatchedRuleEvent): Promise<void> {
    const { tabId } = event;
    scheduleTotalCountFlush();
    return enqueueTabUpdate(tabId, async () => {
      const [settings, tab] = await Promise.all([deps.getSettings(), deps.getTab(tabId)]);
      const url = tab?.url ?? '';
      const current = await getOrCreateTabStats(tabId, url);
      const entry = buildNetworkLogEntry(event.ruleId, {
        url: event.url,
        resourceType: event.resourceType,
        timeStamp: event.timeStamp,
        source: 'debug',
      });
      const updated: TabStats = {
        ...current,
        networkBlocked: current.networkBlocked + 1,
        networkLogs: [entry, ...current.networkLogs].slice(0, MAX_NETWORK_LOGS_PER_TAB),
      };
      await deps.setTabStats(updated);
      await updateBadgeForTab(tabId, url, settings, updated);
    });
  }

  function handleTabUpdated(tabId: number, url: string): Promise<void> {
    return enqueueTabUpdate(tabId, async () => {
      const settings = await deps.getSettings();
      const fresh = createEmptyTabStats(tabId, url);
      await deps.setTabStats(fresh);
      await updateBadgeForTab(tabId, url, settings, fresh);
    });
  }

  async function handleTabActivated(tabId: number): Promise<void> {
    const [settings, tab, stats] = await Promise.all([
      deps.getSettings(),
      deps.getTab(tabId),
      deps.getTabStats(tabId),
    ]);
    await updateBadgeForTab(tabId, tab?.url, settings, stats);
  }

  function handleTabRemoved(tabId: number): Promise<void> {
    tabQueues.delete(tabId);
    return deps.deleteTabStats(tabId);
  }

  async function handleRuntimeMessage(
    message: unknown,
    sender: Pick<chrome.runtime.MessageSender, 'id' | 'tab' | 'url' | 'frameId'>,
  ): Promise<PopupState | TabBlockLogsState | { ok: true } | MessageErrorResponse> {
    if (sender.id !== deps.runtimeId) {
      return { error: 'UNAUTHORIZED_SENDER' };
    }
    if (!message || typeof message !== 'object' || !('type' in message)) {
      return { error: 'INVALID_MESSAGE' };
    }

    const msg = message as RuntimeMessage;
    const extensionOriginPrefix = `chrome-extension://${deps.runtimeId}/`;

    try {
      if (msg.type === 'REPORT_COSMETIC_COUNT') {
        const tabId = sender.tab?.id;
        if (typeof tabId !== 'number' || tabId < 0) {
          return { error: 'FORBIDDEN_SENDER' };
        }
        if (sender.frameId !== undefined && sender.frameId !== 0) {
          return { error: 'FORBIDDEN_SENDER' };
        }
        if (sender.tab?.url !== undefined && !isSupportedPageUrl(sender.tab.url)) {
          return { error: 'FORBIDDEN_SENDER' };
        }
        if (typeof msg.count !== 'number' || !Number.isFinite(msg.count)) {
          return { error: 'INVALID_PAYLOAD' };
        }
        const details = parseCosmeticDetails(msg.details);
        if (details === null) {
          return { error: 'INVALID_PAYLOAD' };
        }
        const url = sender.tab?.url ?? '';
        const nextCount = Math.max(0, Math.floor(msg.count));
        await enqueueTabUpdate(tabId, async () => {
          const [settings, current] = await Promise.all([
            deps.getSettings(),
            getOrCreateTabStats(tabId, url),
          ]);
          const updated: TabStats = {
            ...current,
            cosmeticHidden: nextCount,
            cosmeticDetails: nextCount === 0 ? [] : details,
          };
          await deps.setTabStats(updated);
          await updateBadgeForTab(tabId, url, settings, updated);
        });
        return { ok: true };
      }

      if (msg.type === 'APPLY_CONTENT_STATE') {
        return { ok: true };
      }

      // Management messages must originate from extension pages (never web content scripts).
      const isExtensionPage =
        sender.url !== undefined
          ? sender.url.startsWith(extensionOriginPrefix)
          : sender.tab === undefined;
      if (!isExtensionPage) {
        return { error: 'FORBIDDEN_SENDER' };
      }

      switch (msg.type) {
        case 'GET_POPUP_STATE': {
          if (!isValidOptionalTabId(msg.tabId)) {
            return { error: 'INVALID_PAYLOAD' };
          }
          return await buildPopupState(msg.tabId);
        }
        case 'GET_TAB_BLOCK_LOGS': {
          if (!isValidOptionalTabId(msg.tabId)) {
            return { error: 'INVALID_PAYLOAD' };
          }
          return await buildTabBlockLogs(msg.tabId);
        }
        case 'SET_GLOBAL_ENABLED': {
          if (typeof msg.enabled !== 'boolean' || !isValidOptionalTabId(msg.tabId)) {
            return { error: 'INVALID_PAYLOAD' };
          }
          return await updateSettingsAndSync(
            (current) => ({ ...current, enabled: msg.enabled }),
            { syncFallbackBadge: true, tabId: msg.tabId },
          );
        }
        case 'TOGGLE_ALLOWLIST': {
          if (
            typeof msg.domain !== 'string' ||
            typeof msg.allowlisted !== 'boolean' ||
            !isValidDomain(msg.domain) ||
            !isValidOptionalTabId(msg.tabId)
          ) {
            return { error: 'INVALID_PAYLOAD' };
          }
          const domain = normalizeDomain(msg.domain);
          return await updateSettingsAndSync(
            (current) => ({
              ...current,
              allowlist: msg.allowlisted
                ? [...current.allowlist, domain]
                : removeMatchingAllowlistEntries(current.allowlist, domain),
            }),
            { tabId: msg.tabId },
          );
        }
        case 'REMOVE_ALLOWLIST_DOMAIN': {
          if (
            typeof msg.domain !== 'string' ||
            !isValidDomain(msg.domain) ||
            !isValidOptionalTabId(msg.tabId)
          ) {
            return { error: 'INVALID_PAYLOAD' };
          }
          const domain = normalizeDomain(msg.domain);
          return await updateSettingsAndSync(
            (current) => ({
              ...current,
              allowlist: current.allowlist.filter((item) => item !== domain),
            }),
            { tabId: msg.tabId },
          );
        }
        case 'RESET_TOTAL_COUNT': {
          if (!isValidOptionalTabId(msg.tabId)) {
            return { error: 'INVALID_PAYLOAD' };
          }
          pendingTotalIncrement = 0;
          if (flushTimer !== null) {
            clearTimeout(flushTimer);
            flushTimer = null;
          }
          await deps.resetTotalBlockedCount();
          return await buildPopupState(msg.tabId);
        }
        default: {
          return { error: 'UNKNOWN_MESSAGE_TYPE' };
        }
      }
    } catch (err) {
      return {
        error: err instanceof Error ? err.message : 'INTERNAL_ERROR',
      };
    }
  }

  return {
    initialize,
    handleRuleMatched,
    handleTabUpdated,
    handleTabActivated,
    handleTabRemoved,
    handleRuntimeMessage,
  };
}
