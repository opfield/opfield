import { describe, expect, it } from 'vitest';
import { LEGACY_INFERENCE_FEATURE } from '@/lib/legacy-compat.js';
import legacyFixture from './fixtures/entitlements-legacy.json';
import {
  COMMUNITY_ENTITLEMENTS,
  canonicalLicenseFeature,
  isCanonicalEntitlements,
  LICENSE_ENTITLEMENTS_VERSION,
  LICENSE_PLAN_ENTITLEMENTS,
  LICENSE_PLAN_ENTITLEMENTS_V5,
  type LicensePlan,
  licensePlanEntitlementsForVersion,
} from './license.types.js';

// The fixture names the feature key the license server signs (LEGACY_INFERENCE_FEATURE) by a placeholder.
const legacy = JSON.parse(
  JSON.stringify(legacyFixture).replaceAll('<legacy-inference-feature>', LEGACY_INFERENCE_FEATURE)
) as typeof legacyFixture;

const plans = ['community', 'personal', 'business', 'enterprise'] as const;
const currentPlans: LicensePlan[] = ['community', 'starter', 'personal', 'team', 'business', 'enterprise'];

describe('versioned entitlement contracts', () => {
  it.each([3, 4] as const)('preserves every published v%s grant', (version) => {
    // The license server signs `LEGACY_INFERENCE_FEATURE`; Opfield names the same feature `inference`.
    const published = Object.fromEntries(
      plans.map((plan) => [
        plan,
        { ...legacy[version][plan], features: legacy[version][plan].features.map(canonicalLicenseFeature) },
      ])
    );
    expect(licensePlanEntitlementsForVersion(version)).toEqual(published);
    for (const plan of plans) {
      expect(isCanonicalEntitlements(plan, legacy[version][plan], version)).toBe(true);
      expect(isCanonicalEntitlements(plan, legacy[version][plan], 5)).toBe(false);
    }
  });

  it('introduces v5 Community quotas without changing legacy limits', () => {
    expect(LICENSE_ENTITLEMENTS_VERSION).toBe(6);
    expect(COMMUNITY_ENTITLEMENTS).toMatchObject({ managedNodes: 25, users: 3, customPermissionGroups: 1 });
    for (const version of [3, 4]) {
      expect(licensePlanEntitlementsForVersion(version)?.community).toMatchObject({
        managedNodes: 100,
        users: 10,
        customPermissionGroups: 5,
      });
    }
  });

  it.each([
    'gitlab',
    'storage-connections',
    'external-database-connections',
    'managed-storage',
    'ai-plan-mode',
    'ai-scenarios',
    'ai-sandboxes',
  ])('starts %s at the first paid plan', (feature) => {
    expect(COMMUNITY_ENTITLEMENTS.features).not.toContain(feature);
    for (const plan of ['starter', 'personal', 'team', 'business', 'enterprise'] as const) {
      expect(LICENSE_PLAN_ENTITLEMENTS[plan].features).toContain(feature);
      expect(isCanonicalEntitlements(plan, LICENSE_PLAN_ENTITLEMENTS[plan])).toBe(true);
    }
  });

  it('adds Starter and Team in v6 and keeps Personal for the keys sold before', () => {
    const { starter, personal, team, business } = LICENSE_PLAN_ENTITLEMENTS;
    expect(starter.users).toBe(5);
    expect(team.users).toBe(20);
    expect(personal.users).toBeNull();
    expect(personal.features).toEqual(starter.features);
    expect(starter.features).toContain('git-push-to-deploy');
    expect(starter.features).not.toContain('multi-node-availability');
    expect(team.features).toEqual(expect.arrayContaining(['multi-node-availability', 'structured-logging']));
    for (const feature of ['secure-runtime', 'audit-export', 'security-scanning']) {
      expect(team.features).not.toContain(feature);
      expect(business.features).toContain(feature);
    }
    // Business and Enterprise did not change; a plan the older tables do not know is never canonical there.
    expect(LICENSE_PLAN_ENTITLEMENTS.business).toEqual(LICENSE_PLAN_ENTITLEMENTS_V5.business);
    expect(LICENSE_PLAN_ENTITLEMENTS.enterprise).toEqual(LICENSE_PLAN_ENTITLEMENTS_V5.enterprise);
    expect(isCanonicalEntitlements('starter', starter, 5)).toBe(false);
    expect(isCanonicalEntitlements('personal', personal, 5)).toBe(false);
    expect(isCanonicalEntitlements('personal', LICENSE_PLAN_ENTITLEMENTS_V5.personal, 5)).toBe(true);
    for (const plan of currentPlans) {
      expect(new Set(LICENSE_PLAN_ENTITLEMENTS[plan].features).size).toBe(
        LICENSE_PLAN_ENTITLEMENTS[plan].features.length
      );
    }
  });

  it('retains the free infrastructure, security and AI entry points', () => {
    expect(COMMUNITY_ENTITLEMENTS.features).toEqual(
      expect.arrayContaining([
        'docker',
        'nginx',
        'tls',
        'auth',
        'rbac',
        'audit',
        'api',
        'mcp',
        'ai-workspace',
        'inference',
      ])
    );
  });

  it('accepts both the current and the pre-2.12.1 inference feature key', () => {
    for (const plan of currentPlans) {
      const signed = {
        ...LICENSE_PLAN_ENTITLEMENTS[plan],
        features: LICENSE_PLAN_ENTITLEMENTS[plan].features.map((feature) =>
          feature === 'inference' ? LEGACY_INFERENCE_FEATURE : feature
        ),
      };
      expect(signed.features).toContain(LEGACY_INFERENCE_FEATURE);
      expect(isCanonicalEntitlements(plan, signed)).toBe(true);
      expect(isCanonicalEntitlements(plan, LICENSE_PLAN_ENTITLEMENTS[plan])).toBe(true);
      expect(isCanonicalEntitlements(plan, { ...signed, features: [...signed.features, 'inference'] })).toBe(false);
    }
  });

  it('rejects unknown versions and edited canonical grants', () => {
    expect(licensePlanEntitlementsForVersion(7)).toBeUndefined();
    expect(isCanonicalEntitlements('community', COMMUNITY_ENTITLEMENTS, 7)).toBe(false);
    expect(isCanonicalEntitlements('community', { ...COMMUNITY_ENTITLEMENTS, users: 100 })).toBe(false);
    expect(
      isCanonicalEntitlements('personal', {
        ...LICENSE_PLAN_ENTITLEMENTS.personal,
        features: [...LICENSE_PLAN_ENTITLEMENTS.personal.features, 'internal-pki'],
      })
    ).toBe(false);
  });
});
