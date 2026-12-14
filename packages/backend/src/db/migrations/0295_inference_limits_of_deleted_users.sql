-- Deleting an account now removes its inference limit override. Overrides of accounts deleted before stay behind and
-- kept those accounts in the usage and limit user lists; they are removed here.
DELETE FROM "inference_limit_policies" AS "policy"
USING "users" AS "account"
WHERE "policy"."policy_type" = 'user'
  AND "policy"."user_id" = "account"."id"
  AND "account"."deleted_at" IS NOT NULL;
