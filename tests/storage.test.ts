import { afterEach, describe, expect, it, vi } from 'vitest';
import { getTabStats } from '../src/shared/storage.js';

describe('storage normalization', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('normalizes legacy TabStats missing log arrays and returns null for invalid entries', async () => {
    const sessionStore: Record<string, unknown> = {
      'tabStats:1': {
        tabId: 1,
        url: 'https://example.com/',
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
      url: 'https://example.com/',
      hostname: 'example.com',
      networkBlocked: 3,
      cosmeticHidden: 2,
      navigationTime: 1000,
      networkLogs: [],
      cosmeticDetails: [],
    });

    expect(await getTabStats(2)).toBeNull();
    expect(await getTabStats(99)).toBeNull();
  });
});
