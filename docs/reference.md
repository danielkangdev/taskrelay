# API and settings

## HTTP API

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

## Worker settings

Worker settings (env): `WORKER_CONCURRENCY`, `WORKER_BATCH_SIZE`, `LEASE_MS` (default 30 s), `HEARTBEAT_MS` (default lease/3), `POLL_INTERVAL_MS`, `REAPER_INTERVAL_MS`, `SHUTDOWN_TIMEOUT_MS`, `USE_NOTIFY`, `RUN_LOG`, `BACKOFF_BASE_MS`, `BACKOFF_CAP_MS`, `METRICS_PORT` (9100), `TASKRELAY_FAULTS`, and:

| setting | default | meaning |
| --- | --- | --- |
| `COMPLETE_BUFFER` | `0` (off) | finished jobs per process whose "succeeded" write may still be pending; their writes are batched (see [design](design.md#design-decisions)) |
| `SCHEDULER_INTERVAL_MS` | `1000` | how often the process looks for due schedules; `0` = no scheduler in this process |
| `PRUNE_INTERVAL_MS` | `60000` | how often the process runs the pruner; `0` = no pruner in this process |
| `RETAIN_SUCCEEDED_MS` | `0` (keep forever) | delete `succeeded` jobs (and their run log) this long after they finished |
| `RETAIN_DEAD_MS` | `0` (keep forever) | the same for `dead` jobs |
