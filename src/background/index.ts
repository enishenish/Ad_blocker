import {
  configureTrustedStorageAccess,
  deleteTabStats,
  getDnrSyncFailed,
  getSettings,
  getTabStats,
  getTotalBlockedCount,
  resetTotalBlockedCount,
  saveSettings,
  setDnrSyncFailed,
  setTabStats,
  setTotalBlockedCount,
} from '../shared/storage.js';
import { RuntimeMessage, STATIC_RULESET_ID } from '../shared/types.js';
import { createBackgroundController } from './controller.js';
import { isDnrStateSynced, syncDnrRules } from './dnrManager.js';

const controller = createBackgroundController({
  runtimeId: chrome.runtime.id,
  getSettings,
  saveSettings,
  getTotalBlockedCount,
  setTotalBlockedCount,
  resetTotalBlockedCount,
  getTabStats,
  setTabStats,
  deleteTabStats,
  getDnrSyncFailed,
  setDnrSyncFailed,
  verifyDnrSynced: isDnrStateSynced,
  syncDnrRules,
  hasFeedbackListener: () => Boolean(chrome.declarativeNetRequest.onRuleMatchedDebug),
  setExtensionActionOptions: (options) =>
    chrome.declarativeNetRequest.setExtensionActionOptions(options),
  getMatchedRules:
    typeof chrome.declarativeNetRequest.getMatchedRules === 'function'
      ? (details) => chrome.declarativeNetRequest.getMatchedRules(details)
      : undefined,
  getTab: (tabId) => chrome.tabs.get(tabId).catch(() => null),
  queryTabs: (queryInfo) => chrome.tabs.query(queryInfo),
  sendTabMessage: (tabId, message) => chrome.tabs.sendMessage(tabId, message),
  setBadgeText: (details) =>
    chrome.action.setBadgeText(details as chrome.action.BadgeTextDetails),
  setBadgeBackgroundColor: (details) => chrome.action.setBadgeBackgroundColor(details),
});

void configureTrustedStorageAccess();

chrome.runtime.onInstalled.addListener(() => {
  void configureTrustedStorageAccess().then(() => controller.initialize());
});

chrome.runtime.onStartup.addListener(() => {
  void configureTrustedStorageAccess().then(() => controller.initialize());
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  void controller.handleStorageChanged(changes, areaName);
});

if (chrome.declarativeNetRequest.onRuleMatchedDebug) {
  chrome.declarativeNetRequest.onRuleMatchedDebug.addListener((info) => {
    if (info.rule.rulesetId !== STATIC_RULESET_ID || info.request.tabId < 0) {
      return;
    }
    void controller.handleRuleMatched({
      tabId: info.request.tabId,
      ruleId: info.rule.ruleId,
      url: info.request.url,
      resourceType: info.request.type,
      timeStamp: Date.now(),
      documentId: (info.request as { documentId?: string }).documentId,
      frameId: info.request.frameId,
    });
  });
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status !== 'loading' && !changeInfo.url) {
    return;
  }
  const url = changeInfo.url ?? tab.url ?? '';
  void controller.handleTabUpdated(
    tabId,
    url,
    Boolean(tab.incognito),
    changeInfo.status === 'loading',
  );
});

chrome.tabs.onActivated.addListener(({ tabId }) => {
  void controller.handleTabActivated(tabId);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  void controller.handleTabRemoved(tabId);
});

chrome.runtime.onMessage.addListener(
  (message: RuntimeMessage, sender, sendResponse): boolean => {
    void controller.handleRuntimeMessage(message, sender).then(sendResponse);
    return true;
  },
);
