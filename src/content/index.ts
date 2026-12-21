import { buildCosmeticCss, getCosmeticSelectorsForHost } from '../rules/cosmeticSelectors.js';
import { extractHostname, isHostAllowlisted } from '../shared/domain.js';
import { getSettings } from '../shared/storage.js';
import {
  CosmeticBlockDetail,
  MAX_COSMETIC_DETAILS_PER_TAB,
  RuntimeMessage,
} from '../shared/types.js';

export const STYLE_ELEMENT_ID = 'simple-adblocker-cosmetic';

export function countMatchingElements(doc: Document, selectors: readonly string[]): number {
  if (!doc.documentElement || selectors.length === 0) {
    return 0;
  }
  try {
    return doc.querySelectorAll(selectors.join(',')).length;
  } catch {
    let count = 0;
    for (const selector of selectors) {
      try {
        count += doc.querySelectorAll(selector).length;
      } catch {
        // Ignore invalid selector in fallback mode.
      }
    }
    return count;
  }
}

export function collectCosmeticMatches(
  doc: Document,
  selectors: readonly string[],
): { count: number; details: CosmeticBlockDetail[] } {
  if (!doc.documentElement || selectors.length === 0) {
    return { count: 0, details: [] };
  }

  const uniqueElements = new Set<Element>();
  const details: CosmeticBlockDetail[] = [];

  for (const selector of selectors) {
    try {
      const nodes = doc.querySelectorAll(selector);
      if (nodes.length > 0) {
        for (const node of nodes) {
          uniqueElements.add(node);
        }
        details.push({ selector, count: nodes.length });
      }
    } catch {
      // Ignore invalid selector in detail collection.
    }
  }

  details.sort((a, b) => b.count - a.count || a.selector.localeCompare(b.selector));

  return {
    count: uniqueElements.size,
    details: details.slice(0, MAX_COSMETIC_DETAILS_PER_TAB),
  };
}

export function createCosmeticController(
  doc: Document,
  getHref: () => string,
  reportCount: (count: number, details: CosmeticBlockDetail[]) => void,
) {
  let observer: MutationObserver | null = null;
  let countTimer: ReturnType<typeof setTimeout> | null = null;
  let lastReportedSignature = '';
  let lastReportedCount = -1;
  let isCurrentlyActive = false;

  function removeCosmeticStyle(): void {
    const existing = doc.getElementById(STYLE_ELEMENT_ID);
    if (existing) {
      existing.remove();
    }
  }

  function injectCosmeticStyle(selectors: readonly string[]): void {
    const css = buildCosmeticCss(selectors);
    if (!css) {
      return;
    }

    let styleEl = doc.getElementById(STYLE_ELEMENT_ID) as HTMLStyleElement | null;
    if (!styleEl) {
      styleEl = doc.createElement('style');
      styleEl.id = STYLE_ELEMENT_ID;
      const parent = doc.head ?? doc.documentElement;
      if (parent) {
        parent.appendChild(styleEl);
      }
    }
    if (styleEl.textContent !== css) {
      styleEl.textContent = css;
    }
  }

  function emitCount(count: number, details: CosmeticBlockDetail[]): void {
    const signature = `${count}|${details.map((d) => `${d.selector}:${d.count}`).join(',')}`;
    if (signature === lastReportedSignature) {
      return;
    }
    lastReportedSignature = signature;
    lastReportedCount = count;
    reportCount(count, details);
  }

  function scheduleCountUpdate(selectors: readonly string[]): void {
    if (!isCurrentlyActive || countTimer !== null) {
      return;
    }
    countTimer = setTimeout(() => {
      countTimer = null;
      if (!isCurrentlyActive) {
        return;
      }
      const { count, details } = collectCosmeticMatches(doc, selectors);
      emitCount(count, details);
    }, 250);
  }

  function stopObserver(): void {
    if (observer) {
      observer.disconnect();
      observer = null;
    }
    if (countTimer !== null) {
      clearTimeout(countTimer);
      countTimer = null;
    }
  }

  function startObserver(selectors: readonly string[]): void {
    if (observer || !doc.documentElement || typeof MutationObserver === 'undefined') {
      return;
    }
    observer = new MutationObserver(() => {
      scheduleCountUpdate(selectors);
    });
    observer.observe(doc.documentElement, {
      childList: true,
      subtree: true,
    });
  }

  function applyState(enabled: boolean, allowlist: readonly string[]): void {
    const hostname = extractHostname(getHref());
    const shouldHide = enabled && !isHostAllowlisted(hostname, allowlist);
    isCurrentlyActive = shouldHide;

    if (!shouldHide) {
      stopObserver();
      removeCosmeticStyle();
      if (lastReportedCount > 0) {
        emitCount(0, []);
      }
      return;
    }

    const selectors = getCosmeticSelectorsForHost(hostname);
    injectCosmeticStyle(selectors);

    const runInitialCount = (): void => {
      if (!isCurrentlyActive) {
        return;
      }
      if (!doc.getElementById(STYLE_ELEMENT_ID)) {
        injectCosmeticStyle(selectors);
      }
      const { count, details } = collectCosmeticMatches(doc, selectors);
      emitCount(count, details);
      startObserver(selectors);
    };

    if (doc.readyState === 'loading') {
      doc.addEventListener('DOMContentLoaded', runInitialCount, { once: true });
    } else {
      runInitialCount();
    }
  }

  return {
    applyState,
    stopObserver,
  };
}

if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage && chrome.storage?.sync) {
  const controller = createCosmeticController(
    document,
    () => window.location.href,
    (count, details) => {
      const msg: RuntimeMessage = { type: 'REPORT_COSMETIC_COUNT', count, details };
      try {
        void chrome.runtime.sendMessage(msg).catch(() => undefined);
      } catch {
        // Ignore when extension context is invalidated.
      }
    },
  );

  chrome.runtime.onMessage.addListener((message: RuntimeMessage) => {
    if (message?.type === 'APPLY_CONTENT_STATE') {
      controller.applyState(message.enabled, message.allowlist);
    }
  });

  void getSettings()
    .then((settings) => {
      controller.applyState(settings.enabled, settings.allowlist);
    })
    .catch(() => undefined);
}
