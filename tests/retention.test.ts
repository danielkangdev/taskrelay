import { describe, expect, it } from 'vitest';
import { defaultWorkerConfig } from '../src/config.js';
import { enqueue } from '../src/queue/enqueue.js';
import { pruneAll, pruneOnce } from '../src/queue/pruner.js';
import { sleep, useDb, waitFor, within } from './helpers.js';

const t = useDb();
const HOUR = 3_600_000;
const keep = { succeededMs: 24 * HOUR, deadMs: 24 * HOUR };

/** `n` finished jobs with one run-log row each. */
async function finished(n: number, status: 'succeeded' | 'dead', age: string): Promise<void> {
  await t.db.query(
    `WITH j AS (
       INSERT INTO jobs (type, status, attempts, finished_at)
       SELECT 'bench', $2, 1, now() - $3::interval FROM generate_series(1, $1) RETURNING id
     ) INSERT INTO job_runs (job_id, worker_id, attempt, lease_token) SELECT id, 'w', 1, gen_random_uuid() FROM j`,
    [n, status, age],
  );
}
const jobs = (where = 'true') => t.count(`SELECT count(*) AS n FROM jobs WHERE ${where}`);

describe('test 12: retention', () => {
  it('deletes only finished jobs older than their retention, with their run log', async () => {
    await finished(3, 'succeeded', '2 days');
    await finished(2, 'succeeded', '1 hour');
    await finished(4, 'dead', '2 days');
    // Unfinished work is never touched, however old.
    await t.db.query(`INSERT INTO jobs (type, created_at, run_at) VALUES ('bench', now() - interval '1 year', now() - interval '1 year')`);
    await t.db.query(
      `INSERT INTO jobs (type, status, attempts, lease_token, lease_expires_at, started_at)
       VALUES ('bench', 'running', 1, gen_random_uuid(), now() - interval '1 year', now() - interval '1 year')`,
    );

    expect(await pruneAll(t.db, { succeededMs: 24 * HOUR, deadMs: 0 })).toBe(3); // 0 = keep forever
    expect(await jobs(`status = 'dead'`)).toBe(4);
    expect(await pruneAll(t.db, keep)).toBe(4);
    expect(await jobs()).toBe(4);
    expect(await t.count('SELECT count(*) AS n FROM job_runs')).toBe(2);
  });

  it('works in bounded batches, and concurrent pruners share the work', async () => {
    await finished(1_000, 'succeeded', '2 days');
    expect(await pruneOnce(t.db, keep, 100)).toBe(100);
    const counts = await Promise.all(Array.from({ length: 6 }, () => pruneAll(t.db, keep, 50)));
    expect(counts.reduce((a, b) => a + b, 0)).toBe(900);
    expect(await jobs()).toBe(0);
  });

  it('does not delete a dead job that is being retried, nor wait for it', async () => {
    await finished(2, 'dead', '2 days');
    const { rows } = await t.db.query<{ id: string }>('SELECT id FROM jobs LIMIT 1');
    const id = rows[0]!.id;
    const c = await t.db.connect();
    let committed = false;
    try {
      await c.query('BEGIN');
      await c.query(`UPDATE jobs SET status = 'queued', attempts = 0, finished_at = NULL WHERE id = $1`, [id]);
      expect(await within(2_000, pruneOnce(t.db, keep))).toBe(1);
      await c.query('COMMIT');
      committed = true;
    } finally {
      if (!committed) await c.query('ROLLBACK');
      c.release();
    }
    expect(await pruneOnce(t.db, keep)).toBe(0);
    expect((await t.job(id)).status).toBe('queued');
  });

  it('frees the idempotency key: retention is the dedup window', async () => {
    const first = await enqueue(t.db, { type: 'bench', idempotencyKey: 'k' });
    await t.db.query(`UPDATE jobs SET status = 'succeeded', finished_at = now() - interval '2 days'`);
    expect((await enqueue(t.db, { type: 'bench', idempotencyKey: 'k' })).created).toBe(false);
    await pruneAll(t.db, keep);
    const again = await enqueue(t.db, { type: 'bench', idempotencyKey: 'k' });
    expect(again.created).toBe(true);
    expect(again.job.id).not.toBe(first.job.id);
  });

  it('is off by default: a pool with default settings deletes nothing', async () => {
    expect(defaultWorkerConfig().retention).toEqual({ succeededMs: 0, deadMs: 0 });
    await finished(5, 'succeeded', '10 years');
    await finished(5, 'dead', '10 years');
    await t.startPool({ pruneIntervalMs: 20 }); // default retention
    await sleep(300);
    expect(await jobs()).toBe(10);
  });

  it('runs in every worker process on a timer', async () => {
    await finished(10, 'succeeded', '2 days');
    await t.startPool({ pruneIntervalMs: 50, retention: keep });
    await waitFor(async () => (await jobs()) === 0);
  });
});

describe('partial indexes', () => {
  it.each([
    ['claim', 'jobs_queued_idx', `SELECT id FROM jobs WHERE queue = 'default' AND status = 'queued' AND run_at <= now() ORDER BY priority DESC, run_at, id LIMIT 1 FOR UPDATE SKIP LOCKED`],
    ['reaper', 'jobs_running_idx', `SELECT id FROM jobs WHERE status = 'running' AND lease_expires_at < now() ORDER BY lease_expires_at LIMIT 1000`],
    ['pruner', 'jobs_succeeded_idx', `SELECT id FROM jobs WHERE status = 'succeeded' AND finished_at < now() - interval '2 days' ORDER BY finished_at LIMIT 1000`],
  ])('the %s query uses %s', async (_name, index, sql) => {
    await finished(5_000, 'succeeded', '1 hour');
    await t.db.query('ANALYZE jobs');
    const { rows } = await t.db.query<{ 'QUERY PLAN': string }>(`EXPLAIN ${sql}`);
    expect(rows.map((r) => r['QUERY PLAN']).join('\n')).toContain(index);
  });
});

describe('idempotent enqueue with retention', () => {
  it('a job pruned between the conflicting insert and the lookup is enqueued again', async () => {
    await enqueue(t.db, { type: 'bench', idempotencyKey: 'k' });
    await t.db.query(`UPDATE jobs SET status = 'succeeded', finished_at = now() - interval '2 days'`);
    let pruned = false;
    // The pruner runs exactly between the insert that found the key taken and the lookup.
    const racing = new Proxy(t.db, {
      get(target, prop) {
        const v = Reflect.get(target, prop, target) as unknown;
        if (prop !== 'query') return typeof v === 'function' ? v.bind(target) : v;
        return async (sql: string, params: unknown[]) => {
          if (!pruned && typeof sql === 'string' && sql.startsWith('SELECT * FROM jobs WHERE queue = $1 AND idempotency_key')) {
            pruned = true;
            await pruneAll(target, keep);
          }
          return target.query(sql, params);
        };
      },
    });
    const again = await enqueue(racing, { type: 'bench', idempotencyKey: 'k' });
    expect(pruned).toBe(true);
    expect(again.created).toBe(true);
    expect(await jobs()).toBe(1);
  });
});
