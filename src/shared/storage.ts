import { normalizeAllowlist } from './domain.js';
import { BlockerSettings, DEFAULT_SETTINGS, TabStats } from './types.js';

const SETTINGS_KEY = 'blockerSettings';
const TOTAL_BLOCKED_KEY = 'totalBlockedCount';
const TAB_STATS_PREFIX = 'tabStats:';

function tabStatsKey(tabId: number): string {
  return `${TAB_STATS_PREFIX}${tabId}`;
}

export async function getSettings(): Promise<BlockerSettings> {
  const stored = await chrome.storage.sync.get(SETTINGS_KEY);
  const raw = stored[SETTINGS_KEY] as Partial<BlockerSettings> | undefined;
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_SETTINGS, allowlist: [] };
  }

  return {
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : DEFAULT_SETTINGS.enabled,
    allowlist: Array.isArray(raw.allowlist)
      ? normalizeAllowlist(raw.allowlist.filter((item): item is string => typeof item === 'string'))
      : [],
  };
}

export async function saveSettings(settings: BlockerSettings): Promise<BlockerSettings> {
  const sanitized: BlockerSettings = {
    enabled: settings.enabled,
    allowlist: normalizeAllowlist(settings.allowlist),
  };
  await chrome.storage.sync.set({ [SETTINGS_KEY]: sanitized });
  return sanitized;
}

export async function getTotalBlockedCount(): Promise<number> {
  const stored = await chrome.storage.local.get(TOTAL_BLOCKED_KEY);
  const count = stored[TOTAL_BLOCKED_KEY];
  return typeof count === 'number' && Number.isFinite(count) && count >= 0 ? count : 0;
}

export async function setTotalBlockedCount(count: number): Promise<void> {
  const safeCount = Number.isFinite(count) && count >= 0 ? Math.floor(count) : 0;
  await chrome.storage.local.set({ [TOTAL_BLOCKED_KEY]: safeCount });
}

export async function resetTotalBlockedCount(): Promise<void> {
  await setTotalBlockedCount(0);
}

export async function getTabStats(tabId: number): Promise<TabStats | null> {
  const key = tabStatsKey(tabId);
  const stored = await chrome.storage.session.get(key);
  const stats = stored[key] as Partial<TabStats> | undefined;
  if (!stats || typeof stats !== 'object') {
    return null;
  }
  return {
    tabId: typeof stats.tabId === 'number' ? stats.tabId : tabId,
    url: typeof stats.url === 'string' ? stats.url : '',
    hostname: typeof stats.hostname === 'string' || stats.hostname === null ? stats.hostname : null,
    networkBlocked: typeof stats.networkBlocked === 'number' ? stats.networkBlocked : 0,
    cosmeticHidden: typeof stats.cosmeticHidden === 'number' ? stats.cosmeticHidden : 0,
    navigationTime: typeof stats.navigationTime === 'number' ? stats.navigationTime : Date.now(),
    networkLogs: Array.isArray(stats.networkLogs) ? stats.networkLogs : [],
    cosmeticDetails: Array.isArray(stats.cosmeticDetails) ? stats.cosmeticDetails : [],
  };
}

export async function setTabStats(stats: TabStats): Promise<void> {
  await chrome.storage.session.set({ [tabStatsKey(stats.tabId)]: stats });
}

export async function deleteTabStats(tabId: number): Promise<void> {
  await chrome.storage.session.remove(tabStatsKey(tabId));
}
