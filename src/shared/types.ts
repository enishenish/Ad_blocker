import type { DnrRuleCategory } from '../rules/networkDomains.js';

export const STATIC_RULESET_ID = 'ad_rules';
export const ALLOWLIST_RULE_ID_BASE = 100000;
export const MAX_NETWORK_LOGS_PER_TAB = 100;
export const MAX_COSMETIC_DETAILS_PER_TAB = 50;

export interface BlockerSettings {
  enabled: boolean;
  allowlist: string[];
}

export const DEFAULT_SETTINGS: BlockerSettings = {
  enabled: true,
  allowlist: [],
};

export interface NetworkBlockLogEntry {
  id: string;
  timestamp: number;
  ruleId: number;
  category: DnrRuleCategory;
  ruleLabel: string;
  host: string;
  displayUrl: string;
  resourceType: string;
  source: 'debug' | 'matched_rules';
}

export interface CosmeticBlockDetail {
  selector: string;
  count: number;
}

export interface BlockedDomainSummary {
  label: string;
  category: DnrRuleCategory;
  count: number;
}

export interface OpenTabOption {
  tabId: number;
  title: string;
  hostname: string | null;
  blockedTotal: number;
}

export interface TabStats {
  tabId: number;
  url: string;
  hostname: string | null;
  networkBlocked: number;
  cosmeticHidden: number;
  navigationTime: number;
  networkLogs: NetworkBlockLogEntry[];
  cosmeticDetails: CosmeticBlockDetail[];
}

export interface PopupState {
  enabled: boolean;
  allowlist: string[];
  totalBlockedCount: number;
  currentTab: {
    tabId: number | null;
    url: string;
    hostname: string | null;
    supported: boolean;
    allowlisted: boolean;
    networkBlocked: number;
    cosmeticHidden: number;
    detailedLoggingAvailable: boolean;
    topBlockedDomains: BlockedDomainSummary[];
    topCosmeticSelectors: CosmeticBlockDetail[];
  };
}

export interface TabBlockLogsState {
  enabled: boolean;
  detailedLoggingAvailable: boolean;
  tabId: number | null;
  url: string;
  hostname: string | null;
  supported: boolean;
  allowlisted: boolean;
  networkBlocked: number;
  cosmeticHidden: number;
  networkLogs: NetworkBlockLogEntry[];
  cosmeticDetails: CosmeticBlockDetail[];
  openTabs: OpenTabOption[];
}

export type PopupToBackgroundMessage =
  | { type: 'GET_POPUP_STATE'; tabId?: number }
  | { type: 'GET_TAB_BLOCK_LOGS'; tabId?: number }
  | { type: 'SET_GLOBAL_ENABLED'; enabled: boolean; tabId?: number }
  | { type: 'TOGGLE_ALLOWLIST'; domain: string; allowlisted: boolean; tabId?: number }
  | { type: 'REMOVE_ALLOWLIST_DOMAIN'; domain: string; tabId?: number }
  | { type: 'RESET_TOTAL_COUNT'; tabId?: number };

export type ContentToBackgroundMessage = {
  type: 'REPORT_COSMETIC_COUNT';
  count: number;
  details?: CosmeticBlockDetail[];
};

export type BackgroundToContentMessage = {
  type: 'APPLY_CONTENT_STATE';
  enabled: boolean;
  allowlist: string[];
};

export type RuntimeMessage =
  | PopupToBackgroundMessage
  | ContentToBackgroundMessage
  | BackgroundToContentMessage;

export interface MessageErrorResponse {
  error: string;
}
