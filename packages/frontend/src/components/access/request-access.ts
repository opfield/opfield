import { type AccessContext, principalHolds, tokenStoredScopes } from "./access-model";

/**
 * What an OAuth consent may approve: the requested scopes the account holds (`grantable`), less
 * the high-risk ones not yet approved one by one under Review scopes (`bound`).
 */
export interface RequestBound {
  /** The OAuth client asking ("Claude Code"). */
  client: string;
  /** What a line can save as now. */
  bound: readonly string[];
  /** Everything the request may grant, high-risk scopes included. */
  grantable: readonly string[];
}

/**
 * For access wider than the request, what the client really gets: the part of it within the
 * request and the account's access. Null when it gets all of it.
 */
export function requestBoundNote(
  scopes: readonly string[],
  request: RequestBound,
  ctx: AccessContext
): string | null {
  if (scopes.every((scope) => principalHolds(request.bound, scope, ctx))) return null;
  const kept = tokenStoredScopes(scopes, request.bound, ctx);
  // Part of what the request may grant stays out: its high-risk scopes not approved yet.
  const needsApproval = tokenStoredScopes(scopes, request.grantable, ctx).some(
    (scope) => !principalHolds(request.bound, scope, ctx)
  );
  if (kept.length === 0) {
    return needsApproval
      ? "High-risk: approve its scopes one by one under Review scopes"
      : `Adds nothing: ${request.client} did not ask for this access, or you lack it`;
  }
  return needsApproval
    ? `${request.client} gets part of it: approve the high-risk scopes under Review scopes`
    : `${request.client} gets only the part it asked for and you hold`;
}
