import type { Queryable } from '../db/pool.js';
import { jobsFinished } from '../metrics.js';
import { completeJobs, stale } from './complete.js';
import type { ClaimedJob } from './types.js';

export interface CompleterOptions {
  /** Finished jobs that may wait for their completion write before add() blocks the caller. */
  maxPending: number;
  /** Most jobs written by one UPDATE. */
  maxBatch?: number;
  retryBaseMs?: number;
  retryCapMs?: number;
}

interface Entry {
  job: ClaimedJob;
  /** An earlier flush containing this job failed, possibly after the server had committed it. */
  uncertain: boolean;
  /** Failed flushes that included this job. From SUSPECT_AFTER on, it is written on its own. */
  failures: number;
  onSettled: (outcome: 'succeeded' | 'stale') => void;
}

/** Failed flushes after which a job is written alone, so a row that always fails cannot block the others. */
const SUSPECT_AFTER = 3;

/**
 * Writes completions in batches so a worker loop does not wait for a WAL flush
 * per finished job.
 *
 * There is no batching delay. At most one flush is in progress; completions that
 * arrive during it form the next batch. A quiet queue therefore still completes
 * each job immediately, and batches grow only as fast as commits are slow.
 *
 * What it costs: a job that finished but is not yet written is still `running`
 * in the database. If the process dies, it runs again after its lease expires.
 * That window exists without batching too (one job per loop); here it is at most
 * `maxPending` jobs plus one per loop, which is why add() applies backpressure.
 * The caller must keep heartbeating a job until `onSettled` is called.
 */
export class BatchCompleter {
  private queue: Entry[] = [];
  private pumping?: Promise<void>;
  private closed = false;
  private roomWaiters: (() => void)[] = [];
  private wakeRetry?: () => void;
  private suspectTurn = false;
  private signalClosed!: () => void;
  /** Resolves on close(), so drain() never waits for a write that may hang forever. */
  private readonly closedSignal = new Promise<void>((resolve) => (this.signalClosed = resolve));
  private readonly maxBatch: number;
  private readonly retryBaseMs: number;
  private readonly retryCapMs: number;

  constructor(
    private readonly db: Queryable,
    private readonly opts: CompleterOptions,
  ) {
    this.maxBatch = opts.maxBatch ?? 500;
    this.retryBaseMs = opts.retryBaseMs ?? 50;
    this.retryCapMs = opts.retryCapMs ?? 2_000;
  }

  get pending(): number {
    return this.queue.length;
  }

  /** Queue a completion. Resolves once the number of unwritten completions is within maxPending. */
  async add(job: ClaimedJob, onSettled: Entry['onSettled']): Promise<void> {
    if (this.closed) return; // the lease expires and the job runs again
    this.queue.push({ job, uncertain: false, failures: 0, onSettled });
    this.pumping ??= this.pump();
    while (!this.closed && this.queue.length > this.opts.maxPending) {
      await new Promise<void>((resolve) => this.roomWaiters.push(resolve));
    }
  }

  /** Resolves when everything queued so far is written, or as soon as the completer is closed. */
  async drain(): Promise<void> {
    while (this.pumping && !this.closed) await Promise.race([this.pumping, this.closedSignal]);
  }

  /** Give up on unwritten completions. Their leases expire and the jobs run again. */
  close(): void {
    this.closed = true;
    this.queue = [];
    this.signalClosed();
    this.wakeRetry?.();
    this.releaseWaiters();
  }

  private releaseWaiters(): void {
    for (const w of this.roomWaiters.splice(0)) w();
  }

  private async pump(): Promise<void> {
    let failures = 0;
    try {
      while (this.queue.length > 0 && !this.closed) {
        const batch = this.nextBatch();
        let written: Set<string>;
        try {
          written = await completeJobs(this.db, batch.map((e) => e.job));
          const missing = batch.filter((e) => e.uncertain && !written.has(e.job.lease_token));
          if (missing.length > 0) {
            // The failed flush may have committed before its reply was lost. The
            // token is unique to our claim, so succeeded + our token = our write.
            const { rows } = await this.db.query<{ lease_token: string }>(
              `SELECT lease_token FROM jobs WHERE id = ANY($1::uuid[]) AND lease_token = ANY($2::uuid[]) AND status = 'succeeded'`,
              [missing.map((e) => e.job.id), missing.map((e) => e.job.lease_token)],
            );
            for (const r of rows) written.add(r.lease_token);
          }
          failures = 0;
        } catch (err) {
          // Closed meanwhile: the jobs are left to their leases; neither retry nor wait.
          if (this.closed) return;
          // The handlers already ran, so failing the jobs would be wrong. Keep
          // trying: if a lease is lost meanwhile, the fence rejects that job.
          for (const e of batch) {
            e.uncertain = true;
            e.failures++;
          }
          // A suspect that failed on its own goes to the back, so other suspects get their turn.
          if (batch.length === 1 && batch[0]!.failures > SUSPECT_AFTER) {
            this.queue = [...this.queue.filter((e) => e !== batch[0]), batch[0]!];
          }
          console.error(`[completer] flush of ${batch.length} failed:`, (err as Error).message);
          await this.retryDelay(Math.min(this.retryBaseMs * 2 ** failures++, this.retryCapMs));
          continue;
        }
        if (this.closed) return;
        const done = new Set(batch);
        this.queue = this.queue.filter((e) => !done.has(e));
        for (const { job, onSettled } of batch) {
          const ok = written.has(job.lease_token);
          if (ok) jobsFinished.inc({ queue: job.queue, type: job.type, outcome: 'succeeded' });
          else stale(job, 'complete');
          try {
            onSettled(ok ? 'succeeded' : 'stale');
          } catch (err) {
            // One caller's hook must not leave the rest of the batch unsettled.
            console.error(`[completer] settle callback for job ${job.id} threw:`, (err as Error).message);
          }
        }
        this.releaseWaiters();
      }
    } finally {
      // Same tick as the loop's last look at the queue, so an add() can never
      // find a pump that is about to exit and leave its job behind.
      this.pumping = undefined;
    }
  }

  /**
   * Usually the oldest maxBatch jobs. A job whose flushes failed SUSPECT_AFTER
   * times is written alone, taking turns with the normal batches: if the error
   * belongs to one row, the other jobs of its batch still get written. Such a
   * row is retried for as long as it is held; its lease ends that only if the
   * process stops.
   */
  private nextBatch(): Entry[] {
    const normal = this.queue.filter((e) => e.failures < SUSPECT_AFTER);
    const suspect = this.queue.find((e) => e.failures >= SUSPECT_AFTER);
    this.suspectTurn = !this.suspectTurn;
    if (suspect && (normal.length === 0 || this.suspectTurn)) return [suspect];
    return normal.slice(0, this.maxBatch);
  }

  private retryDelay(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const t = setTimeout(resolve, ms);
      this.wakeRetry = () => {
        clearTimeout(t);
        resolve();
      };
    });
  }
}
