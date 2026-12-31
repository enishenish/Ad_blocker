import { buildCosmeticCss, getCosmeticSelectorsForHost } from '../rules/cosmeticSelectors.js';
import { extractHostname, normalizeDomain } from '../shared/domain.js';
import {
  BackgroundToContentMessage,
  ContentStateResponse,
  ContentToBackgroundMessage,
  CosmeticBlockDetail,
  MAX_COSMETIC_DETAILS_PER_TAB,
} from '../shared/types.js';

export const STYLE_ELEMENT_ID = 'simple-adblocker-cosmetic';
export const MAX_STYLE_REINJECTIONS = 5;

function collectCosmeticMatches(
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

  function applyState(shouldHide: boolean, options?: { forceReport?: boolean }): void {
    isCurrentlyActive = shouldHide;
    const forceReport = Boolean(options?.forceReport);

    if (!shouldHide) {
      const shouldEmitZero = lastReportedCount > 0 || forceReport;
      stopObserver();
      removeCosmeticStyle();
      reinjectionCount = 0;
      if (forceReport) {
        lastReportedSignature = '';
        lastReportedCount = -1;
      }
      if (shouldEmitZero) {
        emitCount(0, []);
      }
      return;
    }

    if (forceReport) {
      lastReportedSignature = '';
      lastReportedCount = -1;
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
  sendMessage: (message: ContentToBackgroundMessage) => Promise<unknown>;
  onMessage: {
    addListener: (listener: (message: unknown, sender: { id?: string }) => void) => void;
  };
}

export function bindContentRuntime(
  doc: Document,
  runtime: ContentRuntimeAdapter,
  getHref: () => string,
  win: Pick<Window, 'addEventListener'> | undefined = typeof window !== 'undefined'
    ? window
    : undefined,
) {
  let pushEpoch = 0;

  const controller = createCosmeticController(doc, getHref, (count, details) => {
    const msg: ContentToBackgroundMessage = { type: 'REPORT_COSMETIC_COUNT', count, details };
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
      (message as Partial<BackgroundToContentMessage>).type === 'APPLY_CONTENT_STATE' &&
      typeof (message as { shouldHide?: unknown }).shouldHide === 'boolean'
    ) {
      const targetHostname = (message as { targetHostname?: unknown }).targetHostname;
      if (
        targetHostname !== undefined &&
        (typeof targetHostname !== 'string' ||
          extractHostname(getHref()) !== normalizeDomain(targetHostname))
      ) {
        return;
      }
      pushEpoch += 1;
      controller.applyState((message as BackgroundToContentMessage).shouldHide);
    }
  });

  function requestContentState(options?: { forceReport?: boolean }): Promise<void> {
    const capturedPushEpoch = pushEpoch;
    const stateMessage: ContentToBackgroundMessage = { type: 'GET_CONTENT_STATE' };
    try {
      return (runtime.sendMessage(stateMessage) as Promise<ContentStateResponse | undefined>)
        .then((response) => {
          if (pushEpoch !== capturedPushEpoch) {
            return;
          }
          if (response && typeof response.shouldHide === 'boolean') {
            controller.applyState(response.shouldHide, options);
          }
        })
        .catch(() => undefined);
    } catch {
      // Ignore when extension context is unavailable.
      return Promise.resolve();
    }
  }

  const initPromise = requestContentState();

  if ((doc as Document & { prerendering?: boolean }).prerendering) {
    doc.addEventListener(
      'prerenderingchange',
      () => {
        void requestContentState({ forceReport: true });
      },
      { once: true },
    );
  }

  if (win) {
    win.addEventListener('pageshow', (event: Event) => {
      if ((event as PageTransitionEvent).persisted) {
        void requestContentState({ forceReport: true });
      }
    });
  }

  return { controller, initPromise };
}

if (typeof chrome !== 'undefined' && chrome.runtime?.id && chrome.runtime.onMessage) {
  bindContentRuntime(document, chrome.runtime, () => window.location.href);
}
