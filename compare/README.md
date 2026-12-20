# The same crash test for TaskRelay and pg-boss

Both run the same report jobs on one PostgreSQL server, with 4 workers each. Jobs arrive at the same times, and the same workers are killed with `SIGKILL` in the middle of a job and started again 5 seconds later.

```bash
cd compare && npm ci
node run.mjs                     # same settings: 150 jobs, 5 kills, about 1 minute
PROFILE=defaults node run.mjs    # default settings: 40 jobs, 3 kills, about 17 minutes
```

Watch it at http://127.0.0.1:3001/d/crash. Each run writes a file to `results/`. Remove everything with `docker compose down -v`.

- **Same settings** ([pgboss-options.mjs](pgboss-options.mjs)): a dead worker is noticed after 10 seconds, the shortest heartbeat pg-boss allows, checked every second. Both wake workers with `LISTEN/NOTIFY`, and both allow 5 attempts.
- **Default settings**: TaskRelay uses a 30-second lease checked every 5 seconds. pg-boss has no heartbeat unless you set one, so it waits for the 15-minute limit on a job.
- The time until a lost job starts again is measured from the `docker kill` to the next start of that job, read from each system's own run log.
- This is not a speed test. Jobs arrive at about two thirds of what the workers can do.
