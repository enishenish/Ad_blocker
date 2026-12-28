import { describe, expect, it, vi } from 'vitest';
import {
  buildAllowlistDynamicRules,
  DnrSyncApi,
  DnrVerifyApi,
  isDnrStateSynced,
  syncDnrRules,
} from '../src/background/dnrManager.js';
import { ALLOWLIST_RULE_ID_BASE, STATIC_RULESET_ID } from '../src/shared/types.js';

describe('dnrManager', () => {
  it('builds MV3-compliant allowAllRequests dynamic rules', () => {
    const rules = buildAllowlistDynamicRules(['WWW.Example.com', 'news.site.jp', 'example.com']);

    expect(rules).toHaveLength(3);
    expect(rules[0]).toEqual({
      id: ALLOWLIST_RULE_ID_BASE,
      priority: 1000,
      action: { type: 'allowAllRequests' },
      condition: {
        requestDomains: ['example.com'],
        resourceTypes: ['main_frame', 'sub_frame'],
      },
    });
    expect(rules[1]?.id).toBe(ALLOWLIST_RULE_ID_BASE + 1);
    expect(rules[1]?.condition.requestDomains).toEqual(['news.site.jp']);
    expect(rules[2]?.id).toBe(ALLOWLIST_RULE_ID_BASE + 2);
    expect(rules[2]?.condition.requestDomains).toEqual(['www.example.com']);
  });

  it('syncs static ruleset state and replaces dynamic rules', async () => {
    const dnrApi: DnrSyncApi = {
      updateEnabledRulesets: vi.fn().mockResolvedValue(undefined),
      getDynamicRules: vi.fn().mockResolvedValue([{ id: 999999 } as chrome.declarativeNetRequest.Rule]),
      updateDynamicRules: vi.fn().mockResolvedValue(undefined),
    };

    await syncDnrRules({ enabled: true, allowlist: ['example.com'] }, dnrApi);

    expect(dnrApi.updateEnabledRulesets).toHaveBeenCalledWith({
      enableRulesetIds: [STATIC_RULESET_ID],
    });
    expect(dnrApi.updateDynamicRules).toHaveBeenCalledWith({
      removeRuleIds: [999999],
      addRules: buildAllowlistDynamicRules(['example.com']),
    });

    await syncDnrRules({ enabled: false, allowlist: [] }, dnrApi);
    expect(dnrApi.updateEnabledRulesets).toHaveBeenLastCalledWith({
      disableRulesetIds: [STATIC_RULESET_ID],
    });
  });

  it('verifies live DNR static ruleset and dynamic allowlist rules against settings', async () => {
    const settings = { enabled: true, allowlist: ['example.com'] };
    const matchingApi: DnrVerifyApi = {
      getEnabledRulesets: vi.fn().mockResolvedValue([STATIC_RULESET_ID]),
      getDynamicRules: vi.fn().mockResolvedValue(buildAllowlistDynamicRules(['example.com'])),
    };
    expect(await isDnrStateSynced(settings, matchingApi)).toBe(true);

    const staticDisabledApi: DnrVerifyApi = {
      getEnabledRulesets: vi.fn().mockResolvedValue([]),
      getDynamicRules: vi.fn().mockResolvedValue(buildAllowlistDynamicRules(['example.com'])),
    };
    expect(await isDnrStateSynced(settings, staticDisabledApi)).toBe(false);

    const dynamicMismatchApi: DnrVerifyApi = {
      getEnabledRulesets: vi.fn().mockResolvedValue([STATIC_RULESET_ID]),
      getDynamicRules: vi.fn().mockResolvedValue([]),
    };
    expect(await isDnrStateSynced(settings, dynamicMismatchApi)).toBe(false);

    const throwingApi: DnrVerifyApi = {
      getEnabledRulesets: vi.fn().mockRejectedValue(new Error('DNR_READ_FAIL')),
      getDynamicRules: vi.fn().mockResolvedValue([]),
    };
    expect(await isDnrStateSynced(settings, throwingApi)).toBe(false);
  });
});
