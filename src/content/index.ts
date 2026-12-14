import { buildCosmeticCss, getCosmeticSelectorsForHost } from '../rules/cosmeticSelectors.js';
import { extractHostname, isHostAllowlisted } from '../shared/domain.js';
import { getSettings } from '../shared/storage.js';
import { RuntimeMessage } from '../shared/types.js';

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

export function createCosmeticController(
  doc: Document,
  getHref: () => string,
  reportCount: (count: number) => void,
) {
  let observer: MutationObserver | null = null;
  let countTimer: ReturnType<typeof setTimeout> | null = null;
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

  function emitCount(count: number): void {
    if (count === lastReportedCount) {
      return;
    }
    lastReportedCount = count;
    reportCount(count);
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
      emitCount(countMatchingElements(doc, selectors));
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
        emitCount(0);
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
      emitCount(countMatchingElements(doc, selectors));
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
    (count) => {
      const msg: RuntimeMessage = { type: 'REPORT_COSMETIC_COUNT', count };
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
