import type { Queryable } from '../db/pool.js';
import { jobsPruned } from '../metrics.js';

export interface RetentionOptions {
  /** Delete succeeded jobs this long after they finished; 0 = keep forever. */
  succeededMs: number;
  /** Same for dead jobs, which somebody may still want to inspect or retry. */
  deadMs: number;
}

/**
 * Delete up to `batch` jobs per status that finished longer ago than their
 * retention, together with their run log. Returns the number of jobs deleted.
 *
 * Small batches keep each transaction short, so the pruner never holds back
 * vacuum or blocks a writer for long. SKIP LOCKED lets every worker process run
 * it, and leaves alone a dead job that is being retried at this moment.
 * Deleting a job also frees its idempotency key: retention is the dedup window.
 * That is why retention is off unless RETAIN_SUCCEEDED_MS / RETAIN_DEAD_MS are set.
 */
export async function pruneOnce(db: Queryable, opts: RetentionOptions, batch = 1_000): Promise<number> {
  let total = 0;
  for (const [status, ms] of [['succeeded', opts.succeededMs] as const, ['dead', opts.deadMs] as const]) {
    if (ms <= 0) continue;
    const res = await db.query(
      // The status is a literal so the planner can match it to the partial index.
      `WITH doomed AS (
         SELECT id FROM jobs
         WHERE status = '${status}' AND finished_at < now() - make_interval(secs => $1::float8 / 1000)
         ORDER BY finished_at
         LIMIT $2
         FOR UPDATE SKIP LOCKED
       ), runs AS (
         DELETE FROM job_runs r USING doomed WHERE r.job_id = doomed.id
       )
       DELETE FROM jobs j USING doomed WHERE j.id = doomed.id`,
      [ms, batch],
    );
    const n = res.rowCount ?? 0;
    if (n > 0) jobsPruned.inc({ status }, n);
    total += n;
  }
  return total;
}

/** Prune until nothing is left to delete, or until `stopped` says so. */
export async function pruneAll(
  db: Queryable,
  opts: RetentionOptions,
  batch = 1_000,
  stopped: () => boolean = () => false,
): Promise<number> {
  let total = 0;
  while (!stopped()) {
    const n = await pruneOnce(db, opts, batch);
    if (n === 0) break;
    total += n;
  }
  return total;
}
