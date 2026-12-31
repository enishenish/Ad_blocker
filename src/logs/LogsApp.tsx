import { Bracket, Button, Field, Panel, Select, Status } from 'design-kit';
import type { SelectOption, StatusTone } from 'design-kit';
import type {
  CosmeticBlockDetail,
  NetworkBlockLogEntry,
  OpenTabOption,
} from '../shared/types.js';
import { CATEGORY_LABELS, CATEGORY_STATUS_TONE } from '../shared/ui.js';
import { ShieldIcon } from '../ui/ShieldIcon.js';
import { useTheme } from '../ui/useTheme.js';
import { useTabLogs } from './useTabLogs.js';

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

const CATEGORY_FILTER_OPTIONS: readonly SelectOption[] = [
  { value: 'all', label: 'すべて' },
  { value: 'global_ad', label: '海外広告' },
  { value: 'japan_ad', label: '日本広告' },
  { value: 'tracker', label: 'トラッカー' },
  { value: 'url_filter', label: 'URLフィルタ' },
  { value: 'cosmetic', label: '広告枠非表示' },
];

interface LogsHeaderProps {
  openTabs: readonly OpenTabOption[];
  activeSelectValue: string;
  theme: 'dark' | 'light';
  onTabChange: (value: string) => void;
  onRefresh: () => void;
  onToggleTheme: () => void;
}

function LogsHeader({
  openTabs,
  activeSelectValue,
  theme,
  onTabChange,
  onRefresh,
  onToggleTheme,
}: LogsHeaderProps) {
  return (
    <Panel as="section" density="compact" className="header-panel">
      <div className="page-header">
        <div className="brand">
          <ShieldIcon size={22} />
          <div>
            <h1 className="title">遮断ログ詳細</h1>
            <p className="subtitle">Simple AdBlocker</p>
          </div>
        </div>

        <div className="header-controls">
          <div className="control-group">
            <label id="tab-select-label" htmlFor="tab-select" className="control-label">
              対象タブ
            </label>
            <Select
              id="tab-select"
              aria-labelledby="tab-select-label"
              className="select-frame"
              disabled={openTabs.length === 0}
              placeholder={
                openTabs.length === 0 ? '表示可能なタブがありません' : '対象タブを選択してください'
              }
              options={openTabs.map((tab) => ({
                value: String(tab.tabId),
                label: `${tab.hostname || tab.title} (${tab.blockedTotal}件)`,
              }))}
              value={activeSelectValue}
              onChange={onTabChange}
            />
          </div>
          <Button
            id="refresh-btn"
            type="button"
            variant="primary"
            className="control-btn"
            onClick={onRefresh}
          >
            更新
          </Button>
          <Button
            id="theme-toggle-btn"
            type="button"
            appearance="quiet"
            className="control-btn theme-btn"
            aria-label={theme === 'dark' ? 'ライトテーマに切り替え' : 'ダークテーマに切り替え'}
            onClick={onToggleTheme}
          >
            {theme === 'dark' ? 'ライト' : 'ダーク'}
          </Button>
        </div>
      </div>
    </Panel>
  );
}

interface LogsSummaryProps {
  domainText: string;
  statusTone: StatusTone;
  statusLabel: string;
  totalCount: number;
  networkCount: number;
  cosmeticCount: number;
}

function LogsSummary({
  domainText,
  statusTone,
  statusLabel,
  totalCount,
  networkCount,
  cosmeticCount,
}: LogsSummaryProps) {
  return (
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
  );
}

interface LogsFilterBarProps {
  categoryFilter: string;
  searchQuery: string;
  onCategoryChange: (value: string) => void;
  onSearchChange: (value: string) => void;
}

function LogsFilterBar({
  categoryFilter,
  searchQuery,
  onCategoryChange,
  onSearchChange,
}: LogsFilterBarProps) {
  return (
    <Panel as="section" density="compact" className="filter-panel">
      <div className="filter-bar">
        <div className="control-group">
          <label id="category-filter-label" htmlFor="category-filter" className="control-label">
            カテゴリ
          </label>
          <Select
            id="category-filter"
            aria-labelledby="category-filter-label"
            className="select-frame"
            options={CATEGORY_FILTER_OPTIONS}
            value={categoryFilter}
            onChange={onCategoryChange}
          />
        </div>
        <div className="search-group">
          <Field
            id="search-input"
            type="search"
            label="検索"
            placeholder="ドメイン・URL・種別・セレクタで絞り込み"
            value={searchQuery}
            onChange={(e) => onSearchChange(e.target.value)}
          />
        </div>
      </div>
    </Panel>
  );
}

interface NetworkLogSectionProps {
  hidden: boolean;
  showEmpty: boolean;
  entries: readonly NetworkBlockLogEntry[];
}

function NetworkLogSection({ hidden, showEmpty, entries }: NetworkLogSectionProps) {
  return (
    <Panel
      as="section"
      density="compact"
      className={`log-section${hidden ? ' hidden' : ''}`}
      id="network-section"
      header={
        <div className="section-header">
          <h2 className="section-title">通信ブロックログ</h2>
          <Bracket className="count-pill" id="network-visible-count">
            {entries.length}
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
            {entries.map((entry) => (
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
      <p className={`empty-message${showEmpty ? '' : ' hidden'}`} id="network-log-empty">
        該当する通信ブロックログはありません
      </p>
    </Panel>
  );
}

interface CosmeticDetailSectionProps {
  hidden: boolean;
  showEmpty: boolean;
  details: readonly CosmeticBlockDetail[];
}

function CosmeticDetailSection({ hidden, showEmpty, details }: CosmeticDetailSectionProps) {
  return (
    <Panel
      as="section"
      density="compact"
      className={`log-section${hidden ? ' hidden' : ''}`}
      id="cosmetic-section"
      header={
        <div className="section-header">
          <h2 className="section-title">非表示にした広告枠セレクタ</h2>
          <Bracket className="count-pill" id="cosmetic-visible-count">
            {details.length}
          </Bracket>
        </div>
      }
    >
      <ul className="cosmetic-list" id="cosmetic-detail-list">
        {details.map((item) => (
          <li key={item.selector} className="cosmetic-item">
            <span className="mono cosmetic-selector">{item.selector}</span>
            <span className="cosmetic-count">{`${item.count} 件`}</span>
          </li>
        ))}
      </ul>
      <p className={`empty-message${showEmpty ? '' : ' hidden'}`} id="cosmetic-detail-empty">
        該当する広告枠非表示の記録はありません
      </p>
    </Panel>
  );
}

export function LogsApp({ search = '' }: LogsAppProps) {
  const { theme, toggleTheme } = useTheme();
  const logs = useTabLogs(search);

  return (
    <main className="logs-page">
      <LogsHeader
        openTabs={logs.openTabs}
        activeSelectValue={logs.activeSelectValue}
        theme={theme}
        onTabChange={logs.handleTabChange}
        onRefresh={logs.handleRefresh}
        onToggleTheme={toggleTheme}
      />
      <LogsSummary
        domainText={logs.domainText}
        statusTone={logs.statusTone}
        statusLabel={logs.statusLabel}
        totalCount={logs.totalCount}
        networkCount={logs.networkCount}
        cosmeticCount={logs.cosmeticCount}
      />
      <div className={`notice${logs.showFallbackNotice ? '' : ' hidden'}`} id="fallback-notice">
        この環境では <code>onRuleMatchedDebug</code> が利用できないため、ルール一致情報のみ表示しています（URLやリソース種別は省略されます）。
      </div>
      <LogsFilterBar
        categoryFilter={logs.categoryFilter}
        searchQuery={logs.searchQuery}
        onCategoryChange={logs.setCategoryFilter}
        onSearchChange={logs.setSearchQuery}
      />
      <NetworkLogSection
        hidden={logs.hideNetworkSection}
        showEmpty={logs.showNetworkEmpty}
        entries={logs.filteredNetwork}
      />
      <CosmeticDetailSection
        hidden={logs.hideCosmeticSection}
        showEmpty={logs.showCosmeticEmpty}
        details={logs.filteredCosmetic}
      />
    </main>
  );
}
