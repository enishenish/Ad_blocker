import { normalizeDomain } from '../shared/domain.js';

export const GENERIC_COSMETIC_SELECTORS: readonly string[] = [
  'ins.adsbygoogle',
  'div[id^="google_ads_iframe_"]',
  'div[id^="div-gpt-ad"]',
  'iframe[id^="google_ads_iframe_"]',
  'iframe[src*="doubleclick.net"]',
  'iframe[src*="googlesyndication.com"]',
  '#taboola-below-article-thumbnails',
  '[id^="taboola-"]',
  '.trc_related_container',
  '.OUTBRAIN',
  '[data-widget-id*="outbrain"]',
  '.logly-lift-ad',
  '[id^="logly_lift_"]',
  '._popIn_recommend_container',
  '.popIn_recommend',
  '.nend_wrapper',
  'iframe[src*="nend.net"]',
  'iframe[src*="i-mobile.co.jp"]',
  'iframe[src*="microad.jp"]',
  'iframe[src*="fluct.jp"]',
  'iframe[src*="ad-stir.com"]',
  'iframe[src*="geniee"]',
  '.yads_ad_item',
  '[id^="yads"]',
  '.imobile_ad',
  '.geniee_ad',
  '.fluct_ad',
  '.shinobi_ad',
  '[data-ad-slot]',
  '[data-ad-client]',
  '[data-google-query-id]',
  '.ad-container',
  '.ad-banner',
  '.ad-wrapper',
  '.ads-container',
  '.ad_banner',
  '.ad_wrapper',
  '.advertisement',
  '.sponsored-ad',
];

export const SITE_SPECIFIC_SELECTORS: Readonly<Record<string, readonly string[]>> = {
  'youtube.com': [
    '.ytp-ad-overlay-container',
    '#player-ads',
    'ytd-ad-slot-renderer',
    'ytd-banner-promo-renderer',
    'ytd-in-feed-ad-layout-renderer',
    'ytd-promoted-sparkles-web-renderer',
    'ytd-display-ad-renderer',
  ],
  'yahoo.co.jp': [
    '[data-ylk*="pos:ad"]',
    '.yads_ad_item',
  ],
};

/**
 * Resolves generic + matching site-specific cosmetic selectors for a given hostname.
 */
export function getCosmeticSelectorsForHost(hostname: string | null | undefined): string[] {
  const combined = new Set<string>(GENERIC_COSMETIC_SELECTORS);
  if (hostname) {
    const normalizedHost = normalizeDomain(hostname);
    for (const [domain, selectors] of Object.entries(SITE_SPECIFIC_SELECTORS)) {
      const normalizedDomain = normalizeDomain(domain);
      if (
        normalizedHost === normalizedDomain ||
        normalizedHost.endsWith(`.${normalizedDomain}`)
      ) {
        for (const selector of selectors) {
          combined.add(selector);
        }
      }
    }
  }
  return Array.from(combined);
}

/**
 * Builds the CSS rule string injected at document_start to hide ad containers.
 */
export function buildCosmeticCss(selectors: readonly string[]): string {
  if (selectors.length === 0) {
    return '';
  }
  return `${selectors.join(',\n')} {\n  display: none !important;\n  visibility: hidden !important;\n}\n`;
}
