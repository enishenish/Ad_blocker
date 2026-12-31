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
  BackgroundToContentMessage,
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
const MAX_RETIRED_DOCUMENT_IDS = 500;
const DEFAULT_BROADCAST_TIMEOUT_MS = 1000;
const FALLBACK_MATCH_DEDUP_WINDOW_MS = 2000;

export interface MatchedRuleEvent {
  tabId: number;
  ruleId: number;
  url?: string;
  resourceType?: string;
  timeStamp?: number;
  documentId?: string;
  frameId?: number;
}

interface PendingNetworkBucket {
  isTopLevel: boolean;
  docId?: string;
  resetGen: number;
  count: number;
}

interface PendingNetworkBatch {
  tabId: number;
  epoch: number;
  buckets: Map<string, PendingNetworkBucket>;
  latestEvents: MatchedRuleEvent[];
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
  getDnrSyncFailed?: () => Promise<boolean>;
  setDnrSyncFailed?: (failed: boolean) => Promise<void>;
  verifyDnrSynced?: (settings: BlockerSettings) => Promise<boolean>;
  syncDnrRules: (settings: BlockerSettings) => Promise<void>;
  hasFeedbackListener: () => boolean;
  setExtensionActionOptions: (options: { displayActionCountAsBadgeText: boolean }) => Promise<void>;
  getMatchedRules?: (details: {
    tabId: number;
    minTimeStamp?: number;
  }) => Promise<chrome.declarativeNetRequest.RulesMatchedDetails>;
  getTab: (tabId: number) => Promise<chrome.tabs.Tab | null>;
  queryTabs: (queryInfo: chrome.tabs.QueryInfo) => Promise<chrome.tabs.Tab[]>;
  sendTabMessage: (tabId: number, message: BackgroundToContentMessage) => Promise<void>;
  setBadgeText: (details: { tabId?: number; text?: string | null }) => Promise<void>;
  setBadgeBackgroundColor: (details: chrome.action.BadgeColorDetails) => Promise<void>;
  broadcastTimeoutMs?: number;
}

function isValidOptionalTabId(value: unknown): value is number | undefined {
  return value === undefined || (typeof value === 'number' && Number.isInteger(value) && value >= 0);
}

function createEmptyTabStats(
  tabId: number,
  hostname: string | null,
  generation: number,
  documentId?: string,
  navigationTime = Date.now(),
): TabStats {
  return {
    tabId,
    hostname,
    networkBlocked: 0,
    cosmeticHidden: 0,
    navigationTime,
    generation,
    ...(documentId ? { documentId } : {}),
    networkLogs: [],
    cosmeticDetails: [],
  };
}

function createInitialOrNextTabStats(
  tabId: number,
  hostname: string | null,
  existing: TabStats | null,
  documentId?: string,
): TabStats {
  if (existing) {
    return createEmptyTabStats(tabId, hostname, existing.generation + 1, documentId);
  }
  return createEmptyTabStats(tabId, hostname, 0, documentId, 0);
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

function parseSingleCosmeticDetail(
  item: unknown,
  allowedSelectors: ReadonlySet<string>,
  seenSelectors: ReadonlySet<string>,
  totalCount: number,
): CosmeticBlockDetail | null {
  if (!item || typeof item !== 'object') {
    return null;
  }
  const candidate = item as { selector?: unknown; count?: unknown };
  if (typeof candidate.selector !== 'string') {
    return null;
  }
  const trimmedSelector = candidate.selector.trim();
  if (
    trimmedSelector.length === 0 ||
    candidate.selector.length > 200 ||
    seenSelectors.has(trimmedSelector) ||
    !allowedSelectors.has(trimmedSelector)
  ) {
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
  return { selector: trimmedSelector, count: candidate.count };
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
    const parsed = parseSingleCosmeticDetail(item, allowedSelectors, seenSelectors, totalCount);
    if (!parsed) {
      return null;
    }
    seenSelectors.add(parsed.selector);
    sanitized.push(parsed);
  }

  sanitized.sort((a, b) => b.count - a.count || a.selector.localeCompare(b.selector));
  return sanitized.slice(0, MAX_COSMETIC_DETAILS_PER_TAB);
}

function isValidContentSender(
  sender: Pick<chrome.runtime.MessageSender, 'id' | 'tab' | 'url' | 'frameId' | 'documentId'>,
): sender is {
  id: string;
  tab: chrome.tabs.Tab & { id: number; url: string };
  url: string;
  frameId: 0;
  documentId?: string;
} {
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

function serializeSettingsKey(settings: BlockerSettings): string {
  const normalizedAllowlist = Array.from(
    new Set(settings.allowlist.map((domain) => normalizeDomain(domain))),
  ).sort();
  return JSON.stringify([settings.enabled, normalizedAllowlist]);
}

function parseChangedSettingsKey(change: unknown): string | null {
  if (!change || typeof change !== 'object') {
    return null;
  }
  const newValue = (change as { newValue?: unknown }).newValue;
  if (!newValue || typeof newValue !== 'object') {
    return null;
  }
  const record = newValue as { enabled?: unknown; allowlist?: unknown };
  if (typeof record.enabled !== 'boolean' || !Array.isArray(record.allowlist)) {
    return null;
  }
  const normalizedAllowlist: string[] = [];
  for (const item of record.allowlist) {
    if (typeof item !== 'string') {
      return null;
    }
    const normalized = normalizeDomain(item);
    if (!isValidDomain(normalized)) {
      return null;
    }
    normalizedAllowlist.push(normalized);
  }
  return serializeSettingsKey({ enabled: record.enabled, allowlist: normalizedAllowlist });
}

export function createBackgroundController(deps: BackgroundDeps) {
  const broadcastTimeoutMs = deps.broadcastTimeoutMs ?? DEFAULT_BROADCAST_TIMEOUT_MS;
  let totalResetGeneration = 0;
  const pendingDeltasByGen = new Map<number, number>();
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  let flushPromise: Promise<void> = Promise.resolve();
  let settingsQueue: Promise<unknown> = Promise.resolve();
  let dnrSyncFailed = false;
  let dnrSyncStateHydrated = false;
  let lastSyncedDnrKey: string | null = null;
  let lastSyncedBroadcastKey: string | null = null;
  let lastSyncedFallbackEnabled: boolean | null = null;
  let inFlightSelfSaveKey: string | null = null;
  let externalChangeEpoch = 0;
  let logSeq = 0;
  const tabQueues = new Map<number, Promise<unknown>>();
  const tabEpochs = new Map<number, number>();
  const tabActiveHostnames = new Map<number, string>();
  const tabFallbackMatches = new Map<
    number,
    { generation: number; entries: Array<{ ruleId: number; timeStamp: number }> }
  >();
  const closedTabs = new Set<number>();
  const cosmeticReportTimestamps = new Map<number, number[]>();
  const tabActiveDocumentIds = new Map<number, string>();
  const retiredDocumentIds = new Set<string>();
  const pendingNetworkBatches = new Map<string, PendingNetworkBatch>();
  const pendingNetworkFlushPromises = new Map<string, Promise<void>>();

  function batchKey(tabId: number, epoch: number): string {
    return `${tabId}:${epoch}`;
  }

  function clearTabPendingBatches(tabId: number): void {
    const prefix = `${tabId}:`;
    for (const key of pendingNetworkBatches.keys()) {
      if (key.startsWith(prefix)) {
        pendingNetworkBatches.delete(key);
      }
    }
  }

  function getTabEpoch(tabId: number): number {
    return tabEpochs.get(tabId) ?? 0;
  }

  function bumpTabEpoch(tabId: number): number {
    const next = getTabEpoch(tabId) + 1;
    tabEpochs.set(tabId, next);
    return next;
  }

  function addRetiredDocumentId(docId: string): void {
    if (!docId || retiredDocumentIds.has(docId)) {
      return;
    }
    retiredDocumentIds.add(docId);
    if (retiredDocumentIds.size > MAX_RETIRED_DOCUMENT_IDS) {
      const oldest = retiredDocumentIds.values().next().value;
      if (oldest !== undefined) {
        retiredDocumentIds.delete(oldest);
      }
    }
  }

  function retireActiveDocument(tabId: number): void {
    const active = tabActiveDocumentIds.get(tabId);
    if (active) {
      addRetiredDocumentId(active);
      tabActiveDocumentIds.delete(tabId);
    }
  }

  function isStaleDocument(
    tabId: number,
    docId: string | undefined,
    statsDocId: string | undefined,
  ): boolean {
    if (!docId) {
      return false;
    }
    if (retiredDocumentIds.has(docId)) {
      return true;
    }
    const active = tabActiveDocumentIds.get(tabId);
    if (active && active !== docId) {
      return true;
    }
    if (statsDocId && statsDocId !== docId) {
      return true;
    }
    return false;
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

    const capturedGen = totalResetGeneration;
    const runFlush = async (): Promise<void> => {
      if (capturedGen !== totalResetGeneration) {
        pendingDeltasByGen.delete(capturedGen);
        return;
      }
      const delta = pendingDeltasByGen.get(capturedGen) ?? 0;
      if (delta <= 0) {
        return;
      }
      pendingDeltasByGen.delete(capturedGen);
      const current = await deps.getTotalBlockedCount();
      if (capturedGen !== totalResetGeneration) {
        return;
      }
      await deps.setTotalBlockedCount(current + delta);
    };

    flushPromise = flushPromise.then(runFlush, runFlush);
    await flushPromise;
  }

  function scheduleTotalCountFlush(capturedResetGen: number, count = 1): void {
    if (count <= 0 || capturedResetGen !== totalResetGeneration) {
      return;
    }
    pendingDeltasByGen.set(
      capturedResetGen,
      (pendingDeltasByGen.get(capturedResetGen) ?? 0) + count,
    );
    if (flushTimer !== null) {
      return;
    }
    flushTimer = setTimeout(() => {
      void flushPendingTotalCount();
    }, 500);
  }

  async function resetTotalCountSerialized(): Promise<void> {
    totalResetGeneration += 1;
    const newGen = totalResetGeneration;
    for (const key of pendingDeltasByGen.keys()) {
      if (key < newGen) {
        pendingDeltasByGen.delete(key);
      }
    }
    if (pendingDeltasByGen.size === 0 && flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    const runReset = async (): Promise<void> => {
      await deps.resetTotalBlockedCount();
    };
    flushPromise = flushPromise.then(runReset, runReset);
    await flushPromise;
  }

  function getPendingNetworkCount(tabId: number): number {
    const batch = pendingNetworkBatches.get(batchKey(tabId, getTabEpoch(tabId)));
    if (!batch) {
      return 0;
    }
    let total = 0;
    for (const bucket of batch.buckets.values()) {
      total += bucket.count;
    }
    return total;
  }

  function recordFallbackMatches(
    tabId: number,
    generation: number,
    matches: readonly chrome.declarativeNetRequest.MatchedRuleInfo[],
  ): void {
    if (matches.length === 0) {
      return;
    }
    const existing = tabFallbackMatches.get(tabId);
    const entries = existing && existing.generation === generation ? [...existing.entries] : [];
    for (const match of matches) {
      entries.push({ ruleId: match.rule.ruleId, timeStamp: match.timeStamp });
    }
    if (entries.length > MAX_NETWORK_LOGS_PER_TAB) {
      entries.splice(0, entries.length - MAX_NETWORK_LOGS_PER_TAB);
    }
    tabFallbackMatches.set(tabId, { generation, entries });
  }

  function consumeFallbackMatch(
    tabId: number,
    generation: number,
    ruleId: number,
    timeStamp: number,
  ): boolean {
    const record = tabFallbackMatches.get(tabId);
    if (!record) {
      return false;
    }
    if (record.generation !== generation) {
      tabFallbackMatches.delete(tabId);
      return false;
    }
    const index = record.entries.findIndex(
      (entry) =>
        entry.ruleId === ruleId &&
        Math.abs(timeStamp - entry.timeStamp) <= FALLBACK_MATCH_DEDUP_WINDOW_MS,
    );
    if (index === -1) {
      return false;
    }
    record.entries.splice(index, 1);
    if (record.entries.length === 0) {
      tabFallbackMatches.delete(tabId);
    }
    return true;
  }

  function stripMatchedRulePlaceholders(
    logs: readonly NetworkBlockLogEntry[],
    countToStrip: number,
  ): NetworkBlockLogEntry[] {
    if (countToStrip <= 0) {
      return [...logs];
    }
    let remaining = countToStrip;
    const result: NetworkBlockLogEntry[] = [];
    for (const entry of logs) {
      if (remaining > 0 && entry.source === 'matched_rules') {
        remaining -= 1;
        continue;
      }
      result.push(entry);
    }
    return result;
  }

  async function getOrCreateTabStats(
    tabId: number,
    hostname: string | null,
    documentId?: string,
  ): Promise<TabStats> {
    if (hostname) {
      tabActiveHostnames.set(tabId, hostname);
    }
    const existing = await deps.getTabStats(tabId);
    if (existing && (existing.hostname === hostname || hostname === null)) {
      if (documentId && !existing.documentId) {
        const updated: TabStats = { ...existing, documentId };
        await deps.setTabStats(updated);
        return updated;
      }
      return existing;
    }
    tabFallbackMatches.delete(tabId);
    const fresh = createInitialOrNextTabStats(tabId, hostname, existing, documentId);
    await deps.setTabStats(fresh);
    return fresh;
  }

  function formatBadgeCountText(stats: TabStats | null): string {
    const total = (stats?.networkBlocked ?? 0) + (stats?.cosmeticHidden ?? 0);
    if (total <= 0) {
      return '';
    }
    return total > 999 ? '999+' : String(total);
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

      if (!deps.hasFeedbackListener()) {
        // Clear per-tab badge override so DNR displayActionCountAsBadgeText shows through.
        await deps.setBadgeText({ tabId, text: null });
        return;
      }

      const text = formatBadgeCountText(stats);
      await deps.setBadgeText({ tabId, text });
      if (text) {
        await deps.setBadgeBackgroundColor({ tabId, color: '#059669' });
      }
    } catch {
      // Tab may have been closed before badge update completed.
    }
  }

  async function syncFallbackBadgeOption(enabled: boolean): Promise<boolean> {
    try {
      await deps.setExtensionActionOptions({
        displayActionCountAsBadgeText: deps.hasFeedbackListener() ? false : enabled,
      });
      return true;
    } catch {
      // Ignore if unsupported in the current Chrome environment.
      return false;
    }
  }

  async function syncFallbackBadgeIfNeeded(enabled: boolean, force: boolean): Promise<boolean> {
    if (!force && lastSyncedFallbackEnabled === enabled) {
      return true;
    }
    const ok = await syncFallbackBadgeOption(enabled);
    lastSyncedFallbackEnabled = ok ? enabled : null;
    return ok;
  }

  async function syncDnrWithRetry(settings: BlockerSettings): Promise<boolean> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await deps.syncDnrRules(settings);
        dnrSyncFailed = false;
        dnrSyncStateHydrated = true;
        await deps.setDnrSyncFailed?.(false);
        return true;
      } catch {
        // Retry once on transient DNR error.
      }
    }
    dnrSyncFailed = true;
    dnrSyncStateHydrated = true;
    await deps.setDnrSyncFailed?.(true);
    return false;
  }

  function ensureDnrSyncStateHydrated(): Promise<void> {
    if (dnrSyncStateHydrated) {
      return Promise.resolve();
    }
    return enqueueSettingsUpdate(async () => {
      if (dnrSyncStateHydrated) {
        return;
      }
      const [persistedFailed, settings] = await Promise.all([
        deps.getDnrSyncFailed?.() ?? Promise.resolve(false),
        deps.getSettings(),
      ]);
      let actualMismatch = false;
      if (!persistedFailed && deps.verifyDnrSynced) {
        try {
          actualMismatch = !(await deps.verifyDnrSynced(settings));
        } catch {
          actualMismatch = true;
        }
      }
      dnrSyncStateHydrated = true;
      if (persistedFailed || actualMismatch) {
        dnrSyncFailed = true;
        await syncDnrWithRetry(settings);
        await broadcastContentState(settings);
      }
    });
  }

  async function refreshTabBadge(tab: chrome.tabs.Tab, settings: BlockerSettings): Promise<TabStats | null> {
    if (tab.id === undefined) {
      return null;
    }
    const stats = tab.incognito ? null : await deps.getTabStats(tab.id);
    await updateBadgeForTab(tab.id, tab.url, settings, stats, Boolean(tab.incognito));
    return stats;
  }

  async function sendTabMessageWithTimeout(
    tabId: number,
    message: BackgroundToContentMessage,
  ): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const sendPromise = Promise.resolve(deps.sendTabMessage(tabId, message)).then(
        () => 'sent' as const,
        () => 'failed' as const,
      );
      const timeoutPromise = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), broadcastTimeoutMs);
      });
      const outcome = await Promise.race([sendPromise, timeoutPromise]);
      return outcome !== 'timeout';
    } finally {
      if (timer !== null) {
        clearTimeout(timer);
      }
    }
  }

  async function broadcastContentState(settings: BlockerSettings): Promise<boolean> {
    const tabs = await deps.queryTabs({});
    const outcomes = await Promise.all(
      tabs.map(async (tab) => {
        if (tab.id === undefined) {
          return true;
        }
        await refreshTabBadge(tab, settings);
        if (tab.incognito || !isSupportedPageUrl(tab.url)) {
          return true;
        }
        const targetHostname = extractHostname(tab.url);
        if (!targetHostname) {
          return true;
        }
        const shouldHide =
          settings.enabled && !isHostAllowlisted(targetHostname, settings.allowlist);
        const message: BackgroundToContentMessage = {
          type: 'APPLY_CONTENT_STATE',
          shouldHide,
          targetHostname,
        };
        return sendTabMessageWithTimeout(tab.id, message);
      }),
    );
    return outcomes.every(Boolean);
  }

  async function applySettingsRuntime(
    settings: BlockerSettings,
    options: { syncFallbackBadge: boolean; startExternalEpoch: number },
  ): Promise<void> {
    const settingsKey = serializeSettingsKey(settings);
    const dnrOk = await syncDnrWithRetry(settings);
    await syncFallbackBadgeIfNeeded(settings.enabled, options.syncFallbackBadge);
    const broadcastOk = await broadcastContentState(settings);
    if (!dnrOk) {
      lastSyncedDnrKey = null;
      lastSyncedBroadcastKey = null;
      return;
    }
    if (externalChangeEpoch === options.startExternalEpoch) {
      lastSyncedDnrKey = settingsKey;
      lastSyncedBroadcastKey = broadcastOk ? settingsKey : null;
    }
  }

  async function updateSettingsAndSync(
    updater: (current: BlockerSettings) => BlockerSettings,
    options?: { syncFallbackBadge?: boolean; tabId?: number; incognito?: boolean },
  ): Promise<PopupState> {
    await enqueueSettingsUpdate(async () => {
      const startExternalEpoch = externalChangeEpoch;
      const current = await deps.getSettings();
      const next = updater(current);
      inFlightSelfSaveKey = serializeSettingsKey(next);
      try {
        const saved = await deps.saveSettings(next);
        inFlightSelfSaveKey = serializeSettingsKey(saved);
        await applySettingsRuntime(saved, {
          syncFallbackBadge: Boolean(options?.syncFallbackBadge),
          startExternalEpoch,
        });
      } finally {
        inFlightSelfSaveKey = null;
      }
    });
    return buildPopupState(options?.tabId, options?.incognito ?? false);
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
      const matched = await deps.getMatchedRules(
        stats.generation > 0 && stats.navigationTime > 0
          ? { tabId, minTimeStamp: stats.navigationTime }
          : { tabId },
      );
      const staticMatches = matched.rulesMatchedInfo.filter(
        (info) => info.rule.rulesetId === STATIC_RULESET_ID,
      );
      if (staticMatches.length === 0) {
        return stats;
      }

      const hasFeedback = deps.hasFeedbackListener();
      const pendingCount = hasFeedback ? getPendingNetworkCount(tabId) : 0;
      let changed = false;
      let nextBlocked = stats.networkBlocked;
      let nextLogs = stats.networkLogs;

      if (staticMatches.length > nextBlocked + pendingCount) {
        const delta = staticMatches.length - nextBlocked;
        nextBlocked = staticMatches.length;
        changed = true;
        if (!hasFeedback) {
          scheduleTotalCountFlush(totalResetGeneration, delta);
        } else {
          const sortedNewest = [...staticMatches].sort((a, b) => b.timeStamp - a.timeStamp);
          recordFallbackMatches(tabId, stats.generation, sortedNewest.slice(0, delta));
        }
      }

      const shouldRefreshLogs =
        nextLogs.length === 0 ||
        (staticMatches.length > stats.networkBlocked &&
          nextLogs.every((entry) => entry.source === 'matched_rules'));
      if (shouldRefreshLogs) {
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
      const epoch = getTabEpoch(tabId);
      stats = await enqueueTabUpdate(tabId, async () => {
        if (closedTabs.has(tabId) || getTabEpoch(tabId) !== epoch) {
          return null;
        }
        const current = await getOrCreateTabStats(tabId, hostname);
        return syncMatchedRulesFallback(tabId, current);
      });
    }

    return { tabId, supported, hostname, allowlisted, stats };
  }

  async function resolveRequestedOrFallbackTab(
    requestedTabId: number | undefined,
    senderIncognito: boolean,
    fallback: () => Promise<chrome.tabs.Tab | null>,
  ): Promise<chrome.tabs.Tab | null> {
    if (typeof requestedTabId === 'number') {
      const fetched = await deps.getTab(requestedTabId);
      return fetched && Boolean(fetched.incognito) === senderIncognito ? fetched : null;
    }
    return fallback();
  }

  async function buildPopupState(
    requestedTabId?: number,
    senderIncognito = false,
  ): Promise<PopupState> {
    await ensureDnrSyncStateHydrated();
    await flushPendingTotalCount();

    const [settings, totalBlockedCount] = await Promise.all([
      deps.getSettings(),
      deps.getTotalBlockedCount(),
    ]);

    const targetTab = await resolveRequestedOrFallbackTab(
      requestedTabId,
      senderIncognito,
      async () => {
        const [active] = await deps.queryTabs({ active: true, currentWindow: true });
        return active && Boolean(active.incognito) === senderIncognito ? active : null;
      },
    );

    const snapshot = await resolveTabSnapshot(targetTab, settings);
    const stats = snapshot.stats;
    let resolvedTotalBlocked = totalBlockedCount;
    if (!deps.hasFeedbackListener() && pendingDeltasByGen.size > 0) {
      await flushPendingTotalCount();
      resolvedTotalBlocked = await deps.getTotalBlockedCount();
    }

    return {
      enabled: settings.enabled,
      dnrSyncFailed,
      allowlist: settings.allowlist,
      totalBlockedCount: resolvedTotalBlocked,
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
    await ensureDnrSyncStateHydrated();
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

    const targetTab = await resolveRequestedOrFallbackTab(
      requestedTabId,
      senderIncognito,
      async () => supportedTabs.find((tab) => tab.active) ?? supportedTabs[0] ?? null,
    );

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
      const startExternalEpoch = externalChangeEpoch;
      const settings = await deps.getSettings();
      const settingsKey = serializeSettingsKey(settings);
      const dnrOk = await syncDnrWithRetry(settings);
      await syncFallbackBadgeIfNeeded(settings.enabled, true);

      const tabs = await deps.queryTabs({});
      await Promise.all(tabs.map((tab) => refreshTabBadge(tab, settings)));
      // initialize() does not broadcast APPLY_CONTENT_STATE to content scripts.
      lastSyncedBroadcastKey = null;
      if (!dnrOk) {
        lastSyncedDnrKey = null;
        return;
      }
      if (externalChangeEpoch === startExternalEpoch) {
        lastSyncedDnrKey = settingsKey;
      }
    });
  }

  async function isLiveDnrVerified(settings: BlockerSettings): Promise<boolean> {
    if (!deps.verifyDnrSynced) {
      return true;
    }
    try {
      return await deps.verifyDnrSynced(settings);
    } catch {
      return false;
    }
  }

  async function resolveStorageSkipFlags(
    changedKey: string | null,
    latestKey: string,
    settings: BlockerSettings,
  ): Promise<{ skipDnr: boolean; skipBroadcast: boolean; skipFallback: boolean }> {
    const baseMatch =
      changedKey !== null &&
      changedKey === latestKey &&
      dnrSyncStateHydrated &&
      !dnrSyncFailed &&
      lastSyncedDnrKey === latestKey;
    const skipDnr = baseMatch && (await isLiveDnrVerified(settings));
    return {
      skipDnr,
      skipBroadcast: skipDnr && lastSyncedBroadcastKey === latestKey,
      skipFallback: skipDnr && lastSyncedFallbackEnabled === settings.enabled,
    };
  }

  function handleStorageChanged(
    changes: Record<string, unknown>,
    areaName: string,
  ): Promise<void> {
    if (areaName !== 'sync' || !(SETTINGS_KEY in changes)) {
      return Promise.resolve();
    }
    const changedKey = parseChangedSettingsKey(changes[SETTINGS_KEY]);
    const matchesSelf =
      changedKey !== null &&
      (changedKey === inFlightSelfSaveKey || changedKey === lastSyncedBroadcastKey);
    if (!matchesSelf) {
      externalChangeEpoch += 1;
      lastSyncedBroadcastKey = null;
    }
    return enqueueSettingsUpdate(async () => {
      const startExternalEpoch = externalChangeEpoch;
      const settings = await deps.getSettings();
      const latestKey = serializeSettingsKey(settings);
      const { skipDnr, skipBroadcast, skipFallback } = await resolveStorageSkipFlags(
        changedKey,
        latestKey,
        settings,
      );
      if (skipDnr && skipBroadcast && skipFallback) {
        return;
      }
      const dnrOk = skipDnr || (await syncDnrWithRetry(settings));
      if (!skipFallback) {
        await syncFallbackBadgeIfNeeded(settings.enabled, true);
      }
      const broadcastOk = skipBroadcast ? true : await broadcastContentState(settings);
      if (!dnrOk) {
        lastSyncedDnrKey = null;
        lastSyncedBroadcastKey = null;
        return;
      }
      if (externalChangeEpoch === startExternalEpoch) {
        lastSyncedDnrKey = latestKey;
        lastSyncedBroadcastKey = broadcastOk ? latestKey : null;
      }
    });
  }

  function isValidBatchTab(
    tabId: number,
    expectedEpoch: number,
    tab: chrome.tabs.Tab | null,
  ): tab is chrome.tabs.Tab & { url: string } {
    return (
      Boolean(tab) &&
      !tab!.incognito &&
      isSupportedPageUrl(tab!.url) &&
      !closedTabs.has(tabId) &&
      getTabEpoch(tabId) === expectedEpoch
    );
  }

  function filterAcceptedEvents(
    tabId: number,
    events: readonly MatchedRuleEvent[],
    currentDocId: string | undefined,
  ): MatchedRuleEvent[] {
    return events.filter((candidate) => {
      const candidateTopLevel = candidate.frameId === undefined || candidate.frameId === 0;
      return !(candidateTopLevel && isStaleDocument(tabId, candidate.documentId, currentDocId));
    });
  }

  async function processDrainedNetworkBatch(key: string): Promise<void> {
    pendingNetworkFlushPromises.delete(key);
    const drained = pendingNetworkBatches.get(key);
    pendingNetworkBatches.delete(key);
    if (!drained || drained.buckets.size === 0 || closedTabs.has(drained.tabId)) {
      return;
    }
    if (getTabEpoch(drained.tabId) !== drained.epoch) {
      return;
    }

    await ensureDnrSyncStateHydrated();
    const [settings, tab] = await Promise.all([deps.getSettings(), deps.getTab(drained.tabId)]);
    if (!isValidBatchTab(drained.tabId, drained.epoch, tab)) {
      return;
    }

    const hostname = extractHostname(tab.url);
    const current = await getOrCreateTabStats(drained.tabId, hostname);

    let acceptedTotal = 0;
    for (const bucket of drained.buckets.values()) {
      if (bucket.isTopLevel && isStaleDocument(drained.tabId, bucket.docId, current.documentId)) {
        continue;
      }
      acceptedTotal += bucket.count;
      scheduleTotalCountFlush(bucket.resetGen, bucket.count);
    }

    if (acceptedTotal === 0) {
      return;
    }

    const acceptedEvents = filterAcceptedEvents(
      drained.tabId,
      drained.latestEvents,
      current.documentId,
    );
    const newEntries = acceptedEvents.map((ev) =>
      buildNetworkLogEntry(ev.ruleId, {
        url: ev.url,
        resourceType: ev.resourceType,
        timeStamp: ev.timeStamp,
        source: 'debug',
      }),
    );

    let absorbedCount = 0;
    if (tabFallbackMatches.has(drained.tabId)) {
      for (const ev of acceptedEvents) {
        const ts =
          typeof ev.timeStamp === 'number' && Number.isFinite(ev.timeStamp)
            ? ev.timeStamp
            : Date.now();
        if (consumeFallbackMatch(drained.tabId, current.generation, ev.ruleId, ts)) {
          absorbedCount += 1;
        }
      }
    }
    const netDelta = Math.max(0, acceptedTotal - absorbedCount);
    const baseLogs = stripMatchedRulePlaceholders(current.networkLogs, absorbedCount);

    const updated: TabStats = {
      ...current,
      networkBlocked: current.networkBlocked + netDelta,
      networkLogs: [...newEntries.reverse(), ...baseLogs].slice(0, MAX_NETWORK_LOGS_PER_TAB),
    };
    await deps.setTabStats(updated);
    await updateBadgeForTab(drained.tabId, tab.url, settings, updated, false);
  }

  function handleRuleMatched(event: MatchedRuleEvent): Promise<void> {
    const { tabId } = event;
    const isTopLevel = event.frameId === undefined || event.frameId === 0;
    if (isTopLevel && isStaleDocument(tabId, event.documentId, undefined)) {
      return Promise.resolve();
    }

    const epoch = getTabEpoch(tabId);
    const resetGen = totalResetGeneration;
    const key = batchKey(tabId, epoch);

    let batch = pendingNetworkBatches.get(key);
    if (!batch) {
      batch = {
        tabId,
        epoch,
        buckets: new Map<string, PendingNetworkBucket>(),
        latestEvents: [],
      };
      pendingNetworkBatches.set(key, batch);
    }
    const bucketKey = `${isTopLevel ? `top:${event.documentId ?? ''}` : 'sub'}:${resetGen}`;
    const existingBucket = batch.buckets.get(bucketKey);
    if (existingBucket) {
      existingBucket.count += 1;
    } else {
      batch.buckets.set(bucketKey, {
        isTopLevel,
        ...(event.documentId ? { docId: event.documentId } : {}),
        resetGen,
        count: 1,
      });
    }
    batch.latestEvents.push(event);
    if (batch.latestEvents.length > MAX_NETWORK_LOGS_PER_TAB) {
      batch.latestEvents.shift();
    }

    const existingDrain = pendingNetworkFlushPromises.get(key);
    if (existingDrain) {
      return existingDrain;
    }

    const drainPromise = enqueueTabUpdate(tabId, () => processDrainedNetworkBatch(key));
    pendingNetworkFlushPromises.set(key, drainPromise);
    return drainPromise;
  }

  function resetTabForNavigation(
    tabId: number,
    existing: TabStats | null,
    nextHostname: string | null,
    navigationTime: number,
  ): TabStats {
    if (existing?.documentId) {
      addRetiredDocumentId(existing.documentId);
      if (tabActiveDocumentIds.get(tabId) === existing.documentId) {
        tabActiveDocumentIds.delete(tabId);
      }
    }
    tabFallbackMatches.delete(tabId);
    const nextGeneration = (existing?.generation ?? 0) + 1;
    return createEmptyTabStats(tabId, nextHostname, nextGeneration, undefined, navigationTime);
  }

  function handleTabUpdated(
    tabId: number,
    url: string,
    incognito = false,
    isNavigation = true,
  ): Promise<void> {
    const supported = !incognito && isSupportedPageUrl(url);
    const nextHostname = supported ? extractHostname(url) : null;
    const knownHostname = tabActiveHostnames.get(tabId);
    const isCrossHostOrUnsupported =
      !supported || (knownHostname !== undefined && nextHostname !== knownHostname);

    if (supported) {
      closedTabs.delete(tabId);
    }
    if (isNavigation && isCrossHostOrUnsupported) {
      cosmeticReportTimestamps.delete(tabId);
      clearTabPendingBatches(tabId);
      retireActiveDocument(tabId);
      tabFallbackMatches.delete(tabId);
      bumpTabEpoch(tabId);
    }

    const expectedEpoch = getTabEpoch(tabId);
    const navigationTime = Date.now();
    return enqueueTabUpdate(tabId, async () => {
      await ensureDnrSyncStateHydrated();
      if (closedTabs.has(tabId) || getTabEpoch(tabId) !== expectedEpoch) {
        return;
      }
      const existing = await deps.getTabStats(tabId);
      const settings = await deps.getSettings();
      if (!supported) {
        if (existing?.documentId) {
          addRetiredDocumentId(existing.documentId);
          if (tabActiveDocumentIds.get(tabId) === existing.documentId) {
            tabActiveDocumentIds.delete(tabId);
          }
        }
        tabActiveHostnames.delete(tabId);
        tabFallbackMatches.delete(tabId);
        await deps.deleteTabStats(tabId);
        await updateBadgeForTab(tabId, url, settings, null, incognito);
        return;
      }
      if (nextHostname) {
        tabActiveHostnames.set(tabId, nextHostname);
      }
      // Preserve stats/documentId on same-host tabs.onUpdated because Chrome emits status='loading' for SPA pushState.
      if (existing && existing.hostname === nextHostname) {
        await updateBadgeForTab(tabId, url, settings, existing, false);
        return;
      }
      const fresh = resetTabForNavigation(tabId, existing, nextHostname, navigationTime);
      await deps.setTabStats(fresh);
      await updateBadgeForTab(tabId, url, settings, fresh, false);
    });
  }

  async function handleTabActivated(tabId: number): Promise<void> {
    await ensureDnrSyncStateHydrated();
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
    bumpTabEpoch(tabId);
    cosmeticReportTimestamps.delete(tabId);
    clearTabPendingBatches(tabId);
    retireActiveDocument(tabId);
    tabActiveHostnames.delete(tabId);
    tabFallbackMatches.delete(tabId);
    return enqueueTabUpdate(tabId, async () => {
      const existing = await deps.getTabStats(tabId);
      if (existing?.documentId) {
        addRetiredDocumentId(existing.documentId);
      }
      await deps.deleteTabStats(tabId);
    }).finally(() => {
      tabEpochs.delete(tabId);
    });
  }

  function extractDocumentId(value: unknown): string | undefined {
    return typeof value === 'string' && value.length > 0 ? value : undefined;
  }

  function isValidCosmeticCount(value: unknown): value is number {
    return (
      typeof value === 'number' &&
      Number.isSafeInteger(value) &&
      value >= 0 &&
      value <= MAX_COSMETIC_COUNT
    );
  }

  async function handleGetContentState(
    sender: { tab: chrome.tabs.Tab & { id: number; url: string }; documentId?: string },
  ): Promise<ContentStateResponse> {
    const tabId = sender.tab.id;
    const reportedHost = extractHostname(sender.tab.url);
    const senderDocId = extractDocumentId(sender.documentId);
    if (senderDocId) {
      // Allow bfcache-restored top-level documents to become active again.
      retiredDocumentIds.delete(senderDocId);
      const prevDoc = tabActiveDocumentIds.get(tabId);
      if (prevDoc && prevDoc !== senderDocId) {
        addRetiredDocumentId(prevDoc);
      }
      tabActiveDocumentIds.set(tabId, senderDocId);
      await enqueueTabUpdate(tabId, async () => {
        if (closedTabs.has(tabId)) {
          return;
        }
        // Re-assert active/revived documentId inside the queue in case an earlier queued onUpdated retired it.
        retiredDocumentIds.delete(senderDocId);
        tabActiveDocumentIds.set(tabId, senderDocId);
        if (reportedHost) {
          tabActiveHostnames.set(tabId, reportedHost);
        }
        const existing = await deps.getTabStats(tabId);
        if (!existing) {
          await deps.setTabStats(createInitialOrNextTabStats(tabId, reportedHost, null, senderDocId));
          return;
        }
        const isHostChanged = existing.hostname !== reportedHost;
        const isDocChanged = Boolean(existing.documentId && existing.documentId !== senderDocId);
        if (isHostChanged || isDocChanged) {
          if (existing.documentId && existing.documentId !== senderDocId) {
            addRetiredDocumentId(existing.documentId);
          }
          tabFallbackMatches.delete(tabId);
          const fresh = createInitialOrNextTabStats(tabId, reportedHost, existing, senderDocId);
          await deps.setTabStats(fresh);
          const settings = await deps.getSettings();
          await updateBadgeForTab(tabId, sender.tab.url, settings, fresh, false);
          return;
        }
        if (!existing.documentId) {
          await deps.setTabStats({ ...existing, documentId: senderDocId });
        }
      });
    }
    const settings = await deps.getSettings();
    return { shouldHide: settings.enabled && !isHostAllowlisted(reportedHost, settings.allowlist) };
  }

  async function handleReportCosmeticCount(
    msg: Extract<RuntimeMessage, { type: 'REPORT_COSMETIC_COUNT' }>,
    sender: { tab: chrome.tabs.Tab & { id: number; url: string }; documentId?: string },
  ): Promise<{ ok: true } | MessageErrorResponse> {
    const tabId = sender.tab.id;
    if (isRateLimited(tabId)) {
      return { error: 'RATE_LIMITED' };
    }
    if (!isValidCosmeticCount(msg.count)) {
      return { error: 'INVALID_PAYLOAD' };
    }
    const reportedHost = extractHostname(sender.tab.url);
    const allowedSelectors = new Set(getCosmeticSelectorsForHost(reportedHost));
    const details = parseCosmeticDetails(msg.details, allowedSelectors, msg.count);
    if (details === null) {
      return { error: 'INVALID_PAYLOAD' };
    }

    const expectedEpoch = getTabEpoch(tabId);
    const senderDocId = extractDocumentId(sender.documentId);
    await enqueueTabUpdate(tabId, async () => {
      if (closedTabs.has(tabId) || getTabEpoch(tabId) !== expectedEpoch) {
        return;
      }
      await ensureDnrSyncStateHydrated();
      const [settings, liveTab] = await Promise.all([deps.getSettings(), deps.getTab(tabId)]);
      if (
        !liveTab ||
        liveTab.incognito ||
        !isSupportedPageUrl(liveTab.url) ||
        extractHostname(liveTab.url) !== reportedHost
      ) {
        return;
      }
      const existing = await deps.getTabStats(tabId);
      if (isStaleDocument(tabId, senderDocId, existing?.documentId)) {
        return;
      }
      const current =
        existing && (existing.hostname === reportedHost || reportedHost === null)
          ? existing
          : createInitialOrNextTabStats(tabId, reportedHost, existing, senderDocId);
      const updated: TabStats = {
        ...current,
        ...(senderDocId && !current.documentId ? { documentId: senderDocId } : {}),
        cosmeticHidden: msg.count,
        cosmeticDetails: msg.count === 0 ? [] : details,
      };
      await deps.setTabStats(updated);
      await updateBadgeForTab(tabId, liveTab.url, settings, updated, false);
    });
    return { ok: true };
  }

  async function handleAllowlistMessage(
    msg: Extract<RuntimeMessage, { type: 'TOGGLE_ALLOWLIST' | 'REMOVE_ALLOWLIST_DOMAIN' }>,
    senderIncognito: boolean,
  ): Promise<PopupState | MessageErrorResponse> {
    if (
      typeof msg.domain !== 'string' ||
      !isValidDomain(msg.domain) ||
      !isValidOptionalTabId(msg.tabId)
    ) {
      return { error: 'INVALID_PAYLOAD' };
    }
    if (msg.type === 'TOGGLE_ALLOWLIST' && typeof msg.allowlisted !== 'boolean') {
      return { error: 'INVALID_PAYLOAD' };
    }
    const domain = normalizeDomain(msg.domain);
    return updateSettingsAndSync(
      (current) => ({
        ...current,
        allowlist:
          msg.type === 'TOGGLE_ALLOWLIST'
            ? msg.allowlisted
              ? [...current.allowlist, domain]
              : removeMatchingAllowlistEntries(current.allowlist, domain)
            : current.allowlist.filter((item) => item !== domain),
      }),
      { tabId: msg.tabId, incognito: senderIncognito },
    );
  }

  async function handleManagementMessage(
    msg: RuntimeMessage,
    senderIncognito: boolean,
  ): Promise<PopupState | TabBlockLogsState | MessageErrorResponse> {
    switch (msg.type) {
      case 'GET_POPUP_STATE':
        return isValidOptionalTabId(msg.tabId)
          ? buildPopupState(msg.tabId, senderIncognito)
          : { error: 'INVALID_PAYLOAD' };
      case 'GET_TAB_BLOCK_LOGS':
        return isValidOptionalTabId(msg.tabId)
          ? buildTabBlockLogs(msg.tabId, senderIncognito)
          : { error: 'INVALID_PAYLOAD' };
      case 'SET_GLOBAL_ENABLED':
        if (typeof msg.enabled !== 'boolean' || !isValidOptionalTabId(msg.tabId)) {
          return { error: 'INVALID_PAYLOAD' };
        }
        return updateSettingsAndSync(
          (current) => ({ ...current, enabled: msg.enabled }),
          { syncFallbackBadge: true, tabId: msg.tabId, incognito: senderIncognito },
        );
      case 'TOGGLE_ALLOWLIST':
      case 'REMOVE_ALLOWLIST_DOMAIN':
        return handleAllowlistMessage(msg, senderIncognito);
      case 'RESET_TOTAL_COUNT':
        if (!isValidOptionalTabId(msg.tabId)) {
          return { error: 'INVALID_PAYLOAD' };
        }
        await resetTotalCountSerialized();
        return buildPopupState(msg.tabId, senderIncognito);
      default:
        return { error: 'UNKNOWN_MESSAGE_TYPE' };
    }
  }

  async function handleRuntimeMessage(
    message: unknown,
    sender: Pick<chrome.runtime.MessageSender, 'id' | 'tab' | 'url' | 'frameId' | 'documentId'>,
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
        return isValidContentSender(sender)
          ? await handleGetContentState(sender)
          : { error: 'FORBIDDEN_SENDER' };
      }
      if (msg.type === 'REPORT_COSMETIC_COUNT') {
        return isValidContentSender(sender)
          ? await handleReportCosmeticCount(msg, sender)
          : { error: 'FORBIDDEN_SENDER' };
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

      return await handleManagementMessage(msg, Boolean(sender.tab?.incognito));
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
