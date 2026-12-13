import { AppError } from '@/middleware/error-handler.js';
import type { OidcSecondFactorPolicy } from './oidc-settings.service.js';

export const OIDC_SECOND_FACTOR_REQUIRED = 'OIDC_SECOND_FACTOR_REQUIRED';

/** What the browser is told after the refusal (the frontend's /callback page shows its own text for this code). */
export const OIDC_SECOND_FACTOR_REQUIRED_CALLBACK_ERROR = 'second_factor_required';

/**
 * Whether the verified ID token proves a second factor under the provider's rule: its `acr` is one of the accepted
 * values, or its `amr` holds one of the accepted values. A token without these claims (an older account portal, a
 * provider that sends none) proves nothing.
 */
export function idTokenProvesSecondFactor(
  claims: Record<string, unknown> | null | undefined,
  policy: Pick<OidcSecondFactorPolicy, 'acrValues' | 'amrValues'>
): boolean {
  const acr = claims?.acr;
  if (typeof acr === 'string' && policy.acrValues.includes(acr)) return true;
  const amr = claims?.amr;
  return Array.isArray(amr) && amr.some((value) => typeof value === 'string' && policy.amrValues.includes(value));
}

/**
 * An OIDC sign-in refused because a group of the user requires a second factor and the provider's ID token does not
 * prove one. `retryWithSecondFactor`: the sign-in may be started once more asking the provider for it (acr_values).
 */
export class OidcSecondFactorRequiredError extends AppError {
  constructor(
    readonly userId: string,
    readonly retryWithSecondFactor: boolean,
    readonly returnTo: string | undefined
  ) {
    super(
      403,
      OIDC_SECOND_FACTOR_REQUIRED,
      'Your group requires a second factor, and your sign-in provider did not confirm one. Sign in again with a second factor (an authenticator app or a passkey) at your sign-in provider.'
    );
    this.name = 'OidcSecondFactorRequiredError';
  }
}
