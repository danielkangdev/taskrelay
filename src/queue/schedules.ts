import { type Db, type Queryable, withTx } from '../db/pool.js';
import { scheduledEnqueues } from '../metrics.js';
import { nextTick } from './cron.js';
import { enqueue } from './enqueue.js';

export interface ScheduleInput {
  name: string;
  /** Five-field cron expression, UTC. */
  cron: string;
  queue?: string;
  type: string;
  payload?: Record<string, unknown>;
  priority?: number;
  maxAttempts?: number;
  enabled?: boolean;
}

export interface Schedule {
  name: string;
  cron: string;
  queue: string;
  type: string;
  payload: Record<string, unknown>;
  priority: number;
  max_attempts: number;
  enabled: boolean;
  next_run_at: Date;
  last_enqueued_at: Date | null;
}

/**
 * Create or replace a schedule. Safe to call on every deploy: while the cron
 * expression is unchanged `next_run_at` is kept, so a tick that came due during
 * the deploy still fires.
 */
export async function putSchedule(db: Queryable, s: ScheduleInput): Promise<Schedule> {
  const { rows: clock } = await db.query<{ now: Date }>('SELECT now() AS now');
  const { rows } = await db.query<Schedule>(
    `INSERT INTO schedules AS s (name, cron, queue, type, payload, priority, max_attempts, enabled, next_run_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (name) DO UPDATE SET
       cron = EXCLUDED.cron, queue = EXCLUDED.queue, type = EXCLUDED.type, payload = EXCLUDED.payload,
       priority = EXCLUDED.priority, max_attempts = EXCLUDED.max_attempts, enabled = EXCLUDED.enabled,
       next_run_at = CASE WHEN s.cron = EXCLUDED.cron AND s.enabled THEN s.next_run_at ELSE EXCLUDED.next_run_at END
     RETURNING *`,
    [
      s.name,
      s.cron,
      s.queue ?? 'default',
      s.type,
      JSON.stringify(s.payload ?? {}),
      s.priority ?? 0,
      s.maxAttempts ?? 5,
      s.enabled ?? true,
      nextTick(s.cron, clock[0]!.now),
    ],
  );
  return rows[0]!;
}

export async function listSchedules(db: Queryable): Promise<Schedule[]> {
  return (await db.query<Schedule>('SELECT * FROM schedules ORDER BY name')).rows;
}

/** Jobs already enqueued by the schedule are kept. */
export async function deleteSchedule(db: Queryable, name: string): Promise<boolean> {
  return ((await db.query('DELETE FROM schedules WHERE name = $1', [name])).rowCount ?? 0) > 0;
}

/**
 * Enqueue the job of one due schedule and move the schedule to its next tick.
 * Must run inside a transaction. Returns false when nothing is due.
 *
 * One job per tick, with any number of schedulers and no leader:
 * - the row lock admits one scheduler per schedule. Others skip it, or find
 *   next_run_at already advanced when PostgreSQL re-checks the row after locking;
 * - the INSERT and the advance commit together, so a crash leaves the tick
 *   either fired or still due.
 *
 * If several ticks were missed (no worker was running), one job is enqueued for
 * the oldest and the schedule continues from now; there is no burst of old jobs.
 */
export async function enqueueNextDue(tx: Queryable, onEnqueued: (schedule: string) => void = () => undefined): Promise<boolean> {
  const { rows } = await tx.query<Schedule & { now: Date }>(
    `SELECT *, now() AS now FROM schedules
     WHERE enabled AND next_run_at <= now()
     ORDER BY next_run_at, name
     LIMIT 1
     FOR UPDATE SKIP LOCKED`,
  );
  const s = rows[0];
  if (!s) return false;
  let next: Date;
  try {
    next = nextTick(s.cron, s.now);
  } catch (err) {
    // Only possible if the row was edited by hand. Disable it, or it would stay
    // at the head of the line and block every other schedule.
    console.error(`[scheduler] disabling schedule "${s.name}":`, (err as Error).message);
    await tx.query('UPDATE schedules SET enabled = false WHERE name = $1', [s.name]);
    return true;
  }
  await enqueue(tx, {
    queue: s.queue,
    type: s.type,
    payload: s.payload,
    priority: s.priority,
    maxAttempts: s.max_attempts,
    schedule: { name: s.name, tick: s.next_run_at },
  });
  await tx.query('UPDATE schedules SET next_run_at = $2, last_enqueued_at = now() WHERE name = $1', [s.name, next]);
  onEnqueued(s.name);
  return true;
}

/** Fire every due schedule, one transaction each. Every worker process runs this on a timer. */
export async function runDueSchedules(db: Db): Promise<number> {
  let n = 0;
  for (;;) {
    let enqueued: string | undefined;
    const fired = await withTx(db, (tx) => enqueueNextDue(tx, (name) => (enqueued = name)));
    if (!fired) return n;
    // Counted only once the transaction has committed.
    if (enqueued) scheduledEnqueues.inc({ schedule: enqueued });
    n++;
  }
}
