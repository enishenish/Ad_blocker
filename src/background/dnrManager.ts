import { normalizeAllowlist } from '../shared/domain.js';
import {
  ALLOWLIST_RULE_ID_BASE,
  BlockerSettings,
  STATIC_RULESET_ID,
} from '../shared/types.js';

export type DnrSyncApi = Pick<
  typeof chrome.declarativeNetRequest,
  'updateEnabledRulesets' | 'getDynamicRules' | 'updateDynamicRules'
>;

export type DnrVerifyApi = Pick<
  typeof chrome.declarativeNetRequest,
  'getEnabledRulesets' | 'getDynamicRules'
>;

function sortedCopy(values: readonly string[] | undefined): string[] {
  return values ? [...values].sort() : [];
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((val, idx) => val === b[idx]);
}

function areDynamicRulesMatching(
  actual: readonly chrome.declarativeNetRequest.Rule[],
  expected: readonly chrome.declarativeNetRequest.Rule[],
): boolean {
  if (actual.length !== expected.length) {
    return false;
  }
  const actualById = new Map(actual.map((rule) => [rule.id, rule]));
  for (const exp of expected) {
    const act = actualById.get(exp.id);
    if (!act) {
      return false;
    }
    if (act.priority !== exp.priority || act.action.type !== exp.action.type) {
      return false;
    }
    if (
      !sameStringArray(
        sortedCopy(act.condition.requestDomains),
        sortedCopy(exp.condition.requestDomains),
      )
    ) {
      return false;
    }
    if (
      !sameStringArray(
        sortedCopy(act.condition.resourceTypes),
        sortedCopy(exp.condition.resourceTypes),
      )
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Checks whether live Chrome DNR static ruleset and dynamic allowlist rules match saved settings.
 */
export async function isDnrStateSynced(
  settings: BlockerSettings,
  dnrApi: DnrVerifyApi = chrome.declarativeNetRequest,
): Promise<boolean> {
  try {
    const [enabledRulesets, actualDynamicRules] = await Promise.all([
      dnrApi.getEnabledRulesets(),
      dnrApi.getDynamicRules(),
    ]);
    const isStaticEnabled = enabledRulesets.includes(STATIC_RULESET_ID);
    if (isStaticEnabled !== settings.enabled) {
      return false;
    }
    const expectedDynamicRules = buildAllowlistDynamicRules(settings.allowlist);
    return areDynamicRulesMatching(actualDynamicRules, expectedDynamicRules);
  } catch {
    return false;
  }
}

let syncQueue: Promise<void> = Promise.resolve();

/**
 * Builds Chrome MV3 dynamic allowlist rules.
 * Note: Chrome MV3 allows only ["main_frame", "sub_frame"] for allowAllRequests.
 */
export function buildAllowlistDynamicRules(
  allowlist: readonly string[],
): chrome.declarativeNetRequest.Rule[] {
  const normalized = normalizeAllowlist(allowlist);
  return normalized.map((domain, index) => ({
    id: ALLOWLIST_RULE_ID_BASE + index,
    priority: 1000,
    action: {
      type: 'allowAllRequests' as chrome.declarativeNetRequest.RuleActionType,
    },
    condition: {
      requestDomains: [domain],
      resourceTypes: ['main_frame', 'sub_frame'] as chrome.declarativeNetRequest.ResourceType[],
    },
  }));
}

async function applyDnrSync(settings: BlockerSettings, dnrApi: DnrSyncApi): Promise<void> {
  await dnrApi.updateEnabledRulesets(
    settings.enabled
      ? { enableRulesetIds: [STATIC_RULESET_ID] }
      : { disableRulesetIds: [STATIC_RULESET_ID] },
  );

  const existingDynamicRules = await dnrApi.getDynamicRules();
  const removeRuleIds = existingDynamicRules.map((rule) => rule.id);
  const addRules = buildAllowlistDynamicRules(settings.allowlist);

  if (removeRuleIds.length > 0 || addRules.length > 0) {
    await dnrApi.updateDynamicRules({
      removeRuleIds,
      addRules,
    });
  }
}

/**
 * Synchronizes static ruleset enabled state and dynamic allowlist rules with Chrome DNR.
 */
export function syncDnrRules(
  settings: BlockerSettings,
  dnrApi?: DnrSyncApi,
): Promise<void> {
  if (dnrApi) {
    return applyDnrSync(settings, dnrApi);
  }

  const next = syncQueue.then(() => applyDnrSync(settings, chrome.declarativeNetRequest));
  syncQueue = next.catch(() => undefined);
  return next;
}
