/**
 * E6: partial indexes (migration 002) against the full indexes of 001, with
 * 0 or E6_BACKGROUND finished jobs already in the table.
 *
 * One invocation measures one setting (E6_INDEXES=old|new, E6_BACKGROUND=n),
 * so each step stays short; run the four settings interleaved, several times,
 * with E6_REP=1..N. Each run is its own file: e6_indexes_<idx>_<bg>_rN_<date>.json.
 *
 *  - throughput, claim time, WAL bytes per job: E6_JOBS bench(write) jobs,
 *    E6_WORKERS loops, claim batch 10, COMPLETE_BUFFER 0, run log on
 *  - size of every index on jobs after the run
 *  - time of the per-status count behind /metrics and /queues/:q/stats
 *  - prune rate: deleting the background jobs (all finished two days ago) with
 *    a one-day retention, for at most E6_PRUNE_S seconds
 *
 * "old" drops the partial indexes after migrating and recreates
 * jobs_claim_idx and jobs_lease_idx exactly as 001 defined them. The pruner
 * then has no index on finished_at, as before 002.
 */
import { pruneOnce } from '../src/queue/pruner.js';
import { enqueueMany } from '../src/queue/enqueue.js';
import {
  benchPool,
  duplicateExecutions,
  endAndWait,
  environment,
  percentile,
  resetJobs,
  resetStats,
  resultSuffix,
  round,
  runPool,
  topStatements,
  walBytesSince,
  walLsn,
  walStats,
  workerPool,
  writeResult,
} from './lib.js';

const INDEXES = process.env.E6_INDEXES === 'old' ? 'old' : 'new';
const BACKGROUND = Number(process.env.E6_BACKGROUND ?? 0);
const JOBS = Number(process.env.E6_JOBS ?? 20_000);
const WORKERS = Number(process.env.E6_WORKERS ?? 8);
const PRUNE_S = Number(process.env.E6_PRUNE_S ?? 60);
const COUNT_REPEATS = Number(process.env.E6_COUNT_REPEATS ?? 20);
const REP = Number(process.env.E6_REP ?? 1);

const db = benchPool(WORKERS + 10);

async function useIndexes(kind: 'old' | 'new'): Promise<void> {
  // An interrupted 'old' run can leave the old indexes behind; start from the migrated schema.
  await restoreIndexes();
  if (kind === 'new') return;
  await db.query(`DROP INDEX IF EXISTS jobs_queued_idx, jobs_running_idx, jobs_succeeded_idx, jobs_dead_idx`);
  await db.query('CREATE INDEX jobs_claim_idx ON jobs (queue, status, priority DESC, run_at, id)');
  await db.query('CREATE INDEX jobs_lease_idx ON jobs (status, lease_expires_at)');
}

async function restoreIndexes(): Promise<void> {
  // Leave the schema as the migrations define it, for whatever runs next.
  await db.query('DROP INDEX IF EXISTS jobs_claim_idx, jobs_lease_idx');
  await db.query(`CREATE INDEX IF NOT EXISTS jobs_queued_idx ON jobs (queue, priority DESC, run_at, id) WHERE status = 'queued'`);
  await db.query(`CREATE INDEX IF NOT EXISTS jobs_running_idx ON jobs (lease_expires_at) WHERE status = 'running'`);
  await db.query(`CREATE INDEX IF NOT EXISTS jobs_succeeded_idx ON jobs (finished_at) WHERE status = 'succeeded'`);
  await db.query(`CREATE INDEX IF NOT EXISTS jobs_dead_idx ON jobs (finished_at) WHERE status = 'dead'`);
}

const indexSizes = async () =>
  Object.fromEntries(
    (
      await db.query<{ name: string; bytes: string }>(
        `SELECT c.relname AS name, pg_relation_size(c.oid)::bigint AS bytes
         FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
         WHERE i.indrelid = 'jobs'::regclass ORDER BY 1`,
      )
    ).rows.map((r) => [r.name, Number(r.bytes)]),
  );

/** Median and p95 server-side time of a query, from EXPLAIN ANALYZE (no network). */
async function queryMs(sql: string, params: unknown[] = []): Promise<{ p50: number; p95: number; plan: string }> {
  const ms: number[] = [];
  let plan = '';
  for (let i = 0; i < COUNT_REPEATS; i++) {
    const { rows } = await db.query<{ 'QUERY PLAN': [{ 'Execution Time': number; Plan: { 'Node Type': string } }] }>(
      `EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`,
      params,
    );
    const p = rows[0]!['QUERY PLAN'][0];
    ms.push(p['Execution Time']);
    plan = JSON.stringify(p.Plan).match(/"Node Type":"[^"]+"(,"[^"]+":"[^"]+")*/g)?.slice(0, 4).join(' | ') ?? '';
  }
  return { p50: round(percentile(ms, 50), 3), p95: round(percentile(ms, 95), 3), plan };
}

await resetJobs(db);
try {
  await measure();
} finally {
  await restoreIndexes();
  await db.end();
}

async function measure(): Promise<void> {
  await useIndexes(INDEXES);
  if (BACKGROUND > 0) {
    await db.query(
      `INSERT INTO jobs (type, payload, status, attempts, started_at, finished_at, created_at, run_at)
       SELECT 'bench', '{}', 'succeeded', 1, t, t, t, t
       FROM generate_series(1, $1::int) g, LATERAL (SELECT now() - interval '2 days' - g * interval '1 ms' AS t) x`,
      [BACKGROUND],
    );
  }
  await enqueueMany(db, 'default', 'bench', JOBS, `'{"mode":"write"}'::jsonb`);
  await db.query('VACUUM ANALYZE jobs');
  await db.query('CHECKPOINT');
  const sizesBefore = await indexSizes();
  await resetStats(db);
  const lsn0 = await walLsn(db);
  const wdb = workerPool(WORKERS + 8);

  const r = await runPool(
    wdb,
    { concurrency: WORKERS, batchSize: 10, completeBuffer: 0, useNotify: true, pollIntervalMs: 1_000 },
    async (s) => (s.outcomes.succeeded ?? 0) >= JOBS,
    { pollMs: 25 },
  );
  await endAndWait(wdb, db);
  const walBytes = await walBytesSince(db, lsn0);
  const wal = await walStats(db);
  const { rows } = await db.query<{ secs: number }>(
    `SELECT extract(epoch FROM max(finished_at) - $1::timestamptz)::float8 AS secs FROM jobs WHERE finished_at > now() - interval '1 day'`,
    [r.dbStart],
  );
  const secs = rows[0]!.secs;
  const top = await topStatements(db);
  const dup = await duplicateExecutions(db);
  const sizesAfter = await indexSizes();

  const counts = {
    metrics_group_by_queue_status: await queryMs('SELECT queue, status, count(*) AS n FROM jobs GROUP BY queue, status'),
    queue_stats: await queryMs(
      `SELECT status, count(*) AS n,
              extract(epoch FROM now() - min(run_at) FILTER (WHERE status = 'queued' AND run_at <= now()))::float8
       FROM jobs WHERE queue = $1 GROUP BY status`,
      ['default'],
    ),
  };

  // Prune the background jobs (the bench jobs finished just now and are kept).
  let pruned = 0;
  const p0 = performance.now();
  const deadline = p0 + PRUNE_S * 1000;
  const retention = { succeededMs: 24 * 3_600_000, deadMs: 0 };
  while (BACKGROUND > 0 && performance.now() < deadline) {
    const n = await pruneOnce(db, retention, 1_000);
    if (n === 0) break;
    pruned += n;
  }
  const pruneS = (performance.now() - p0) / 1000;

  await writeResult(`e6_indexes_${INDEXES}_${BACKGROUND}_r${REP}${resultSuffix}`, {
    experiment: 'E6 partial vs full indexes',
    method:
      `${JOBS} bench(write) jobs, ${WORKERS} worker loops, claim batch 10, COMPLETE_BUFFER 0, run log on, with ` +
      `${BACKGROUND} succeeded jobs (finished 2 days ago) already in the table. Index sizes after VACUUM ANALYZE and ` +
      `after the run. Count queries: EXPLAIN ANALYZE execution time, ${COUNT_REPEATS} times each, after the run. ` +
      `Prune: pruneOnce(batch 1000, retention 1 day) until done or ${PRUNE_S} s.`,
    environment: await environment(db),
    indexes: INDEXES,
    background_jobs: BACKGROUND,
    rep: REP,
    jobs: JOBS,
    workers: WORKERS,
    seconds: round(secs, 2),
    throughput: round(JOBS / secs, 0),
    claim_ms: { p50: round(percentile(r.claimMs, 50)), p95: round(percentile(r.claimMs, 95)), p99: round(percentile(r.claimMs, 99)) },
    wal_bytes_per_job: round(walBytes / JOBS, 0),
    wal,
    index_bytes_before: sizesBefore,
    index_bytes_after: sizesAfter,
    count_query_ms: counts,
    prune: { deleted: pruned, seconds: round(pruneS, 2), jobs_per_s: pruned ? round(pruned / pruneS, 0) : null, finished: pruned === BACKGROUND },
    duplicates: dup.duplicates,
    db_cpu_cores: round(r.dbCpuMs / r.wallMs, 2),
    top_statements: top,
  });
  console.log(
    `indexes=${INDEXES} background=${BACKGROUND} rep=${REP}: ${round(JOBS / secs, 0)} jobs/s, claim p50 ` +
      `${round(percentile(r.claimMs, 50))} ms, ${round(walBytes / JOBS, 0)} WAL B/job, metrics count p50 ` +
      `${counts.metrics_group_by_queue_status.p50} ms, pruned ${pruned} in ${round(pruneS, 1)} s`,
  );
}
