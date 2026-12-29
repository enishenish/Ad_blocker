import { Bracket, Button, ControlFrame, Field, Panel, Status } from 'design-kit';
import type { StatusTone } from 'design-kit';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  applyTheme,
  resolveInitialTheme,
  saveTheme,
  subscribeThemeChange,
  type ThemeMode,
} from '../shared/theme.js';
import type {
  CosmeticBlockDetail,
  MessageErrorResponse,
  NetworkBlockLogEntry,
  OpenTabOption,
  PopupToBackgroundMessage,
  TabBlockLogsState,
} from '../shared/types.js';
import {
  CATEGORY_LABELS,
  CATEGORY_STATUS_TONE,
  getProtectionStatusLabel,
  getProtectionStatusTone,
  getRequestedTabId,
  isErrorResponse,
} from '../shared/ui.js';

export { getRequestedTabId };

export interface LogsAppProps {
  search?: string;
}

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

async function fetchTabLogs(tabId: number | undefined): Promise<TabBlockLogsState> {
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

function ShieldIcon() {
  return (
    <span className="shield-icon" aria-hidden="true">
      <svg viewBox="0 0 24 24" width="22" height="22" fill="none">
        <path
          d="M12 2.5L4.5 5.6V11.8C4.5 16.7 7.7 21.1 12 22.5C16.3 21.1 19.5 16.7 19.5 11.8V5.6L12 2.5Z"
          fill="currentColor"
        />
        <path
          className="shield-check"
          d="M9.2 12.2L11.2 14.2L15.2 9.8"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    </span>
  );
}

export function LogsApp({ search = '' }: LogsAppProps) {
  const initialTabId = getRequestedTabId(search);
  const [selectedTabId, setSelectedTabId] = useState<number | undefined>(initialTabId);
  const [openTabs, setOpenTabs] = useState<readonly OpenTabOption[]>([]);
  const [state, setState] = useState<TabBlockLogsState | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [hasError, setHasError] = useState(false);
  const [categoryFilter, setCategoryFilter] = useState('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [theme, setTheme] = useState<ThemeMode>(() => resolveInitialTheme());
  const loadSeqRef = useRef(0);

  useEffect(() => {
    applyTheme(theme);
  }, [theme]);

  useEffect(() => subscribeThemeChange(setTheme), []);

  const load = useCallback(async (tabId: number | undefined): Promise<void> => {
    const seq = ++loadSeqRef.current;
    try {
      const next = await fetchTabLogs(tabId);
      if (seq !== loadSeqRef.current) {
        return;
      }
      setState(next);
      setOpenTabs(next.openTabs);
      setSelectedTabId(next.tabId ?? undefined);
      setHasError(false);
      setIsLoading(false);
      if (typeof window !== 'undefined' && typeof window.history?.replaceState === 'function') {
        const urlTabId = getRequestedTabId(window.location.search);
        if (next.tabId === null && urlTabId !== undefined) {
          window.history.replaceState(null, '', window.location.pathname);
        } else if (next.tabId !== null && urlTabId !== next.tabId) {
          window.history.replaceState(null, '', `${window.location.pathname}?tabId=${next.tabId}`);
        }
      }
    } catch {
      if (seq !== loadSeqRef.current) {
        return;
      }
      setState(null);
      setHasError(true);
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(initialTabId);
    return () => {
      loadSeqRef.current += 1;
    };
  }, [initialTabId, load]);

  const handleThemeToggle = () => {
    setTheme((prev) => {
      const next: ThemeMode = prev === 'dark' ? 'light' : 'dark';
      saveTheme(next);
      return next;
    });
  };

  const handleTabChange = (rawValue: string) => {
    const parsed = Number(rawValue);
    if (!Number.isInteger(parsed) || parsed < 0) {
      return;
    }
    setSelectedTabId(parsed);
    setState(null);
    setHasError(false);
    setIsLoading(true);
    if (typeof window !== 'undefined' && typeof window.history?.replaceState === 'function') {
      const nextUrl = `${window.location.pathname}?tabId=${parsed}`;
      window.history.replaceState(null, '', nextUrl);
    }
    void load(parsed);
  };

  const handleRefresh = () => {
    void load(selectedTabId);
  };

  const normalizedQuery = searchQuery.trim().toLowerCase();
  const filteredNetwork = useMemo(
    () => (state ? filterNetworkLogs(state.networkLogs, categoryFilter, normalizedQuery) : []),
    [state, categoryFilter, normalizedQuery],
  );
  const filteredCosmetic = useMemo(
    () => (state ? filterCosmeticDetails(state.cosmeticDetails, categoryFilter, normalizedQuery) : []),
    [state, categoryFilter, normalizedQuery],
  );

  let statusLabel = '読み込み中...';
  let statusTone: StatusTone = 'neutral';
  if (hasError) {
    statusLabel = '通信エラー';
    statusTone = 'danger';
  } else if (state && !isLoading) {
    statusLabel = getProtectionStatusLabel(state.enabled, state.allowlisted, state.dnrSyncFailed);
    statusTone = getProtectionStatusTone(state.enabled, state.allowlisted, state.dnrSyncFailed);
  }

  const domainText = state
    ? state.supported && state.hostname
      ? state.hostname
      : '対象外のページ'
    : '-';
  const networkCount = state?.networkBlocked ?? 0;
  const cosmeticCount = state?.cosmeticHidden ?? 0;
  const totalCount = networkCount + cosmeticCount;
  const showFallbackNotice = Boolean(state && !state.detailedLoggingAvailable);
  const hideNetworkSection = categoryFilter === 'cosmetic';
  const hideCosmeticSection = categoryFilter !== 'all' && categoryFilter !== 'cosmetic';
  const showNetworkEmpty = !isLoading && filteredNetwork.length === 0;
  const showCosmeticEmpty = !isLoading && filteredCosmetic.length === 0;
  const hasSelectedTabOption =
    selectedTabId !== undefined && openTabs.some((tab) => tab.tabId === selectedTabId);
  const activeSelectValue = hasSelectedTabOption ? String(selectedTabId) : '';

  return (
    <main className="logs-page">
      <Panel as="section" density="compact" className="header-panel">
        <div className="page-header">
          <div className="brand">
            <ShieldIcon />
            <div>
              <h1 className="title">遮断ログ詳細</h1>
              <p className="subtitle">Simple AdBlocker</p>
            </div>
          </div>

          <div className="header-controls">
            <label className="control-group" htmlFor="tab-select">
              <span className="control-label">対象タブ</span>
              <ControlFrame className="select-frame">
                <select
                  id="tab-select"
                  className="select"
                  value={activeSelectValue}
                  disabled={openTabs.length === 0}
                  onChange={(e) => handleTabChange(e.target.value)}
                >
                  {openTabs.length === 0 ? (
                    <option value="">表示可能なタブがありません</option>
                  ) : (
                    <>
                      {!hasSelectedTabOption && (
                        <option value="" disabled>
                          対象タブを選択してください
                        </option>
                      )}
                      {openTabs.map((tab) => {
                        const labelHost = tab.hostname || tab.title;
                        return (
                          <option key={tab.tabId} value={String(tab.tabId)} title={tab.title}>
                            {`${labelHost} (${tab.blockedTotal}件)`}
                          </option>
                        );
                      })}
                    </>
                  )}
                </select>
              </ControlFrame>
            </label>
            <Button
              id="refresh-btn"
              type="button"
              variant="primary"
              className="control-btn"
              onClick={handleRefresh}
            >
              更新
            </Button>
            <Button
              id="theme-toggle-btn"
              type="button"
              appearance="quiet"
              className="control-btn theme-btn"
              aria-label={theme === 'dark' ? 'ライトテーマに切り替え' : 'ダークテーマに切り替え'}
              onClick={handleThemeToggle}
            >
              {theme === 'dark' ? 'ライト' : 'ダーク'}
            </Button>
          </div>
        </div>
      </Panel>

      <Panel as="section" density="comfortable" className="summary-panel">
        <div className="summary-body">
          <div className="summary-top">
            <div className="summary-target">
              <span className="card-label">対象サイト</span>
              <strong className="summary-domain" id="log-domain">
                {domainText}
              </strong>
            </div>
            <Status tone={statusTone} id="log-status-badge" className="log-status">
              {statusLabel}
            </Status>
          </div>

          <div className="summary-stats">
            <div className="summary-stat">
              <span className="card-label">合計遮断</span>
              <Bracket className="stat-bracket">
                <strong className="stat-number" id="log-total-count">
                  {totalCount.toLocaleString('ja-JP')}
                </strong>
              </Bracket>
            </div>
            <div className="summary-stat">
              <span className="card-label">通信ブロック</span>
              <Bracket className="stat-bracket">
                <strong className="stat-number" id="log-network-count">
                  {networkCount.toLocaleString('ja-JP')}
                </strong>
              </Bracket>
            </div>
            <div className="summary-stat">
              <span className="card-label">広告枠非表示</span>
              <Bracket className="stat-bracket">
                <strong className="stat-number" id="log-cosmetic-count">
                  {cosmeticCount.toLocaleString('ja-JP')}
                </strong>
              </Bracket>
            </div>
          </div>

          <p className="privacy-note">
            ※ URLのクエリパラメータ（?以降）およびハッシュ（#以降）はプライバシー保護のため除外して保存・表示しています。
          </p>
        </div>
      </Panel>

      <div className={`notice${showFallbackNotice ? '' : ' hidden'}`} id="fallback-notice">
        この環境では <code>onRuleMatchedDebug</code> が利用できないため、ルール一致情報のみ表示しています（URLやリソース種別は省略されます）。
      </div>

      <Panel as="section" density="compact" className="filter-panel">
        <div className="filter-bar">
          <label className="control-group" htmlFor="category-filter">
            <span className="control-label">カテゴリ</span>
            <ControlFrame className="select-frame">
              <select
                id="category-filter"
                className="select"
                value={categoryFilter}
                onChange={(e) => setCategoryFilter(e.target.value)}
              >
                <option value="all">すべて</option>
                <option value="global_ad">海外広告</option>
                <option value="japan_ad">日本広告</option>
                <option value="tracker">トラッカー</option>
                <option value="url_filter">URLフィルタ</option>
                <option value="cosmetic">広告枠非表示</option>
              </select>
            </ControlFrame>
          </label>
          <div className="search-group">
            <Field
              id="search-input"
              type="search"
              label="検索"
              placeholder="ドメイン・URL・種別・セレクタで絞り込み"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
          </div>
        </div>
      </Panel>

      <Panel
        as="section"
        density="compact"
        className={`log-section${hideNetworkSection ? ' hidden' : ''}`}
        id="network-section"
        header={
          <div className="section-header">
            <h2 className="section-title">通信ブロックログ</h2>
            <Bracket className="count-pill" id="network-visible-count">
              {filteredNetwork.length}
            </Bracket>
          </div>
        }
      >
        <div className="table-wrap">
          <table className="log-table">
            <thead>
              <tr>
                <th>時刻</th>
                <th>カテゴリ</th>
                <th>種別</th>
                <th>ルール / ドメイン</th>
                <th>URL（クエリ除外）</th>
              </tr>
            </thead>
            <tbody id="network-log-list">
              {filteredNetwork.map((entry) => (
                <tr key={entry.id}>
                  <td className="mono">{formatTime(entry.timestamp)}</td>
                  <td>
                    <Status tone={CATEGORY_STATUS_TONE[entry.category]} className="table-status">
                      {CATEGORY_LABELS[entry.category]}
                    </Status>
                  </td>
                  <td>
                    <span className="type-tag mono">
                      {entry.source === 'matched_rules' ? '-' : entry.resourceType}
                    </span>
                  </td>
                  <td className="mono">{entry.ruleLabel}</td>
                  <td className="mono url-cell">{entry.displayUrl}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p
          className={`empty-message${showNetworkEmpty ? '' : ' hidden'}`}
          id="network-log-empty"
        >
          該当する通信ブロックログはありません
        </p>
      </Panel>

      <Panel
        as="section"
        density="compact"
        className={`log-section${hideCosmeticSection ? ' hidden' : ''}`}
        id="cosmetic-section"
        header={
          <div className="section-header">
            <h2 className="section-title">非表示にした広告枠セレクタ</h2>
            <Bracket className="count-pill" id="cosmetic-visible-count">
              {filteredCosmetic.length}
            </Bracket>
          </div>
        }
      >
        <ul className="cosmetic-list" id="cosmetic-detail-list">
          {filteredCosmetic.map((item) => (
            <li key={item.selector} className="cosmetic-item">
              <span className="mono cosmetic-selector">{item.selector}</span>
              <span className="cosmetic-count">{`${item.count} 件`}</span>
            </li>
          ))}
        </ul>
        <p
          className={`empty-message${showCosmeticEmpty ? '' : ' hidden'}`}
          id="cosmetic-detail-empty"
        >
          該当する広告枠非表示の記録はありません
        </p>
      </Panel>
    </main>
  );
}
