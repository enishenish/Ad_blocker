import type { DnrRuleCategory } from '../rules/networkDomains.js';
import { isHostAllowlisted } from '../shared/domain.js';
import {
  BlockedDomainSummary,
  CosmeticBlockDetail,
  MessageErrorResponse,
  PopupState,
  PopupToBackgroundMessage,
} from '../shared/types.js';

const CATEGORY_LABELS: Readonly<Record<DnrRuleCategory, string>> = {
  global_ad: '海外広告',
  japan_ad: '日本広告',
  tracker: 'トラッカー',
  url_filter: 'URL',
};

const CATEGORY_CLASS: Readonly<Record<DnrRuleCategory, string>> = {
  global_ad: '',
  japan_ad: 'is-japan',
  tracker: 'is-tracker',
  url_filter: 'is-url',
};

function getElement<T extends HTMLElement>(doc: Document, id: string): T {
  const el = doc.getElementById(id);
  if (!el) {
    throw new Error(`Missing popup element: #${id}`);
  }
  return el as T;
}

export function getRequestedTabId(search: string): number | undefined {
  const raw = new URLSearchParams(search).get('tabId');
  if (!raw) {
    return undefined;
  }
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

function isErrorResponse(value: unknown): value is MessageErrorResponse {
  return (
    typeof value === 'object' &&
    value !== null &&
    'error' in value &&
    typeof (value as MessageErrorResponse).error === 'string'
  );
}

export function initPopup(doc: Document = document, search: string = window.location.search) {
  const headerBar = getElement<HTMLElement>(doc, 'header-bar');
  const statusBadge = getElement<HTMLElement>(doc, 'status-badge');
  const globalToggle = getElement<HTMLInputElement>(doc, 'global-toggle');
  const currentDomainEl = getElement<HTMLElement>(doc, 'current-domain');
  const allowlistToggle = getElement<HTMLInputElement>(doc, 'allowlist-toggle');
  const siteHintEl = getElement<HTMLElement>(doc, 'site-hint');
  const reloadBanner = getElement<HTMLElement>(doc, 'reload-banner');
  const reloadBtn = getElement<HTMLButtonElement>(doc, 'reload-btn');
  const pageBlockedTotalEl = getElement<HTMLElement>(doc, 'page-blocked-total');
  const pageBlockedBreakdownEl = getElement<HTMLElement>(doc, 'page-blocked-breakdown');
  const totalBlockedCountEl = getElement<HTMLElement>(doc, 'total-blocked-count');
  const resetTotalBtn = getElement<HTMLButtonElement>(doc, 'reset-total-btn');
  const openLogsBtn = getElement<HTMLButtonElement>(doc, 'open-logs-btn');
  const blockedPreviewListEl = getElement<HTMLUListElement>(doc, 'blocked-preview-list');
  const blockedPreviewEmptyEl = getElement<HTMLElement>(doc, 'blocked-preview-empty');
  const allowlistCountEl = getElement<HTMLElement>(doc, 'allowlist-count');
  const allowlistItemsEl = getElement<HTMLUListElement>(doc, 'allowlist-items');
  const allowlistEmptyEl = getElement<HTMLElement>(doc, 'allowlist-empty');

  const requestedTabId = getRequestedTabId(search);
  let latestState: PopupState | null = null;
  let reloadNeeded = false;

  async function sendMessage(message: PopupToBackgroundMessage): Promise<PopupState> {
    const response = (await chrome.runtime.sendMessage(message)) as
      | PopupState
      | MessageErrorResponse
      | undefined;
    if (!response || isErrorResponse(response)) {
      throw new Error(response?.error ?? 'EMPTY_RESPONSE');
    }
    return response;
  }

  function showErrorState(): void {
    headerBar.classList.add('is-disabled');
    statusBadge.textContent = '通信エラー';
    globalToggle.disabled = true;
    allowlistToggle.disabled = true;
  }

  function createPreviewItem(
    badgeText: string,
    badgeClass: string,
    labelText: string,
    count: number,
  ): HTMLLIElement {
    const li = doc.createElement('li');
    li.className = 'blocked-preview-item';

    const badge = doc.createElement('span');
    badge.className = badgeClass ? `preview-badge ${badgeClass}` : 'preview-badge';
    badge.textContent = badgeText;

    const label = doc.createElement('span');
    label.className = 'preview-label';
    label.textContent = labelText;
    label.title = labelText;

    const countEl = doc.createElement('span');
    countEl.className = 'preview-count';
    countEl.textContent = `×${count}`;

    li.append(badge, label, countEl);
    return li;
  }

  function renderBlockedPreview(
    supported: boolean,
    networkBlocked: number,
    detailedLoggingAvailable: boolean,
    topDomains: readonly BlockedDomainSummary[],
    topSelectors: readonly CosmeticBlockDetail[],
  ): void {
    blockedPreviewListEl.replaceChildren();

    if (!supported) {
      blockedPreviewListEl.classList.add('hidden');
      blockedPreviewEmptyEl.classList.remove('hidden');
      blockedPreviewEmptyEl.textContent = '対象外のページです';
      return;
    }

    const totalPreviewItems = topDomains.length + topSelectors.length;
    if (totalPreviewItems === 0) {
      blockedPreviewListEl.classList.add('hidden');
      blockedPreviewEmptyEl.classList.remove('hidden');
      blockedPreviewEmptyEl.textContent =
        networkBlocked > 0 && !detailedLoggingAvailable
          ? 'この環境では詳細ログの取得が制限されています'
          : 'まだ遮断された項目はありません';
      return;
    }

    blockedPreviewEmptyEl.classList.add('hidden');
    blockedPreviewListEl.classList.remove('hidden');

    for (const domain of topDomains) {
      blockedPreviewListEl.appendChild(
        createPreviewItem(
          CATEGORY_LABELS[domain.category],
          CATEGORY_CLASS[domain.category],
          domain.label,
          domain.count,
        ),
      );
    }

    for (const item of topSelectors) {
      blockedPreviewListEl.appendChild(
        createPreviewItem('広告枠', 'is-cosmetic', item.selector, item.count),
      );
    }
  }

  function renderAllowlist(allowlist: readonly string[]): void {
    allowlistCountEl.textContent = String(allowlist.length);
    allowlistItemsEl.replaceChildren();

    if (allowlist.length === 0) {
      allowlistEmptyEl.classList.remove('hidden');
      return;
    }

    allowlistEmptyEl.classList.add('hidden');
    for (const domain of allowlist) {
      const li = doc.createElement('li');
      li.className = 'allowlist-item';

      const span = doc.createElement('span');
      span.className = 'allowlist-domain';
      span.textContent = domain;
      span.title = domain;

      const removeBtn = doc.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'remove-btn';
      removeBtn.textContent = '×';
      removeBtn.setAttribute('aria-label', `${domain} を許可リストから削除`);
      removeBtn.addEventListener('click', () => {
        void handleRemoveAllowlistDomain(domain);
      });

      li.append(span, removeBtn);
      allowlistItemsEl.appendChild(li);
    }
  }

  function renderState(state: PopupState): void {
    latestState = state;
    const { enabled, allowlist, totalBlockedCount, currentTab } = state;

    globalToggle.disabled = false;
    globalToggle.checked = enabled;
    headerBar.classList.toggle('is-disabled', !enabled);
    headerBar.classList.toggle('is-allowlisted', enabled && currentTab.allowlisted);

    if (!enabled) {
      statusBadge.textContent = '停止中';
    } else if (currentTab.allowlisted) {
      statusBadge.textContent = 'このサイトを許可中';
    } else {
      statusBadge.textContent = '保護中';
    }

    if (currentTab.supported && currentTab.hostname) {
      currentDomainEl.textContent = currentTab.hostname;
      allowlistToggle.disabled = false;
      allowlistToggle.checked = currentTab.allowlisted;
      siteHintEl.textContent = currentTab.allowlisted
        ? 'このサイトでは広告ブロックを停止しています'
        : 'このサイトで広告を許可';
    } else {
      currentDomainEl.textContent = '対象外のページ';
      allowlistToggle.disabled = true;
      allowlistToggle.checked = false;
      siteHintEl.textContent = 'Chrome内部ページなどでは動作しません';
    }

    const pageTotal = currentTab.networkBlocked + currentTab.cosmeticHidden;
    pageBlockedTotalEl.textContent = pageTotal.toLocaleString('ja-JP');
    pageBlockedBreakdownEl.textContent = `通信 ${currentTab.networkBlocked} / 非表示 ${currentTab.cosmeticHidden}`;
    totalBlockedCountEl.textContent = totalBlockedCount.toLocaleString('ja-JP');

    reloadBanner.classList.toggle('hidden', !reloadNeeded || !currentTab.supported);
    renderBlockedPreview(
      currentTab.supported,
      currentTab.networkBlocked,
      currentTab.detailedLoggingAvailable,
      currentTab.topBlockedDomains,
      currentTab.topCosmeticSelectors,
    );
    renderAllowlist(allowlist);
  }

  async function runAction(message: PopupToBackgroundMessage): Promise<void> {
    try {
      const state = await sendMessage(message);
      renderState(state);
    } catch {
      showErrorState();
    }
  }

  async function handleRemoveAllowlistDomain(domain: string): Promise<void> {
    if (isHostAllowlisted(latestState?.currentTab.hostname, [domain])) {
      reloadNeeded = true;
    }
    await runAction({
      type: 'REMOVE_ALLOWLIST_DOMAIN',
      domain,
      tabId: requestedTabId,
    });
  }

  globalToggle.addEventListener('change', () => {
    reloadNeeded = Boolean(latestState?.currentTab.supported);
    void runAction({
      type: 'SET_GLOBAL_ENABLED',
      enabled: globalToggle.checked,
      tabId: requestedTabId,
    });
  });

  allowlistToggle.addEventListener('change', () => {
    const hostname = latestState?.currentTab.hostname;
    if (!hostname) {
      return;
    }
    reloadNeeded = true;
    void runAction({
      type: 'TOGGLE_ALLOWLIST',
      domain: hostname,
      allowlisted: allowlistToggle.checked,
      tabId: requestedTabId,
    });
  });

  reloadBtn.addEventListener('click', () => {
    const tabId = latestState?.currentTab.tabId;
    if (typeof tabId !== 'number') {
      return;
    }
    reloadNeeded = false;
    void chrome.tabs.reload(tabId).then(() => {
      if (typeof window !== 'undefined') {
        window.close();
      }
    });
  });

  resetTotalBtn.addEventListener('click', () => {
    void runAction({ type: 'RESET_TOTAL_COUNT', tabId: requestedTabId });
  });

  openLogsBtn.addEventListener('click', () => {
    const baseUrl = chrome.runtime.getURL('logs/index.html');
    const tabId = latestState?.currentTab.tabId;
    const url = typeof tabId === 'number' ? `${baseUrl}?tabId=${tabId}` : baseUrl;
    void chrome.tabs.create({ url }).then(() => {
      if (typeof window !== 'undefined' && typeof window.close === 'function') {
        window.close();
      }
    });
  });

  return runAction({ type: 'GET_POPUP_STATE', tabId: requestedTabId });
}

if (typeof document !== 'undefined' && document.getElementById('header-bar')) {
  void initPopup();
}
