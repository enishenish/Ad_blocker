import type { StatusTone } from 'design-kit';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  CosmeticBlockDetail,
  NetworkBlockLogEntry,
  OpenTabOption,
  TabBlockLogsState,
} from '../shared/types.js';
import {
  getProtectionStatusLabel,
  getProtectionStatusTone,
  getRequestedTabId,
} from '../shared/ui.js';
import { sendUiMessage } from '../ui/messages.js';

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

function syncUrlTabId(tabId: number | null): void {
  if (typeof window === 'undefined' || typeof window.history?.replaceState !== 'function') {
    return;
  }
  const urlTabId = getRequestedTabId(window.location.search);
  if (tabId === null && urlTabId !== undefined) {
    window.history.replaceState(null, '', window.location.pathname);
  } else if (tabId !== null && urlTabId !== tabId) {
    window.history.replaceState(null, '', `${window.location.pathname}?tabId=${tabId}`);
  }
}

function resolveLogsStatus(
  state: TabBlockLogsState | null,
  isLoading: boolean,
  hasError: boolean,
): { statusLabel: string; statusTone: StatusTone } {
  if (hasError) {
    return { statusLabel: '通信エラー', statusTone: 'danger' };
  }
  if (state && !isLoading) {
    return {
      statusLabel: getProtectionStatusLabel(state.enabled, state.allowlisted, state.dnrSyncFailed),
      statusTone: getProtectionStatusTone(state.enabled, state.allowlisted, state.dnrSyncFailed),
    };
  }
  return { statusLabel: '読み込み中...', statusTone: 'neutral' };
}

export function useTabLogs(search: string) {
  const initialTabId = getRequestedTabId(search);
  const [selectedTabId, setSelectedTabId] = useState<number | undefined>(initialTabId);
  const [openTabs, setOpenTabs] = useState<readonly OpenTabOption[]>([]);
  const [state, setState] = useState<TabBlockLogsState | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [hasError, setHasError] = useState(false);
  const [categoryFilter, setCategoryFilter] = useState('all');
  const [searchQuery, setSearchQuery] = useState('');
  const loadSeqRef = useRef(0);

  const load = useCallback(async (tabId: number | undefined): Promise<void> => {
    const seq = ++loadSeqRef.current;
    try {
      const message =
        tabId !== undefined ? { type: 'GET_TAB_BLOCK_LOGS' as const, tabId } : { type: 'GET_TAB_BLOCK_LOGS' as const };
      const next = await sendUiMessage(message);
      if (seq !== loadSeqRef.current) {
        return;
      }
      setState(next);
      setOpenTabs(next.openTabs);
      setSelectedTabId(next.tabId ?? undefined);
      setHasError(false);
      setIsLoading(false);
      syncUrlTabId(next.tabId);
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

  const handleTabChange = useCallback(
    (rawValue: string) => {
      const parsed = Number(rawValue);
      if (!Number.isInteger(parsed) || parsed < 0) {
        return;
      }
      setSelectedTabId(parsed);
      setState(null);
      setHasError(false);
      setIsLoading(true);
      syncUrlTabId(parsed);
      void load(parsed);
    },
    [load],
  );

  const handleRefresh = useCallback(() => {
    void load(selectedTabId);
  }, [load, selectedTabId]);

  const normalizedQuery = searchQuery.trim().toLowerCase();
  const filteredNetwork = useMemo(
    () => (state ? filterNetworkLogs(state.networkLogs, categoryFilter, normalizedQuery) : []),
    [state, categoryFilter, normalizedQuery],
  );
  const filteredCosmetic = useMemo(
    () => (state ? filterCosmeticDetails(state.cosmeticDetails, categoryFilter, normalizedQuery) : []),
    [state, categoryFilter, normalizedQuery],
  );

  const { statusLabel, statusTone } = resolveLogsStatus(state, isLoading, hasError);
  const networkCount = state?.networkBlocked ?? 0;
  const cosmeticCount = state?.cosmeticHidden ?? 0;
  const hasSelectedTabOption =
    selectedTabId !== undefined && openTabs.some((tab) => tab.tabId === selectedTabId);
  const domainText = state
    ? state.supported && state.hostname
      ? state.hostname
      : '対象外のページ'
    : '-';

  return {
    openTabs,
    hasSelectedTabOption,
    activeSelectValue: hasSelectedTabOption ? String(selectedTabId) : '',
    categoryFilter,
    setCategoryFilter,
    searchQuery,
    setSearchQuery,
    statusLabel,
    statusTone,
    domainText,
    networkCount,
    cosmeticCount,
    totalCount: networkCount + cosmeticCount,
    showFallbackNotice: Boolean(state && !state.detailedLoggingAvailable),
    hideNetworkSection: categoryFilter === 'cosmetic',
    hideCosmeticSection: categoryFilter !== 'all' && categoryFilter !== 'cosmetic',
    filteredNetwork,
    filteredCosmetic,
    showNetworkEmpty: !isLoading && filteredNetwork.length === 0,
    showCosmeticEmpty: !isLoading && filteredCosmetic.length === 0,
    handleTabChange,
    handleRefresh,
  };
}
