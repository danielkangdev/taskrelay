# TaskRelay

[![CI](https://github.com/danielkangdev/taskrelay/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/danielkangdev/taskrelay/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![TypeScript 6](https://img.shields.io/badge/TypeScript-6-3178C6?logo=typescript&logoColor=white)](tsconfig.json)
[![Node.js 22](https://img.shields.io/badge/Node.js-22-5FA04E?logo=nodedotjs&logoColor=white)](package.json)
![PostgreSQL 16](https://img.shields.io/badge/PostgreSQL-16-4169E1?logo=postgresql&logoColor=white)
![Fastify 5](https://img.shields.io/badge/Fastify-5-000000?logo=fastify&logoColor=white)
[![Vitest](https://img.shields.io/badge/tests-Vitest-6E9F18?logo=vitest&logoColor=white)](tests)
![Prometheus](https://img.shields.io/badge/metrics-Prometheus-E6522C?logo=prometheus&logoColor=white)
[![Docker Compose](https://img.shields.io/badge/Docker-compose-2496ED?logo=docker&logoColor=white)](docker-compose.yml)

A PostgreSQL-backed background job system (TypeScript, Node.js 22, PostgreSQL 16) built to show that its correctness claims hold, with tests and measurements for each one. Concurrent workers never run the same job at the same time. Crashed workers' jobs come back. A worker that lost its lease can't overwrite the new owner. Re-executions don't duplicate writes.

```
POST /jobs ──► jobs table ──► N workers: claim (SKIP LOCKED) ─► heartbeat ─► run handler ─► complete (fenced by lease_token)
                   ▲                                                                              │
                   └──────────── reaper: expired lease → queued / dead ◄─────────── crash ────────┘
```

## Demo: kill a worker mid-job

![Terminal recording: worker-3 is killed with SIGKILL while running a job; its lease expires at 6.2 s, the job goes back to the queue, worker-2 runs it, and all 40 jobs succeed with no duplicate reports](docs/img/crash-demo.gif)

A recording of a real run, at real speed with the container start-up cut. The killed worker's job returns to the queue when its 5 s lease expires, then runs behind the jobs already waiting. Run it yourself with `npm ci && npm run demo:crash` (needs Docker; it uses its own containers and removes them at the end).

## Results at a glance

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/img/results-dark.svg">
  <img alt="Throughput grows from 283 to 3,052 jobs/s (batch 1) and 472 to 3,865 jobs/s (batch 10) from 1 to 64 workers; median wake-up latency is 447 ms with fixed polling, 148 ms with jitter, 3.3 ms with LISTEN/NOTIFY" src="docs/img/results-light.svg">
</picture>

Measured on a laptop with durable commits (`synchronous_commit=on`). In the chaos run, 43 workers were killed with SIGKILL across 10,000 jobs: none were lost or stuck, and no report row was duplicated. Method and full tables in [Results](#results).

## Architecture

```mermaid
flowchart LR
  client([client]) -- "POST /jobs<br/>Idempotency-Key" --> api[API<br/>Fastify + zod]
  api -- "INSERT … ON CONFLICT DO NOTHING<br/>+ pg_notify" --> pg[(PostgreSQL 16<br/>jobs · job_runs · reports · orders)]
  pg -. "NOTIFY jobs_&lt;queue&gt;" .-> listen
  subgraph worker["worker process (×N, docker compose --scale)"]
    listen[LISTEN connection] --> loops
    loops["worker loops<br/>claim → heartbeat → handler → complete"]
    reaper[reaper timer]
  end
  loops -- "claim: FOR UPDATE SKIP LOCKED<br/>writes: WHERE lease_token = $token" --> pg
  reaper -- "expired leases → queued / dead" --> pg
  api -- "/metrics /dead-letter /queues/:q/stats" --> client
```

### Job states

```mermaid
stateDiagram-v2
  [*] --> queued: enqueue
  queued --> running: claim (attempts+1, new lease_token)
  running --> succeeded: handler ok + fenced UPDATE
  running --> queued: handler failed, attempts < max (run_at = now + backoff)
  running --> dead: handler failed, attempts = max
  running --> queued: lease expired, attempts < max (reaper)
  running --> dead: lease expired, attempts = max (reaper)
  running --> queued: graceful-shutdown timeout (lease released)
  dead --> queued: POST /jobs/:id/retry (attempts reset)
  succeeded --> [*]
```

## Results

All numbers below were produced by the scripts in `bench/`. The E1-E4 tables are generated from `bench/results/*.json` by `npm run bench:report`. Every results file records its environment: CPU, memory, PostgreSQL version and settings, and whether it ran in Docker.

<!-- results:start -->

### E1 — throughput vs workers (100,000 jobs)

**Batch size 1** (jobs claimed per claim query)

| workers | jobs/s | total s | exec p50 / p95 ms | DB CPU (cores) | client CPU (cores) | avg backends in top wait states | jobs/s, sync_commit=off |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | **283** | 353.15 | 2.04 / 4.1 | 0.34 | 0.15 | IO:WALSync 0.86, CPU 0.09 | 933 |
| 2 | **427** | 234.26 | 3.22 / 4.55 | 0.58 | 0.21 | IO:WALSync 0.9, LWLock:WALWrite 0.41 | 1,267 |
| 4 | **720** | 138.8 | 3.51 / 5.44 | 1.06 | 0.3 | LWLock:WALWrite 1.62, IO:WALSync 0.91 | 1,580 |
| 8 | **965** | 103.63 | 5.31 / 7.67 | 1.95 | 0.46 | LWLock:WALWrite 4.12, CPU 1.31 | 2,126 |
| 16 | **1,364** | 73.32 | 7.94 / 10.11 | 3.33 | 0.69 | LWLock:WALWrite 9.36, CPU 2.25 | 2,783 |
| 32 | **2,654** | 37.68 | 8.02 / 11.09 | 5.27 | 0.89 | LWLock:WALWrite 17.71, CPU 3.44 | — |
| 64 | **3,052** | 32.76 | 14.89 / 20.53 | 5.79 | 1.01 | LWLock:WALWrite 21.61, CPU 3.07 | — |

**Batch size 10** (jobs claimed per claim query)

| workers | jobs/s | total s | exec p50 / p95 ms | DB CPU (cores) | client CPU (cores) | avg backends in top wait states | jobs/s, sync_commit=off |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | **472** | 211.97 | 1.82 / 2.79 | 0.29 | 0.14 | IO:WALSync 0.82, CPU 0.11 | 1,753 |
| 2 | **570** | 175.48 | 3.14 / 4.48 | 0.47 | 0.19 | IO:WALSync 0.88, LWLock:WALWrite 0.43 | 2,373 |
| 4 | **1,065** | 93.88 | 3.34 / 4.87 | 0.88 | 0.28 | LWLock:WALWrite 1.79, IO:WALSync 0.95 | 2,771 |
| 8 | **1,430** | 69.92 | 4.97 / 7.41 | 1.65 | 0.44 | LWLock:WALWrite 4.42, CPU 1.05 | 3,918 |
| 16 | **2,008** | 49.8 | 7.28 / 9.72 | 2.8 | 0.67 | LWLock:WALWrite 9.93, CPU 1.64 | 4,234 |
| 32 | **3,784** | 26.43 | 7.77 / 10.02 | 4.59 | 0.89 | LWLock:WALWrite 19.14, CPU 2.28 | — |
| 64 | **3,865** | 25.87 | 14.54 / 24.64 | 5.88 | 1.03 | LWLock:WALWrite 23.61, CPU 3.34 | — |

_Source: `bench/results/e1_throughput_2026-11-17.json` + `bench/results/e1_throughput_wide_2026-11-17.json`. PostgreSQL 16.16 (Debian 16.16-1.pgdg13+1) in Docker (no CPU limit, synchronous_commit=on), 12 vCPU / 7.6 GB visible to containers, 13th Gen Intel(R) Core(TM) i7-1365U; Windows 11 host, Docker Desktop (WSL2 VM); client and PostgreSQL share the VM._

### E2 — claim strategies (10,000 jobs, 8 workers; median of 3 runs)

| strategy | jobs/s | duplicate executions (all runs) | jobs run >1× | claim p95 ms | avg backends waiting on locks | jobs/s, sync_commit=off |
| --- | --- | --- | --- | --- | --- | --- |
| `naive` | **263** | 20,728 (20,728 / 20,835 / 20,566) | 9,524 | 8.75 | 1.25 | 619 |
| `for_update` | **632** | 0 (0 / 0 / 0) | 0 | 17.3 | 3.57 | 3,511 |
| `skip_locked` | **1,061** | 0 (0 / 0 / 0) | 0 | 3.04 | 0 | 3,282 |

_Source: `bench/results/e2_claim_strategies_2026-11-17.json`. PostgreSQL 16.16 (Debian 16.16-1.pgdg13+1) in Docker (no CPU limit, synchronous_commit=on), 12 vCPU / 7.6 GB visible to containers, 13th Gen Intel(R) Core(TM) i7-1365U; Windows 11 host, Docker Desktop (WSL2 VM); client and PostgreSQL share the VM._

### E3 — wake-up latency at low load (enqueue → start, poll interval 1 s)

| workers | mode | jobs | p50 ms | p95 ms | p99 ms | max ms |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | poll only, ±50% jitter | 326 | 593.2 | 1244.2 | 1375.2 | 1470.6 |
| 1 | LISTEN/NOTIFY + jittered poll | 313 | 3.4 | 13.2 | 14.8 | 17.5 |
| 1 | _poll only, fixed interval (before jitter)_ | 278 | 463.7 | 957.4 | 994.7 | 997.4 |
| 4 | poll only, ±50% jitter | 258 | 148 | 608.7 | 749.2 | 778.8 |
| 4 | LISTEN/NOTIFY + jittered poll | 284 | 3.3 | 13.5 | 14.8 | 15.4 |
| 4 | _poll only, fixed interval (before jitter)_ | 322 | 446.7 | 932.9 | 973.2 | 1000 |

_Source: `bench/results/e3_wakeup_2026-11-17.json`. PostgreSQL 16.16 (Debian 16.16-1.pgdg13+1) in Docker (no CPU limit, synchronous_commit=on), 12 vCPU / 7.6 GB visible to containers, 13th Gen Intel(R) Core(TM) i7-1365U; Windows 11 host, Docker Desktop (WSL2 VM); client and PostgreSQL share the VM._ _Fixed-interval rows: `bench/results/e3_wakeup_nojitter_2026-11-17.json`._

### E4 — chaos: SIGKILL random workers (10,000 report jobs, 8 worker containers)

| metric | value |
| --- | --- |
| run time | 154.4 s |
| workers killed (`docker kill -s KILL`) | 43 (39 while holding a job) |
| jobs succeeded / dead / stuck running | 10,000 / 0 / **0** |
| executions / distinct jobs | 10,040 / 10,000 |
| duplicate executions (at-least-once) | **40** (40 jobs) |
| `reports` rows / succeeded jobs | 10,000 / 10,000 |
| duplicate report rows | **0** |
| re-executions whose INSERT was absorbed by ON CONFLICT | 1 |
| succeeded jobs missing a report | 0 |

_Source: `bench/results/e4_chaos_2026-11-17.json`. 10000 report jobs (simulate_ms=100), 8 worker containers x 1 loop, lease 5000 ms, reaper every 1 s. Every 2-4 s a random running worker container is killed with `docker kill --signal KILL` and restarted 1 s later._

<!-- results:end -->

### What the numbers show

**E1: the bottleneck is commit latency (WAL flush). CPU and lock contention are not the limit.** Each job costs 4 commits: claim, run-log insert, report insert, complete.
- With 1 worker, PostgreSQL does exactly **3.99 WAL fsyncs per job**, and the backend spends 86% of its sampled time in `IO:WALSync`. Throughput is about 1 / (4 × fsync latency).
- Adding workers helps because of **group commit**: concurrent commits share one flush. Fsyncs per job fall from 3.99 (1 worker) to 1.17 (8), 0.38 (32) and 0.31 (64). The dominant wait shifts to `LWLock:WALWrite`, which means "queued behind the flush in progress". That is why 16→32 workers nearly doubles throughput while per-job latency stays flat (p50 7.9 → 8.0 ms).
- Batching the claim (batch 10) removes most of a commit per job: +67% at 1 worker (283 → 472).
- Turning `synchronous_commit` off for the benchmark connections (a diagnostic, not a recommendation) gives 3.3–3.7× at 1 worker. The WAL wait states disappear from `pg_stat_activity`, which confirms the cause.
- DB CPU never exceeds 5.9 of 12 cores, and `Lock:*` waits are ≈ 0 throughout. `pg_stat_statements` shows the claim statement averaging 0.45 ms of execution. The rest of each job's ~8 ms is waiting for commits.

**The knee is at about 32 workers.** With batch 10, 32 → 64 workers adds 2% throughput (3,784 → 3,865) while p95 execution time goes from 10 to 25 ms. With batch 1 the same step adds 15%, again with latency doubling. At 64 workers a second limit appears. All loops live in one Node.js process, which is pinned at 1.0 core, and backends spend time in `Client:ClientRead`, meaning they wait on the client. Going further needs more worker *processes* (`docker compose up --scale worker=N`) and fewer commits per job, not more loops.

**E2: `naive` is wrong, `for_update` is slow, `skip_locked` is both correct and fastest.**
- `naive` executed 10,000 jobs about 30,700 times: **~20,700 duplicate executions, and about 95% of jobs ran more than once**, consistently across 3 runs. It was also the slowest, because it does the extra work twice and its UPDATEs pile onto the same row. The lease-token fence rejected all ~20,700 losing completions (`stale_completion`), so job *state* stayed consistent. The *side effects* still ran about 3× each. Fencing alone does not fix a broken claim.
- `for_update` never duplicated, but on average 3.6 of 8 backends were blocked on a row lock. Claim p95 was 17 ms vs 3 ms, and throughput 40% lower (632 vs 1,061 jobs/s).
- **Unexpected:** with `synchronous_commit=off`, `for_update` and `skip_locked` are indistinguishable. Paired runs differed by −7%, +4% and +7%, within run-to-run noise, and lock waiters dropped to 0.4. The reason is that under `FOR UPDATE` a waiter is blocked for as long as the lock holder's transaction lasts. With durable commits that includes a WAL flush, and with async commit it lasts microseconds. So the advantage of `SKIP LOCKED` scales with the length of the claim transaction. It matters most exactly when commits are slow, or when the claim is part of a longer transaction.

**E3: NOTIFY cuts pickup latency by more than 100×. Poll jitter matters once there are several pollers.**
- LISTEN/NOTIFY: p50 3–4 ms vs 450–600 ms for polling.
- With a fixed 1 s interval, 4 pollers were no better than 1 (p50 447 vs 464 ms). The loops start together and each sleeps exactly one interval after an empty claim, so they stay in phase forever and poll at the same instant.
- With ±50% jitter (now the default), the 4 loops drift apart and act like a 4× faster poller: p50 148 ms, p95 609 ms, about 3× better.
- The cost falls on a lone poller: p50 rises from 464 to 593 ms and the worst case goes from 1.0 s to 1.5 s, because a random arrival is more likely to land in a long gap.
- With NOTIFY on, the default, polling only covers missed notifications and delayed `run_at`, and the jitter is invisible: 3.3–3.4 ms p50.

**E4: at-least-once happened, and idempotency held.**
- 43 SIGKILLs left 0 jobs stuck. Every job succeeded, and 40 jobs ran twice.
- `reports` has exactly one row per succeeded job. Note that "0 duplicate report rows" is guaranteed by the `UNIQUE (report_key)` constraint, so the meaningful checks are that rows equal succeeded jobs and that no succeeded job is missing its report.
- Only **1** re-execution actually collided with an earlier attempt's report. The simulated work sits *before* the write, so few kills landed in the narrow write→complete window. That window is covered deterministically by test 4, where fault injection crashes exactly there.

### E5 and E6 — batched completion and partial indexes

Measured on 19 December 2026 on the same laptop (files are dated in UTC). Medians over repetitions, with the range of single runs in brackets. These tables are not produced by `bench:report`.

**E5: batched completion.** 10,000 jobs per run, claim batch 10, 5 repetitions with the order reversed on every other one. "Gain" is the range of the paired ratios within a repetition.

| workers | run log | jobs/s, `COMPLETE_BUFFER=0` | jobs/s, `COMPLETE_BUFFER=100` | gain | commits per job |
| --- | --- | --- | --- | --- | --- |
| 1 | on | 383 [286–431] | 422 [388–515] | 1.01–1.36× | 3.13 → 3.13 |
| 8 | on | 1,390 [1,350–1,442] | **1,858** [1,769–1,978] | 1.28–1.40× | 3.11 → 2.31 |
| 32 | on | 2,773 [2,369–2,824] | **3,982** [3,717–4,231] | 1.40–1.57× | 3.12 → 2.16 |
| 1 | off | 534 [415–643] | 660 [587–788] | 1.23–1.41× | 2.13 → 2.12 |
| 8 | off | 1,861 [1,683–2,081] | **3,339** [2,772–3,502] | 1.63–1.79× | 2.11 → 1.21 |
| 32 | off | 3,778 [3,558–4,494] | **6,764** [6,486–8,761] | 1.69–1.96× | 2.12 → 1.14 |

Batching removes almost one commit per job, so it pays off once several workers finish jobs during the same flush. One worker has nothing to share a commit with; its smaller gain comes from not waiting for the write. Claiming one job at a time (E2, 8 workers, 3 repetitions) showed little difference with `skip_locked`: 964 jobs/s without batching, 1,068 with it, and the ranges overlap.

**What it costs (E4 with batching).** With 240,000 very short jobs and 4 loops per worker container, 43 kills caused 126 re-runs with batching and 41 kills caused 65 without it. No job was lost or stuck and no report row was duplicated. With the original 100 ms jobs both settings gave 34 re-runs from 38 kills. One run per setting, so read the re-run counts as examples.

**E6: partial indexes.** 20,000 jobs, 8 workers, with 1,000,000 finished jobs already in the table, 3 repetitions.

| | full indexes (001) | partial indexes (002) |
| --- | --- | --- |
| claim, lease and cleanup indexes after the run | 134 MB | 42 MB, of which 41 MB is the cleanup index |
| WAL per job | 3,680 bytes | 3,368 bytes |
| deleting finished jobs | 4,026 jobs/s [3,022–4,729], stopped after 60 s | **91,937 jobs/s** [84,896–101,056], all of them in 10–12 s |
| jobs/s | 1,059 [839–1,120] | 1,142 [908–1,262] |
| status counts for `/metrics`, p50 | 122 ms [119–138] | 127 ms [115–130] |

The clear win is cleanup, about 20 times faster, because the pruner finds its rows through an index instead of scanning. Job throughput did not change measurably: the ranges overlap here, and with an empty table they are wider than any difference.

**Batching off, compared with the version before these features** (batch 10, 10,000 jobs): 383, 1,158 and 2,646 jobs/s before and 367, 1,390 and 2,812 after, with 1, 8 and 32 workers. Single runs varied by up to a factor of two, so this shows no slowdown but could not detect a small one. One of the five runs of the new version is missing: the benchmark's activity sampler was closed in the middle of a query and crashed. That is fixed.

_Sources: `bench/results/e5_completion_r*`, `e6_indexes_*`, `e4_chaos_buffer*`, `e2_claim_strategies_buffer*` and `e1_throughput_regress_*`, all `_2026-12-20.json`._

## Quick start

Requirements: Docker (with compose v2) and Node.js ≥ 22.12.

```bash
npm ci
npm run demo          # postgres + api + 4 workers, enqueue 1,000 report jobs via HTTP, print stats + /metrics
```

Or step by step:

```bash
docker compose up -d --build --scale worker=4      # postgres, api on :3000, 4 worker containers
curl -X POST localhost:3000/jobs -H 'content-type: application/json' -H 'Idempotency-Key: r-1-2025-01' \
     -d '{"type":"report","payload":{"tenant_id":1,"period":"2025-01"}}'
curl localhost:3000/jobs/<id>
curl localhost:3000/queues/default/stats
curl localhost:3000/dead-letter
curl -X POST localhost:3000/jobs/<id>/retry
curl localhost:3000/metrics
```

Tests run against a real PostgreSQL (database `taskrelay_test`, created by `docker/initdb.sql`):

```bash
npm run db:up && npm test        # or: npm run lint && npm run typecheck && npm test
```

| endpoint | purpose |
| --- | --- |
| `POST /jobs` | enqueue `{type, payload, queue?, priority?, max_attempts?, delay_ms?}`; optional `Idempotency-Key` header → `201` new / `200` existing |
| `GET /jobs/:id` | job state, attempts, last_error, lease |
| `GET /queues/:queue/stats` | counts per status, age of the oldest runnable job |
| `GET /dead-letter?queue=&limit=` | dead jobs with `last_error` and `attempts` |
| `POST /jobs/:id/retry` | dead → queued with a fresh attempt budget (`409` if not dead) |
| `GET /metrics` | Prometheus. API: queue depth per status (`status="dead"` = DLQ size). Each worker process also serves `:9100/metrics`: wait and execution time histograms, outcomes (succeeded / retried / dead), `stale_completion`, expired leases |
| `GET /schedules` | all periodic schedules with `next_run_at` and `last_enqueued_at` |
| `PUT /schedules/:name` | create or replace `{cron, type, payload, queue?, priority?, max_attempts?, enabled?}`; cron is 5 fields, UTC |
| `DELETE /schedules/:name` | `204`, or `404` if absent; jobs it already enqueued are kept |
| `GET /health` | DB round-trip |

Worker settings (env): `WORKER_CONCURRENCY`, `WORKER_BATCH_SIZE`, `LEASE_MS` (default 30 s), `HEARTBEAT_MS` (default lease/3), `POLL_INTERVAL_MS`, `REAPER_INTERVAL_MS`, `SHUTDOWN_TIMEOUT_MS`, `USE_NOTIFY`, `RUN_LOG`, `BACKOFF_BASE_MS`, `BACKOFF_CAP_MS`, `METRICS_PORT` (9100), `TASKRELAY_FAULTS`, and:

| setting | default | meaning |
| --- | --- | --- |
| `COMPLETE_BUFFER` | `0` (off) | finished jobs per process whose "succeeded" write may still be pending; their writes are batched (see below) |
| `SCHEDULER_INTERVAL_MS` | `1000` | how often the process looks for due schedules; `0` = no scheduler in this process |
| `PRUNE_INTERVAL_MS` | `60000` | how often the process runs the pruner; `0` = no pruner in this process |
| `RETAIN_SUCCEEDED_MS` | `0` (keep forever) | delete `succeeded` jobs (and their run log) this long after they finished |
| `RETAIN_DEAD_MS` | `0` (keep forever) | the same for `dead` jobs |

## How it works

| mechanism | implementation | proven by |
| --- | --- | --- |
| claim | one statement: `WITH next AS (SELECT id … WHERE status='queued' AND run_at<=now() ORDER BY priority DESC, run_at, id LIMIT $n FOR UPDATE SKIP LOCKED) UPDATE jobs … SET status='running', attempts+1, lease_token=gen_random_uuid(), lease_expires_at=now()+lease` ([claim.ts](src/queue/claim.ts)) | test 1, E2 |
| lease + heartbeat | worker extends `lease_expires_at` every lease/3 for every job it holds, matched on `lease_token` | test 7 |
| reaper | `running` with expired lease → `queued` (or `dead` if out of attempts), `SKIP LOCKED` so every worker can run it | test 2, E4 |
| fencing | complete / fail / heartbeat / release all `WHERE id=$1 AND lease_token=$2 AND status='running'`; 0 rows ⇒ `taskrelay_stale_completion_total` +1 | test 3 |
| retries | `run_at = now() + min(base·2^(attempt-1), cap)` with equal jitter (½ fixed, ½ random); `attempts ≥ max_attempts` ⇒ `dead` | test 5 |
| enqueue idempotency | `UNIQUE (queue, idempotency_key)` + `ON CONFLICT DO NOTHING`, then return the existing row | test 6 |
| execution idempotency | report write is `INSERT … ON CONFLICT (report_key) DO NOTHING`, committed **separately** from the "succeeded" UPDATE | test 4, E4 |
| wake-up | `pg_notify('jobs_<queue>')` in the enqueue statement; one `LISTEN` connection per process wakes idle loops; polling stays as fallback | test 9, E3 |
| graceful shutdown | SIGTERM/SIGINT → stop claiming, finish in-flight jobs, release unstarted batched jobs; on timeout release leases | test 8 |
| dead-letter queue | `GET /dead-letter`, `POST /jobs/:id/retry` | test 5 |
| batched completion (`COMPLETE_BUFFER` > 0) | one completer per process writes finished jobs in one `UPDATE`, each row fenced by its own `lease_token`; loops go on to the next job meanwhile; buffered jobs keep their heartbeat; `add()` blocks when the buffer is full ([completer.ts](src/queue/completer.ts)) | test 10 |
| periodic jobs | `schedules.next_run_at`; a scheduler locks a due row `FOR UPDATE SKIP LOCKED`, enqueues the job and advances `next_run_at` in one transaction; every worker process runs it, no leader ([schedules.ts](src/queue/schedules.ts)) | test 11 |
| retention | batches of 1,000 per transaction: `SELECT … FOR UPDATE SKIP LOCKED` on old finished jobs, delete their run log and the jobs ([pruner.ts](src/queue/pruner.ts)); off unless configured | test 12 |
| partial indexes | the claim, reaper and pruner indexes contain only `queued`, `running`, `succeeded` / `dead` rows respectively ([002](migrations/002_retention_and_schedules.sql)) | `partial indexes` tests |

Each mechanism added in migration 002 and in the completer was checked by removing it and seeing the matching test fail; the list is in [docs/mutation-checks.md](docs/mutation-checks.md).

Fault injection ([faults.ts](src/faults.ts)) is inert unless `TASKRELAY_FAULTS` is set, e.g. `crash_after_write@1` (crash on attempt 1 only), `handler_throws:0.2`, `crash_before_complete`, `hang_without_heartbeat`.

## Design decisions

**Why PostgreSQL instead of Redis or RabbitMQ.** The jobs and the data they produce live in the same database, so enqueueing can be part of a business transaction: the job exists if and only if the transaction that created it committed. A job's state is one row you can query with SQL: dead letters, stuck leases, per-tenant backlog. There is no second system to operate or keep consistent with the first. The cost is throughput. Every state change is a durable commit, and the ceiling is set by WAL flushing (E1), not by a broker's in-memory queue. At the few-thousand-jobs-per-second scale of report generation that is the right trade.

**Why `FOR UPDATE SKIP LOCKED`.** Claiming must be atomic and concurrent at the same time. `naive` (read, then update by id) is not atomic: in E2 most jobs were executed more than once. Plain `FOR UPDATE` is atomic but serialises every claimer on the head-of-queue row, and E2 shows backends waiting on row locks. `SKIP LOCKED` lets each claimer take the next row nobody holds, in a single statement.

**Why a `lease_token`, when `locked_by` already exists.** A lease can expire while its worker is still alive: a GC pause, a network partition, a slow handler that missed heartbeats. The job is then re-claimed, and the old worker ("zombie") eventually finishes and tries to report. `locked_by` doesn't help, because a restarted container can come back with the same hostname and PID. A random token minted on every claim is a fencing token: every write is conditioned on it, so the zombie's UPDATE matches 0 rows and the new owner's state is never overwritten (test 3). Fencing protects the queue's own state. Protecting side effects is the handler's job, which is the next point.

**Why the report write and "mark succeeded" are separate transactions.** In a single transaction, the "wrote it but crashed before marking it done" case could not happen for this handler, and the idempotency test would prove nothing. Real handlers often call things outside the database (S3, email, a payment API) that cannot join the transaction, so the system has to stay correct when the two are split. Splitting them on purpose makes the at-least-once window real, and test 4 and E4 show that `ON CONFLICT (report_key) DO NOTHING` closes it.

**At-least-once plus idempotency.** The queue guarantees that every job runs to completion at least once, as long as some worker survives. It does not guarantee exactly once. A crash after the side effect but before the acknowledgement means the job runs again. E4 measures how often that happens under SIGKILL chaos. "Exactly-once effects" come from making each effect idempotent with a business key (`report_key`), not from the queue. That is cheaper and more honest than distributed transactions.

**Batched completion, and what it costs.** Without batching, a worker loop waits for each finished job's own commit before it claims the next one; that commit is one of about four per job (E1). With `COMPLETE_BUFFER` > 0 the loop hands the finished job to the process's completer and claims the next one. The completer has at most one write in flight and no timer: jobs that finish during a flush form the next batch, so a quiet queue still completes each job at once and batches grow only when commits are slow. This is the flush pipelining of Aether (Johnson et al., VLDB 2010): threads go on with other work while one flush makes many commits durable, and a commit is reported only once it is durable, which here means `onJobDone` and the `succeeded` count only after the write. The price is the crash window. A job that finished but was not yet written is still `running` in the database, and if the process dies it runs again after its lease. Without batching that window is one job per loop; with it, at most `COMPLETE_BUFFER` plus one per loop, which is why `add()` blocks when the buffer is full (test 10 kills a process with a full buffer and counts the re-runs). Heartbeats and completion batches lock rows in id order, otherwise they deadlock. A flush that fails is retried; if it had in fact committed, the retry recognises the rows by their lease token and `succeeded`. A job whose flushes failed three times is written on its own, so one row that always fails cannot hold back the others. Graceful shutdown writes the buffer first; on shutdown timeout the completer stops waiting for its write, the loops end and stop heartbeating, and finished jobs are left to their lease rather than requeued. In E5 batching gave 1.3-1.6 times the throughput with 8 or 32 workers. The default is still `0`, because more jobs run again after a crash; turn it on when handlers are idempotent and throughput matters.

**Periodic jobs without a leader.** One job per tick follows from two things in one transaction: the row lock on the schedule, and moving `next_run_at` forward in the same commit as the job insert. A second scheduler either skips the locked row or, after the first commits, finds `next_run_at` already in the future. A scheduler that dies before commit leaves the tick due (test 11 terminates its backend mid-transaction). Per-tick idempotency keys were considered and dropped: the lock already gives the guarantee, and the keys would have needed a dedup window. If no process ran for a while, the missed ticks become one job and the schedule continues from now; there is no burst of old jobs and no overlap policy (a slow job and the next tick can run at the same time). Re-sending an unchanged schedule on deploy keeps a tick that is already due.

**Retention is opt-in.** Deleting a `succeeded` job also frees its idempotency key, so a client that retries an old request after the job was pruned creates a new job: retention is the dedup window. That is a decision for whoever runs the system, so nothing is deleted unless `RETAIN_SUCCEEDED_MS` or `RETAIN_DEAD_MS` is set. The pruner works in batches of 1,000 so no transaction holds back vacuum for long, and `SKIP LOCKED` lets every process run it and leaves alone a dead job that is being retried at that moment.

**Partial indexes.** In 001 the claim and lease indexes held every job ever run, and every state change wrote to them. After 002 each index holds only the rows its query can return. Migration 002 locks `jobs` against reads as well as writes until it commits, including while the indexes build. It takes that lock first, because upgrading the index build's lock later in the same transaction deadlocks with any transaction that has read `jobs` and then writes it (`tests/migrate.test.ts`). On a large live table, create the new indexes by hand first with `CREATE INDEX CONCURRENTLY` under the same names and drop `jobs_claim_idx` and `jobs_lease_idx` with `DROP INDEX CONCURRENTLY`; the migration uses `IF [NOT] EXISTS` for all of them. A partial unique index on `idempotency_key` was rejected: workers still on the old code use `ON CONFLICT (queue, idempotency_key)`, which needs a matching non-partial unique index during a rolling deploy.

**Smaller choices.** The poll interval is jittered ±50% so worker loops that start together don't poll in lockstep (E3). `attempts` counts claims, incremented at claim time, so a job that crashes its worker every time still reaches `dead` instead of looping forever. Expired leases are requeued without backoff, because a crash says nothing about the job. Handler failures back off with jitter so jobs that failed together don't retry together. `pg_notify` runs inside the enqueue statement, so listeners are only woken after commit. The wake-up generation counter in [worker.ts](src/worker/worker.ts) closes the race where a notification arrives between "queue was empty" and "start waiting".

## Reproducing the experiments

```bash
sh scripts/run-experiments.sh   # E1 (+ synchronous_commit=off variant), E2 (+ variant), E3, all inside the compose network
npm run bench:e4                # E4 chaos: needs the host's docker CLI to kill containers
npm run bench:report            # regenerate the tables above from bench/results/*.json
```

Individual runs: `docker compose run --rm bench node dist/bench/e1-throughput.js` (env: `E1_JOBS`, `E1_WORKERS`, `E1_BATCH`, `REPEATS`, `SYNC_COMMIT=off`).

Experiments for batched completion and the partial indexes (each invocation is one repetition and writes its own file, so the published E1-E4 tables are not replaced):

```bash
docker compose run --rm -e E5_REP=1 bench node dist/bench/e5-completion.js       # COMPLETE_BUFFER 0 vs 100, 1/8/32 workers, run log on/off
docker compose run --rm -e E6_INDEXES=new -e E6_BACKGROUND=1000000 -e E6_REP=1 bench node dist/bench/e6-indexes.js
docker compose run --rm -e E2_COMPLETE_BUFFER=100 -e RESULT_TAG=_buffer100 -e REPEATS=1 bench node dist/bench/e2-claim-strategies.js
E4_COMPLETE_BUFFER=100 E4_SIM_MS=0 E4_LOOPS=4 RESULT_TAG=_buffer100_fast npm run bench:e4
```

Benchmarks run in a container on the compose network on purpose. Running them from the Windows host through Docker Desktop's port proxy cut throughput by more than half and ran out of ephemeral ports (`EADDRINUSE`).

## Prior art

TaskRelay was written from scratch after reading two mature PostgreSQL job queues. No code was copied. Where an idea came from them, the source says so.

- [pg-boss](https://github.com/timgit/pg-boss) (MIT): job states, retry with exponential backoff and jitter, expiration handling, dead-letter queues.
- [graphile-worker](https://github.com/graphile/worker) (MIT): the `SELECT … FOR UPDATE SKIP LOCKED` claim inside a CTE feeding an `UPDATE`, `LISTEN/NOTIFY` wake-ups with polling as fallback, graceful shutdown on signals.

Papers and other systems consulted for the second round of features:

- Jim Gray, "Queues Are Databases" (1995, [arXiv cs/0701158](https://arxiv.org/abs/cs/0701158)): a queue kept in a database needs read-past locks (here `SKIP LOCKED`), notification instead of polling, and short transactions. The pruner's small batches follow the last point.
- R. Johnson et al., "Aether: A Scalable Approach to Logging" (VLDB 2010), sections 3.1 and 4.1-4.2: flush pipelining. The batched completer applies the same idea at the queue level.
- [River](https://github.com/riverqueue/river) (Go): `JobCompleteTx` completes a job inside the caller's transaction; finished jobs are deleted after 24 hours by default (7 days for discarded ones). TaskRelay keeps them unless told otherwise, because deletion ends idempotency-key dedup.
- [Solid Queue](https://github.com/rails/solid_queue) (Ruby): prevents duplicate recurring runs with a unique index on (task, run time), written in the same transaction as the job. TaskRelay uses the row lock and the advance of `next_run_at` instead, which needs no record per tick.

## Limitations and future work

- **No partitioning, no admin UI, one database.** Out of scope by design.
- **Periodic jobs are basic.** Five-field cron in UTC only (no time zones, so no daylight-saving gaps either), one job for any number of missed ticks, no overlap policy, minute resolution, accurate to about `SCHEDULER_INTERVAL_MS`.
- **Finished jobs stay in `jobs` unless retention is configured,** and deleting them ends idempotency-key dedup for them. Per-status counts (`/metrics`, `/queues/:q/stats`) lost the full status index in 002 and scan the table (a parallel sequential scan): about 130 ms with a million finished jobs, no slower than before 002 (E6). `GET /dead-letter` reads all dead jobs and sorts them, because `jobs_dead_idx (finished_at)` does not match `ORDER BY finished_at DESC NULLS LAST, id`.
- **Throughput is bounded by commit latency.** Without batching each job does about 3 commits plus a share of the claim (run log, report write, complete). `COMPLETE_BUFFER` takes the completion out of the loop and shares its commit between jobs, `RUN_LOG=0` drops the run-log insert; together they gave 6,764 jobs/s with 32 workers (E5). `synchronous_commit=off` for the claim and heartbeat updates only would cut more, and is safe because a lost claim just expires.
- **Every enqueue sends a `NOTIFY`.** A transaction that has sent one takes a database-wide lock while it commits, so many concurrent enqueuers serialise on commit ([recall.ai](https://www.recall.ai/blog/postgres-listen-notify-does-not-scale), [DBOS](https://www.dbos.dev/blog/postgres-listen-notify-scalability); the two disagree on whether a later core patch removes it). Claims, heartbeats and completions do not notify. Not measured here.
- **Heartbeats are never HOT updates.** PostgreSQL can skip index maintenance only when no indexed column changes ([docs](https://www.postgresql.org/docs/16/storage-hot.html)); `lease_expires_at` is indexed for the reaper, so each heartbeat writes a new index entry. A longer lease means fewer heartbeats.
- **Batching widens the crash window** from one job per loop to `COMPLETE_BUFFER` plus one per loop; those jobs run again. With batching on, the `onJobDone` hook and the duration histogram exclude the completion write, so execution times are not comparable with E1.
- **Exactly-once is not offered.** It would need the side effect and the acknowledgement in one transaction, which only works when the side effect is in the same database, or a transactional outbox on the consumer side. Both cost throughput and generality.
- **Fencing covers the job row, not external systems.** A zombie worker can still call an external API. Handlers should honour `ctx.signal`, which is aborted when the lease is lost, and use idempotency keys downstream.
- **Clock.** Leases use the database clock (`now()`), never worker clocks, so worker clock skew is irrelevant. The heartbeat interval must still stay well below the lease.

## License

[MIT](LICENSE)
