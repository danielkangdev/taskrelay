// The report job of src/worker/handlers/report.ts, run by pg-boss.
import os from 'node:os';
import pg from 'pg';
import { PgBoss } from 'pg-boss';
import { bossOptions, workOptions } from './pgboss-options.mjs';

const db = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
const boss = new PgBoss({ connectionString: process.env.DATABASE_URL, ...bossOptions });
boss.on('error', (e) => console.error(e.message));
await boss.start();
await boss.work('report', workOptions, async ([job]) => {
  const p = job.data;
  await db.query('INSERT INTO pb.job_runs (job_id, worker_id, attempt) VALUES ($1, $2, $3)', [job.id, os.hostname(), job.retryCount + 1]);
  const { rows } = await db.query(
    `SELECT count(*) AS orders, sum(amount) FILTER (WHERE status = 'paid') AS revenue,
            sum(amount) FILTER (WHERE status = 'refunded') AS refunded
     FROM orders WHERE tenant_id = $1 AND created_at >= to_date($2, 'YYYY-MM')
       AND created_at < to_date($2, 'YYYY-MM') + interval '1 month'`, [p.tenant_id, p.period]);
  await new Promise((r) => setTimeout(r, p.simulate_ms));
  await db.query('INSERT INTO pb.reports (job_id, report_key, payload) VALUES ($1, $2, $3) ON CONFLICT (report_key) DO NOTHING',
    [job.id, `${p.tenant_id}:${p.period}`, JSON.stringify(rows[0])]);
});
