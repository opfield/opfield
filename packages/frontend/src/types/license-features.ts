// Generated from packages/backend/src/modules/license/license-features.ts. Do not edit by hand.
// Regenerate: cd packages/backend && UPDATE_LICENSE_FEATURES=1 pnpm vitest run src/modules/license/license-features.test.ts

/** Paid features and the plan that first includes each. */
export const LICENSE_FEATURE_PLANS = {
  "storage-connections": "starter",
  "external-database-connections": "starter",
  gitlab: "starter",
  "ai-plan-mode": "starter",
  "ai-scenarios": "starter",
  "ai-sandboxes": "starter",
  "container-export": "starter",
  "blue-green": "starter",
  "cross-node-migration": "starter",
  "managed-databases": "starter",
  "managed-storage": "starter",
  "status-pages": "starter",
  "registry-discovery": "starter",
  pages: "starter",
  "secure-runtime": "business",
  "structured-logging": "team",
  "audit-export": "business",
  "git-push-to-deploy": "starter",
  "multi-node-availability": "team",
  "compose-applications": "starter",
  "container-links": "starter",
  "disk-image-volumes": "starter",
  "security-scanning": "business",
  "internal-pki": "enterprise",
  "siem-export": "enterprise",
  "oidc-group-mapping": "enterprise",
  scim: "enterprise",
} as const;

export type LicenseFeature = keyof typeof LICENSE_FEATURE_PLANS;

/** Features granted under another entitlement name. */
export const LICENSE_FEATURE_ENTITLEMENT_ALIASES: Partial<Record<LicenseFeature, string>> = {
  "managed-storage": "managed-databases",
};

/** Granted to every paid v3-v5 contract through managed-databases. */
export const LICENSE_PRE_V5_PERSONAL_CAPABILITIES: readonly LicenseFeature[] = [
  "storage-connections",
  "external-database-connections",
  "ai-plan-mode",
  "ai-scenarios",
  "ai-sandboxes",
  "container-links",
  "disk-image-volumes",
];

/** Whether an entitlement feature list grants a feature; the same rule as the backend policy. */
export function entitlementsIncludeFeature(
  features: readonly string[],
  feature: LicenseFeature
): boolean {
  if (features.includes(LICENSE_FEATURE_ENTITLEMENT_ALIASES[feature] ?? feature)) return true;
  return (
    LICENSE_PRE_V5_PERSONAL_CAPABILITIES.includes(feature) && features.includes("managed-databases")
  );
}
