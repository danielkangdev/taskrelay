# Experiments

All numbers below were produced by the scripts in `bench/`. The E1-E4 tables are generated from `bench/results/*.json` by `npm run bench:report`. Every results file records its environment: CPU, memory, PostgreSQL version and settings, and whether it ran in Docker.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="img/results-dark.svg">
  <img alt="Throughput grows from 283 to 3,052 jobs/s (batch 1) and 472 to 3,865 jobs/s (batch 10) from 1 to 64 workers; median wake-up latency is 447 ms with fixed polling, 148 ms with jitter, 3.3 ms with LISTEN/NOTIFY" src="img/results-light.svg">
</picture>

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
- DB CPU never exceeds 5.9 of 12 cores, and `Lock:*` waits are ≈ 0 throughout. At 16 workers (batch 1), `pg_stat_statements` shows the claim statement averaging 0.45 ms of execution. The rest of each job's ~8 ms there is waiting for commits.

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

The clear win is cleanup, about 23 times faster, because the pruner finds its rows through an index instead of scanning. Job throughput did not change measurably: the ranges overlap here, and with an empty table they are wider than any difference.

**Batching off, compared with the version before these features** (batch 10, 10,000 jobs): 383, 1,158 and 2,646 jobs/s before and 367, 1,390 and 2,812 after, with 1, 8 and 32 workers. Single runs varied by more than a factor of two, so this shows no slowdown but could not detect a small one. One of the five runs of the new version is missing: the benchmark's activity sampler was closed in the middle of a query and crashed. That is fixed.

_Sources: `bench/results/e5_completion_r*`, `e6_indexes_*`, `e4_chaos_buffer*`, `e2_claim_strategies_buffer*` and `e1_throughput_regress_*`, all `_2026-12-20.json`._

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
