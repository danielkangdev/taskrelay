import { spawn } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import type { Db } from '../src/db/pool.js';
import { claim } from '../src/queue/claim.js';
import { completeJobs, heartbeat } from '../src/queue/complete.js';
import { BatchCompleter } from '../src/queue/completer.js';
import { enqueue, enqueueMany } from '../src/queue/enqueue.js';
import { reapExpired } from '../src/queue/reaper.js';
import { defaultHandlers } from '../src/worker/handlers/index.js';
import { WorkerPool } from '../src/worker/pool.js';
import { defaultWorkerConfig } from '../src/config.js';
import { TEST_DATABASE_URL } from './env.js';
import { sleep, staleCount, useDb, waitFor, waitForProgress, within } from './helpers.js';

const t = useDb();
const succeeded = () => t.count(`SELECT count(*) AS n FROM jobs WHERE status = 'succeeded'`);
const isBatchCompletion = (sql: unknown) => typeof sql === 'string' && sql.includes('WITH held') && sql.includes(`'succeeded'`);

/** The real pool, with `intercept` around every batched completion write. */
function dbWith(intercept: (run: () => Promise<unknown>) => Promise<unknown>): Db {
  return new Proxy(t.db, {
    get(target, prop) {
      const v = Reflect.get(target, prop, target) as unknown;
      if (prop !== 'query') return typeof v === 'function' ? v.bind(target) : v;
      return (sql: string, params: unknown[]) => {
        const run = () => target.query(sql, params);
        return isBatchCompletion(sql) ? intercept(run) : run();
      };
    },
  });
}

function poolOn(db: Db, cfg: Parameters<typeof defaultWorkerConfig>[0]): WorkerPool {
  const base = { concurrency: 1, leaseMs: 5_000, heartbeatMs: 1_000, pollIntervalMs: 100, reaperIntervalMs: 100 };
  return new WorkerPool(db, defaultWorkerConfig({ ...base, ...cfg }), defaultHandlers, { crashMode: 'stop' });
}

describe('test 10: batched completion', () => {
  // Its run time is about 2,000 x 2 commits / 8 loops: 0.5 s on an idle machine,
  // 16 s with 30 ms commits, 66 s with 100 ms commits and a buffer of 5. So it
  // fails on a stall (no job completed for 10 s), not on a fixed run time.
  it('8 loops sharing one completer still run 2,000 jobs exactly once each', { timeout: 150_000 }, async () => {
    await enqueueMany(t.db, 'default', 'bench', 2_000, `'{"mode":"write"}'::jsonb`);
    let largestFlush = 0;
    const db = new Proxy(t.db, {
      get(target, prop) {
        const v = Reflect.get(target, prop, target) as unknown;
        if (prop !== 'query') return typeof v === 'function' ? v.bind(target) : v;
        return (sql: string, params: unknown[]) => {
          if (isBatchCompletion(sql)) largestFlush = Math.max(largestFlush, (params[0] as string[]).length);
          return target.query(sql, params);
        };
      },
    });
    const pool = poolOn(db, { concurrency: 8, batchSize: 10, completeBuffer: 100, schedulerIntervalMs: 50 });
    await pool.start();
    try {
      await waitForProgress(succeeded, 2_000, { stallMs: 10_000, timeoutMs: 120_000, what: 'succeeded jobs' });
    } finally {
      await pool.stop();
    }
    // Completions really were batched: without that this test would pass with batching off.
    expect(largestFlush).toBeGreaterThan(1);
    expect(await t.count('SELECT count(*) AS n FROM job_runs')).toBe(2_000);
    expect(await t.count('SELECT count(*) AS n FROM reports')).toBe(2_000);
    expect(await t.count('SELECT count(*) AS n FROM jobs WHERE attempts <> 1')).toBe(0);
  });

  it('fences every row of a batch on its own', async () => {
    await enqueueMany(t.db, 'default', 'bench', 3);
    const held = await claim(t.db, { queue: 'default', workerId: 'A', leaseMs: 60_000, limit: 3 });
    const lost = held[1]!;
    await t.db.query(`UPDATE jobs SET lease_expires_at = now() - interval '1 s' WHERE id = $1`, [lost.id]);
    await reapExpired(t.db);
    const [b] = await claim(t.db, { queue: 'default', workerId: 'B', leaseMs: 60_000 });
    expect(b!.id).toBe(lost.id);

    const before = await staleCount('complete');
    const outcomes: string[] = [];
    const completer = new BatchCompleter(t.db, { maxPending: 10 });
    for (const j of held) void completer.add(j, (o) => outcomes.push(o));
    await completer.drain();

    expect(outcomes.sort()).toEqual(['stale', 'succeeded', 'succeeded']);
    expect(await staleCount('complete')).toBe(before + 1);
    expect(await t.job(lost.id)).toMatchObject({ status: 'running', locked_by: 'B', lease_token: b!.lease_token });
    expect(await succeeded()).toBe(2);
  });

  it('SIGKILL loses at most the buffer plus one job per loop, and those jobs run again', async () => {
    const BUFFER = 5;
    const LOOPS = 1;
    const first = await enqueue(t.db, { type: 'bench', payload: { mode: 'sleep', ms: 1_000 }, priority: 10 });
    await enqueueMany(t.db, 'default', 'bench', 20, `'{"mode":"write"}'::jsonb`);
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/main.ts', 'worker'], {
      env: {
        ...process.env,
        DATABASE_URL: TEST_DATABASE_URL,
        WORKER_CONCURRENCY: String(LOOPS),
        COMPLETE_BUFFER: String(BUFFER),
        LEASE_MS: '3000',
        METRICS_PORT: '0',
        TASKRELAY_FAULTS: '',
      },
      stdio: 'inherit',
    });
    const exited = new Promise((r) => child.on('exit', r));
    const locker = await t.db.connect();
    const runs = () => t.count('SELECT count(*) AS n FROM job_runs');
    let executed: number;
    try {
      await waitFor(async () => (await t.job(first.job.id)).status === 'running', { timeoutMs: 20_000 });
      // Hold the first job's row so its completion write blocks; the jobs after it pile up in the buffer.
      await locker.query('BEGIN');
      await locker.query('SELECT 1 FROM jobs WHERE id = $1 FOR UPDATE', [first.job.id]);
      await waitFor(async () => (await runs()) >= BUFFER + LOOPS);
      await sleep(300);
      executed = await runs();
      expect(executed).toBe(BUFFER + LOOPS); // backpressure: it stopped taking jobs
      expect(await succeeded()).toBe(0);
      child.kill('SIGKILL');
      await exited;
    } finally {
      child.kill('SIGKILL');
      await locker.query('ROLLBACK');
      locker.release();
    }

    await t.startPool({ concurrency: 2, completeBuffer: BUFFER });
    await waitFor(async () => (await succeeded()) === 21, { timeoutMs: 20_000 });
    const duplicates = (await runs()) - 21;
    // The server may still finish the blocked one-row write after the client died.
    expect(duplicates).toBeGreaterThanOrEqual(executed - 1);
    expect(duplicates).toBeLessThanOrEqual(BUFFER + LOOPS);
    expect(await t.count('SELECT count(*) AS n FROM reports')).toBe(20);
  });

  it('a finished job keeps its lease while its completion write is stalled', async () => {
    await enqueueMany(t.db, 'default', 'bench', 5, `'{"mode":"write"}'::jsonb`);
    // The write takes 4x the lease to reach the server. Only heartbeats keep the jobs ours.
    const db = dbWith(async (run) => (await sleep(1_600), run()));
    const pool = poolOn(db, { completeBuffer: 10, leaseMs: 400, heartbeatMs: 100 });
    await pool.start();
    await waitFor(async () => (await succeeded()) === 5);
    await pool.stop();
    expect(await t.count('SELECT count(*) AS n FROM job_runs')).toBe(5);
  });

  it('graceful shutdown writes the buffered completions before it returns', async () => {
    await enqueueMany(t.db, 'default', 'bench', 5);
    const pool = poolOn(dbWith(async (run) => (await sleep(500), run())), { completeBuffer: 10 });
    await pool.start();
    await waitFor(async () => (await t.count('SELECT count(*) AS n FROM job_runs')) === 5);
    await pool.stop();
    expect(await succeeded()).toBe(5);
  });

  it('a shutdown timeout does not requeue jobs that already finished', async () => {
    const { job } = await enqueue(t.db, { type: 'bench' });
    const pool = poolOn(dbWith(() => new Promise(() => undefined)), {
      completeBuffer: 10,
      shutdownTimeoutMs: 200,
      leaseMs: 1_000,
      heartbeatMs: 100,
      reaperIntervalMs: 0,
    });
    await pool.start();
    await waitFor(async () => (await t.count('SELECT count(*) AS n FROM job_runs')) === 1);
    await sleep(50);
    const t0 = Date.now();
    await pool.stop();
    // The completer is closed at the timeout, so the loops end at once instead of after the 2 s grace wait.
    expect(Date.now() - t0).toBeLessThan(1_500);
    expect((await t.job(job.id)).status).toBe('running'); // left to its lease
    // The loops have ended and nothing renews the lease any more: it expires and the job comes back.
    await within(1_000, Promise.all(pool.workers.map((w) => w.done())));
    await sleep(1_300);
    expect((await reapExpired(t.db)).requeued).toBe(1);
    expect((await t.job(job.id)).status).toBe('queued');
  });

  // Windows has no catchable SIGTERM.
  it.skipIf(process.platform === 'win32')('a worker process whose completion write hangs still exits on SIGTERM', async () => {
    const { job } = await enqueue(t.db, { type: 'bench', payload: { mode: 'sleep', ms: 1_000 } });
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/main.ts', 'worker'], {
      env: {
        ...process.env,
        DATABASE_URL: TEST_DATABASE_URL,
        WORKER_CONCURRENCY: '1',
        COMPLETE_BUFFER: '5',
        SHUTDOWN_TIMEOUT_MS: '300',
        LEASE_MS: '3000',
        METRICS_PORT: '0',
        TASKRELAY_FAULTS: '',
      },
      stdio: 'inherit',
    });
    const exited = new Promise<number | null>((r) => child.on('exit', (code) => r(code)));
    const locker = await t.db.connect();
    try {
      await waitFor(async () => (await t.job(job.id)).status === 'running', { timeoutMs: 20_000 });
      // Hold the row so the completion write blocks for as long as we like.
      await locker.query('BEGIN');
      await locker.query('SELECT 1 FROM jobs WHERE id = $1 FOR UPDATE', [job.id]);
      await waitFor(async () => (await t.count('SELECT count(*) AS n FROM job_runs')) === 1);
      await sleep(1_300); // the handler has returned; its write is waiting on our lock
      child.kill('SIGTERM');
      await within(10_000, exited);
    } finally {
      child.kill('SIGKILL');
      await locker.query('ROLLBACK');
      locker.release();
    }
  });

  it('a failed write is retried, and one that had committed is not reported as stale', async () => {
    await enqueueMany(t.db, 'default', 'bench', 3);
    const jobs = await claim(t.db, { queue: 'default', workerId: 'A', leaseMs: 60_000, limit: 3 });
    const before = await staleCount('complete');
    let calls = 0;
    const db = dbWith(async (run) => {
      calls++;
      if (calls === 1) throw new Error('connection refused'); // never reached the server
      const res = await run();
      if (calls === 2) throw new Error('connection reset'); // committed, reply lost
      return res;
    });
    const outcomes: string[] = [];
    const completer = new BatchCompleter(db, { maxPending: 10, retryBaseMs: 5 });
    for (const j of jobs) void completer.add(j, (o) => outcomes.push(o));
    await completer.drain();
    expect(calls).toBeGreaterThanOrEqual(3);
    expect(outcomes).toEqual(['succeeded', 'succeeded', 'succeeded']);
    expect(await staleCount('complete')).toBe(before);
  });

  it('a throwing settle callback does not stop the rest of the batch from settling', async () => {
    await enqueueMany(t.db, 'default', 'bench', 3);
    const jobs = await claim(t.db, { queue: 'default', workerId: 'A', leaseMs: 60_000, limit: 3 });
    const settled: string[] = [];
    const completer = new BatchCompleter(t.db, { maxPending: 10 });
    for (const [i, j] of jobs.entries()) {
      void completer.add(j, () => {
        settled.push(j.id);
        if (i === 0) throw new Error('hook failed');
      });
    }
    await completer.drain();
    expect(settled.sort()).toEqual(jobs.map((j) => j.id).sort());
    // The completer still works afterwards.
    await enqueueMany(t.db, 'default', 'bench', 1);
    const [more] = await claim(t.db, { queue: 'default', workerId: 'A', leaseMs: 60_000 });
    let ok = false;
    await completer.add(more!, (o) => (ok = o === 'succeeded'));
    await completer.drain();
    expect(ok).toBe(true);
  });

  it('a row whose write always fails does not hold back the rest of its batch', async () => {
    await enqueueMany(t.db, 'default', 'bench', 3);
    const jobs = await claim(t.db, { queue: 'default', workerId: 'A', leaseMs: 60_000, limit: 3 });
    const bad = jobs[1]!;
    // Any write that includes the bad row fails, as a trigger or constraint on that row would.
    const failing = new Proxy(t.db, {
      get(target, prop) {
        const v = Reflect.get(target, prop, target) as unknown;
        if (prop !== 'query') return typeof v === 'function' ? v.bind(target) : v;
        return (sql: string, params: unknown[]) =>
          isBatchCompletion(sql) && (params[0] as string[]).includes(bad.id)
            ? Promise.reject(new Error('row rejected'))
            : target.query(sql, params);
      },
    });
    const outcomes = new Map<string, string>();
    const completer = new BatchCompleter(failing, { maxPending: 10, retryBaseMs: 5, retryCapMs: 20 });
    for (const j of jobs) void completer.add(j, (o) => outcomes.set(j.id, o));
    try {
      await waitFor(async () => outcomes.size === 2, { timeoutMs: 5_000, what: 'the good rows to be written' });
      expect([...outcomes.keys()].sort()).toEqual(jobs.filter((j) => j !== bad).map((j) => j.id).sort());
      expect(completer.pending).toBe(1);
      expect((await t.job(bad.id)).status).toBe('running');
    } finally {
      completer.close();
    }
  });

  it('a throwing onJobDone hook does not leave a finished job in the heartbeat set', async () => {
    await enqueueMany(t.db, 'default', 'bench', 3);
    const ids = (await t.db.query<{ id: string }>('SELECT id FROM jobs')).rows.map((r) => r.id);
    const beaten = new Set<string>();
    let watching = false;
    const db = new Proxy(t.db, {
      get(target, prop) {
        const v = Reflect.get(target, prop, target) as unknown;
        if (prop !== 'query') return typeof v === 'function' ? v.bind(target) : v;
        return (sql: string, params: unknown[]) => {
          const isHeartbeat = typeof sql === 'string' && sql.includes('WITH held') && !sql.includes(`'succeeded'`);
          if (watching && isHeartbeat) for (const id of params[0] as string[]) beaten.add(id);
          return target.query(sql, params);
        };
      },
    });
    const cfg = defaultWorkerConfig({ concurrency: 1, completeBuffer: 10, leaseMs: 5_000, heartbeatMs: 50, pollIntervalMs: 100 });
    const pool = new WorkerPool(db, cfg, defaultHandlers, {
      crashMode: 'stop',
      hooks: {
        onJobDone() {
          throw new Error('hook failed');
        },
      },
    });
    await pool.start();
    try {
      await waitFor(async () => (await succeeded()) === 3);
      await sleep(100); // let in-flight heartbeats finish
      watching = true;
      await sleep(300); // several heartbeat intervals
      expect(ids.filter((id) => beaten.has(id))).toEqual([]);
    } finally {
      await pool.stop();
    }
  });

  it('overlapping heartbeat and completion batches do not deadlock', async () => {
    const N = 200;
    for (let round = 0; round < 15; round++) {
      await t.db.query('TRUNCATE jobs');
      await enqueueMany(t.db, 'default', 'bench', N);
      const jobs = await claim(t.db, { queue: 'default', workerId: 'A', leaseMs: 60_000, limit: N });
      const reversed = [...jobs].reverse();
      const results = await Promise.all([
        heartbeat(t.db, jobs, 60_000),
        heartbeat(t.db, reversed, 60_000),
        heartbeat(t.db, jobs, 60_000),
        completeJobs(t.db, reversed),
      ]);
      // A concurrent lease extension must not make a completion miss rows either.
      expect(results[3].size).toBe(N);
    }
  });
});
