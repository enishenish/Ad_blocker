import { describe, expect, it } from 'vitest';
import {
  buildCosmeticCss,
  GENERIC_COSMETIC_SELECTORS,
  getCosmeticSelectorsForHost,
} from '../src/rules/cosmeticSelectors.js';
import {
  BLOCK_RESOURCE_TYPES,
  buildDnrRules,
  validateDnrRules,
} from '../src/rules/networkDomains.js';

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
});

describe('cosmetic selectors', () => {
  it('avoids overly broad class/id substring selectors', () => {
    for (const selector of GENERIC_COSMETIC_SELECTORS) {
      expect(selector).not.toBe('[class*="ad"]');
      expect(selector).not.toBe('[id*="ad"]');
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
