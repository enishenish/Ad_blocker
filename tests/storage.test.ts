import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DNR_SYNC_STATE_KEY,
  getDnrSyncFailed,
  getTabStats,
  setDnrSyncFailed,
  setTabStats,
} from '../src/shared/storage.js';
import { MAX_TAB_STATS_BYTES, TabStats } from '../src/shared/types.js';

describe('storage normalization and byte budget', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('normalizes legacy TabStats missing log arrays/generation and returns null for invalid entries', async () => {
    const sessionStore: Record<string, unknown> = {
      'tabStats:1': {
        tabId: 1,
        hostname: 'example.com',
        networkBlocked: 3,
        cosmeticHidden: 2,
        navigationTime: 1000,
      },
      'tabStats:2': 'invalid-entry',
    };

    vi.stubGlobal('chrome', {
      storage: {
        session: {
          get: vi.fn(async (key: string) => ({ [key]: sessionStore[key] })),
        },
      },
    });

    const normalized = await getTabStats(1);
    expect(normalized).toEqual({
      tabId: 1,
      hostname: 'example.com',
      networkBlocked: 3,
      cosmeticHidden: 2,
      navigationTime: 1000,
      generation: 0,
      networkLogs: [],
      cosmeticDetails: [],
    });

    expect(await getTabStats(2)).toBeNull();
    expect(await getTabStats(99)).toBeNull();
  });

  it('trims oversized TabStats to byte budget and retries with smaller log set on quota error', async () => {
    const sessionSet = vi.fn(async () => undefined);
    vi.stubGlobal('chrome', { storage: { session: { set: sessionSet } } });

    const hugeStats: TabStats = {
      tabId: 5,
      hostname: 'example.com',
      networkBlocked: 100,
      cosmeticHidden: 0,
      navigationTime: 1000,
      generation: 1,
      networkLogs: Array.from({ length: 100 }, (_, idx) => ({
        id: `id-${idx}`,
        timestamp: 1000 + idx,
        ruleId: 1,
        category: 'global_ad',
        ruleLabel: 'doubleclick.net',
        host: 'doubleclick.net',
        displayUrl: `https://doubleclick.net/${'a'.repeat(180)}`,
        resourceType: 'script',
        source: 'debug',
      })),
      cosmeticDetails: [],
    };

    await setTabStats(hugeStats);
    const saved = (sessionSet.mock.calls[0] as unknown as [Record<string, TabStats>])[0]['tabStats:5'];
    const byteSize = new TextEncoder().encode(JSON.stringify(saved)).byteLength;
    expect(byteSize).toBeLessThanOrEqual(MAX_TAB_STATS_BYTES);
    expect(saved.networkLogs.length).toBeLessThan(100);

    // Simulate quota error on first write -> falls back to max 20 logs
    const quotaSet = vi
      .fn()
      .mockRejectedValueOnce(new Error('QUOTA_BYTES'))
      .mockResolvedValueOnce(undefined);
    vi.stubGlobal('chrome', { storage: { session: { set: quotaSet } } });

    await setTabStats({ ...hugeStats, networkLogs: hugeStats.networkLogs.slice(0, 40) });
    expect(quotaSet).toHaveBeenCalledTimes(2);
    const fallbackSaved = (quotaSet.mock.calls[1] as unknown as [Record<string, TabStats>])[0]['tabStats:5'];
    expect(fallbackSaved.networkLogs.length).toBeLessThanOrEqual(20);
  });

  it('persists dnrSyncFailed and preserves documentId in TabStats', async () => {
    const store: Record<string, unknown> = {};
    vi.stubGlobal('chrome', {
      storage: {
        session: {
          get: vi.fn(async (key: string) => ({ [key]: store[key] })),
          set: vi.fn(async (obj: Record<string, unknown>) => {
            Object.assign(store, obj);
          }),
        },
      },
    });

    expect(await getDnrSyncFailed()).toBe(false);
    await setDnrSyncFailed(true);
    expect(store[DNR_SYNC_STATE_KEY]).toEqual({ failed: true });
    expect(await getDnrSyncFailed()).toBe(true);

    await setTabStats({
      tabId: 3,
      hostname: 'example.com',
      networkBlocked: 1,
      cosmeticHidden: 0,
      navigationTime: 123,
      generation: 2,
      documentId: 'doc-xyz',
      networkLogs: [],
      cosmeticDetails: [],
    });
    expect((await getTabStats(3))?.documentId).toBe('doc-xyz');
  });
});
