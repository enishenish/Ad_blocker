import { describe, expect, it } from 'vitest';
import {
  extractHostname,
  isHostAllowlisted,
  isSupportedPageUrl,
  isValidDomain,
  normalizeAllowlist,
  normalizeDomain,
  removeMatchingAllowlistEntries,
  sanitizeBlockedUrl,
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

  it('validates safe domain, localhost, and IPv4 strings', () => {
    expect(isValidDomain('example.com')).toBe(true);
    expect(isValidDomain('WWW.Example.CO.JP.')).toBe(true);
    expect(isValidDomain('localhost')).toBe(true);
    expect(isValidDomain('127.0.0.1')).toBe(true);

    expect(isValidDomain('')).toBe(false);
    expect(isValidDomain('bad domain.com')).toBe(false);
    expect(isValidDomain('https://example.com')).toBe(false);
    expect(isValidDomain('example.com/path')).toBe(false);
    expect(isValidDomain('999.0.0.1')).toBe(false);
    expect(isValidDomain('-invalid.com')).toBe(false);
  });

  it('normalizes, validates, and deduplicates allowlist domains', () => {
    expect(normalizeDomain('  WWW.Example.COM. ')).toBe('example.com');
    expect(
      normalizeAllowlist([
        'www.example.com',
        'EXAMPLE.COM',
        'sub.site.jp.',
        'https://bad.example.com/path',
        '',
      ]),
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

  it('removes both exact and parent domain entries when un-allowlisting a subdomain', () => {
    const allowlist = ['example.com', 'news.example.com', 'other.jp'];
    expect(removeMatchingAllowlistEntries(allowlist, 'news.example.com')).toEqual(['other.jp']);
    expect(removeMatchingAllowlistEntries(allowlist, 'example.com')).toEqual([
      'news.example.com',
      'other.jp',
    ]);
  });

  it('sanitizes blocked request URLs by stripping credentials, query strings, hashes, and control chars', () => {
    expect(
      sanitizeBlockedUrl('https://WWW.DoubleClick.Net/pagead/view?token=secret&id=123#frag'),
    ).toEqual({
      host: 'doubleclick.net',
      displayUrl: 'https://www.doubleclick.net/pagead/view',
    });
    expect(
      sanitizeBlockedUrl('https://user:pass@doubleclick.net/ad.js?secret=1'),
    ).toEqual({
      host: 'doubleclick.net',
      displayUrl: 'https://doubleclick.net/ad.js',
    });
    expect(
      sanitizeBlockedUrl('ws://tracker.example/socket?token=abc#frag'),
    ).toEqual({
      host: 'tracker.example',
      displayUrl: 'ws://tracker.example/socket',
    });
    expect(sanitizeBlockedUrl('javascript:alert(1)?x=1')).toEqual({
      host: '',
      displayUrl: 'javascript:',
    });
    expect(sanitizeBlockedUrl('data:text/html,secret')).toEqual({
      host: '',
      displayUrl: 'data:',
    });
    expect(sanitizeBlockedUrl('not a valid url\n?secret=1#frag')).toEqual({
      host: '',
      displayUrl: 'not a valid url',
    });
    expect(sanitizeBlockedUrl(undefined)).toEqual({ host: '', displayUrl: '' });
  });
});
