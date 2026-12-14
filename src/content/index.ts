import { buildCosmeticCss, getCosmeticSelectorsForHost } from '../rules/cosmeticSelectors.js';
import { extractHostname, isHostAllowlisted } from '../shared/domain.js';
import { getSettings } from '../shared/storage.js';
import { RuntimeMessage } from '../shared/types.js';

const STYLE_ELEMENT_ID = 'simple-adblocker-cosmetic';

let observer: MutationObserver | null = null;
let countTimer: ReturnType<typeof setTimeout> | null = null;
let lastReportedCount = -1;
let isCurrentlyActive = false;

function removeCosmeticStyle(): void {
  const existing = document.getElementById(STYLE_ELEMENT_ID);
  if (existing) {
    existing.remove();
  }
}

function injectCosmeticStyle(selectors: readonly string[]): void {
  const css = buildCosmeticCss(selectors);
  if (!css) {
    return;
  }

  let styleEl = document.getElementById(STYLE_ELEMENT_ID) as HTMLStyleElement | null;
  if (!styleEl) {
    styleEl = document.createElement('style');
    styleEl.id = STYLE_ELEMENT_ID;
    const parent = document.head ?? document.documentElement;
    if (parent) {
      parent.appendChild(styleEl);
    }
  }
  if (styleEl.textContent !== css) {
    styleEl.textContent = css;
  }
}

function countMatchingElements(selectors: readonly string[]): number {
  if (!document.documentElement || selectors.length === 0) {
    return 0;
  }
  try {
    return document.querySelectorAll(selectors.join(',')).length;
  } catch {
    let count = 0;
    for (const selector of selectors) {
      try {
        count += document.querySelectorAll(selector).length;
      } catch {
        // Ignore invalid selector in fallback mode.
      }
    }
    return count;
  }
}

function reportCosmeticCount(count: number): void {
  if (count === lastReportedCount) {
    return;
  }
  lastReportedCount = count;
  const msg: RuntimeMessage = { type: 'REPORT_COSMETIC_COUNT', count };
  try {
    void chrome.runtime.sendMessage(msg).catch(() => undefined);
  } catch {
    // Ignore when extension context is invalidated.
  }
}

function scheduleCountUpdate(selectors: readonly string[]): void {
  if (!isCurrentlyActive) {
    return;
  }
  if (countTimer !== null) {
    return;
  }
  countTimer = setTimeout(() => {
    countTimer = null;
    if (!isCurrentlyActive) {
      return;
    }
    const count = countMatchingElements(selectors);
    reportCosmeticCount(count);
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
  if (observer || !document.documentElement) {
    return;
  }
  observer = new MutationObserver(() => {
    scheduleCountUpdate(selectors);
  });
  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
  });
}

function applyContentState(enabled: boolean, allowlist: readonly string[]): void {
  const hostname = extractHostname(window.location.href);
  const shouldHide = enabled && !isHostAllowlisted(hostname, allowlist);
  isCurrentlyActive = shouldHide;

  if (!shouldHide) {
    stopObserver();
    removeCosmeticStyle();
    if (lastReportedCount > 0) {
      reportCosmeticCount(0);
    }
    return;
  }

  const selectors = getCosmeticSelectorsForHost(hostname);
  injectCosmeticStyle(selectors);

  const runInitialCount = (): void => {
    if (!isCurrentlyActive) {
      return;
    }
    injectCosmeticStyle(selectors);
    reportCosmeticCount(countMatchingElements(selectors));
    startObserver(selectors);
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', runInitialCount, { once: true });
  } else {
    runInitialCount();
  }
}

chrome.runtime.onMessage.addListener((message: RuntimeMessage) => {
  if (message?.type === 'APPLY_CONTENT_STATE') {
    applyContentState(message.enabled, message.allowlist);
  }
});

void getSettings()
  .then((settings) => {
    applyContentState(settings.enabled, settings.allowlist);
  })
  .catch(() => undefined);
