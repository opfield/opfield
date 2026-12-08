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
  "updated_at": 1796753102149
}
---
Opfield prices subscription requests with a pool burn multiplier (accounting/inference-pool-budget.ts modelPoolBurnMultiplier -> poolBurnMultiplier -> dynamicBurnMultiplier, cap 8x). The pool excludes connections with status disabled, reauth_required or pending. Routing (inference-routing.service.ts isUsable) excludes disabled, unavailable, reauth_required and cooldown. A stale connection stays in both.

Rules that keep one dead account from raising the price of the healthy ones:
1. Core sync turns the core's sign-in verdict into status reauth_required. InferenceProviderService.coreAccountSignIn reads it before model discovery (discovery itself fails when every account of a provider is parked): /api/oauth/accounts needsReauth/health for core-oauth providers (anthropic, kimi, xai), /api/codex-auth/accounts needsReauth/health for the ChatGPT codex pool (openai). Both listings probe pool quotas on a cold cache, so the client gives them a 30 s timeout. The thrown InferenceCoreAccountReauthError maps to reauth_required in syncFailureStatus, except while the connection is pending (a reconnect finished during the sync). When the core later lists the account as usable, syncSuccessStatus lifts reauth_required; an Opfield reconnect resets the status to pending.
2. In poolBurnMultiplier, a reading past validUntil (LAST_GOOD_MS, 30 min) or past resetAt is unknown, not empty: members with a current reading price the window. An expired reading that shows the window exhausted with a reset still ahead keeps counting as lost capacity. The old count-as-zero behavior (8x) applies only when no member has a current reading.
3. The core's provider-wide quota report describes only its active account. A connection bound to a core account reads its own per-account row; when the core does not list the account (or the per-account endpoint fails) it gets no quota windows, and the provider-wide report is used only when the core names that account active or it is the only listed account.
