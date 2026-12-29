import type { StatusTone } from 'design-kit';
import type { DnrRuleCategory } from '../rules/networkDomains.js';
import type { MessageErrorResponse } from './types.js';

export const CATEGORY_LABELS: Readonly<Record<DnrRuleCategory, string>> = {
  global_ad: '海外広告',
  japan_ad: '日本広告',
  tracker: 'トラッカー',
  url_filter: 'URLフィルタ',
};

export const CATEGORY_STATUS_TONE: Readonly<Record<DnrRuleCategory, StatusTone>> = {
  global_ad: 'success',
  japan_ad: 'warning',
  tracker: 'info',
  url_filter: 'neutral',
};

export function getRequestedTabId(search: string): number | undefined {
  const raw = new URLSearchParams(search).get('tabId');
  if (!raw) {
    return undefined;
  }
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

export function isErrorResponse(value: unknown): value is MessageErrorResponse {
  return (
    typeof value === 'object' &&
    value !== null &&
    'error' in value &&
    typeof (value as MessageErrorResponse).error === 'string'
  );
}

export function getProtectionStatusLabel(
  enabled: boolean,
  allowlisted: boolean,
  dnrSyncFailed = false,
): string {
  if (dnrSyncFailed) {
    return 'ルール未適用';
  }
  if (!enabled) {
    return '停止中';
  }
  if (allowlisted) {
    return 'このサイトを許可中';
  }
  return '保護中';
}

export function getProtectionStatusTone(
  enabled: boolean,
  allowlisted: boolean,
  dnrSyncFailed = false,
): StatusTone {
  if (dnrSyncFailed) {
    return 'danger';
  }
  if (!enabled) {
    return 'neutral';
  }
  if (allowlisted) {
    return 'warning';
  }
  return 'success';
}
