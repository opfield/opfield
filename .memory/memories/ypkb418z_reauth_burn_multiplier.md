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
  "source": "model_inferred",
  "confidence": 0.99,
  "importance": 0.9,
  "created_at": 1796750549977,
  "updated_at": 1796751854863
}
---
Opfield prices subscription requests with a pool burn multiplier (accounting/inference-pool-budget.ts modelPoolBurnMultiplier -> poolBurnMultiplier -> dynamicBurnMultiplier, cap 8x). Connections with status disabled, reauth_required or pending are excluded from the pool and from routing (inference-routing.service.ts isUsable); every other status, including stale, stays in.

Two rules keep one dead account from raising the price of the healthy ones:
1. Core sync must turn the core's sign-in verdict into status reauth_required. InferenceProviderService.coreAccountSignIn reads it before model discovery (discovery itself fails when every account of a provider is parked): /api/oauth/accounts needsReauth/health for core-oauth providers (anthropic, kimi, xai), /api/codex-auth/accounts needsReauth/health for the ChatGPT codex pool (openai). It throws InferenceCoreAccountReauthError, which syncFailureStatus maps to reauth_required. When the core later lists the account as usable (for example a sign-in made in the core itself), syncSuccessStatus lifts reauth_required; an Opfield reconnect resets the status to pending.
2. In poolBurnMultiplier, a reading past validUntil (LAST_GOOD_MS, 30 min) or past resetAt is unknown, not empty: members with a current reading price the window, and the old count-as-zero behavior (8x) applies only when no member has a current reading. A current reading of an exhausted account still counts as lost capacity.

A ChatGPT account the core reports no per-account quota for gets no quota windows; the provider-wide report describes only the core's active account.
