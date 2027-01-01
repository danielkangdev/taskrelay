<div align="center">

<img alt="" src="docs/img/logo.svg" width="72">

# TaskRelay

**A background job queue on PostgreSQL that keeps going when a worker dies.**

[![CI](https://github.com/danielkangdev/taskrelay/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/danielkangdev/taskrelay/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/danielkangdev/taskrelay)](https://github.com/danielkangdev/taskrelay/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

[![TypeScript 6](https://img.shields.io/badge/TypeScript-6-3178C6?logo=typescript&logoColor=white)](tsconfig.json)
[![Node.js 22](https://img.shields.io/badge/Node.js-22-5FA04E?logo=nodedotjs&logoColor=white)](package.json)
![PostgreSQL 16](https://img.shields.io/badge/PostgreSQL-16-4169E1?logo=postgresql&logoColor=white)
![Fastify 5](https://img.shields.io/badge/Fastify-5-202020?logo=fastify&logoColor=white)
[![Docker Compose](https://img.shields.io/badge/Docker-Compose-2496ED?logo=docker&logoColor=white)](docker-compose.yml)
![Metrics for Prometheus](https://img.shields.io/badge/metrics-Prometheus-E6522C?logo=prometheus&logoColor=white)

[Quick start](#quick-start) | [Design](docs/design.md) | [Experiments](docs/experiments.md) | [API and settings](docs/reference.md)

</div>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/img/kills-dark.svg">
  <img alt="10,000 jobs, 43 kills, nothing lost. A timeline of one real run of 154 seconds: eight workers, each killed between 1 and 10 times and started again one second later." src="docs/img/kills-light.svg">
</picture>

40 of the 10,000 jobs ran twice, as expected when a worker dies in the middle of one. Each still wrote its report only once. TaskRelay is written in TypeScript and needs nothing but PostgreSQL 16 and Node.js 22: no Redis, no separate broker.

## How a job survives its worker

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/img/lease-dark.svg">
  <img alt="Worker A runs a job and keeps renewing its lease in PostgreSQL. It is killed or gets stuck, and its lease runs out. The job is queued again, and worker B runs it with a new lease until it is done. If worker A wakes up later and tries to write, it is refused, because its lease is old." src="docs/img/lease-light.svg">
</picture>

A worker borrows a job for a limited time, called a lease, and keeps renewing it while it works. If the worker dies, the lease runs out and another worker gets the job. If the first worker was only slow and comes back, its old lease is refused, so it cannot overwrite the new result. All of this lives in one PostgreSQL database.

## Features

| Feature | What you get |
| --- | --- |
| **Crash&nbsp;recovery** | Leases with heartbeats. A dead worker's job goes to another one, and late writes are refused. |
| **Retries** | Exponential backoff with jitter, then a dead-letter list. Dead jobs can be retried by hand. |
| **Scheduling** | Priorities, delayed jobs and cron schedules. |
| **Safe&nbsp;to&nbsp;resend** | With an `Idempotency-Key` header, sending the same job twice adds it once. |
| **Speed** | `LISTEN/NOTIFY` wakes idle workers, and jobs can be claimed and finished in batches. |
| **Operations** | Prometheus metrics, queue statistics, cleanup of old jobs and graceful shutdown. |

## Compared with pg-boss

[pg-boss](https://github.com/timgit/pg-boss) is an established PostgreSQL job queue. Both ran the same jobs with four workers each, and the same workers were killed with `SIGKILL` in the middle of a job.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/img/recovery-dark.svg">
  <img alt="Median time until a lost job starts again. Same settings, 20 kills each: TaskRelay 9.9 s (9.1 to 10.7), pg-boss 10.4 s (9.7 to 11.2). Default settings, 3 kills each: TaskRelay 30.6 s (30.0 to 30.7), pg-boss 15.8 min (15.8 to 15.9)." src="docs/img/recovery-light.svg">
</picture>

With the same settings, a dead worker is noticed after 10 s and the two are equally good: over four runs, each finished 600 of 600 jobs with no duplicate report, and the fraction of a second between them does not matter in practice.

The defaults differ because pg-boss ships with its heartbeat off. It then waits for the job's 15-minute time limit, which it checks once a minute. Setting `heartbeatSeconds` fixes that. This was one run with 3 kills, and both finished all 40 jobs. pg-boss was version 12.43. Run both tests yourself with [`compare/`](compare).

[![Grafana dashboard recorded during the crash test: workers are killed one after another, their jobs are picked up again about 10 seconds later, and both systems finish all 150 jobs](docs/img/crash-test.gif)](docs/img/crash-test.mp4)

*One of the runs with the same settings, recorded in Grafana and sped up. Red is a killed worker, yellow is a worker redoing a job that was lost. Left is TaskRelay, right is pg-boss.*

## Speed

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/img/results-dark.svg">
  <img alt="Throughput grows from 472 jobs/s with 1 worker to 3,865 with 64 when a worker takes 10 jobs per claim, and from 283 to 3,052 with 1 job per claim. The median time to wake an idle worker is 3.3 ms with LISTEN/NOTIFY, 148 ms with polling at random intervals and 447 ms with polling every second." src="docs/img/results-light.svg">
</picture>

Measured on a laptop. How these were measured, and what did not work, is in [docs/experiments.md](docs/experiments.md).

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

To try it without cloning or building, download one file and run the published image (Docker only):

```bash
curl -O https://raw.githubusercontent.com/danielkangdev/taskrelay/main/docker-compose.image.yml
docker compose -f docker-compose.image.yml up -d --scale worker=4
```

Run the tests against a real PostgreSQL:

```bash
npm run db:up && npm test
```

## What it promises

1. A job has one owner at a time. Workers claim with `FOR UPDATE SKIP LOCKED`.
2. A crashed worker's job comes back, or is marked dead when it has no attempts left.
3. A worker that lost its lease cannot change the job. Every claim gets a new token, and every write must carry the current one.
4. Jobs run at least once, so one may run twice. Its report is still written once, because reports have a unique key. Other side effects need the same care in the handler.

To check that the tests notice mistakes, I broke scheduling, cleanup and batched completion on purpose, one change at a time. Every change was caught: [docs/mutation-checks.md](docs/mutation-checks.md).

## Documentation

- [Design](docs/design.md): the tables, the job states and why they look this way
- [Experiments](docs/experiments.md): every benchmark, with what did not work
- [Mutation checks](docs/mutation-checks.md): the bugs I put in on purpose, and the tests that caught them
- [API and settings](docs/reference.md): all endpoints and worker settings

## Limits

TaskRelay is a project for learning and measuring, with one database, no admin page and no partitioning. For production, start with pg-boss or [graphile-worker](https://github.com/graphile/worker). The full list is in [docs/design.md](docs/design.md#limitations-and-future-work).

## Prior art

TaskRelay was written from scratch after reading two mature PostgreSQL job queues. No code was copied. Where an idea came from them, the source says so.

- [pg-boss](https://github.com/timgit/pg-boss) (MIT): job states, retry with exponential backoff and jitter, expiration handling, dead-letter queues.
- [graphile-worker](https://github.com/graphile/worker) (MIT): the `SELECT … FOR UPDATE SKIP LOCKED` claim inside a CTE feeding an `UPDATE`, `LISTEN/NOTIFY` wake-ups with polling as fallback, graceful shutdown on signals.

Papers and other systems are listed in [docs/design.md](docs/design.md#papers-and-other-systems).

## License

[MIT](LICENSE)
