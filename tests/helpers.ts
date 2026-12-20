import { afterAll, afterEach, beforeEach } from 'vitest';
import { type WorkerConfig, defaultWorkerConfig } from '../src/config.js';
import { type Db, createPool } from '../src/db/pool.js';
import { staleCompletions } from '../src/metrics.js';
import type { Job } from '../src/queue/types.js';
import { defaultHandlers } from '../src/worker/handlers/index.js';
import type { HandlerRegistry } from '../src/worker/handlers/types.js';
import { type PoolOptions, WorkerPool } from '../src/worker/pool.js';

import { TEST_DATABASE_URL } from './env.js';

/**
 * Per-file setup: a connection pool, clean job tables before every test, and
 * automatic shutdown of any worker pools a test started.
 */
export function useDb() {
  const db: Db = createPool(TEST_DATABASE_URL, 30);
  const pools: WorkerPool[] = [];

  beforeEach(async () => {
    await db.query('TRUNCATE jobs, job_runs, reports, schedules RESTART IDENTITY');
    delete process.env.TASKRELAY_FAULTS;
  });
  afterEach(async () => {
    delete process.env.TASKRELAY_FAULTS;
    await Promise.all(pools.splice(0).map((p) => p.stop()));
  });
  afterAll(async () => {
    await db.end();
  });

  return {
    db,
    /** Start a worker pool with fast test timings; stopped automatically after the test. */
    async startPool(
      cfg: Partial<WorkerConfig> = {},
      opts: PoolOptions = {},
      handlers: HandlerRegistry = defaultHandlers,
    ): Promise<WorkerPool> {
      const pool = new WorkerPool(
        db,
        defaultWorkerConfig({
          concurrency: 2,
          leaseMs: 5_000,
          heartbeatMs: 1_000,
          pollIntervalMs: 100,
          reaperIntervalMs: 100,
          schedulerIntervalMs: 50,
          shutdownTimeoutMs: 5_000,
          backoff: { baseMs: 50, capMs: 1_000 },
          ...cfg,
        }),
        handlers,
        { crashMode: 'stop', ...opts },
      );
      pools.push(pool);
      await pool.start();
      return pool;
    },
    async job(id: string): Promise<Job> {
      const { rows } = await db.query<Job>('SELECT * FROM jobs WHERE id = $1', [id]);
      if (!rows[0]) throw new Error(`job ${id} not found`);
      return rows[0];
    },
    async count(sql: string, params: unknown[] = []): Promise<number> {
      const { rows } = await db.query<{ n: string }>(sql, params);
      return Number(rows[0]!.n);
    },
  };
}

export async function waitFor<T>(
  fn: () => Promise<T | undefined | false>,
  { timeoutMs = 10_000, intervalMs = 20, what = 'condition' } = {},
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

/**
 * Wait until `count()` reaches `target`. Fails as soon as the count has not
 * risen for `stallMs`, so a hang is reported quickly, while a slow but moving
 * run (a busy machine, slow commits) gets up to `timeoutMs`.
 */
export async function waitForProgress(
  count: () => Promise<number>,
  target: number,
  { stallMs = 10_000, timeoutMs = 120_000, intervalMs = 100, what = 'progress' } = {},
): Promise<void> {
  const start = Date.now();
  let best = -1;
  let lastRise = start;
  for (;;) {
    const n = await count();
    if (n >= target) return;
    const now = Date.now();
    if (n > best) {
      best = n;
      lastRise = now;
    } else if (now - lastRise > stallMs) {
      throw new Error(`${what}: stuck at ${n}/${target} for ${stallMs} ms`);
    }
    if (now - start > timeoutMs) throw new Error(`${what}: only ${n}/${target} after ${timeoutMs} ms`);
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

/** `p`, or a failure if it has not settled within `ms` (it must not wait on a lock, say). */
export async function within<T>(ms: number, p: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`still waiting after ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([p, late]);
  } finally {
    clearTimeout(timer);
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function staleCount(op?: string): Promise<number> {
  const m = await staleCompletions.get();
  return m.values.filter((v) => !op || v.labels.op === op).reduce((s, v) => s + v.value, 0);
}
