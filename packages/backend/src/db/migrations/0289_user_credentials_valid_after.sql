-- A security reset of an account (password reset, revoking all its sessions, MFA reset, a block, a sign-in method
-- change) sets credentials_valid_after: API tokens, OAuth tokens and inference keys of the account issued before it
-- are refused from then on. Null (every existing account) refuses nothing, so credentials issued before this release
-- keep working until such a reset.
ALTER TABLE "users" ADD COLUMN "credentials_valid_after" timestamp with time zone;
