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

## Review fixes (tests written first, each failed before its fix)

| # | defect | test that failed before the fix |
| --- | --- | --- |
| D1 | idempotent enqueue threw when the pruner deleted the conflicting job before the lookup | `tests/retention.test.ts`: a job pruned between the conflicting insert and the lookup is enqueued again |
| D2 | a throwing settle callback left the rest of the batch unsettled | `tests/completion.test.ts`: a throwing settle callback does not stop the rest of the batch from settling |
| D3 | one row whose write always fails blocked its whole batch | `tests/completion.test.ts`: a row whose write always fails does not hold back the rest of its batch |
| D4 | a throwing `onJobDone` hook kept a finished job in the heartbeat set | `tests/completion.test.ts`: a throwing onJobDone hook does not leave a finished job in the heartbeat set |
| D5 | a hung completion write kept the loops (and heartbeats) alive after shutdown, and the process did not exit | `tests/completion.test.ts`: the shutdown-timeout test and "a worker process whose completion write hangs still exits on SIGTERM" |
| D6 | migration 002 deadlocked with a transaction that read `jobs` and then updated it | `tests/migrate.test.ts` |
| D7 | cron gave up on expressions whose matches are up to 40 years apart | `tests/schedules.test.ts`: `0 0 29 2 */7` cases |

The shutdown fix has three parts, each removed once afterwards: `drain()`
ignoring `close()` (caught by the shutdown-timeout test), closing the completer
only after the grace wait (caught by its time limit), and `main.ts` waiting for
`db.end()` without a limit (caught by the SIGTERM test).
