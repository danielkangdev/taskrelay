/**
 * E5: batched completion. COMPLETE_BUFFER 0 (write each completion before the
 * next job, the E1 behaviour) against a buffer, at several worker counts, with
 * the run log on and off. Claim batch 10, bench(write) jobs.
 *
 * One invocation runs one repetition of every combination, in an order that
 * alternates between invocations, so slow drift of the machine (thermal,
 * background work) does not land on one setting. Run it several times with
 * E5_REP=1..N; each repetition is its own file (e5_completion_rN_<date>.json).
 *
 * Per job without batching: claim (1/10), run-log INSERT, handler INSERT,
 * completion UPDATE, each its own commit. With batching the completion UPDATE
 * is shared by every job finished while the previous flush was in progress.
 *
 * exec_ms is not reported: with the buffer on, the completion write is outside
 * the measured interval, so it would not be comparable with E1.
 */
import { enqueueMany } from '../src/queue/enqueue.js';
import {
  ActivitySampler,
  benchPool,
  endAndWait,
  duplicateExecutions,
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
  xactCommits,
} from './lib.js';

const JOBS = Number(process.env.E5_JOBS ?? 10_000);
const WORKERS = (process.env.E5_WORKERS ?? '1,8,32').split(',').map(Number);
const BUFFERS = (process.env.E5_BUFFERS ?? '0,100').split(',').map(Number);
const RUN_LOG = (process.env.E5_RUN_LOG ?? '1,0').split(',').map((v) => v === '1');
const BATCH = Number(process.env.E5_BATCH ?? 10);
const REP = Number(process.env.E5_REP ?? 1);

// Every other repetition reverses the order of the settings.
const order = <T>(xs: T[]) => (REP % 2 === 0 ? [...xs].reverse() : xs);

const db = benchPool(Math.max(...WORKERS) + 10);
const runs = [];

for (const workers of order(WORKERS)) {
  for (const runLog of order(RUN_LOG)) {
    for (const buffer of order(BUFFERS)) {
      await resetJobs(db);
      await enqueueMany(db, 'default', 'bench', JOBS, `'{"mode":"write"}'::jsonb`);
      await db.query('VACUUM ANALYZE jobs');
      await db.query('CHECKPOINT');
      await resetStats(db);
      const c0 = await xactCommits(db);
      const lsn0 = await walLsn(db);
      const wdb = workerPool(workers + 8);

      const sampler = new ActivitySampler();
      await sampler.start(100);
      const r = await runPool(
        wdb,
        { concurrency: workers, batchSize: BATCH, completeBuffer: buffer, runLog, useNotify: true, pollIntervalMs: 1_000 },
        async (s) => (s.outcomes.succeeded ?? 0) >= JOBS,
        { pollMs: 25 },
      );
      const activity = await sampler.stop();
      await endAndWait(wdb, db);
      const walBytes = await walBytesSince(db, lsn0);
      const wal = await walStats(db);
      // The server's own clock: from the pool's start to the last completion.
      const { rows } = await db.query<{ secs: number }>(
        `SELECT extract(epoch FROM max(finished_at) - $1::timestamptz)::float8 AS secs FROM jobs`,
        [r.dbStart],
      );
      const secs = rows[0]!.secs;
      const commitCount = (await xactCommits(db)) - c0;
      const dup = await duplicateExecutions(db);
      const statusRows = await db.query(`SELECT status, count(*)::int AS n FROM jobs GROUP BY status`);
      const run = {
        rep: REP,
        workers,
        batch: BATCH,
        complete_buffer: buffer,
        run_log: runLog,
        jobs: JOBS,
        seconds: round(secs, 2),
        throughput: round(JOBS / secs, 0),
        commits_per_job: round(commitCount / JOBS, 3),
        wal_bytes_per_job: round(walBytes / JOBS, 0),
        wal_syncs_per_job: round(wal.syncs! / JOBS, 3),
        claim_ms: { p50: round(percentile(r.claimMs, 50)), p95: round(percentile(r.claimMs, 95)) },
        db_cpu_cores: round(r.dbCpuMs / r.wallMs, 2),
        client_cpu_cores: round(r.clientCpuMs / r.wallMs, 2),
        backends_by_state: activity,
        wal,
        top_statements: await topStatements(db),
        // Counted from job_runs, so only measured with the run log on.
        duplicates: runLog ? dup.duplicates : null,
        statuses: Object.fromEntries(statusRows.rows.map((x) => [x.status, x.n])),
      };
      runs.push(run);
      console.log(
        `rep=${REP} workers=${workers} run_log=${runLog ? 'on' : 'off'} buffer=${buffer}: ${run.throughput} jobs/s, ` +
          `${run.commits_per_job} commits/job, ${run.wal_bytes_per_job} WAL B/job, ${run.wal_syncs_per_job} syncs/job, ` +
          `dup ${runLog ? dup.duplicates : 'not measured'}, db cpu ${run.db_cpu_cores}, client cpu ${run.client_cpu_cores}`,
      );
    }
  }
}

await writeResult(`e5_completion_r${REP}${resultSuffix}`, {
  experiment: 'E5 batched completion',
  method:
    `${JOBS} pre-inserted bench(write) jobs per run, claim batch ${BATCH}, skip_locked, worker loops in one process. ` +
    'Each combination of workers, run log and COMPLETE_BUFFER once per invocation, order reversed on even repetitions. ' +
    'Time = max(finished_at) - pool start, on the server clock. Worker loops use their own connections, closed ' +
    'before counters are read. Commits from pg_stat_database (includes the few monitoring queries of the harness); ' +
    'WAL bytes from the WAL insert position; WAL syncs from pg_stat_wal.',
  environment: await environment(db),
  runs,
});
await db.end();
