import type { WorkerConfig } from '../config.js';
import type { Db } from '../db/pool.js';
import { SimulatedCrash, fault, shouldFault } from '../faults.js';
import { jobDuration, jobWait } from '../metrics.js';
import { claim } from '../queue/claim.js';
import { type FailOutcome, completeJob, failJob, heartbeat, releaseJob, staleHeartbeat } from '../queue/complete.js';
import type { BatchCompleter } from '../queue/completer.js';
import type { ClaimedJob } from '../queue/types.js';
import type { HandlerRegistry } from './handlers/types.js';

export type JobOutcome = 'succeeded' | FailOutcome | 'crashed' | 'hung';

/** Optional instrumentation, used by experiments. */
export interface WorkerHooks {
  onClaim?(latencyMs: number, claimed: number): void;
  onJobDone?(job: ClaimedJob, outcome: JobOutcome, durationMs: number): void;
}

/**
 * Wakes idle workers. `gen` increments on every wake so a worker that checked the
 * queue, found it empty, and only then started waiting does not sleep through a
 * notification that arrived in between.
 */
export class Wakeup {
  gen = 0;
  private waiters = new Set<() => void>();

  wake(): void {
    this.gen++;
    for (const w of this.waiters) w();
    this.waiters.clear();
  }

  wait(ms: number, sinceGen: number): Promise<void> {
    if (this.gen !== sinceGen) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(t);
        this.waiters.delete(done);
        resolve();
      };
      const t = setTimeout(done, ms);
      this.waiters.add(done);
    });
  }
}

/**
 * Poll interval with +/-50% uniform jitter (mean unchanged). Without it, loops
 * that start together stay in phase forever: they all find the queue empty at
 * the same moment and all sleep exactly one interval, so N pollers behave like
 * one (measured in E3).
 */
export function jitteredPollMs(ms: number, rand: () => number = Math.random): number {
  return Math.round(ms * (0.5 + rand()));
}

interface Held {
  job: ClaimedJob;
  abort: AbortController;
  /** Fault `hang_without_heartbeat`: excluded from heartbeats. */
  hung: boolean;
  /** Handler returned/threw; the completing UPDATE is in flight. */
  finishing: boolean;
  /** Handler returned; the completion waits in the BatchCompleter. Still heartbeated. */
  buffered: boolean;
}

/**
 * One worker loop: claim -> (heartbeat while held) -> execute -> complete/fail.
 * A worker claims at most `batchSize` jobs and runs them one after another. With
 * a BatchCompleter it moves on to the next job while completions are written in
 * the background; it keeps holding (and heartbeating) those jobs until then.
 */
export class Worker {
  /** Keyed by lease token: one worker can hold a lost and a new claim of the same job. */
  private held = new Map<string, Held>();
  private stopping = false;
  private crashed = false;
  private beating = false;
  private loop?: Promise<void>;

  constructor(
    private readonly db: Db,
    readonly id: string,
    private readonly cfg: WorkerConfig,
    private readonly handlers: HandlerRegistry,
    private readonly wakeup: Wakeup,
    private readonly hooks: WorkerHooks = {},
    /** 'exit' kills the process at a crash point (production); 'stop' only stops this worker (tests). */
    private readonly crashMode: 'exit' | 'stop' = 'exit',
    /** Shared by the pool's workers. Absent = write each completion before the next job. */
    private readonly completer?: BatchCompleter,
  ) {}

  start(): void {
    this.loop ??= this.run();
  }

  /** Stop claiming. The in-flight job finishes; unstarted batched jobs are released. */
  stop(): void {
    this.stopping = true;
  }

  done(): Promise<void> {
    return this.loop ?? Promise.resolve();
  }

  get isCrashed(): boolean {
    return this.crashed;
  }

  /** Shutdown timed out: hand every held job back and abort its handler. */
  async releaseHeld(): Promise<void> {
    for (const h of [...this.held.values()]) {
      // Already done; requeueing it would only make it run twice.
      if (h.buffered) continue;
      h.abort.abort(new Error('worker shutting down'));
      await releaseJob(this.db, h.job).catch((e) => console.error(`[${this.id}] release failed:`, e));
      this.held.delete(h.job.lease_token);
    }
  }

  private async run(): Promise<void> {
    const hb = setInterval(() => void this.beat(), this.cfg.heartbeatMs);
    try {
      while (!this.stopping) {
        const gen = this.wakeup.gen;
        let jobs: ClaimedJob[];
        const t0 = performance.now();
        try {
          jobs = await claim(this.db, {
            queue: this.cfg.queue,
            workerId: this.id,
            leaseMs: this.cfg.leaseMs,
            limit: this.cfg.batchSize,
            strategy: this.cfg.claimStrategy,
          });
        } catch (err) {
          console.error(`[${this.id}] claim failed:`, (err as Error).message);
          // Back off on database errors; a wake-up (e.g. shutdown) still ends the wait early.
          await this.wakeup.wait(jitteredPollMs(this.cfg.pollIntervalMs), this.wakeup.gen);
          continue;
        }
        this.hooks.onClaim?.(performance.now() - t0, jobs.length);
        if (jobs.length === 0) {
          await this.wakeup.wait(jitteredPollMs(this.cfg.pollIntervalMs), gen);
          continue;
        }
        for (const job of jobs) {
          this.held.set(job.lease_token, { job, abort: new AbortController(), hung: false, finishing: false, buffered: false });
        }
        for (const job of jobs) {
          if (this.stopping) {
            await releaseJob(this.db, job).catch(() => undefined);
            this.held.delete(job.lease_token);
            continue;
          }
          await this.execute(job);
          if (this.crashed) return;
        }
      }
      // Heartbeats continue until the buffered completions are written.
      await this.completer?.drain();
    } finally {
      clearInterval(hb);
    }
  }

  private async execute(job: ClaimedJob): Promise<void> {
    const h = this.held.get(job.lease_token)!;
    const labels = { queue: job.queue, type: job.type };
    if (job.started_at) jobWait.observe(labels, Math.max(0, +job.started_at - +job.run_at) / 1000);
    const t0 = performance.now();
    let outcome: JobOutcome = 'succeeded';
    const settle = (result: JobOutcome, ms: number) => {
      try {
        jobDuration.observe({ ...labels, outcome: result }, ms / 1000);
        this.hooks.onJobDone?.(job, result, ms);
      } catch (err) {
        // A failing hook must neither stop the loop nor keep the job in the heartbeat set.
        console.error(`[${this.id}] onJobDone hook threw for job ${job.id}:`, (err as Error).message);
      } finally {
        if (!this.crashed) this.held.delete(job.lease_token);
      }
    };
    try {
      if (shouldFault('hang_without_heartbeat', job.attempts)) {
        h.hung = true;
        outcome = 'hung';
        await new Promise<void>((resolve) => h.abort.signal.addEventListener('abort', () => resolve()));
        return;
      }
      if (this.cfg.runLog) {
        await this.db.query(
          'INSERT INTO job_runs (job_id, worker_id, attempt, lease_token) VALUES ($1, $2, $3, $4)',
          [job.id, this.id, job.attempts, job.lease_token],
        );
      }
      fault('handler_throws', job.attempts);
      const handler = this.handlers[job.type];
      if (!handler) throw new Error(`no handler registered for job type "${job.type}"`);
      await handler({
        job,
        db: this.db,
        workerId: this.id,
        signal: h.abort.signal,
        fault: (point) => fault(point, job.attempts),
      });
      fault('crash_before_complete', job.attempts);
      if (this.completer) {
        h.buffered = true;
        const ms = performance.now() - t0;
        // Reported as done only when the write is durable, not when it is queued.
        await this.completer.add(job, (result) => settle(result, ms));
        return;
      }
      h.finishing = true;
      outcome = (await completeJob(this.db, job)) ? 'succeeded' : 'stale';
    } catch (err) {
      if (err instanceof SimulatedCrash) {
        outcome = 'crashed';
        this.crash(err);
        return;
      }
      h.finishing = true;
      try {
        outcome = await failJob(this.db, job, err, this.cfg.backoff);
      } catch (dbErr) {
        // Could not record the failure; the lease will expire and the reaper requeues it.
        console.error(`[${this.id}] failed to record failure of ${job.id}:`, (dbErr as Error).message);
        outcome = 'stale';
      }
    } finally {
      if (!h.buffered) settle(outcome, performance.now() - t0);
    }
  }

  private crash(err: SimulatedCrash): void {
    console.error(`[${this.id}] ${err.message}`);
    if (this.crashMode === 'exit') process.kill(process.pid, 'SIGKILL');
    // In-process simulation: stop everything, write nothing more. Held leases
    // are left to expire, exactly as if the process had died.
    this.crashed = true;
    this.stopping = true;
  }

  private async beat(): Promise<void> {
    if (this.beating || this.crashed) return;
    this.beating = true;
    try {
      const live = [...this.held.values()].filter((h) => !h.hung && !h.finishing);
      const owned = await heartbeat(
        this.db,
        live.map((h) => h.job),
        this.cfg.leaseMs,
      );
      for (const h of live) {
        // A job that started finishing while the heartbeat was in flight is no
        // longer `running`; that is not a lost lease.
        if (owned.has(h.job.lease_token) || h.finishing || h.buffered || !this.held.has(h.job.lease_token)) continue;
        staleHeartbeat(h.job);
        h.abort.abort(new Error('lease lost'));
      }
    } catch (err) {
      console.error(`[${this.id}] heartbeat failed:`, (err as Error).message);
    } finally {
      this.beating = false;
    }
  }
}
