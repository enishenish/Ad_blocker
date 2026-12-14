export const STATIC_RULESET_ID = 'ad_rules';
export const ALLOWLIST_RULE_ID_BASE = 100000;

export interface BlockerSettings {
  enabled: boolean;
  allowlist: string[];
}

export const DEFAULT_SETTINGS: BlockerSettings = {
  enabled: true,
  allowlist: [],
};

export interface TabStats {
  tabId: number;
  url: string;
  hostname: string | null;
  networkBlocked: number;
  cosmeticHidden: number;
  navigationTime: number;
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
  };
}

export type PopupToBackgroundMessage =
  | { type: 'GET_POPUP_STATE'; tabId?: number }
  | { type: 'SET_GLOBAL_ENABLED'; enabled: boolean; tabId?: number }
  | { type: 'TOGGLE_ALLOWLIST'; domain: string; allowlisted: boolean; tabId?: number }
  | { type: 'REMOVE_ALLOWLIST_DOMAIN'; domain: string; tabId?: number }
  | { type: 'RESET_TOTAL_COUNT'; tabId?: number };

export type ContentToBackgroundMessage = {
  type: 'REPORT_COSMETIC_COUNT';
  count: number;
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
