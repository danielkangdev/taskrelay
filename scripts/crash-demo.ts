/**
 * npm run demo:crash: SIGKILL a worker in the middle of a job and watch the job
 * come back. Runs in its own compose project (own containers and volume), which
 * is removed at the end. The README GIF is a recording of this script.
 */
import { execFileSync } from 'node:child_process';
import { createPool } from '../src/db/pool.js';
import { enqueue } from '../src/queue/enqueue.js';

const JOBS = 40;
const WORK_MS = 1_000;
const LEASE_MS = 5_000;
const env = {
  ...process.env,
  WORKER_CONCURRENCY: '1',
  LEASE_MS: String(LEASE_MS),
  REAPER_INTERVAL_MS: '1000',
  TASKRELAY_FAULTS: '',
};
const FILES = ['-p', 'taskrelay-crash-demo', '-f', 'docker-compose.yml', '-f', 'docker/crash-demo.yml'];
const docker = (...args: string[]) =>
  execFileSync('docker', args, { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const compose = (...args: string[]) => docker('compose', ...FILES, ...args);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

console.log('starting postgres and 4 workers ...');
compose('up', '-d', '--build', '--wait', '--scale', 'worker=4', 'postgres', 'worker');
const db = createPool('postgres://taskrelay:taskrelay@localhost:55432/taskrelay', 4);

try {
  // Worker ids start with the container's short id; show "worker-2" instead.
  const names = new Map(
    docker('ps', '--filter', 'label=com.docker.compose.project=taskrelay-crash-demo', '--format', '{{.ID}} {{.Names}}')
      .split('\n')
      .map((l) => l.split(' ') as [string, string])
      .filter(([, n]) => n.includes('-worker-'))
      .map(([id, n]) => [id, n.replace(/^.*-(worker-\d+)$/, '$1')]),
  );
  const nameOf = (workerId: string | null) => names.get((workerId ?? '').slice(0, 12)) ?? '-';

  let t0 = Date.now();
  const log = (msg: string) => console.log(`\r\x1b[K[${((Date.now() - t0) / 1000).toFixed(1).padStart(4)}s] ${msg}`);
  const counts = async () =>
    (
      await db.query<{ queued: number; running: number; succeeded: number; dead: number }>(
        `SELECT count(*) FILTER (WHERE status = 'queued')::int AS queued,
                count(*) FILTER (WHERE status = 'running')::int AS running,
                count(*) FILTER (WHERE status = 'succeeded')::int AS succeeded,
                count(*) FILTER (WHERE status = 'dead')::int AS dead
         FROM jobs`,
      )
    ).rows[0]!;

  for (let i = 0; i < JOBS; i++) {
    const payload = { tenant_id: i + 1, period: '2025-01', simulate_ms: WORK_MS };
    await enqueue(db, { queue: 'default', type: 'report', payload });
  }
  t0 = Date.now();
  log(`enqueued ${JOBS} report jobs, 4 workers, lease ${LEASE_MS / 1000} s`);

  let victim: { id: string; by: string } | undefined;
  let state: 'before' | 'killed' | 'requeued' | 'rerun' | 'done' = 'before';
  for (;;) {
    const c = await counts();
    process.stdout.write(`\r\x1b[K  queued ${c.queued}  running ${c.running}  succeeded ${c.succeeded}  dead ${c.dead}`);

    if (state === 'before' && c.succeeded >= 4) {
      const [id, name] = [...names][1]!;
      docker('kill', '--signal', 'KILL', id);
      const held = await db.query<{ id: string }>(
        `SELECT id FROM jobs WHERE status = 'running' AND locked_by LIKE $1`,
        [`${id}-%`],
      );
      if (!held.rows[0]) throw new Error('the worker was killed between two jobs; run the demo again');
      victim = { id: held.rows[0].id, by: name };
      log(`\x1b[31mSIGKILL ${name}\x1b[0m while it runs job ${victim.id.slice(0, 8)}`);
      state = 'killed';
    } else if (victim && state !== 'done') {
      const { rows } = await db.query<{ status: string; attempts: number; locked_by: string | null }>(
        'SELECT status, attempts, locked_by FROM jobs WHERE id = $1',
        [victim.id],
      );
      const j = rows[0]!;
      if (state === 'killed' && j.status === 'queued') {
        log(`\x1b[33mlease expired\x1b[0m, reaper put job ${victim.id.slice(0, 8)} back in the queue`);
        state = 'requeued';
      } else if (state !== 'rerun' && j.status === 'running' && j.attempts === 2) {
        log(`\x1b[36m${nameOf(j.locked_by)}\x1b[0m picked up job ${victim.id.slice(0, 8)} (attempt 2)`);
        state = 'rerun';
      } else if (j.status === 'succeeded') {
        log(`\x1b[32mjob ${victim.id.slice(0, 8)} succeeded\x1b[0m`);
        state = 'done';
      }
    }
    if (c.queued + c.running === 0 && state === 'done') break;
    await sleep(100);
  }

  const c = await counts();
  const { rows } = await db.query<{ runs: number; reports: number; dup: number }>(
    `SELECT (SELECT count(*)::int FROM job_runs) AS runs,
            (SELECT count(*)::int FROM reports) AS reports,
            (SELECT count(*) - count(DISTINCT report_key) FROM reports)::int AS dup`,
  );
  const r = rows[0]!;
  console.log(`\r\x1b[K\njobs succeeded  ${c.succeeded} / ${JOBS}   lost ${JOBS - c.succeeded}`);
  console.log(`executions      ${r.runs}   (${r.runs - JOBS} re-run after the crash)`);
  console.log(`report rows     ${r.reports}   duplicates ${r.dup}`);
} finally {
  await db.end();
  compose('down', '-v', '--timeout', '1');
}
