import type { StatusTone } from 'design-kit';
import { useCallback, useEffect, useRef, useState } from 'react';
import { isHostAllowlisted } from '../shared/domain.js';
import type { PopupState, PopupToBackgroundMessage } from '../shared/types.js';
import {
  getProtectionStatusLabel,
  getProtectionStatusTone,
  getRequestedTabId,
} from '../shared/ui.js';
import { sendUiMessage } from '../ui/messages.js';

type PopupActionMessage = Exclude<PopupToBackgroundMessage, { type: 'GET_TAB_BLOCK_LOGS'; tabId?: number }>;

function resolveHeaderState(
  state: PopupState | null,
  hasError: boolean,
): { statusLabel: string; statusTone: StatusTone; headerStateClass: string } {
  if (hasError) {
    return { statusLabel: '通信エラー', statusTone: 'danger', headerStateClass: 'is-disabled' };
  }
  if (!state) {
    return { statusLabel: '読み込み中...', statusTone: 'neutral', headerStateClass: 'is-disabled' };
  }
  const allowlisted = state.currentTab.allowlisted;
  const statusLabel = getProtectionStatusLabel(state.enabled, allowlisted, state.dnrSyncFailed);
  const statusTone = getProtectionStatusTone(state.enabled, allowlisted, state.dnrSyncFailed);
  if (state.dnrSyncFailed) {
    return { statusLabel, statusTone, headerStateClass: 'is-danger' };
  }
  if (!state.enabled) {
    return { statusLabel, statusTone, headerStateClass: 'is-disabled' };
  }
  if (allowlisted) {
    return { statusLabel, statusTone, headerStateClass: 'is-allowlisted' };
  }
  return { statusLabel, statusTone, headerStateClass: 'is-active' };
}

function resolveSiteHint(supported: boolean, hostname: string | null, allowlisted: boolean): string {
  if (!supported || !hostname) {
    return 'Chrome内部ページなどでは動作しません';
  }
  return allowlisted
    ? 'このサイト（サブドメイン含む）で広告ブロックを停止しています'
    : 'このサイト（サブドメイン含む）で広告を許可';
}

function resolvePreviewEmptyMessage(
  supported: boolean,
  networkBlocked: number,
  detailedLoggingAvailable: boolean,
): string {
  if (!supported) {
    return '対象外のページです';
  }
  return networkBlocked > 0 && !detailedLoggingAvailable
    ? 'この環境では詳細ログの取得が制限されています'
    : 'まだ遮断された項目はありません';
}

function closeWindowIfPossible(): void {
  if (typeof window !== 'undefined' && typeof window.close === 'function') {
    window.close();
  }
}

const EMPTY_TAB: PopupState['currentTab'] = {
  tabId: null,
  hostname: null,
  supported: false,
  allowlisted: false,
  networkBlocked: 0,
  cosmeticHidden: 0,
  detailedLoggingAvailable: true,
  topBlockedDomains: [],
  topCosmeticSelectors: [],
};

function derivePopupViewModel(
  state: PopupState | null,
  hasError: boolean,
  isMutating: boolean,
  reloadNeeded: boolean,
) {
  const tab = state?.currentTab ?? EMPTY_TAB;
  const { statusLabel, statusTone, headerStateClass } = resolveHeaderState(state, hasError);
  const controlsDisabled = hasError || !state || isMutating;

  return {
    statusLabel,
    statusTone,
    headerStateClass,
    controlsDisabled,
    allowlistDisabled: controlsDisabled || !tab.supported || !tab.hostname,
    showReloadBanner: reloadNeeded && tab.supported && !hasError,
    siteHint: resolveSiteHint(tab.supported, tab.hostname, tab.allowlisted),
    previewEmptyMessage: resolvePreviewEmptyMessage(
      tab.supported,
      tab.networkBlocked,
      tab.detailedLoggingAvailable,
    ),
    enabled: state?.enabled ?? false,
    supported: tab.supported,
    hostname: tab.hostname,
    allowlisted: tab.allowlisted,
    networkBlocked: tab.networkBlocked,
    cosmeticHidden: tab.cosmeticHidden,
    pageTotal: tab.networkBlocked + tab.cosmeticHidden,
    totalBlockedCount: state?.totalBlockedCount ?? 0,
    topDomains: tab.topBlockedDomains,
    topSelectors: tab.topCosmeticSelectors,
    allowlist: state?.allowlist ?? [],
  };
}

export function usePopupState(search: string) {
  const requestedTabId = getRequestedTabId(search);
  const [state, setState] = useState<PopupState | null>(null);
  const [hasError, setHasError] = useState(false);
  const [isMutating, setIsMutating] = useState(false);
  const [reloadNeeded, setReloadNeeded] = useState(false);
  const pendingMutationsRef = useRef(0);
  const mutationQueueRef = useRef<Promise<void>>(Promise.resolve());
  const mutationEpochRef = useRef(0);
  const mountedRef = useRef(true);

  const enqueueMutation = useCallback(
    (message: PopupActionMessage, options?: { markReloadNeeded?: boolean }): Promise<void> => {
      mutationEpochRef.current += 1;
      pendingMutationsRef.current += 1;
      setIsMutating(true);

      const nextTask = mutationQueueRef.current.then(async () => {
        if (!mountedRef.current) {
          return;
        }
        try {
          const next = await sendUiMessage(message);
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
        const next = await sendUiMessage({ type: 'GET_POPUP_STATE', tabId: requestedTabId });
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

  const handleGlobalChange = useCallback(
    (checked: boolean) => {
      void enqueueMutation(
        { type: 'SET_GLOBAL_ENABLED', enabled: checked, tabId: requestedTabId },
        { markReloadNeeded: Boolean(state?.currentTab.supported) },
      );
    },
    [enqueueMutation, requestedTabId, state?.currentTab.supported],
  );

  const handleAllowlistChange = useCallback(
    (checked: boolean) => {
      const hostname = state?.currentTab.hostname;
      if (!hostname) {
        return;
      }
      void enqueueMutation(
        { type: 'TOGGLE_ALLOWLIST', domain: hostname, allowlisted: checked, tabId: requestedTabId },
        { markReloadNeeded: true },
      );
    },
    [enqueueMutation, requestedTabId, state?.currentTab.hostname],
  );

  const handleRemoveAllowlistDomain = useCallback(
    (domain: string) => {
      const markReloadNeeded = isHostAllowlisted(state?.currentTab.hostname, [domain]);
      void enqueueMutation(
        { type: 'REMOVE_ALLOWLIST_DOMAIN', domain, tabId: requestedTabId },
        { markReloadNeeded },
      );
    },
    [enqueueMutation, requestedTabId, state?.currentTab.hostname],
  );

  const handleReload = useCallback(() => {
    const tabId = state?.currentTab.tabId;
    if (typeof tabId !== 'number') {
      return;
    }
    setReloadNeeded(false);
    void chrome.tabs.reload(tabId).then(closeWindowIfPossible);
  }, [state?.currentTab.tabId]);

  const handleResetTotal = useCallback(() => {
    void enqueueMutation({ type: 'RESET_TOTAL_COUNT', tabId: requestedTabId });
  }, [enqueueMutation, requestedTabId]);

  const handleOpenLogs = useCallback(() => {
    const baseUrl = chrome.runtime.getURL('logs/index.html');
    const tabId = state?.currentTab.tabId;
    const url = typeof tabId === 'number' ? `${baseUrl}?tabId=${tabId}` : baseUrl;
    void chrome.tabs.create({ url }).then(closeWindowIfPossible);
  }, [state?.currentTab.tabId]);

  return {
    state,
    ...derivePopupViewModel(state, hasError, isMutating, reloadNeeded),
    handleGlobalChange,
    handleAllowlistChange,
    handleRemoveAllowlistDomain,
    handleReload,
    handleResetTotal,
    handleOpenLogs,
  };
}
