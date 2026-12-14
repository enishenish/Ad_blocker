import { PopupState, RuntimeMessage } from '../shared/types.js';

function getElement<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) {
    throw new Error(`Missing popup element: #${id}`);
  }
  return el as T;
}

const headerBar = getElement<HTMLElement>('header-bar');
const statusBadge = getElement<HTMLElement>('status-badge');
const globalToggle = getElement<HTMLInputElement>('global-toggle');
const currentDomainEl = getElement<HTMLElement>('current-domain');
const allowlistToggle = getElement<HTMLInputElement>('allowlist-toggle');
const siteHintEl = getElement<HTMLElement>('site-hint');
const reloadBanner = getElement<HTMLElement>('reload-banner');
const reloadBtn = getElement<HTMLButtonElement>('reload-btn');
const pageBlockedTotalEl = getElement<HTMLElement>('page-blocked-total');
const pageBlockedBreakdownEl = getElement<HTMLElement>('page-blocked-breakdown');
const totalBlockedCountEl = getElement<HTMLElement>('total-blocked-count');
const resetTotalBtn = getElement<HTMLButtonElement>('reset-total-btn');
const allowlistCountEl = getElement<HTMLElement>('allowlist-count');
const allowlistItemsEl = getElement<HTMLUListElement>('allowlist-items');
const allowlistEmptyEl = getElement<HTMLElement>('allowlist-empty');

let latestState: PopupState | null = null;
let reloadNeeded = false;

async function sendMessage<T>(message: RuntimeMessage): Promise<T> {
  return chrome.runtime.sendMessage(message) as Promise<T>;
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
    const li = document.createElement('li');
    li.className = 'allowlist-item';

    const span = document.createElement('span');
    span.className = 'allowlist-domain';
    span.textContent = domain;
    span.title = domain;

    const removeBtn = document.createElement('button');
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
  renderAllowlist(allowlist);
}

async function loadState(): Promise<void> {
  const state = await sendMessage<PopupState>({ type: 'GET_POPUP_STATE' });
  renderState(state);
}

async function handleRemoveAllowlistDomain(domain: string): Promise<void> {
  if (latestState?.currentTab.hostname === domain) {
    reloadNeeded = true;
  }
  const state = await sendMessage<PopupState>({
    type: 'REMOVE_ALLOWLIST_DOMAIN',
    domain,
  });
  renderState(state);
}

globalToggle.addEventListener('change', () => {
  const enabled = globalToggle.checked;
  reloadNeeded = Boolean(latestState?.currentTab.supported);
  void sendMessage<PopupState>({
    type: 'SET_GLOBAL_ENABLED',
    enabled,
  }).then(renderState);
});

allowlistToggle.addEventListener('change', () => {
  const hostname = latestState?.currentTab.hostname;
  if (!hostname) {
    return;
  }
  reloadNeeded = true;
  void sendMessage<PopupState>({
    type: 'TOGGLE_ALLOWLIST',
    domain: hostname,
    allowlisted: allowlistToggle.checked,
  }).then(renderState);
});

reloadBtn.addEventListener('click', () => {
  const tabId = latestState?.currentTab.tabId;
  if (typeof tabId !== 'number') {
    return;
  }
  reloadNeeded = false;
  void chrome.tabs.reload(tabId).then(() => {
    window.close();
  });
});

resetTotalBtn.addEventListener('click', () => {
  void sendMessage<PopupState>({ type: 'RESET_TOTAL_COUNT' }).then(renderState);
});

void loadState();
