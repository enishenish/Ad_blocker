import { buildCosmeticCss, getCosmeticSelectorsForHost } from '../rules/cosmeticSelectors.js';
import { extractHostname } from '../shared/domain.js';
import {
  ContentStateResponse,
  CosmeticBlockDetail,
  MAX_COSMETIC_DETAILS_PER_TAB,
  RuntimeMessage,
} from '../shared/types.js';

export const STYLE_ELEMENT_ID = 'simple-adblocker-cosmetic';
export const MAX_STYLE_REINJECTIONS = 5;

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
  let injectedStyleEl: HTMLStyleElement | null = null;
  let reinjectionCount = 0;
  let lastReportedSignature = '';
  let lastReportedCount = -1;
  let isCurrentlyActive = false;

  function removeCosmeticStyle(): void {
    if (injectedStyleEl) {
      injectedStyleEl.remove();
      injectedStyleEl = null;
    }
  }

  function injectCosmeticStyle(selectors: readonly string[]): void {
    const css = buildCosmeticCss(selectors);
    if (!css) {
      return;
    }

    if (!injectedStyleEl) {
      const el = doc.createElement('style');
      el.setAttribute('data-simple-adblocker', 'cosmetic');
      if (!doc.getElementById(STYLE_ELEMENT_ID)) {
        el.id = STYLE_ELEMENT_ID;
      }
      injectedStyleEl = el;
    }

    if (injectedStyleEl.textContent !== css) {
      injectedStyleEl.textContent = css;
    }

    if (!injectedStyleEl.isConnected) {
      const parent = doc.head ?? doc.documentElement;
      if (parent) {
        parent.appendChild(injectedStyleEl);
      }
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
      if (isCurrentlyActive && injectedStyleEl && !injectedStyleEl.isConnected) {
        if (reinjectionCount < MAX_STYLE_REINJECTIONS) {
          reinjectionCount += 1;
          injectCosmeticStyle(selectors);
        }
      }
      scheduleCountUpdate(selectors);
    });
    observer.observe(doc.documentElement, {
      childList: true,
      subtree: true,
    });
  }

  function applyState(shouldHide: boolean): void {
    isCurrentlyActive = shouldHide;

    if (!shouldHide) {
      stopObserver();
      removeCosmeticStyle();
      reinjectionCount = 0;
      if (lastReportedCount > 0) {
        emitCount(0, []);
      }
      return;
    }

    reinjectionCount = 0;
    const hostname = extractHostname(getHref());
    const selectors = getCosmeticSelectorsForHost(hostname);
    injectCosmeticStyle(selectors);

    const runInitialCount = (): void => {
      if (!isCurrentlyActive) {
        return;
      }
      if (!injectedStyleEl || !injectedStyleEl.isConnected) {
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

export interface ContentRuntimeAdapter {
  id: string;
  sendMessage: (message: RuntimeMessage) => Promise<unknown>;
  onMessage: {
    addListener: (listener: (message: unknown, sender: { id?: string }) => void) => void;
  };
}

export function bindContentRuntime(
  doc: Document,
  runtime: ContentRuntimeAdapter,
  getHref: () => string,
) {
  let hasReceivedPushState = false;

  const controller = createCosmeticController(doc, getHref, (count, details) => {
    const msg: RuntimeMessage = { type: 'REPORT_COSMETIC_COUNT', count, details };
    try {
      void runtime.sendMessage(msg).catch(() => undefined);
    } catch {
      // Ignore when extension context is invalidated.
    }
  });

  runtime.onMessage.addListener((message: unknown, sender) => {
    if (sender.id !== runtime.id) {
      return;
    }
    if (
      message &&
      typeof message === 'object' &&
      (message as RuntimeMessage).type === 'APPLY_CONTENT_STATE' &&
      typeof (message as { shouldHide?: unknown }).shouldHide === 'boolean'
    ) {
      hasReceivedPushState = true;
      controller.applyState((message as { shouldHide: boolean }).shouldHide);
    }
  });

  const initMessage: RuntimeMessage = { type: 'GET_CONTENT_STATE' };
  let initPromise: Promise<void> = Promise.resolve();
  try {
    initPromise = (runtime.sendMessage(initMessage) as Promise<ContentStateResponse | undefined>)
      .then((response) => {
        if (hasReceivedPushState) {
          return;
        }
        if (response && typeof response.shouldHide === 'boolean') {
          controller.applyState(response.shouldHide);
        }
      })
      .catch(() => undefined);
  } catch {
    // Ignore when extension context is unavailable.
  }

  return { controller, initPromise };
}

if (typeof chrome !== 'undefined' && chrome.runtime?.id && chrome.runtime.onMessage) {
  bindContentRuntime(document, chrome.runtime, () => window.location.href);
}
