<h1 align="center">TaskRelay</h1>

<p align="center"><b>A background job queue on PostgreSQL that keeps going when a worker dies.</b></p>

<p align="center">
  <a href="https://github.com/danielkangdev/taskrelay/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/danielkangdev/taskrelay/actions/workflows/ci.yml/badge.svg?branch=main"></a>
  <a href="https://github.com/danielkangdev/taskrelay/releases"><img alt="Release" src="https://img.shields.io/github/v/release/danielkangdev/taskrelay"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue.svg"></a>
  <a href="tsconfig.json"><img alt="TypeScript 6" src="https://img.shields.io/badge/TypeScript-6-3178C6?logo=typescript&logoColor=white"></a>
  <a href="package.json"><img alt="Node.js 22" src="https://img.shields.io/badge/Node.js-22-5FA04E?logo=nodedotjs&logoColor=white"></a>
  <img alt="PostgreSQL 16" src="https://img.shields.io/badge/PostgreSQL-16-4169E1?logo=postgresql&logoColor=white">
  <img alt="Metrics for Prometheus" src="https://img.shields.io/badge/metrics-Prometheus-E6522C?logo=prometheus&logoColor=white">
</p>

<p align="center"><a href="#demo">Demo</a> · <a href="#results">Results</a> · <a href="#quick-start">Quick start</a> · <a href="docs/design.md">Design</a> · <a href="docs/experiments.md">Experiments</a> · <a href="docs/reference.md">API</a></p>

## Overview

<p align="center"><img width="720" alt="An app adds a job to TaskRelay on PostgreSQL. Worker 1 takes a job and renews its lease. Worker 2 is killed in the middle of a job, so its lease runs out, and worker 3 gets the same job with a new lease." src="docs/img/overview.png"></p>

A worker borrows a job for a limited time, called a lease, and keeps renewing it while it works. If the worker dies, the lease runs out and another worker gets the job. If the first worker was only slow and comes back, its old lease is refused, so it cannot overwrite the new result. All of this lives in one PostgreSQL database.

## Demo

[![Grafana dashboard recorded during the crash test: workers are killed one after another, their jobs are picked up again about 10 seconds later, and both systems finish all 150 jobs](docs/img/crash-test.gif)](docs/img/crash-test.mp4)

*A real run recorded in Grafana, sped up. Red is a killed worker, yellow is a worker redoing a job that was lost. Left is TaskRelay, right is [pg-boss](https://github.com/timgit/pg-boss), an established PostgreSQL job queue, doing the same jobs with the same workers killed.*

## Results

**Against pg-boss 12.43.** Four workers each, killed with `SIGKILL` in the middle of a job. Times are medians, with the range in brackets.

| | TaskRelay | pg-boss |
| --- | --- | --- |
| Jobs finished, duplicate reports | 600 of 600, 0 | 600 of 600, 0 |
| A lost job starts again, **same settings**: a dead worker is noticed after 10 s | 9.9 s (9.1–10.7) | 10.4 s (9.7–11.2) |
| A lost job starts again, **default settings** | 30.6 s (30.0–30.7) | 15.8 min (15.8–15.9) |

With the same settings the two are equally good: the first two rows cover four runs with 20 kills per system, and the fraction of a second between them does not matter in practice. The defaults differ because pg-boss ships with its heartbeat off. It then waits for the job's 15-minute time limit, which it checks once a minute. Setting `heartbeatSeconds` fixes that. The last row is one run with 3 kills, and both finished all 40 jobs. Run both tests yourself with [`compare/`](compare).

**On its own.** Measured on a laptop, with every commit written to disk.

| | Result | Compared with |
| --- | --- | --- |
| Workers killed 43 times during 10,000 jobs | **0 jobs lost, 0 duplicate reports** | 40 jobs ran twice, as expected of at-least-once |
| Throughput | **3,865 jobs/s**, 64 workers | 472 jobs/s with 1 worker |
| Median time to wake an idle worker | **3.3 ms** with `LISTEN/NOTIFY` | 447 ms with fixed polling |

How these were measured, and what did not work, is in [docs/experiments.md](docs/experiments.md).

## Quick start

You need Docker and Node.js 22.12 or newer.

```bash
npm ci
npm run demo          # PostgreSQL, the API and 4 workers run 1,000 report jobs
npm run demo:crash    # kills a worker in the middle of a job and shows what happens
```

Add a job and look at it:

```bash
docker compose up -d --build --scale worker=4
curl -X POST localhost:3000/jobs -H 'content-type: application/json' -H 'Idempotency-Key: r-1-2025-01' \
     -d '{"type":"report","payload":{"tenant_id":1,"period":"2025-01"}}'
curl localhost:3000/jobs/<id>
```

Run the tests against a real PostgreSQL:

```bash
npm run db:up && npm test
```

All endpoints and worker settings are in [docs/reference.md](docs/reference.md).

## What it promises

1. A job has one owner at a time. Workers claim with `FOR UPDATE SKIP LOCKED`.
2. A crashed worker's job comes back, or is marked dead when it has no attempts left.
3. A worker that lost its lease cannot change the job. Every claim gets a new token, and every write must carry the current one.
4. Jobs run at least once, so one may run twice. Its report is still written once, because reports have a unique key. Other side effects need the same care in the handler.

To check that the tests notice mistakes, I broke scheduling, cleanup and batched completion on purpose, one change at a time. Every change was caught: [docs/mutation-checks.md](docs/mutation-checks.md).

## Limits

TaskRelay is a project for learning and measuring, with one database, no admin page and no partitioning. For production, start with pg-boss or [graphile-worker](https://github.com/graphile/worker). The full list is in [docs/design.md](docs/design.md#limitations-and-future-work).

## Prior art

TaskRelay was written from scratch after reading two mature PostgreSQL job queues. No code was copied. Where an idea came from them, the source says so.

- [pg-boss](https://github.com/timgit/pg-boss) (MIT): job states, retry with exponential backoff and jitter, expiration handling, dead-letter queues.
- [graphile-worker](https://github.com/graphile/worker) (MIT): the `SELECT … FOR UPDATE SKIP LOCKED` claim inside a CTE feeding an `UPDATE`, `LISTEN/NOTIFY` wake-ups with polling as fallback, graceful shutdown on signals.

Papers and other systems are listed in [docs/design.md](docs/design.md#papers-and-other-systems).

## License

[MIT](LICENSE)
