CREATE SCHEMA pb;
CREATE TABLE pb.job_runs (id bigserial PRIMARY KEY, job_id uuid NOT NULL, worker_id text NOT NULL, attempt int NOT NULL, started_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE pb.reports (id bigserial PRIMARY KEY, job_id uuid NOT NULL, report_key text NOT NULL UNIQUE, payload jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
CREATE SCHEMA demo;
-- Written by run.mjs at each docker kill and restart.
CREATE TABLE demo.events (at timestamptz NOT NULL, system text NOT NULL, worker text NOT NULL, event text NOT NULL, job_id uuid);
-- One shape for both systems, read straight from their own tables.
CREATE VIEW demo.jobs AS
  SELECT 'TaskRelay' AS system, id, status = 'succeeded' AS done, status = 'running' AS running, status = 'dead' AS failed, finished_at FROM public.jobs
  UNION ALL
  SELECT 'pg-boss', id, state = 'completed', state = 'active', state = 'failed', completed_on FROM pgboss.job WHERE name = 'report';
CREATE VIEW demo.runs AS
  SELECT 'TaskRelay' AS system, job_id, left(worker_id, 8) AS worker, attempt, started_at FROM public.job_runs
  UNION ALL SELECT 'pg-boss', job_id, worker_id, attempt, started_at FROM pb.job_runs;
CREATE VIEW demo.reports AS
  SELECT 'TaskRelay' AS system, report_key FROM public.reports UNION ALL SELECT 'pg-boss', report_key FROM pb.reports;
-- Each job a killed worker was holding, and when somebody started it again.
CREATE VIEW demo.recoveries AS
  SELECT e.system, e.worker, e.job_id, e.at AS killed_at,
         (SELECT min(r.started_at) FROM demo.runs r WHERE r.system = e.system AND r.job_id = e.job_id AND r.started_at > e.at) AS resumed_at
  FROM demo.events e WHERE e.event = 'killed' AND e.job_id IS NOT NULL;
CREATE VIEW demo.worker_states AS
  SELECT system, worker, started_at AS at, CASE WHEN attempt = 1 THEN 'up' ELSE 'redoing a lost job' END AS state FROM demo.runs
  UNION ALL SELECT system, worker, at, event FROM demo.events
  UNION ALL SELECT r.system, r.worker, j.finished_at, 'up' FROM demo.runs r JOIN demo.jobs j ON j.system = r.system AND j.id = r.job_id
    WHERE r.attempt > 1 AND j.done;
