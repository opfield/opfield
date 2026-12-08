---
{
  "id": "ypkb418z",
  "file_name": "ypkb418z_reauth_burn_multiplier",
  "tags": [
    "accounting",
    "burn-multiplier",
    "inference",
    "inference-core",
    "reauth"
  ],
  "layer": "deep",
  "ref": null,
  "created_at": 1796750549977,
  "updated_at": 1796750549977
}
---
In Opfield inference, the subscription pool burn multiplier (accounting/inference-pool-budget.ts modelPoolBurnMultiplier) excludes only connections with status disabled, reauth_required or pending. A connection in any other status (for example stale) stays a pool member; once its last quota snapshot passes validUntil (LAST_GOOD_MS, 30 min) it counts as remaining 0 with full weight, which roughly doubles the multiplier for a two-account pool (cap 8x) and keeps the dead account in routing (inference-routing.service.ts isUsable treats stale as usable).

Rule: whenever the core reports an account as needing a new sign-in (needsReauth or health reauth_required via coreOauthAccountQuotas), the sync must store status reauth_required (InferenceCoreAccountReauthError -> syncFailureStatus accountReauth), not stale. Reconnect resets status to pending (inference-oauth.service.ts). Fixed on branch fix/inference-core-reauth-status (commit d80194639, not yet merged as of 2026-12-08).
