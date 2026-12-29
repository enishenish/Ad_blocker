import { Bracket, Button, Panel, Status, Switch } from 'design-kit';
import type { StatusTone } from 'design-kit';
import type { BlockedDomainSummary, CosmeticBlockDetail } from '../shared/types.js';
import { CATEGORY_LABELS, CATEGORY_STATUS_TONE } from '../shared/ui.js';
import { ShieldIcon } from '../ui/ShieldIcon.js';
import { useTheme } from '../ui/useTheme.js';
import { usePopupState } from './usePopupState.js';

export interface PopupAppProps {
  search?: string;
}

interface PopupHeaderProps {
  headerStateClass: string;
  statusTone: StatusTone;
  statusLabel: string;
  enabled: boolean;
  controlsDisabled: boolean;
  theme: 'dark' | 'light';
  onToggleTheme: () => void;
  onGlobalChange: (checked: boolean) => void;
}

function PopupHeader({
  headerStateClass,
  statusTone,
  statusLabel,
  enabled,
  controlsDisabled,
  theme,
  onToggleTheme,
  onGlobalChange,
}: PopupHeaderProps) {
  return (
    <Panel
      as="section"
      density="compact"
      className={`popup-panel header-panel ${headerStateClass}`}
      id="header-bar"
    >
      <div className="header-top">
        <div className="brand">
          <ShieldIcon size={20} />
          <div className="brand-copy">
            <h1 className="title">Simple AdBlocker</h1>
            <Status tone={statusTone} id="status-badge" className="popup-status">
              {statusLabel}
            </Status>
          </div>
        </div>
        <Button
          id="theme-toggle-btn"
          type="button"
          appearance="quiet"
          className="compact-btn theme-btn"
          aria-label={theme === 'dark' ? 'ライトテーマに切り替え' : 'ダークテーマに切り替え'}
          onClick={onToggleTheme}
        >
          {theme === 'dark' ? 'ライト' : 'ダーク'}
        </Button>
      </div>
      <div className="header-switch-row">
        <Switch
          id="global-toggle"
          className="popup-switch"
          label="全体の広告ブロック"
          aria-label="広告ブロックの全体ON/OFF"
          checked={enabled}
          disabled={controlsDisabled}
          onChange={(e) => onGlobalChange(e.target.checked)}
        />
      </div>
    </Panel>
  );
}

interface SiteSectionProps {
  domainText: string;
  supported: boolean;
  allowlisted: boolean;
  allowlistDisabled: boolean;
  controlsDisabled: boolean;
  siteHint: string;
  showReloadBanner: boolean;
  onAllowlistChange: (checked: boolean) => void;
  onReload: () => void;
}

function SiteSection({
  domainText,
  supported,
  allowlisted,
  allowlistDisabled,
  controlsDisabled,
  siteHint,
  showReloadBanner,
  onAllowlistChange,
  onReload,
}: SiteSectionProps) {
  return (
    <Panel as="section" density="compact" className="popup-panel site-panel">
      <div className="site-info">
        <span className="card-label">現在のサイト</span>
        <strong className="site-domain" id="current-domain">
          {domainText}
        </strong>
      </div>
      <div className="site-switch-row">
        <Switch
          id="allowlist-toggle"
          className="popup-switch"
          label="このサイトで広告を許可"
          aria-label="このサイトで広告を許可"
          checked={supported ? allowlisted : false}
          disabled={allowlistDisabled}
          onChange={(e) => onAllowlistChange(e.target.checked)}
        />
      </div>
      <p className="site-hint" id="site-hint">
        {siteHint}
      </p>
      <div className={`reload-banner${showReloadBanner ? '' : ' hidden'}`} id="reload-banner">
        <span className="reload-text">通信設定を反映するには再読み込みしてください</span>
        <Button
          id="reload-btn"
          type="button"
          variant="primary"
          className="compact-btn"
          disabled={controlsDisabled}
          onClick={onReload}
        >
          再読み込み
        </Button>
      </div>
    </Panel>
  );
}

interface StatsSectionProps {
  pageTotal: number;
  networkBlocked: number;
  cosmeticHidden: number;
  totalBlockedCount: number;
  controlsDisabled: boolean;
  onResetTotal: () => void;
}

function StatsSection({
  pageTotal,
  networkBlocked,
  cosmeticHidden,
  totalBlockedCount,
  controlsDisabled,
  onResetTotal,
}: StatsSectionProps) {
  return (
    <section className="stats-grid">
      <Panel density="compact" className="popup-panel stat-panel">
        <div className="stat-panel-body">
          <div className="stat-header">
            <span className="card-label">このページ</span>
          </div>
          <Bracket className="stat-bracket">
            <strong className="stat-value" id="page-blocked-total">
              {pageTotal.toLocaleString('ja-JP')}
            </strong>
          </Bracket>
          <span className="stat-sub" id="page-blocked-breakdown">
            {`通信 ${networkBlocked} / 非表示 ${cosmeticHidden}`}
          </span>
        </div>
      </Panel>
      <Panel density="compact" className="popup-panel stat-panel">
        <div className="stat-panel-body">
          <div className="stat-header">
            <span className="card-label">累計ブロック</span>
            <Button
              id="reset-total-btn"
              type="button"
              appearance="quiet"
              className="link-btn"
              disabled={controlsDisabled}
              onClick={onResetTotal}
            >
              リセット
            </Button>
          </div>
          <Bracket className="stat-bracket">
            <strong className="stat-value" id="total-blocked-count">
              {totalBlockedCount.toLocaleString('ja-JP')}
            </strong>
          </Bracket>
          <span className="stat-sub">全サイトの合計</span>
        </div>
      </Panel>
    </section>
  );
}

interface BlockedPreviewSectionProps {
  hasPreviewItems: boolean;
  previewEmptyMessage: string;
  topDomains: readonly BlockedDomainSummary[];
  topSelectors: readonly CosmeticBlockDetail[];
  controlsDisabled: boolean;
  onOpenLogs: () => void;
}

function BlockedPreviewSection({
  hasPreviewItems,
  previewEmptyMessage,
  topDomains,
  topSelectors,
  controlsDisabled,
  onOpenLogs,
}: BlockedPreviewSectionProps) {
  return (
    <Panel as="section" density="compact" className="popup-panel list-panel">
      <div className="list-panel-body">
        <div className="section-row">
          <span className="card-label">遮断された項目</span>
          <Button
            id="open-logs-btn"
            type="button"
            appearance="quiet"
            className="link-btn"
            disabled={controlsDisabled}
            onClick={onOpenLogs}
          >
            詳細ログを開く
          </Button>
        </div>
        <ul
          className={`blocked-preview-list${hasPreviewItems ? '' : ' hidden'}`}
          id="blocked-preview-list"
        >
          {hasPreviewItems &&
            topDomains.map((domain) => (
              <li key={`net:${domain.category}:${domain.label}`} className="blocked-preview-item">
                <Status tone={CATEGORY_STATUS_TONE[domain.category]} className="preview-badge">
                  {CATEGORY_LABELS[domain.category]}
                </Status>
                <span className="preview-label" title={domain.label}>
                  {domain.label}
                </span>
                <span className="preview-count">{`×${domain.count}`}</span>
              </li>
            ))}
          {hasPreviewItems &&
            topSelectors.map((item) => (
              <li key={`cos:${item.selector}`} className="blocked-preview-item">
                <Status tone="neutral" className="preview-badge">
                  広告枠
                </Status>
                <span className="preview-label" title={item.selector}>
                  {item.selector}
                </span>
                <span className="preview-count">{`×${item.count}`}</span>
              </li>
            ))}
        </ul>
        <p
          className={`empty-message${hasPreviewItems ? ' hidden' : ''}`}
          id="blocked-preview-empty"
        >
          {previewEmptyMessage}
        </p>
      </div>
    </Panel>
  );
}

interface AllowlistSectionProps {
  allowlist: readonly string[];
  controlsDisabled: boolean;
  onRemoveDomain: (domain: string) => void;
}

function AllowlistSection({ allowlist, controlsDisabled, onRemoveDomain }: AllowlistSectionProps) {
  return (
    <Panel as="section" density="compact" className="popup-panel list-panel">
      <div className="list-panel-body">
        <div className="section-row">
          <span className="card-label">許可サイト</span>
          <Bracket className="count-pill" id="allowlist-count">
            {allowlist.length}
          </Bracket>
        </div>
        <ul
          className={`allowlist-items${allowlist.length === 0 ? ' hidden' : ''}`}
          id="allowlist-items"
        >
          {allowlist.map((domain) => (
            <li key={domain} className="allowlist-item">
              <span className="allowlist-domain" title={domain}>
                {domain}
              </span>
              <Button
                type="button"
                variant="danger"
                appearance="quiet"
                className="remove-btn"
                disabled={controlsDisabled}
                aria-label={`${domain} を許可リストから削除`}
                onClick={() => onRemoveDomain(domain)}
              >
                ×
              </Button>
            </li>
          ))}
        </ul>
        <p
          className={`empty-message${allowlist.length === 0 ? '' : ' hidden'}`}
          id="allowlist-empty"
        >
          許可サイトはありません
        </p>
      </div>
    </Panel>
  );
}

export function PopupApp({ search = '' }: PopupAppProps) {
  const { theme, toggleTheme } = useTheme();
  const popup = usePopupState(search);
  const domainText = popup.state
    ? popup.supported && popup.hostname
      ? popup.hostname
      : '対象外のページ'
    : '-';
  const hasPreviewItems =
    popup.supported && (popup.topDomains.length > 0 || popup.topSelectors.length > 0);

  return (
    <main className="popup">
      <PopupHeader
        headerStateClass={popup.headerStateClass}
        statusTone={popup.statusTone}
        statusLabel={popup.statusLabel}
        enabled={popup.enabled}
        controlsDisabled={popup.controlsDisabled}
        theme={theme}
        onToggleTheme={toggleTheme}
        onGlobalChange={popup.handleGlobalChange}
      />
      <SiteSection
        domainText={domainText}
        supported={popup.supported}
        allowlisted={popup.allowlisted}
        allowlistDisabled={popup.allowlistDisabled}
        controlsDisabled={popup.controlsDisabled}
        siteHint={popup.siteHint}
        showReloadBanner={popup.showReloadBanner}
        onAllowlistChange={popup.handleAllowlistChange}
        onReload={popup.handleReload}
      />
      <StatsSection
        pageTotal={popup.pageTotal}
        networkBlocked={popup.networkBlocked}
        cosmeticHidden={popup.cosmeticHidden}
        totalBlockedCount={popup.totalBlockedCount}
        controlsDisabled={popup.controlsDisabled}
        onResetTotal={popup.handleResetTotal}
      />
      <BlockedPreviewSection
        hasPreviewItems={hasPreviewItems}
        previewEmptyMessage={popup.previewEmptyMessage}
        topDomains={popup.topDomains}
        topSelectors={popup.topSelectors}
        controlsDisabled={popup.controlsDisabled}
        onOpenLogs={popup.handleOpenLogs}
      />
      <AllowlistSection
        allowlist={popup.allowlist}
        controlsDisabled={popup.controlsDisabled}
        onRemoveDomain={popup.handleRemoveAllowlistDomain}
      />
    </main>
  );
}
