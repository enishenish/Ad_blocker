import { Bracket, Button, Panel, Status, Switch } from 'design-kit';
import type { StatusTone } from 'design-kit';
import { useCallback, useEffect, useRef, useState } from 'react';
import { isHostAllowlisted } from '../shared/domain.js';
import {
  applyTheme,
  resolveInitialTheme,
  saveTheme,
  subscribeThemeChange,
  type ThemeMode,
} from '../shared/theme.js';
import type {
  MessageErrorResponse,
  PopupState,
  PopupToBackgroundMessage,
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

export interface PopupAppProps {
  search?: string;
}

async function sendPopupMessage(message: PopupToBackgroundMessage): Promise<PopupState> {
  const response = (await chrome.runtime.sendMessage(message)) as
    | PopupState
    | MessageErrorResponse
    | undefined;
  if (!response || isErrorResponse(response)) {
    throw new Error(response?.error ?? 'EMPTY_RESPONSE');
  }
  return response;
}

function ShieldIcon() {
  return (
    <span className="shield-icon" aria-hidden="true">
      <svg viewBox="0 0 24 24" width="20" height="20" fill="none">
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

export function PopupApp({ search = '' }: PopupAppProps) {
  const requestedTabId = getRequestedTabId(search);
  const [state, setState] = useState<PopupState | null>(null);
  const [hasError, setHasError] = useState(false);
  const [isMutating, setIsMutating] = useState(false);
  const [reloadNeeded, setReloadNeeded] = useState(false);
  const [theme, setTheme] = useState<ThemeMode>(() => resolveInitialTheme());
  const pendingMutationsRef = useRef(0);
  const mutationQueueRef = useRef<Promise<void>>(Promise.resolve());
  const mutationEpochRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    applyTheme(theme);
  }, [theme]);

  useEffect(() => subscribeThemeChange(setTheme), []);

  const enqueueMutation = useCallback(
    (
      message: PopupToBackgroundMessage,
      options?: { markReloadNeeded?: boolean },
    ): Promise<void> => {
      mutationEpochRef.current += 1;
      pendingMutationsRef.current += 1;
      setIsMutating(true);

      const nextTask = mutationQueueRef.current.then(async () => {
        if (!mountedRef.current) {
          return;
        }
        try {
          const next = await sendPopupMessage(message);
          if (!mountedRef.current) {
            return;
          }
          setHasError(false);
          setState(next);
          if (options?.markReloadNeeded) {
            setReloadNeeded(true);
          }
        } catch {
          if (!mountedRef.current) {
            return;
          }
          setHasError(true);
          setReloadNeeded(false);
        } finally {
          pendingMutationsRef.current = Math.max(0, pendingMutationsRef.current - 1);
          if (mountedRef.current && pendingMutationsRef.current === 0) {
            setIsMutating(false);
          }
        }
      });

      mutationQueueRef.current = nextTask;
      return nextTask;
    },
    [],
  );

  useEffect(() => {
    mountedRef.current = true;
    const startEpoch = mutationEpochRef.current;
    void (async () => {
      try {
        const next = await sendPopupMessage({ type: 'GET_POPUP_STATE', tabId: requestedTabId });
        if (!mountedRef.current || mutationEpochRef.current !== startEpoch) {
          return;
        }
        setHasError(false);
        setState(next);
      } catch {
        if (!mountedRef.current || mutationEpochRef.current !== startEpoch) {
          return;
        }
        setHasError(true);
      }
    })();
    return () => {
      mountedRef.current = false;
      mutationEpochRef.current += 1;
    };
  }, [requestedTabId]);

  const handleThemeToggle = () => {
    setTheme((prev) => {
      const next: ThemeMode = prev === 'dark' ? 'light' : 'dark';
      saveTheme(next);
      return next;
    });
  };

  const handleGlobalChange = (checked: boolean) => {
    void enqueueMutation(
      {
        type: 'SET_GLOBAL_ENABLED',
        enabled: checked,
        tabId: requestedTabId,
      },
      { markReloadNeeded: Boolean(state?.currentTab.supported) },
    );
  };

  const handleAllowlistChange = (checked: boolean) => {
    const hostname = state?.currentTab.hostname;
    if (!hostname) {
      return;
    }
    void enqueueMutation(
      {
        type: 'TOGGLE_ALLOWLIST',
        domain: hostname,
        allowlisted: checked,
        tabId: requestedTabId,
      },
      { markReloadNeeded: true },
    );
  };

  const handleRemoveAllowlistDomain = (domain: string) => {
    const markReloadNeeded = isHostAllowlisted(state?.currentTab.hostname, [domain]);
    void enqueueMutation(
      {
        type: 'REMOVE_ALLOWLIST_DOMAIN',
        domain,
        tabId: requestedTabId,
      },
      { markReloadNeeded },
    );
  };

  const handleReload = () => {
    const tabId = state?.currentTab.tabId;
    if (typeof tabId !== 'number') {
      return;
    }
    setReloadNeeded(false);
    void chrome.tabs.reload(tabId).then(() => {
      if (typeof window !== 'undefined' && typeof window.close === 'function') {
        window.close();
      }
    });
  };

  const handleResetTotal = () => {
    void enqueueMutation({ type: 'RESET_TOTAL_COUNT', tabId: requestedTabId });
  };

  const handleOpenLogs = () => {
    const baseUrl = chrome.runtime.getURL('logs/index.html');
    const tabId = state?.currentTab.tabId;
    const url = typeof tabId === 'number' ? `${baseUrl}?tabId=${tabId}` : baseUrl;
    void chrome.tabs.create({ url }).then(() => {
      if (typeof window !== 'undefined' && typeof window.close === 'function') {
        window.close();
      }
    });
  };

  const enabled = state?.enabled ?? false;
  const allowlisted = state?.currentTab.allowlisted ?? false;
  const dnrSyncFailed = state?.dnrSyncFailed ?? false;
  const supported = state?.currentTab.supported ?? false;
  const hostname = state?.currentTab.hostname ?? null;
  const networkBlocked = state?.currentTab.networkBlocked ?? 0;
  const cosmeticHidden = state?.currentTab.cosmeticHidden ?? 0;
  const pageTotal = networkBlocked + cosmeticHidden;
  const totalBlockedCount = state?.totalBlockedCount ?? 0;
  const topDomains = state?.currentTab.topBlockedDomains ?? [];
  const topSelectors = state?.currentTab.topCosmeticSelectors ?? [];
  const detailedLoggingAvailable = state?.currentTab.detailedLoggingAvailable ?? true;
  const allowlist = state?.allowlist ?? [];

  let statusLabel = '読み込み中...';
  let statusTone: StatusTone = 'neutral';
  let headerStateClass = 'is-disabled';
  if (hasError) {
    statusLabel = '通信エラー';
    statusTone = 'danger';
    headerStateClass = 'is-disabled';
  } else if (state) {
    statusLabel = getProtectionStatusLabel(enabled, allowlisted, dnrSyncFailed);
    statusTone = getProtectionStatusTone(enabled, allowlisted, dnrSyncFailed);
    if (dnrSyncFailed) {
      headerStateClass = 'is-danger';
    } else if (!enabled) {
      headerStateClass = 'is-disabled';
    } else if (allowlisted) {
      headerStateClass = 'is-allowlisted';
    } else {
      headerStateClass = 'is-active';
    }
  }

  const controlsDisabled = hasError || !state || isMutating;
  const allowlistDisabled = controlsDisabled || !supported || !hostname;
  const showReloadBanner = reloadNeeded && supported && !hasError;

  const siteHint = supported && hostname
    ? allowlisted
      ? 'このサイト（サブドメイン含む）で広告ブロックを停止しています'
      : 'このサイト（サブドメイン含む）で広告を許可'
    : 'Chrome内部ページなどでは動作しません';

  const previewEmptyMessage = !supported
    ? '対象外のページです'
    : networkBlocked > 0 && !detailedLoggingAvailable
      ? 'この環境では詳細ログの取得が制限されています'
      : 'まだ遮断された項目はありません';

  const hasPreviewItems = supported && (topDomains.length > 0 || topSelectors.length > 0);

  return (
    <main className="popup">
      <Panel
        as="section"
        density="compact"
        className={`popup-panel header-panel ${headerStateClass}`}
        id="header-bar"
      >
        <div className="header-top">
          <div className="brand">
            <ShieldIcon />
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
            onClick={handleThemeToggle}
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
            onChange={(e) => handleGlobalChange(e.target.checked)}
          />
        </div>
      </Panel>

      <Panel as="section" density="compact" className="popup-panel site-panel">
        <div className="site-info">
          <span className="card-label">現在のサイト</span>
          <strong className="site-domain" id="current-domain">
            {state ? (supported && hostname ? hostname : '対象外のページ') : '-'}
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
            onChange={(e) => handleAllowlistChange(e.target.checked)}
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
            onClick={handleReload}
          >
            再読み込み
          </Button>
        </div>
      </Panel>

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
                onClick={handleResetTotal}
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
              onClick={handleOpenLogs}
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
                <li
                  key={`net:${domain.category}:${domain.label}`}
                  className="blocked-preview-item"
                >
                  <Status
                    tone={CATEGORY_STATUS_TONE[domain.category]}
                    className="preview-badge"
                  >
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
                  onClick={() => handleRemoveAllowlistDomain(domain)}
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
    </main>
  );
}
