-- The output of a finished sandbox job, kept when its container is removed (at most the 256 KiB a job's output is
-- limited to). Jobs that finished before this release keep none.
ALTER TABLE "sandbox_jobs" ADD COLUMN IF NOT EXISTS "output" text;
