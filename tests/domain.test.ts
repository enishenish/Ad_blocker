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
  it('detects supported http/https URLs only and rejects IPv6 literals', () => {
    expect(isSupportedPageUrl('https://example.com/news')).toBe(true);
    expect(isSupportedPageUrl('http://localhost:3000/')).toBe(true);
    expect(isSupportedPageUrl('http://[::1]:8080/')).toBe(false);
    expect(isSupportedPageUrl('chrome://extensions/')).toBe(false);
    expect(isSupportedPageUrl('about:blank')).toBe(false);
    expect(isSupportedPageUrl('')).toBe(false);
    expect(isSupportedPageUrl(undefined)).toBe(false);
  });

  it('extracts and normalizes hostnames (including IDN punycode) while preserving www.', () => {
    expect(extractHostname('https://WWW.Example.COM./path?a=1')).toBe('www.example.com');
    expect(extractHostname('https://news.yahoo.co.jp/')).toBe('news.yahoo.co.jp');
    expect(extractHostname('https://日本語.jp/')).toBe('xn--wgv71a119e.jp');
    expect(extractHostname('http://[::1]:8080/')).toBeNull();
    expect(extractHostname('chrome://settings')).toBeNull();
    expect(extractHostname('not a url')).toBeNull();
  });

  it('validates safe domain, localhost, and IPv4 strings while rejecting wildcards and IPv6', () => {
    expect(isValidDomain('example.com')).toBe(true);
    expect(isValidDomain('WWW.Example.CO.JP.')).toBe(true);
    expect(isValidDomain('localhost')).toBe(true);
    expect(isValidDomain('127.0.0.1')).toBe(true);

    expect(isValidDomain('')).toBe(false);
    expect(isValidDomain('*.example.com')).toBe(false);
    expect(isValidDomain('[::1]')).toBe(false);
    expect(isValidDomain('bad domain.com')).toBe(false);
    expect(isValidDomain('https://example.com')).toBe(false);
    expect(isValidDomain('example.com/path')).toBe(false);
    expect(isValidDomain('999.0.0.1')).toBe(false);
    expect(isValidDomain('-invalid.com')).toBe(false);
  });

  it('normalizes, validates, and deduplicates allowlist domains without stripping www.', () => {
    expect(normalizeDomain('  WWW.Example.COM. ')).toBe('www.example.com');
    expect(
      normalizeAllowlist([
        'www.example.com',
        'EXAMPLE.COM',
        'sub.site.jp.',
        'https://bad.example.com/path',
        '',
      ]),
    ).toEqual(['example.com', 'sub.site.jp', 'www.example.com']);
  });

  it('matches exact and subdomain allowlist entries without widening www. to siblings', () => {
    const allowlist = ['example.com', 'yahoo.co.jp'];

    expect(isHostAllowlisted('example.com', allowlist)).toBe(true);
    expect(isHostAllowlisted('www.example.com', allowlist)).toBe(true);
    expect(isHostAllowlisted('news.example.com', allowlist)).toBe(true);
    expect(isHostAllowlisted('topics.yahoo.co.jp', allowlist)).toBe(true);

    expect(isHostAllowlisted('notexample.com', allowlist)).toBe(false);
    expect(isHostAllowlisted('example.org', allowlist)).toBe(false);
    expect(isHostAllowlisted(null, allowlist)).toBe(false);

    // Allowlisting www.example.com must NOT silently allow sibling ads.example.com
    expect(isHostAllowlisted('www.example.com', ['www.example.com'])).toBe(true);
    expect(isHostAllowlisted('ads.example.com', ['www.example.com'])).toBe(false);
  });

  it('removes both exact and parent domain entries when un-allowlisting a subdomain', () => {
    const allowlist = ['example.com', 'news.example.com', 'other.jp'];
    expect(removeMatchingAllowlistEntries(allowlist, 'news.example.com')).toEqual(['other.jp']);
    expect(removeMatchingAllowlistEntries(allowlist, 'example.com')).toEqual([
      'news.example.com',
      'other.jp',
    ]);
  });

  it('sanitizes blocked URLs to host/origin only and masks unparseable inputs', () => {
    expect(
      sanitizeBlockedUrl('https://WWW.DoubleClick.Net/pagead/view?token=secret&id=123#frag'),
    ).toEqual({
      host: 'www.doubleclick.net',
      displayUrl: 'https://www.doubleclick.net',
    });
    expect(
      sanitizeBlockedUrl('https://user:pass@doubleclick.net/user/42/ad.js?secret=1'),
    ).toEqual({
      host: 'doubleclick.net',
      displayUrl: 'https://doubleclick.net',
    });
    expect(
      sanitizeBlockedUrl('ws://tracker.example/socket?token=abc#frag'),
    ).toEqual({
      host: 'tracker.example',
      displayUrl: 'ws://tracker.example',
    });
    expect(sanitizeBlockedUrl('javascript:alert(1)?x=1')).toEqual({
      host: '',
      displayUrl: 'javascript:',
    });
    expect(sanitizeBlockedUrl('data:text/html,secret')).toEqual({
      host: '',
      displayUrl: 'data:',
    });
    expect(sanitizeBlockedUrl('https://user:secret@bad host/path?token=1')).toEqual({
      host: '',
      displayUrl: '[invalid-url]',
    });
    expect(sanitizeBlockedUrl('not a valid url\n?secret=1#frag')).toEqual({
      host: '',
      displayUrl: '[invalid-url]',
    });
    expect(sanitizeBlockedUrl(undefined)).toEqual({ host: '', displayUrl: '' });
  });
});
