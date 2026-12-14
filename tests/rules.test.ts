import { describe, expect, it } from 'vitest';
import {
  buildCosmeticCss,
  GENERIC_COSMETIC_SELECTORS,
  getCosmeticSelectorsForHost,
  SITE_SPECIFIC_SELECTORS,
} from '../src/rules/cosmeticSelectors.js';
import {
  BLOCK_RESOURCE_TYPES,
  buildDnrRules,
  validateDnrRules,
} from '../src/rules/networkDomains.js';

function matchesUrlFilter(url: string, urlFilter: string): boolean {
  if (urlFilter.startsWith('||') && urlFilter.endsWith('^')) {
    const domain = urlFilter.slice(2, -1);
    const host = new URL(url).hostname.toLowerCase();
    return host === domain || host.endsWith(`.${domain}`);
  }
  if (urlFilter.startsWith('||')) {
    const stripped = urlFilter.slice(2);
    const withoutScheme = url.replace(/^https?:\/\//i, '');
    return withoutScheme.startsWith(stripped);
  }
  return url.includes(urlFilter);
}

describe('network DNR rules', () => {
  it('generates valid, deduplicated, third-party DNR block rules', () => {
    const rules = buildDnrRules();

    expect(rules.length).toBeGreaterThanOrEqual(70);
    expect(() => validateDnrRules(rules)).not.toThrow();

    const ids = rules.map((r) => r.id);
    expect(ids[0]).toBe(1);
    expect(new Set(ids).size).toBe(rules.length);

    for (const rule of rules) {
      expect(rule.condition.domainType).toBe('thirdParty');
      expect(rule.condition.resourceTypes).toEqual(BLOCK_RESOURCE_TYPES);
      expect(rule.condition.resourceTypes).not.toContain('main_frame' as never);
    }
  });

  it('does not falsely match major safe first-party and CDN URLs', () => {
    const rules = buildDnrRules();
    const safeUrls = [
      'https://yimg.jp/images/common/logo.png',
      'https://s.yimg.jp/images/top/sp/logo.png',
      'https://www.google.com/search?q=test',
      'https://www.yahoo.co.jp/',
      'https://github.com/enish/adblocker',
      'https://connect.facebook.net/en_US/sdk.js',
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      'https://www.amazon.co.jp/dp/B000000000',
      'https://www.rakuten.co.jp/',
    ];

    for (const safeUrl of safeUrls) {
      const matched = rules.filter((rule) => matchesUrlFilter(safeUrl, rule.condition.urlFilter));
      expect(matched, `Expected no DNR rule to match safe URL: ${safeUrl}`).toEqual([]);
    }
  });
});

describe('cosmetic selectors', () => {
  it('avoids overly broad class/id substring selectors and site-specific duplicates', () => {
    const genericSet = new Set(GENERIC_COSMETIC_SELECTORS);
    for (const selector of GENERIC_COSMETIC_SELECTORS) {
      expect(selector).not.toBe('[class*="ad"]');
      expect(selector).not.toBe('[id*="ad"]');
    }
    for (const [domain, selectors] of Object.entries(SITE_SPECIFIC_SELECTORS)) {
      for (const selector of selectors) {
        expect(
          genericSet.has(selector),
          `Duplicate selector "${selector}" in SITE_SPECIFIC_SELECTORS[${domain}]`,
        ).toBe(false);
      }
    }
  });

  it('includes site-specific selectors only for matching hosts', () => {
    const youtubeSelectors = getCosmeticSelectorsForHost('www.youtube.com');
    const mobileYoutubeSelectors = getCosmeticSelectorsForHost('m.youtube.com');
    const exampleSelectors = getCosmeticSelectorsForHost('example.com');

    expect(youtubeSelectors).toContain('ytd-ad-slot-renderer');
    expect(mobileYoutubeSelectors).toContain('ytd-ad-slot-renderer');
    expect(exampleSelectors).not.toContain('ytd-ad-slot-renderer');
    expect(exampleSelectors).toContain('ins.adsbygoogle');

    const css = buildCosmeticCss(exampleSelectors);
    expect(css).toContain('display: none !important;');
  });
});
