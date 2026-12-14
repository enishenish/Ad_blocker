import { describe, expect, it } from 'vitest';
import {
  extractHostname,
  isHostAllowlisted,
  isSupportedPageUrl,
  normalizeAllowlist,
  normalizeDomain,
} from '../src/shared/domain.js';

describe('domain utilities', () => {
  it('detects supported http/https URLs only', () => {
    expect(isSupportedPageUrl('https://example.com/news')).toBe(true);
    expect(isSupportedPageUrl('http://localhost:3000/')).toBe(true);
    expect(isSupportedPageUrl('chrome://extensions/')).toBe(false);
    expect(isSupportedPageUrl('about:blank')).toBe(false);
    expect(isSupportedPageUrl('')).toBe(false);
    expect(isSupportedPageUrl(undefined)).toBe(false);
  });

  it('extracts and normalizes hostnames from URLs', () => {
    expect(extractHostname('https://WWW.Example.COM./path?a=1')).toBe('example.com');
    expect(extractHostname('https://news.yahoo.co.jp/')).toBe('news.yahoo.co.jp');
    expect(extractHostname('chrome://settings')).toBeNull();
    expect(extractHostname('not a url')).toBeNull();
  });

  it('normalizes and deduplicates allowlist domains', () => {
    expect(normalizeDomain('  WWW.Example.COM. ')).toBe('example.com');
    expect(
      normalizeAllowlist(['www.example.com', 'EXAMPLE.COM', 'sub.site.jp.', '']),
    ).toEqual(['example.com', 'sub.site.jp']);
  });

  it('matches exact and subdomain allowlist entries without false positives', () => {
    const allowlist = ['example.com', 'yahoo.co.jp'];

    expect(isHostAllowlisted('example.com', allowlist)).toBe(true);
    expect(isHostAllowlisted('www.example.com', allowlist)).toBe(true);
    expect(isHostAllowlisted('news.example.com', allowlist)).toBe(true);
    expect(isHostAllowlisted('topics.yahoo.co.jp', allowlist)).toBe(true);

    expect(isHostAllowlisted('notexample.com', allowlist)).toBe(false);
    expect(isHostAllowlisted('example.org', allowlist)).toBe(false);
    expect(isHostAllowlisted(null, allowlist)).toBe(false);
  });
});
