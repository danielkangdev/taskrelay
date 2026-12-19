# Mutation checks

Each test is supposed to fail if the mechanism it covers is removed. To check
that, each mechanism below was removed or altered on its own, the matching test
file was run, and the change was reverted (`git status` clean after each one).
"Caught by" lists the tests that failed. All 22 changes were caught.

Batched completion (`src/queue/completer.ts`, `tests/completion.test.ts`) was
checked the same way when it was written: seven mechanisms, each caught.

## Periodic jobs: `src/queue/schedules.ts`, `tests/schedules.test.ts`

| # | change | caught by |
| --- | --- | --- |
| S1 | scheduler takes no row lock | 20 schedulers racing over 30 ticks (20 jobs for one tick); scheduler dying before commit (a second scheduler waited on it); end to end |
| S2 | `FOR UPDATE` without `SKIP LOCKED` | scheduler dying before commit (a second scheduler waited on it) |
| S3 | enqueue and advance not in one transaction | 20 schedulers racing (7 jobs for one tick) |
| S4 | advance committed before the enqueue | scheduler dying before commit (tick lost) |
| S5 | re-declaring a schedule always recomputes `next_run_at` | unchanged schedule keeps a due tick |
| S6 | `next_run_at` also kept for a disabled schedule | disabled schedule does not catch up when enabled again |
| S7 | next tick computed from the missed tick instead of now | outage fires once (4,321 jobs instead of 1) |
| S8 | `enabled` ignored | disabled schedule; corrupt row (scheduler never stops) |
| S9 | corrupt row not disabled | corrupt row does not block the schedules behind it |
| S10 | worker pool runs no scheduler timer | end to end |

## Retention and indexes: `src/queue/pruner.ts`, `src/config.ts`, `migrations/002_retention_and_schedules.sql`, `tests/retention.test.ts`

| # | change | caught by |
| --- | --- | --- |
| R1 | pruner takes no row lock | dead job being retried (pruner waited on it) |
| R2 | `FOR UPDATE` without `SKIP LOCKED` | dead job being retried (pruner waited on it) |
| R3 | no age filter | deletes only jobs older than their retention |
| R4 | run log not deleted | deletes the run log with the job |
| R5 | prunes any finished status with either setting | deletes only older jobs; bounded batches |
| R6 | `0` no longer means keep forever | deletes only older jobs; off by default |
| R7 | no batch limit | bounded batches |
| R8 | 7-day default retention (the earlier default) | off by default |
| R9 | worker pool runs no pruner timer | runs in every worker process |
| R10 | partial claim index not created | claim query uses `jobs_queued_idx` |
| R11 | partial running index not created | reaper query uses `jobs_running_idx` |
| R12 | succeeded index not created | pruner query uses `jobs_succeeded_idx` |

S1, S2, R1 and R2 first made the test files hang: the waiting scheduler or
pruner kept a connection blocked and later tests could not truncate the tables.
The tests now fail within 2 s when a scheduler or pruner waits on a lock, and
always end the transaction they hold.
