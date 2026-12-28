import {
  CosmeticBlockDetail,
  MessageErrorResponse,
  NetworkBlockLogEntry,
  OpenTabOption,
  PopupToBackgroundMessage,
  TabBlockLogsState,
} from '../shared/types.js';
import {
  CATEGORY_CLASS,
  CATEGORY_LABELS,
  getProtectionStatusLabel,
  getRequestedTabId,
  getRequiredElement,
  isErrorResponse,
} from '../shared/ui.js';

export { getRequestedTabId };

const getElement = <T extends HTMLElement>(doc: Document, id: string): T =>
  getRequiredElement<T>(doc, id, 'logs page');

function formatTime(timestamp: number): string {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) {
    return '-';
  }
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const ss = String(date.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

export function initLogsPage(doc: Document = document, search: string = window.location.search) {
  const tabSelect = getElement<HTMLSelectElement>(doc, 'tab-select');
  const refreshBtn = getElement<HTMLButtonElement>(doc, 'refresh-btn');
  const logDomainEl = getElement<HTMLElement>(doc, 'log-domain');
  const statusBadgeEl = getElement<HTMLElement>(doc, 'log-status-badge');
  const totalCountEl = getElement<HTMLElement>(doc, 'log-total-count');
  const networkCountEl = getElement<HTMLElement>(doc, 'log-network-count');
  const cosmeticCountEl = getElement<HTMLElement>(doc, 'log-cosmetic-count');
  const fallbackNoticeEl = getElement<HTMLElement>(doc, 'fallback-notice');
  const categoryFilterEl = getElement<HTMLSelectElement>(doc, 'category-filter');
  const searchInputEl = getElement<HTMLInputElement>(doc, 'search-input');
  const networkSectionEl = getElement<HTMLElement>(doc, 'network-section');
  const networkVisibleCountEl = getElement<HTMLElement>(doc, 'network-visible-count');
  const networkLogListEl = getElement<HTMLTableSectionElement>(doc, 'network-log-list');
  const networkLogEmptyEl = getElement<HTMLElement>(doc, 'network-log-empty');
  const cosmeticSectionEl = getElement<HTMLElement>(doc, 'cosmetic-section');
  const cosmeticVisibleCountEl = getElement<HTMLElement>(doc, 'cosmetic-visible-count');
  const cosmeticDetailListEl = getElement<HTMLUListElement>(doc, 'cosmetic-detail-list');
  const cosmeticDetailEmptyEl = getElement<HTMLElement>(doc, 'cosmetic-detail-empty');

  let selectedTabId: number | undefined = getRequestedTabId(search);
  let latestState: TabBlockLogsState | null = null;
  let loadSeq = 0;

  async function fetchLogs(tabId: number | undefined): Promise<TabBlockLogsState> {
    const message: PopupToBackgroundMessage =
      tabId !== undefined ? { type: 'GET_TAB_BLOCK_LOGS', tabId } : { type: 'GET_TAB_BLOCK_LOGS' };
    const response = (await chrome.runtime.sendMessage(message)) as
      | TabBlockLogsState
      | MessageErrorResponse
      | undefined;
    if (!response || isErrorResponse(response)) {
      throw new Error(response?.error ?? 'EMPTY_RESPONSE');
    }
    return response;
  }

  function renderTabOptions(openTabs: readonly OpenTabOption[], activeTabId: number | null): void {
    tabSelect.replaceChildren();
    if (openTabs.length === 0) {
      const option = doc.createElement('option');
      option.value = '';
      option.textContent = '表示可能なタブがありません';
      tabSelect.appendChild(option);
      tabSelect.disabled = true;
      return;
    }

    tabSelect.disabled = false;
    for (const tab of openTabs) {
      const option = doc.createElement('option');
      option.value = String(tab.tabId);
      const labelHost = tab.hostname || tab.title;
      option.textContent = `${labelHost} (${tab.blockedTotal}件)`;
      option.title = tab.title;
      if (tab.tabId === activeTabId) {
        option.selected = true;
      }
      tabSelect.appendChild(option);
    }
  }

  function filterNetworkLogs(
    logs: readonly NetworkBlockLogEntry[],
    category: string,
    query: string,
  ): NetworkBlockLogEntry[] {
    if (category === 'cosmetic') {
      return [];
    }
    return logs.filter((entry) => {
      if (category !== 'all' && entry.category !== category) {
        return false;
      }
      if (!query) {
        return true;
      }
      const haystack = [entry.ruleLabel, entry.host, entry.displayUrl, entry.resourceType]
        .join(' ')
        .toLowerCase();
      return haystack.includes(query);
    });
  }

  function filterCosmeticDetails(
    details: readonly CosmeticBlockDetail[],
    category: string,
    query: string,
  ): CosmeticBlockDetail[] {
    if (category !== 'all' && category !== 'cosmetic') {
      return [];
    }
    if (!query) {
      return [...details];
    }
    return details.filter((item) => item.selector.toLowerCase().includes(query));
  }

  function renderFilteredLogs(): void {
    if (!latestState) {
      return;
    }

    const category = categoryFilterEl.value;
    const query = searchInputEl.value.trim().toLowerCase();

    const filteredNetwork = filterNetworkLogs(latestState.networkLogs, category, query);
    const filteredCosmetic = filterCosmeticDetails(latestState.cosmeticDetails, category, query);

    networkSectionEl.classList.toggle('hidden', category === 'cosmetic');
    cosmeticSectionEl.classList.toggle(
      'hidden',
      category !== 'all' && category !== 'cosmetic',
    );

    networkVisibleCountEl.textContent = String(filteredNetwork.length);
    networkLogListEl.replaceChildren();
    networkLogEmptyEl.classList.toggle('hidden', filteredNetwork.length > 0);

    for (const entry of filteredNetwork) {
      const tr = doc.createElement('tr');

      const timeTd = doc.createElement('td');
      timeTd.className = 'mono';
      timeTd.textContent = formatTime(entry.timestamp);

      const categoryTd = doc.createElement('td');
      const categoryBadge = doc.createElement('span');
      const extraClass = CATEGORY_CLASS[entry.category];
      categoryBadge.className = extraClass ? `badge ${extraClass}` : 'badge';
      categoryBadge.textContent = CATEGORY_LABELS[entry.category];
      categoryTd.appendChild(categoryBadge);

      const typeTd = doc.createElement('td');
      const typeBadge = doc.createElement('span');
      typeBadge.className = 'badge is-type mono';
      typeBadge.textContent = entry.source === 'matched_rules' ? '-' : entry.resourceType;
      typeTd.appendChild(typeBadge);

      const ruleTd = doc.createElement('td');
      ruleTd.className = 'mono';
      ruleTd.textContent = entry.ruleLabel;

      const urlTd = doc.createElement('td');
      urlTd.className = 'mono url-cell';
      urlTd.textContent = entry.displayUrl;

      tr.append(timeTd, categoryTd, typeTd, ruleTd, urlTd);
      networkLogListEl.appendChild(tr);
    }

    cosmeticVisibleCountEl.textContent = String(filteredCosmetic.length);
    cosmeticDetailListEl.replaceChildren();
    cosmeticDetailEmptyEl.classList.toggle('hidden', filteredCosmetic.length > 0);

    for (const item of filteredCosmetic) {
      const li = doc.createElement('li');
      li.className = 'cosmetic-item';

      const selectorEl = doc.createElement('span');
      selectorEl.className = 'mono cosmetic-selector';
      selectorEl.textContent = item.selector;

      const countEl = doc.createElement('span');
      countEl.className = 'cosmetic-count';
      countEl.textContent = `${item.count} 件`;

      li.append(selectorEl, countEl);
      cosmeticDetailListEl.appendChild(li);
    }
  }

  function renderState(state: TabBlockLogsState): void {
    latestState = state;
    selectedTabId = state.tabId ?? undefined;

    logDomainEl.textContent = state.supported && state.hostname ? state.hostname : '対象外のページ';

    statusBadgeEl.classList.toggle('is-disabled', !state.enabled || state.dnrSyncFailed);
    statusBadgeEl.classList.toggle(
      'is-allowlisted',
      state.enabled && !state.dnrSyncFailed && state.allowlisted,
    );
    statusBadgeEl.textContent = getProtectionStatusLabel(
      state.enabled,
      state.allowlisted,
      state.dnrSyncFailed,
    );

    const total = state.networkBlocked + state.cosmeticHidden;
    totalCountEl.textContent = total.toLocaleString('ja-JP');
    networkCountEl.textContent = state.networkBlocked.toLocaleString('ja-JP');
    cosmeticCountEl.textContent = state.cosmeticHidden.toLocaleString('ja-JP');

    fallbackNoticeEl.classList.toggle('hidden', state.detailedLoggingAvailable);
    renderTabOptions(state.openTabs, state.tabId);
    renderFilteredLogs();
  }

  function showLoadingState(): void {
    latestState = null;
    logDomainEl.textContent = '-';
    totalCountEl.textContent = '0';
    networkCountEl.textContent = '0';
    cosmeticCountEl.textContent = '0';
    networkVisibleCountEl.textContent = '0';
    cosmeticVisibleCountEl.textContent = '0';
    fallbackNoticeEl.classList.add('hidden');
    statusBadgeEl.classList.remove('is-allowlisted');
    statusBadgeEl.classList.add('is-disabled');
    statusBadgeEl.textContent = '読み込み中...';
    networkLogListEl.replaceChildren();
    cosmeticDetailListEl.replaceChildren();
    networkLogEmptyEl.classList.add('hidden');
    cosmeticDetailEmptyEl.classList.add('hidden');
  }

  function showErrorState(): void {
    latestState = null;
    logDomainEl.textContent = '-';
    totalCountEl.textContent = '0';
    networkCountEl.textContent = '0';
    cosmeticCountEl.textContent = '0';
    networkVisibleCountEl.textContent = '0';
    cosmeticVisibleCountEl.textContent = '0';
    fallbackNoticeEl.classList.add('hidden');
    statusBadgeEl.classList.remove('is-allowlisted');
    statusBadgeEl.classList.add('is-disabled');
    statusBadgeEl.textContent = '通信エラー';
    networkLogListEl.replaceChildren();
    cosmeticDetailListEl.replaceChildren();
    networkLogEmptyEl.classList.remove('hidden');
    cosmeticDetailEmptyEl.classList.remove('hidden');
  }

  async function load(tabId: number | undefined): Promise<void> {
    const seq = ++loadSeq;
    try {
      const state = await fetchLogs(tabId);
      if (seq !== loadSeq) {
        return;
      }
      renderState(state);
    } catch {
      if (seq !== loadSeq) {
        return;
      }
      showErrorState();
    }
  }

  tabSelect.addEventListener('change', () => {
    const parsed = Number(tabSelect.value);
    if (!Number.isInteger(parsed) || parsed < 0) {
      return;
    }
    selectedTabId = parsed;
    showLoadingState();
    if (typeof window !== 'undefined' && typeof window.history?.replaceState === 'function') {
      const nextUrl = `${window.location.pathname}?tabId=${parsed}`;
      window.history.replaceState(null, '', nextUrl);
    }
    void load(selectedTabId);
  });

  refreshBtn.addEventListener('click', () => {
    void load(selectedTabId);
  });

  categoryFilterEl.addEventListener('change', () => {
    renderFilteredLogs();
  });

  searchInputEl.addEventListener('input', () => {
    renderFilteredLogs();
  });

  return load(selectedTabId);
}

if (typeof document !== 'undefined' && document.getElementById('log-domain')) {
  void initLogsPage();
}
