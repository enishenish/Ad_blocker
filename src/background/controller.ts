import { getCosmeticSelectorsForHost } from '../rules/cosmeticSelectors.js';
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
import { SETTINGS_KEY } from '../shared/storage.js';
import {
  BlockedDomainSummary,
  BlockerSettings,
  ContentStateResponse,
  CosmeticBlockDetail,
  MAX_COSMETIC_COUNT,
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

const MAX_COSMETIC_DETAILS_INPUT = 200;
const COSMETIC_RATE_LIMIT_MAX = 30;
const COSMETIC_RATE_LIMIT_WINDOW_MS = 5000;
const MAX_RESOURCE_TYPE_LEN = 32;
const MAX_RULE_LABEL_LEN = 128;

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

function createEmptyTabStats(
  tabId: number,
  hostname: string | null,
  generation: number,
): TabStats {
  return {
    tabId,
    hostname,
    networkBlocked: 0,
    cosmeticHidden: 0,
    navigationTime: Date.now(),
    generation,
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

function parseCosmeticDetails(
  raw: unknown,
  allowedSelectors: ReadonlySet<string>,
  totalCount: number,
): CosmeticBlockDetail[] | null {
  if (raw === undefined) {
    return [];
  }
  if (!Array.isArray(raw) || raw.length > MAX_COSMETIC_DETAILS_INPUT) {
    return null;
  }
  if (totalCount === 0 && raw.length > 0) {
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
    if (seenSelectors.has(trimmedSelector) || !allowedSelectors.has(trimmedSelector)) {
      return null;
    }
    if (
      typeof candidate.count !== 'number' ||
      !Number.isSafeInteger(candidate.count) ||
      candidate.count < 1 ||
      candidate.count > totalCount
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

function isValidContentSender(
  sender: Pick<chrome.runtime.MessageSender, 'id' | 'tab' | 'url' | 'frameId'>,
): sender is { id: string; tab: chrome.tabs.Tab & { id: number; url: string }; url: string; frameId: 0 } {
  const tabId = sender.tab?.id;
  if (typeof tabId !== 'number' || !Number.isInteger(tabId) || tabId < 0) {
    return false;
  }
  if (sender.frameId !== 0) {
    return false;
  }
  if (sender.tab?.incognito) {
    return false;
  }
  if (typeof sender.url !== 'string' || !isSupportedPageUrl(sender.url)) {
    return false;
  }
  if (typeof sender.tab?.url !== 'string' || !isSupportedPageUrl(sender.tab.url)) {
    return false;
  }
  return extractHostname(sender.url) === extractHostname(sender.tab.url);
}

export function createBackgroundController(deps: BackgroundDeps) {
  let pendingTotalIncrement = 0;
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  let flushPromise: Promise<void> = Promise.resolve();
  let settingsQueue: Promise<unknown> = Promise.resolve();
  let dnrSyncFailed = false;
  let logSeq = 0;
  const tabQueues = new Map<number, Promise<unknown>>();
  const tabGenerations = new Map<number, number>();
  const closedTabs = new Set<number>();
  const cosmeticReportTimestamps = new Map<number, number[]>();

  function getTabGeneration(tabId: number): number {
    return tabGenerations.get(tabId) ?? 0;
  }

  function bumpTabGeneration(tabId: number): number {
    const next = getTabGeneration(tabId) + 1;
    tabGenerations.set(tabId, next);
    return next;
  }

  function isRateLimited(tabId: number): boolean {
    const now = Date.now();
    const cutoff = now - COSMETIC_RATE_LIMIT_WINDOW_MS;
    const history = (cosmeticReportTimestamps.get(tabId) ?? []).filter((ts) => ts >= cutoff);
    if (history.length >= COSMETIC_RATE_LIMIT_MAX) {
      cosmeticReportTimestamps.set(tabId, history);
      return true;
    }
    history.push(now);
    cosmeticReportTimestamps.set(tabId, history);
    return false;
  }

  function enqueueSettingsUpdate<T>(task: () => Promise<T>): Promise<T> {
    const next = settingsQueue.then(task, task);
    settingsQueue = next.catch(() => undefined);
    return next;
  }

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

  async function resetTotalCountSerialized(): Promise<void> {
    pendingTotalIncrement = 0;
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    const runReset = async (): Promise<void> => {
      pendingTotalIncrement = 0;
      await deps.resetTotalBlockedCount();
    };
    flushPromise = flushPromise.then(runReset, runReset);
    await flushPromise;
  }

  async function getOrCreateTabStats(
    tabId: number,
    hostname: string | null,
    generation: number,
  ): Promise<TabStats> {
    const existing = await deps.getTabStats(tabId);
    if (
      existing &&
      existing.generation === generation &&
      (existing.hostname === hostname || hostname === null)
    ) {
      return existing;
    }
    const fresh = createEmptyTabStats(tabId, hostname, generation);
    await deps.setTabStats(fresh);
    return fresh;
  }

  async function updateBadgeForTab(
    tabId: number,
    url: string | undefined,
    settings: BlockerSettings,
    stats: TabStats | null,
    incognito = false,
  ): Promise<void> {
    try {
      if (incognito) {
        await deps.setBadgeText({ tabId, text: '' });
        return;
      }

      if (dnrSyncFailed) {
        await deps.setBadgeText({ tabId, text: '!' });
        await deps.setBadgeBackgroundColor({ tabId, color: '#dc2626' });
        return;
      }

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

  async function syncDnrWithRetry(settings: BlockerSettings): Promise<boolean> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await deps.syncDnrRules(settings);
        dnrSyncFailed = false;
        return true;
      } catch {
        // Retry once on transient DNR error.
      }
    }
    dnrSyncFailed = true;
    return false;
  }

  async function broadcastContentState(settings: BlockerSettings): Promise<void> {
    const tabs = await deps.queryTabs({});

    await Promise.all(
      tabs.map(async (tab) => {
        if (tab.id === undefined) {
          return;
        }
        const stats = tab.incognito ? null : await deps.getTabStats(tab.id);
        await updateBadgeForTab(tab.id, tab.url, settings, stats, Boolean(tab.incognito));
        if (tab.incognito || !isSupportedPageUrl(tab.url)) {
          return;
        }
        const shouldHide =
          settings.enabled && !isHostAllowlisted(extractHostname(tab.url), settings.allowlist);
        const message: RuntimeMessage = {
          type: 'APPLY_CONTENT_STATE',
          shouldHide,
        };
        try {
          await deps.sendTabMessage(tab.id, message);
        } catch {
          // Content script may not be injected yet (e.g. discarded tab).
        }
      }),
    );
  }

  function updateSettingsAndSync(
    updater: (current: BlockerSettings) => BlockerSettings,
    options?: { syncFallbackBadge?: boolean; tabId?: number; incognito?: boolean },
  ): Promise<PopupState> {
    return enqueueSettingsUpdate(async () => {
      const current = await deps.getSettings();
      const saved = await deps.saveSettings(updater(current));
      await syncDnrWithRetry(saved);
      if (options?.syncFallbackBadge) {
        await syncFallbackBadgeOption(saved.enabled);
      }
      await broadcastContentState(saved);
      return buildPopupState(options?.tabId, options?.incognito ?? false);
    });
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
    const rawLabel = meta?.label ?? `rule-${ruleId}`;
    const ruleLabel = rawLabel.slice(0, MAX_RULE_LABEL_LEN);
    const sanitized = sanitizeBlockedUrl(options.url);
    const host = sanitized.host || (category !== 'url_filter' ? ruleLabel : '');
    const displayUrl = sanitized.displayUrl || meta?.urlFilter || `rule #${ruleId}`;
    const resourceType = (options.resourceType || 'other').slice(0, MAX_RESOURCE_TYPE_LEN);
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
      resourceType,
      source: options.source,
    };
  }

  async function syncMatchedRulesFallback(tabId: number, stats: TabStats): Promise<TabStats> {
    if (!deps.getMatchedRules || closedTabs.has(tabId)) {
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

      if (changed && !closedTabs.has(tabId)) {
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
    supported: boolean;
    hostname: string | null;
    allowlisted: boolean;
    stats: TabStats | null;
  }> {
    const tabId = targetTab?.id ?? null;
    const url = targetTab?.url ?? '';
    const isIncognito = Boolean(targetTab?.incognito);
    const supported = !isIncognito && isSupportedPageUrl(url);
    const hostname = supported ? extractHostname(url) : null;
    const allowlisted = isHostAllowlisted(hostname, settings.allowlist);

    let stats: TabStats | null = null;
    if (tabId !== null && supported && !closedTabs.has(tabId)) {
      const generation = getTabGeneration(tabId);
      stats = await enqueueTabUpdate(tabId, async () => {
        if (closedTabs.has(tabId) || getTabGeneration(tabId) !== generation) {
          return null;
        }
        const current = await getOrCreateTabStats(tabId, hostname, generation);
        return syncMatchedRulesFallback(tabId, current);
      });
    }

    return { tabId, supported, hostname, allowlisted, stats };
  }

  async function buildPopupState(
    requestedTabId?: number,
    senderIncognito = false,
  ): Promise<PopupState> {
    await flushPendingTotalCount();

    const [settings, totalBlockedCount] = await Promise.all([
      deps.getSettings(),
      deps.getTotalBlockedCount(),
    ]);

    let targetTab: chrome.tabs.Tab | null = null;
    if (typeof requestedTabId === 'number') {
      const fetched = await deps.getTab(requestedTabId);
      targetTab = fetched && Boolean(fetched.incognito) === senderIncognito ? fetched : null;
    } else {
      const [active] = await deps.queryTabs({ active: true, currentWindow: true });
      targetTab = active && Boolean(active.incognito) === senderIncognito ? active : null;
    }

    const snapshot = await resolveTabSnapshot(targetTab, settings);
    const stats = snapshot.stats;

    return {
      enabled: settings.enabled,
      dnrSyncFailed,
      allowlist: settings.allowlist,
      totalBlockedCount,
      currentTab: {
        tabId: snapshot.tabId,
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

  async function buildTabBlockLogs(
    requestedTabId?: number,
    senderIncognito = false,
  ): Promise<TabBlockLogsState> {
    await flushPendingTotalCount();

    const [settings, allTabs] = await Promise.all([
      deps.getSettings(),
      deps.queryTabs({}),
    ]);

    const supportedTabs = allTabs.filter(
      (tab): tab is chrome.tabs.Tab & { id: number } =>
        typeof tab.id === 'number' &&
        Boolean(tab.incognito) === senderIncognito &&
        !tab.incognito &&
        isSupportedPageUrl(tab.url),
    );

    const openTabs: OpenTabOption[] = await Promise.all(
      supportedTabs.map(async (tab) => {
        const stats = await deps.getTabStats(tab.id);
        const hostname = extractHostname(tab.url);
        const blockedTotal = (stats?.networkBlocked ?? 0) + (stats?.cosmeticHidden ?? 0);
        return {
          tabId: tab.id,
          title: tab.title?.trim() || hostname || `Tab ${tab.id}`,
          hostname,
          blockedTotal,
        };
      }),
    );

    let targetTab: chrome.tabs.Tab | null = null;
    if (typeof requestedTabId === 'number') {
      const fetched = await deps.getTab(requestedTabId);
      targetTab = fetched && Boolean(fetched.incognito) === senderIncognito ? fetched : null;
    } else {
      targetTab =
        supportedTabs.find((tab) => tab.active) ?? supportedTabs[0] ?? null;
    }

    const snapshot = await resolveTabSnapshot(targetTab, settings);
    const stats = snapshot.stats;

    return {
      enabled: settings.enabled,
      dnrSyncFailed,
      detailedLoggingAvailable: deps.hasFeedbackListener(),
      tabId: snapshot.tabId,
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

  function initialize(): Promise<void> {
    return enqueueSettingsUpdate(async () => {
      const settings = await deps.getSettings();
      await syncDnrWithRetry(settings);
      await syncFallbackBadgeOption(settings.enabled);

      const tabs = await deps.queryTabs({});
      await Promise.all(
        tabs.map(async (tab) => {
          if (tab.id === undefined) {
            return;
          }
          const stats = tab.incognito ? null : await deps.getTabStats(tab.id);
          await updateBadgeForTab(tab.id, tab.url, settings, stats, Boolean(tab.incognito));
        }),
      );
    });
  }

  function handleStorageChanged(
    changes: Record<string, unknown>,
    areaName: string,
  ): Promise<void> {
    if (areaName !== 'sync' || !(SETTINGS_KEY in changes)) {
      return Promise.resolve();
    }
    return enqueueSettingsUpdate(async () => {
      const settings = await deps.getSettings();
      await syncDnrWithRetry(settings);
      await syncFallbackBadgeOption(settings.enabled);
      await broadcastContentState(settings);
    });
  }

  function handleRuleMatched(event: MatchedRuleEvent): Promise<void> {
    const { tabId } = event;
    const expectedGeneration = getTabGeneration(tabId);
    return enqueueTabUpdate(tabId, async () => {
      if (closedTabs.has(tabId) || getTabGeneration(tabId) !== expectedGeneration) {
        return;
      }
      const [settings, tab] = await Promise.all([deps.getSettings(), deps.getTab(tabId)]);
      if (!tab || tab.incognito || !isSupportedPageUrl(tab.url)) {
        return;
      }
      if (closedTabs.has(tabId) || getTabGeneration(tabId) !== expectedGeneration) {
        return;
      }
      const hostname = extractHostname(tab.url);
      scheduleTotalCountFlush();
      const current = await getOrCreateTabStats(tabId, hostname, expectedGeneration);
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
      await updateBadgeForTab(tabId, tab.url, settings, updated, false);
    });
  }

  function handleTabUpdated(tabId: number, url: string, incognito = false): Promise<void> {
    closedTabs.delete(tabId);
    cosmeticReportTimestamps.delete(tabId);
    const generation = bumpTabGeneration(tabId);
    return enqueueTabUpdate(tabId, async () => {
      if (closedTabs.has(tabId) || getTabGeneration(tabId) !== generation) {
        return;
      }
      const settings = await deps.getSettings();
      if (incognito || !isSupportedPageUrl(url)) {
        await deps.deleteTabStats(tabId);
        await updateBadgeForTab(tabId, url, settings, null, incognito);
        return;
      }
      const hostname = extractHostname(url);
      const fresh = createEmptyTabStats(tabId, hostname, generation);
      await deps.setTabStats(fresh);
      await updateBadgeForTab(tabId, url, settings, fresh, false);
    });
  }

  async function handleTabActivated(tabId: number): Promise<void> {
    const [settings, tab, stats] = await Promise.all([
      deps.getSettings(),
      deps.getTab(tabId),
      deps.getTabStats(tabId),
    ]);
    await updateBadgeForTab(
      tabId,
      tab?.url,
      settings,
      tab?.incognito ? null : stats,
      Boolean(tab?.incognito),
    );
  }

  function handleTabRemoved(tabId: number): Promise<void> {
    closedTabs.add(tabId);
    bumpTabGeneration(tabId);
    cosmeticReportTimestamps.delete(tabId);
    return enqueueTabUpdate(tabId, async () => {
      await deps.deleteTabStats(tabId);
    }).finally(() => {
      tabGenerations.delete(tabId);
    });
  }

  async function handleRuntimeMessage(
    message: unknown,
    sender: Pick<chrome.runtime.MessageSender, 'id' | 'tab' | 'url' | 'frameId'>,
  ): Promise<
    PopupState | TabBlockLogsState | ContentStateResponse | { ok: true } | MessageErrorResponse
  > {
    if (sender.id !== deps.runtimeId) {
      return { error: 'UNAUTHORIZED_SENDER' };
    }
    if (!message || typeof message !== 'object' || !('type' in message)) {
      return { error: 'INVALID_MESSAGE' };
    }

    const msg = message as RuntimeMessage;
    const extensionOriginPrefix = `chrome-extension://${deps.runtimeId}/`;

    try {
      if (msg.type === 'GET_CONTENT_STATE') {
        if (!isValidContentSender(sender)) {
          return { error: 'FORBIDDEN_SENDER' };
        }
        const settings = await deps.getSettings();
        const hostname = extractHostname(sender.tab.url);
        const shouldHide = settings.enabled && !isHostAllowlisted(hostname, settings.allowlist);
        return { shouldHide };
      }

      if (msg.type === 'REPORT_COSMETIC_COUNT') {
        if (!isValidContentSender(sender)) {
          return { error: 'FORBIDDEN_SENDER' };
        }
        const tabId = sender.tab.id;
        if (isRateLimited(tabId)) {
          return { error: 'RATE_LIMITED' };
        }
        if (
          typeof msg.count !== 'number' ||
          !Number.isSafeInteger(msg.count) ||
          msg.count < 0 ||
          msg.count > MAX_COSMETIC_COUNT
        ) {
          return { error: 'INVALID_PAYLOAD' };
        }
        const reportedHost = extractHostname(sender.tab.url);
        const allowedSelectors = new Set(getCosmeticSelectorsForHost(reportedHost));
        const details = parseCosmeticDetails(msg.details, allowedSelectors, msg.count);
        if (details === null) {
          return { error: 'INVALID_PAYLOAD' };
        }

        const expectedGeneration = getTabGeneration(tabId);
        await enqueueTabUpdate(tabId, async () => {
          if (closedTabs.has(tabId) || getTabGeneration(tabId) !== expectedGeneration) {
            return;
          }
          const [settings, liveTab] = await Promise.all([deps.getSettings(), deps.getTab(tabId)]);
          if (!liveTab || liveTab.incognito || !isSupportedPageUrl(liveTab.url)) {
            return;
          }
          if (extractHostname(liveTab.url) !== reportedHost) {
            return;
          }
          const current = await getOrCreateTabStats(tabId, reportedHost, expectedGeneration);
          const updated: TabStats = {
            ...current,
            cosmeticHidden: msg.count,
            cosmeticDetails: msg.count === 0 ? [] : details,
          };
          await deps.setTabStats(updated);
          await updateBadgeForTab(tabId, liveTab.url, settings, updated, false);
        });
        return { ok: true };
      }

      if (msg.type === 'APPLY_CONTENT_STATE') {
        return { error: 'INVALID_MESSAGE' };
      }

      // Management messages must originate strictly from this extension's own pages.
      const isExtensionPage =
        typeof sender.url === 'string' && sender.url.startsWith(extensionOriginPrefix);
      if (!isExtensionPage) {
        return { error: 'FORBIDDEN_SENDER' };
      }

      const senderIncognito = Boolean(sender.tab?.incognito);

      switch (msg.type) {
        case 'GET_POPUP_STATE': {
          if (!isValidOptionalTabId(msg.tabId)) {
            return { error: 'INVALID_PAYLOAD' };
          }
          return await buildPopupState(msg.tabId, senderIncognito);
        }
        case 'GET_TAB_BLOCK_LOGS': {
          if (!isValidOptionalTabId(msg.tabId)) {
            return { error: 'INVALID_PAYLOAD' };
          }
          return await buildTabBlockLogs(msg.tabId, senderIncognito);
        }
        case 'SET_GLOBAL_ENABLED': {
          if (typeof msg.enabled !== 'boolean' || !isValidOptionalTabId(msg.tabId)) {
            return { error: 'INVALID_PAYLOAD' };
          }
          return await updateSettingsAndSync(
            (current) => ({ ...current, enabled: msg.enabled }),
            { syncFallbackBadge: true, tabId: msg.tabId, incognito: senderIncognito },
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
            { tabId: msg.tabId, incognito: senderIncognito },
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
            { tabId: msg.tabId, incognito: senderIncognito },
          );
        }
        case 'RESET_TOTAL_COUNT': {
          if (!isValidOptionalTabId(msg.tabId)) {
            return { error: 'INVALID_PAYLOAD' };
          }
          await resetTotalCountSerialized();
          return await buildPopupState(msg.tabId, senderIncognito);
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
    handleStorageChanged,
    handleRuleMatched,
    handleTabUpdated,
    handleTabActivated,
    handleTabRemoved,
    handleRuntimeMessage,
  };
}
