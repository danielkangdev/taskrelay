/**
 * The same crash test on TaskRelay and pg-boss at the same time: 4 workers each,
 * the same report jobs arriving at the same times, and the same workers
 * killed in the same seconds, each in the middle of a job.
 *
 *   node compare/run.mjs                  equal settings, 150 jobs, 5 kills
 *   PROFILE=defaults node compare/run.mjs  out-of-the-box settings, 40 jobs, 3 kills
 */
import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import pg from 'pg';
import { PgBoss } from 'pg-boss';
import { bossOptions, equal, queueOptions } from './pgboss-options.mjs';

const JOBS = equal ? 150 : 40;
const EVERY_MS = 420; // about two thirds of what 4 workers can do
const KILLS = equal ? [[6, 2], [14, 4], [22, 1], [30, 3], [38, 2]] : [[3, 2], [6, 4], [9, 1]]; // second, worker
const DOWN_S = 5;
const url = 'postgres://taskrelay:taskrelay@127.0.0.1:55433/taskrelay';
const env = { ...process.env, PROFILE: equal ? 'equal' : 'defaults', LEASE_MS: equal ? '10000' : '30000', REAPER_INTERVAL_MS: equal ? '1000' : '5000' };
const dir = new URL('.', import.meta.url);
const exec = promisify(execFile);
const compose = (...a) => exec('docker', ['compose', ...a], { env, cwd: dir });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SYSTEMS = [['TaskRelay', 'taskrelay'], ['pg-boss', 'pgboss']];
const workers = SYSTEMS.flatMap(([, s]) => [1, 2, 3, 4].map((i) => `${s}-${i}`));

await compose('rm', '-sf', ...workers, 'postgres');
await compose('up', '-d', '--wait', 'postgres', 'grafana');
await compose('run', '--rm', '-T', 'taskrelay-1', 'node', 'dist/src/main.js', 'seed');
const db = new pg.Pool({ connectionString: url, max: 6 });
const boss = new PgBoss({ connectionString: url, ...bossOptions, supervise: false });
await boss.start();
await boss.createQueue('report', queueOptions);
await db.query(await readFile(new URL('schema.sql', dir), 'utf8'));
await compose('up', '-d', ...workers);

const payload = (i) => ({ tenant_id: i + 1, period: '2025-01', simulate_ms: 700 + ((i * 37) % 800) });
const t0 = Date.now() + 9000; // everyone is connected and waiting by then
await db.query(`INSERT INTO demo.events SELECT to_timestamp($1 / 1000.0), s, 'worker-' || i, 'up' FROM unnest(ARRAY['TaskRelay', 'pg-boss']) s, generate_series(1, 4) i`, [t0]);
console.log(JSON.stringify({ start: t0 }));
const arrivals = (async () => {
  for (let i = 0; i < JOBS; i++) {
    await sleep(t0 + i * EVERY_MS - Date.now());
    await Promise.all([
      db.query(`WITH j AS (INSERT INTO jobs (type, payload) VALUES ('report', $1) RETURNING queue) SELECT pg_notify('jobs_' || queue, '') FROM j`, [payload(i)]),
      boss.send('report', payload(i)),
    ]);
  }
})();

async function kill(system, service, n) {
  // The job this worker started last, if it is still running. Wait for one that has just begun.
  const held = async (maxAge) => (await db.query(
    `SELECT r.job_id FROM (SELECT * FROM demo.runs WHERE system = $1 AND worker = $2 ORDER BY started_at DESC LIMIT 1) r
     JOIN demo.jobs j ON j.system = $1 AND j.id = r.job_id AND j.running WHERE now() - r.started_at < $3 * interval '1 ms'`,
    [system, `worker-${n}`, maxAge])).rows[0]?.job_id;
  while (!(await held(150))) await sleep(30);
  await exec('docker', ['kill', '-s', 'KILL', `taskrelay-compare-${service}-${n}-1`]);
  await db.query(`INSERT INTO demo.events VALUES (clock_timestamp(), $1, $2, 'killed', $3)`, [system, `worker-${n}`, await held(60_000)]);
  console.log(`${((Date.now() - t0) / 1000).toFixed(1)}s killed ${system} worker-${n}`);
  await sleep(DOWN_S * 1000);
  await exec('docker', ['start', `taskrelay-compare-${service}-${n}-1`]);
  await db.query(`INSERT INTO demo.events VALUES (clock_timestamp(), $1, $2, 'up')`, [system, `worker-${n}`]);
}
const kills = KILLS.map(async ([s, n]) => {
  await sleep(t0 + s * 1000 - Date.now());
  await Promise.all(SYSTEMS.map(([system, service]) => kill(system, service, n)));
});

const finished = {};
const limit = t0 + (equal ? 4 : 20) * 60_000;
while (Object.keys(finished).length < 2 && Date.now() < limit) {
  await sleep(500);
  const { rows: r } = await db.query(`SELECT system, count(*) FILTER (WHERE done OR failed)::int AS n FROM demo.jobs GROUP BY system`);
  for (const { system, n } of r) {
    if (n < JOBS || finished[system]) continue;
    finished[system] = (Date.now() - t0) / 1000;
    console.log(`${finished[system].toFixed(1)}s ${system} finished`);
  }
}
await Promise.all([arrivals, ...kills]);
const q = async (sql) => (await db.query(sql)).rows;
const result = {
  profile: env.PROFILE, at: new Date(t0).toISOString(), jobs: JOBS, kills: KILLS.length, finished_s: finished,
  totals: await q(`SELECT system, count(*)::int AS jobs, count(*) FILTER (WHERE done)::int AS done, count(*) FILTER (WHERE failed)::int AS failed,
     (SELECT count(*)::int FROM demo.runs r WHERE r.system = j.system) AS runs,
     (SELECT count(*)::int FROM demo.reports r WHERE r.system = j.system) AS reports FROM demo.jobs j GROUP BY system ORDER BY system`),
  recoveries: await q(`SELECT system, worker, extract(epoch FROM resumed_at - killed_at)::float AS seconds FROM demo.recoveries ORDER BY killed_at, system`),
};
console.log(JSON.stringify(result, null, 1));
await mkdir(new URL('results/', dir), { recursive: true });
await writeFile(new URL(`results/${env.PROFILE}-${t0}.json`, dir), JSON.stringify(result, null, 2) + '\n');
await boss.stop({ graceful: false });
await db.end();
await compose('stop', '-t', '1', ...workers);
