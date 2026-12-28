import type { DnrRuleCategory } from '../rules/networkDomains.js';
import type { MessageErrorResponse } from './types.js';

export const CATEGORY_LABELS: Readonly<Record<DnrRuleCategory, string>> = {
  global_ad: '海外広告',
  japan_ad: '日本広告',
  tracker: 'トラッカー',
  url_filter: 'URLフィルタ',
};

export const CATEGORY_CLASS: Readonly<Record<DnrRuleCategory, string>> = {
  global_ad: '',
  japan_ad: 'is-japan',
  tracker: 'is-tracker',
  url_filter: 'is-url',
};

export function getRequiredElement<T extends HTMLElement>(
  doc: Document,
  id: string,
  context: string,
): T {
  const el = doc.getElementById(id);
  if (!el) {
    throw new Error(`Missing ${context} element: #${id}`);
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
