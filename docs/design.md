# Design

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

## How it works

![Terminal recording: worker-3 is killed with SIGKILL while running a job; its lease expires, the job goes back to the queue, worker-2 runs it, and all 40 jobs succeed with no duplicate reports](img/crash-demo.gif)

*`npm run demo:crash` at real speed, with the container start-up cut. Worker 3 is killed, its 5 s lease runs out, and worker 2 takes the job.*

| mechanism | implementation | proven by |
| --- | --- | --- |
| claim | one statement: `WITH next AS (SELECT id … WHERE status='queued' AND run_at<=now() ORDER BY priority DESC, run_at, id LIMIT $n FOR UPDATE SKIP LOCKED) UPDATE jobs … SET status='running', attempts+1, lease_token=gen_random_uuid(), lease_expires_at=now()+lease` ([claim.ts](../src/queue/claim.ts)) | test 1, E2 |
| lease + heartbeat | worker extends `lease_expires_at` every lease/3 for every job it holds, matched on `lease_token` | test 7 |
| reaper | `running` with expired lease → `queued` (or `dead` if out of attempts), `SKIP LOCKED` so every worker can run it | test 2, E4 |
| fencing | complete / fail / heartbeat / release all `WHERE id=$1 AND lease_token=$2 AND status='running'`; 0 rows ⇒ `taskrelay_stale_completion_total` +1 | test 3 |
| retries | `run_at = now() + min(base·2^(attempt-1), cap)` with equal jitter (½ fixed, ½ random); `attempts ≥ max_attempts` ⇒ `dead` | test 5 |
| enqueue idempotency | `UNIQUE (queue, idempotency_key)` + `ON CONFLICT DO NOTHING`, then return the existing row | test 6 |
| execution idempotency | report write is `INSERT … ON CONFLICT (report_key) DO NOTHING`, committed **separately** from the "succeeded" UPDATE | test 4, E4 |
| wake-up | `pg_notify('jobs_<queue>')` in the enqueue statement; one `LISTEN` connection per process wakes idle loops; polling stays as fallback | test 9, E3 |
| graceful shutdown | SIGTERM/SIGINT → stop claiming, finish in-flight jobs, release unstarted batched jobs; on timeout release leases | test 8 |
| dead-letter queue | `GET /dead-letter`, `POST /jobs/:id/retry` | test 5 |
| batched completion (`COMPLETE_BUFFER` > 0) | one completer per process writes finished jobs in one `UPDATE`, each row fenced by its own `lease_token`; loops go on to the next job meanwhile; buffered jobs keep their heartbeat; `add()` blocks when the buffer is full ([completer.ts](../src/queue/completer.ts)) | test 10 |
| periodic jobs | `schedules.next_run_at`; a scheduler locks a due row `FOR UPDATE SKIP LOCKED`, enqueues the job and advances `next_run_at` in one transaction; every worker process runs it, no leader ([schedules.ts](../src/queue/schedules.ts)) | test 11 |
| retention | batches of 1,000 per transaction: `SELECT … FOR UPDATE SKIP LOCKED` on old finished jobs, delete their run log and the jobs ([pruner.ts](../src/queue/pruner.ts)); off unless configured | test 12 |
| partial indexes | the claim, reaper and pruner indexes contain only `queued`, `running`, `succeeded` / `dead` rows respectively ([002](../migrations/002_retention_and_schedules.sql)) | `partial indexes` tests |

Each mechanism added in migration 002 and in the completer was checked by removing it and seeing the matching test fail; the list is in [docs/mutation-checks.md](mutation-checks.md).

Fault injection ([faults.ts](../src/faults.ts)) is inert unless `TASKRELAY_FAULTS` is set, e.g. `crash_after_write@1` (crash on attempt 1 only), `handler_throws:0.2`, `crash_before_complete`, `hang_without_heartbeat`.

## Design decisions

**Why PostgreSQL instead of Redis or RabbitMQ.** The jobs and the data they produce live in the same database, so enqueueing can be part of a business transaction: the job exists if and only if the transaction that created it committed. A job's state is one row you can query with SQL: dead letters, stuck leases, per-tenant backlog. There is no second system to operate or keep consistent with the first. The cost is throughput. Every state change is a durable commit, and the ceiling is set by WAL flushing (E1), not by a broker's in-memory queue. At the few-thousand-jobs-per-second scale of report generation that is the right trade.

**Why `FOR UPDATE SKIP LOCKED`.** Claiming must be atomic and concurrent at the same time. `naive` (read, then update by id) is not atomic: in E2 most jobs were executed more than once. Plain `FOR UPDATE` is atomic but serialises every claimer on the head-of-queue row, and E2 shows backends waiting on row locks. `SKIP LOCKED` lets each claimer take the next row nobody holds, in a single statement.

**Why a `lease_token`, when `locked_by` already exists.** A lease can expire while its worker is still alive: a GC pause, a network partition, a slow handler that missed heartbeats. The job is then re-claimed, and the old worker ("zombie") eventually finishes and tries to report. `locked_by` doesn't help, because a restarted container can come back with the same hostname and PID. A random token minted on every claim is a fencing token: every write is conditioned on it, so the zombie's UPDATE matches 0 rows and the new owner's state is never overwritten (test 3). Fencing protects the queue's own state. Protecting side effects is the handler's job, which is the next point.

**Why the report write and "mark succeeded" are separate transactions.** In a single transaction, the "wrote it but crashed before marking it done" case could not happen for this handler, and the idempotency test would prove nothing. Real handlers often call things outside the database (S3, email, a payment API) that cannot join the transaction, so the system has to stay correct when the two are split. Splitting them on purpose makes the at-least-once window real, and test 4 and E4 show that `ON CONFLICT (report_key) DO NOTHING` closes it.

**At-least-once plus idempotency.** The queue guarantees that every job runs to completion at least once, as long as some worker survives. It does not guarantee exactly once. A crash after the side effect but before the acknowledgement means the job runs again. E4 measures how often that happens under SIGKILL chaos. "Exactly-once effects" come from making each effect idempotent with a business key (`report_key`), not from the queue. That is cheaper and more honest than distributed transactions.

**Batched completion, and what it costs.** Without batching, a worker loop waits for each finished job's own commit before it claims the next one; that commit is one of about four per job (E1). With `COMPLETE_BUFFER` > 0 the loop hands the finished job to the process's completer and claims the next one. The completer has at most one write in flight and no timer: jobs that finish during a flush form the next batch, so a quiet queue still completes each job at once and batches grow only when commits are slow. This is the flush pipelining of Aether (Johnson et al., VLDB 2010): threads go on with other work while one flush makes many commits durable, and a commit is reported only once it is durable, which here means `onJobDone` and the `succeeded` count only after the write. The price is the crash window. A job that finished but was not yet written is still `running` in the database, and if the process dies it runs again after its lease. Without batching that window is one job per loop; with it, at most `COMPLETE_BUFFER` plus one per loop, which is why `add()` blocks when the buffer is full (test 10 kills a process with a full buffer and counts the re-runs). Heartbeats and completion batches lock rows in id order, otherwise they deadlock. A flush that fails is retried; if it had in fact committed, the retry recognises the rows by their lease token and `succeeded`. A job whose flushes failed three times is written on its own, so one row that always fails cannot hold back the others. Graceful shutdown writes the buffer first; on shutdown timeout the completer stops waiting for its write, the loops end and stop heartbeating, and finished jobs are left to their lease rather than requeued. In E5 batching gave 1.3-1.6 times the throughput with 8 or 32 workers and the run log on, and 1.6-2.0 times with it off. The default is still `0`, because more jobs run again after a crash; turn it on when handlers are idempotent and throughput matters.

**Periodic jobs without a leader.** One job per tick follows from two things in one transaction: the row lock on the schedule, and moving `next_run_at` forward in the same commit as the job insert. A second scheduler either skips the locked row or, after the first commits, finds `next_run_at` already in the future. A scheduler that dies before commit leaves the tick due (test 11 terminates its backend mid-transaction). Per-tick idempotency keys were considered and dropped: the lock already gives the guarantee, and the keys would have needed a dedup window. If no process ran for a while, the missed ticks become one job and the schedule continues from now; there is no burst of old jobs and no overlap policy (a slow job and the next tick can run at the same time). Re-sending an unchanged schedule on deploy keeps a tick that is already due.

**Retention is opt-in.** Deleting a `succeeded` job also frees its idempotency key, so a client that retries an old request after the job was pruned creates a new job: retention is the dedup window. That is a decision for whoever runs the system, so nothing is deleted unless `RETAIN_SUCCEEDED_MS` or `RETAIN_DEAD_MS` is set. The pruner works in batches of 1,000 so no transaction holds back vacuum for long, and `SKIP LOCKED` lets every process run it and leaves alone a dead job that is being retried at that moment.

**Partial indexes.** In 001 the claim and lease indexes held every job ever run, and every state change wrote to them. After 002 each index holds only the rows its query can return. Migration 002 locks `jobs` against reads as well as writes until it commits, including while the indexes build. It takes that lock first, because upgrading the index build's lock later in the same transaction deadlocks with any transaction that has read `jobs` and then writes it (`tests/migrate.test.ts`). On a large live table, create the new indexes by hand first with `CREATE INDEX CONCURRENTLY` under the same names and drop `jobs_claim_idx` and `jobs_lease_idx` with `DROP INDEX CONCURRENTLY`; the migration uses `IF [NOT] EXISTS` for all of them. A partial unique index on `idempotency_key` was rejected: workers still on the old code use `ON CONFLICT (queue, idempotency_key)`, which needs a matching non-partial unique index during a rolling deploy.

**Smaller choices.** The poll interval is jittered ±50% so worker loops that start together don't poll in lockstep (E3). `attempts` counts claims, incremented at claim time, so a job that crashes its worker every time still reaches `dead` instead of looping forever. Expired leases are requeued without backoff, because a crash says nothing about the job. Handler failures back off with jitter so jobs that failed together don't retry together. `pg_notify` runs inside the enqueue statement, so listeners are only woken after commit. The wake-up generation counter in [worker.ts](../src/worker/worker.ts) closes the race where a notification arrives between "queue was empty" and "start waiting".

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

## Papers and other systems


- Jim Gray, "Queues Are Databases" (1995, [arXiv cs/0701158](https://arxiv.org/abs/cs/0701158)): a queue kept in a database needs read-past locks (here `SKIP LOCKED`), notification instead of polling, and short transactions. The pruner's small batches follow the last point.
- R. Johnson et al., "Aether: A Scalable Approach to Logging" (VLDB 2010), sections 3.1 and 4.1-4.2: flush pipelining. The batched completer applies the same idea at the queue level.
- [River](https://github.com/riverqueue/river) (Go): `JobCompleteTx` completes a job inside the caller's transaction; finished jobs are deleted after 24 hours by default (7 days for discarded ones). TaskRelay keeps them unless told otherwise, because deletion ends idempotency-key dedup.
- [Solid Queue](https://github.com/rails/solid_queue) (Ruby): prevents duplicate recurring runs with a unique index on (task, run time), written in the same transaction as the job. TaskRelay uses the row lock and the advance of `next_run_at` instead, which needs no record per tick.
