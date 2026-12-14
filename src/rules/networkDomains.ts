export type DnrResourceType =
  | 'script'
  | 'image'
  | 'sub_frame'
  | 'xmlhttprequest'
  | 'ping'
  | 'media'
  | 'other';

export interface DnrBlockRule {
  id: number;
  priority: number;
  action: {
    type: 'block';
  };
  condition: {
    urlFilter: string;
    domainType: 'thirdParty';
    resourceTypes: DnrResourceType[];
  };
}

export const BLOCK_RESOURCE_TYPES: readonly DnrResourceType[] = [
  'script',
  'image',
  'sub_frame',
  'xmlhttprequest',
  'ping',
  'media',
  'other',
];

export const GLOBAL_AD_DOMAINS: readonly string[] = [
  'doubleclick.net',
  'googlesyndication.com',
  'googleadservices.com',
  'adservice.google.com',
  'adservice.google.co.jp',
  'ads.youtube.com',
  'amazon-adsystem.com',
  'adnxs.com',
  'rubiconproject.com',
  'pubmatic.com',
  'openx.net',
  'criteo.com',
  'criteo.net',
  'taboola.com',
  'outbrain.com',
  'mgid.com',
  'popads.net',
  'propellerads.com',
  'adsterra.com',
  'adsrvr.org',
  'casalemedia.com',
  'bidswitch.net',
  'smartadserver.com',
  'sharethrough.com',
  'yieldmo.com',
  '3lift.com',
  'teads.tv',
  'spotxchange.com',
  'media.net',
  'adcolony.com',
  'inmobi.com',
  'mopub.com',
  'unityads.unity3d.com',
  'vungle.com',
  'applovin.com',
];

export const JAPAN_AD_DOMAINS: readonly string[] = [
  'yads.c.yimg.jp',
  'yads.yjtag.yahoo.co.jp',
  'b92.yahoo.co.jp',
  'b97.yahoo.co.jp',
  'microad.jp',
  'microad.net',
  'geniee.jp',
  'aladdin.genieesspv.jp',
  'js.gsspcln.jp',
  'fluct.jp',
  'adingo.jp',
  'i-mobile.co.jp',
  'nend.net',
  'px.a8.net',
  'imp.a8.net',
  'ad.jp.ap.valuecommerce.com',
  'ck.jp.ap.valuecommerce.com',
  'grp09.ias.rakuten.co.jp',
  'xml.affiliate.rakuten.co.jp',
  'logly.co.jp',
  'popin.cc',
  'speee-ad.akamaized.net',
  'taxel.jp',
  'ad-stir.com',
  'zucks.net',
  'gmossp-sp.jp',
  'ladsp.com',
  'ad-m.asia',
  'socdm.com',
  'im-apps.net',
  'fout.jp',
  'adtdp.com',
  'impact-ad.jp',
  'adm.shinobi.jp',
  'fam-ad.com',
  'x-lift.jp',
  'adgeneration.jp',
  'anymind360.com',
  'kauli.net',
  'adjust-net.jp',
];

export const TRACKER_DOMAINS: readonly string[] = [
  'google-analytics.com',
  'analytics.google.com',
  'pixel.facebook.com',
  'an.facebook.com',
  'tr.facebook.com',
  'ads-twitter.com',
  'analytics.twitter.com',
  'static.ads-twitter.com',
  'bat.bing.com',
  'analytics.tiktok.com',
  'ads.linkedin.com',
  'px.ads.linkedin.com',
  'hotjar.com',
  'mouseflow.com',
  'clarity.ms',
  'scorecardresearch.com',
  'quantserve.com',
  'omtrdc.net',
  'demdex.net',
  'krxd.net',
  'bluekai.com',
  'exelator.com',
  'rlcdn.com',
  'tapad.com',
  'adroll.com',
  'adsymptotic.com',
  'ads.pinterest.com',
  'ct.pinterest.com',
  'tr.snapchat.com',
];

export const AD_URL_FILTERS: readonly string[] = [
  '||s.yimg.jp/images/listing/',
  '/pagead/js/adsbygoogle.js',
];

const VALID_RESOURCE_TYPES = new Set<string>(BLOCK_RESOURCE_TYPES);

/**
 * Generates deduplicated, sequential DNR static block rules from curated domain & URL filter lists.
 */
export function buildDnrRules(): DnrBlockRule[] {
  const filters: string[] = [];
  const seen = new Set<string>();

  const addFilter = (urlFilter: string): void => {
    const trimmed = urlFilter.trim();
    if (!trimmed || seen.has(trimmed)) {
      return;
    }
    seen.add(trimmed);
    filters.push(trimmed);
  };

  for (const domain of [...GLOBAL_AD_DOMAINS, ...JAPAN_AD_DOMAINS, ...TRACKER_DOMAINS]) {
    const normalized = domain.trim().toLowerCase();
    if (normalized) {
      addFilter(`||${normalized}^`);
    }
  }

  for (const urlFilter of AD_URL_FILTERS) {
    addFilter(urlFilter);
  }

  return filters.map((urlFilter, index) => ({
    id: index + 1,
    priority: 1,
    action: {
      type: 'block',
    },
    condition: {
      urlFilter,
      domainType: 'thirdParty',
      resourceTypes: [...BLOCK_RESOURCE_TYPES],
    },
  }));
}

/**
 * Validates generated DNR rules for schema invariants before writing JSON or shipping.
 */
export function validateDnrRules(rules: readonly DnrBlockRule[]): void {
  if (rules.length === 0) {
    throw new Error('DNR rules array must not be empty.');
  }

  const seenIds = new Set<number>();
  const seenFilters = new Set<string>();

  for (const rule of rules) {
    if (!Number.isInteger(rule.id) || rule.id < 1) {
      throw new Error(`Invalid DNR rule id: ${String(rule.id)}`);
    }
    if (seenIds.has(rule.id)) {
      throw new Error(`Duplicate DNR rule id: ${rule.id}`);
    }
    seenIds.add(rule.id);

    if (!Number.isInteger(rule.priority) || rule.priority < 1) {
      throw new Error(`Invalid priority for rule ${rule.id}: ${rule.priority}`);
    }
    if (rule.action?.type !== 'block') {
      throw new Error(`Invalid action type for rule ${rule.id}`);
    }
    if (rule.condition?.domainType !== 'thirdParty') {
      throw new Error(`Rule ${rule.id} must specify domainType: "thirdParty"`);
    }

    const filter = rule.condition.urlFilter;
    if (typeof filter !== 'string' || filter.trim().length === 0) {
      throw new Error(`Rule ${rule.id} has an empty urlFilter`);
    }
    if (seenFilters.has(filter)) {
      throw new Error(`Duplicate urlFilter in rule ${rule.id}: ${filter}`);
    }
    seenFilters.add(filter);

    const types = rule.condition.resourceTypes;
    if (!Array.isArray(types) || types.length === 0) {
      throw new Error(`Rule ${rule.id} must define at least one resourceType`);
    }
    for (const type of types) {
      if ((type as string) === 'main_frame' || !VALID_RESOURCE_TYPES.has(type)) {
        throw new Error(`Invalid resourceType "${String(type)}" in rule ${rule.id}`);
      }
    }
  }
}
