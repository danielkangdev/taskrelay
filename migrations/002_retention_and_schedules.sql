-- 002_retention_and_schedules: partial indexes, retention support, periodic jobs.
--
-- This migration locks `jobs` against reads and writes until it commits,
-- including while the new indexes build. On a large live table, first create
-- the four indexes below by hand with CREATE INDEX CONCURRENTLY under the same
-- names, and drop jobs_claim_idx and jobs_lease_idx with DROP INDEX
-- CONCURRENTLY; the migration then only adds the table and the columns.
--
-- The lock is taken first, at its strongest: creating an index takes SHARE,
-- and upgrading that to ACCESS EXCLUSIVE for DROP INDEX / ALTER TABLE later in
-- the same transaction deadlocks with any transaction that has read `jobs` and
-- then writes it (tests/migrate.test.ts).
LOCK TABLE jobs IN ACCESS EXCLUSIVE MODE;

-- Both hot-path indexes used to contain every job ever run and were written on
-- every state change. Now each holds only the rows its query can return.
CREATE INDEX IF NOT EXISTS jobs_queued_idx ON jobs (queue, priority DESC, run_at, id) WHERE status = 'queued';
CREATE INDEX IF NOT EXISTS jobs_running_idx ON jobs (lease_expires_at) WHERE status = 'running';
DROP INDEX IF EXISTS jobs_claim_idx;
DROP INDEX IF EXISTS jobs_lease_idx;

-- Pruner, and the dead-letter listing.
CREATE INDEX IF NOT EXISTS jobs_succeeded_idx ON jobs (finished_at) WHERE status = 'succeeded';
CREATE INDEX IF NOT EXISTS jobs_dead_idx ON jobs (finished_at) WHERE status = 'dead';

-- Periodic jobs. next_run_at is advanced in the transaction that enqueues the
-- job for it, which is what makes one job per tick hold.
CREATE TABLE schedules (
  name             text PRIMARY KEY,
  cron             text        NOT NULL,
  queue            text        NOT NULL DEFAULT 'default',
  type             text        NOT NULL,
  payload          jsonb       NOT NULL DEFAULT '{}'::jsonb,
  priority         int         NOT NULL DEFAULT 0,
  max_attempts     int         NOT NULL DEFAULT 5 CHECK (max_attempts >= 1),
  enabled          boolean     NOT NULL DEFAULT true,
  next_run_at      timestamptz NOT NULL,
  last_enqueued_at timestamptz
);

-- Which schedule and tick a job belongs to. NULL for ordinary jobs.
ALTER TABLE jobs ADD COLUMN schedule_name text, ADD COLUMN scheduled_for timestamptz;
