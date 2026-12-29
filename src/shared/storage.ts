import { normalizeAllowlist } from './domain.js';
import {
  BlockerSettings,
  DEFAULT_SETTINGS,
  MAX_TAB_STATS_BYTES,
  TabStats,
} from './types.js';

export const SETTINGS_KEY = 'blockerSettings';
export const DNR_SYNC_STATE_KEY = 'dnrSyncState';
const TOTAL_BLOCKED_KEY = 'totalBlockedCount';
const TAB_STATS_PREFIX = 'tabStats:';
const textEncoder = new TextEncoder();

function tabStatsKey(tabId: number): string {
  return `${TAB_STATS_PREFIX}${tabId}`;
}

function measureStatsBytes(stats: TabStats): number {
  return textEncoder.encode(JSON.stringify(stats)).byteLength;
}

function trimStatsToBudget(stats: TabStats, maxBytes: number): TabStats {
  if (measureStatsBytes(stats) <= maxBytes) {
    return stats;
  }
  let logs = [...stats.networkLogs];
  let trimmed: TabStats = { ...stats, networkLogs: logs };
  while (logs.length > 0 && measureStatsBytes(trimmed) > maxBytes) {
    logs = logs.slice(0, Math.floor(logs.length / 2));
    trimmed = { ...stats, networkLogs: logs };
  }
  if (measureStatsBytes(trimmed) > maxBytes && trimmed.cosmeticDetails.length > 0) {
    trimmed = { ...trimmed, cosmeticDetails: [] };
  }
  return trimmed;
}

export async function configureTrustedStorageAccess(): Promise<void> {
  const areas = [chrome.storage?.sync, chrome.storage?.local, chrome.storage?.session];
  for (const area of areas) {
    if (area && typeof area.setAccessLevel === 'function') {
      try {
        await area.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
      } catch {
        // Ignore if unsupported in older Chromium versions.
      }
    }
  }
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

function normalizeGeneration(raw: unknown): number {
  return typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 ? raw : 0;
}

function normalizeTabStats(raw: unknown, fallbackTabId: number): TabStats | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const stats = raw as Partial<TabStats>;
  const documentId =
    typeof stats.documentId === 'string' && stats.documentId.length > 0
      ? stats.documentId
      : undefined;
  return {
    tabId: typeof stats.tabId === 'number' ? stats.tabId : fallbackTabId,
    hostname: typeof stats.hostname === 'string' || stats.hostname === null ? stats.hostname : null,
    networkBlocked: typeof stats.networkBlocked === 'number' ? stats.networkBlocked : 0,
    cosmeticHidden: typeof stats.cosmeticHidden === 'number' ? stats.cosmeticHidden : 0,
    navigationTime: typeof stats.navigationTime === 'number' ? stats.navigationTime : Date.now(),
    generation: normalizeGeneration(stats.generation),
    ...(documentId ? { documentId } : {}),
    networkLogs: Array.isArray(stats.networkLogs) ? stats.networkLogs : [],
    cosmeticDetails: Array.isArray(stats.cosmeticDetails) ? stats.cosmeticDetails : [],
  };
}

export async function getTabStats(tabId: number): Promise<TabStats | null> {
  const key = tabStatsKey(tabId);
  const stored = await chrome.storage.session.get(key);
  return normalizeTabStats(stored[key], tabId);
}

export async function getDnrSyncFailed(): Promise<boolean> {
  try {
    const stored = await chrome.storage.session.get(DNR_SYNC_STATE_KEY);
    const raw = stored[DNR_SYNC_STATE_KEY] as { failed?: unknown } | undefined;
    return Boolean(raw?.failed);
  } catch {
    return false;
  }
}

export async function setDnrSyncFailed(failed: boolean): Promise<void> {
  try {
    await chrome.storage.session.set({ [DNR_SYNC_STATE_KEY]: { failed } });
  } catch {
    // Avoid crashing the Service Worker if session storage is unavailable.
  }
}

export async function setTabStats(stats: TabStats): Promise<void> {
  const key = tabStatsKey(stats.tabId);
  const bounded = trimStatsToBudget(stats, MAX_TAB_STATS_BYTES);
  try {
    await chrome.storage.session.set({ [key]: bounded });
  } catch {
    const fallback: TabStats = {
      ...bounded,
      networkLogs: bounded.networkLogs.slice(0, 20),
    };
    try {
      await chrome.storage.session.set({ [key]: fallback });
    } catch {
      // Avoid crashing the Service Worker if session storage quota is exhausted.
    }
  }
}

export async function deleteTabStats(tabId: number): Promise<void> {
  await chrome.storage.session.remove(tabStatsKey(tabId));
}
