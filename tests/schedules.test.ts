import { afterAll, describe, expect, it } from 'vitest';
import { buildServer } from '../src/api/server.js';
import { createPool } from '../src/db/pool.js';
import { nextTick, parseCron } from '../src/queue/cron.js';
import { type ScheduleInput, enqueueNextDue, listSchedules, putSchedule, runDueSchedules } from '../src/queue/schedules.js';
import { TEST_DATABASE_URL } from './env.js';
import { useDb, waitFor, within } from './helpers.js';

const t = useDb();
const app = buildServer(t.db);
afterAll(() => app.close());

const next = (cron: string, after: string) => nextTick(cron, new Date(after)).toISOString();
const nightly: ScheduleInput = { name: 'nightly', cron: '0 0 * * *', type: 'bench' };
const jobs = () => t.count('SELECT count(*) AS n FROM jobs');
/** Pretend the schedule's next tick was `ago` in the past. */
const makeDue = (ago = '1 minute') =>
  t.db.query(`UPDATE schedules SET next_run_at = date_trunc('minute', now()) - $1::interval`, [ago]);

describe('cron expressions', () => {
  it.each([
    ['* * * * *', '2026-03-01T10:00:00Z', '2026-03-01T10:01:00.000Z'], // strictly after
    ['* * * * *', '2026-03-01T10:00:59.999Z', '2026-03-01T10:01:00.000Z'],
    ['*/15 * * * *', '2026-03-01T10:46:00Z', '2026-03-01T11:00:00.000Z'],
    ['5/20 * * * *', '2026-03-01T10:26:00Z', '2026-03-01T10:45:00.000Z'],
    ['30 2 * * *', '2026-12-31T02:30:00Z', '2027-01-01T02:30:00.000Z'],
    ['0 9-17/4 * * *', '2026-03-01T13:00:00Z', '2026-03-01T17:00:00.000Z'],
    ['0 0 31 * *', '2026-04-01T00:00:00Z', '2026-05-31T00:00:00.000Z'], // April has no 31st
    ['0 0 29 2 *', '2096-03-01T00:00:00Z', '2104-02-29T00:00:00.000Z'], // 2100 is not a leap year
    ['0 8 * * 1-5', '2026-12-18T08:00:00Z', '2026-12-21T08:00:00.000Z'], // Friday -> Monday
    ['0 0 * * 7', '2026-12-19T00:00:00Z', '2026-12-20T00:00:00.000Z'], // 7 = Sunday
    ['0 0 13 * 5', '2026-12-12T00:00:00Z', '2026-12-13T00:00:00.000Z'], // both day fields: either matches
    ['0 0 13 * 5', '2026-12-13T00:00:00Z', '2026-12-18T00:00:00.000Z'],
    // A "*"-prefixed field keeps cron's AND rule: 29 February that is a Sunday, 28 or 40 years apart.
    ['0 0 29 2 */7', '2032-02-29T00:00:00Z', '2060-02-29T00:00:00.000Z'],
    ['0 0 29 2 */7', '2088-02-29T00:00:00Z', '2128-02-29T00:00:00.000Z'],
  ])('%s after %s is %s', (cron, after, expected) => expect(next(cron, after)).toBe(expected));

  it.each(['* * * *', '60 * * * *', '* 24 * * *', '* * 0 * *', '* * * 13 *', '* * * * 8', '*/0 * * * *', '9-5 * * * *', 'a * * * *', '1,,2 * * * *'])(
    'rejects %s',
    (cron) => expect(() => parseCron(cron)).toThrow(/cron/),
  );

  it('rejects a date that never exists instead of searching forever', () => {
    expect(() => next('0 0 30 2 *', '2026-01-01T00:00:00Z')).toThrow(/never matches/);
  });
});

describe('test 11: one job per schedule tick', () => {
  it('20 schedulers racing over 30 ticks enqueue each tick exactly once', async () => {
    await putSchedule(t.db, nightly);
    for (let i = 30; i > 0; i--) {
      await makeDue(`${i} minutes`);
      const fired = await Promise.all(Array.from({ length: 20 }, () => runDueSchedules(t.db)));
      expect(fired.reduce((a, b) => a + b, 0)).toBe(1);
    }
    expect(await jobs()).toBe(30);
    expect(await t.count('SELECT count(DISTINCT scheduled_for) AS n FROM jobs')).toBe(30);
  });

  it('a scheduler that dies between the enqueue and the commit neither loses nor repeats the tick', async () => {
    await putSchedule(t.db, nightly);
    await makeDue();
    const own = createPool(TEST_DATABASE_URL, 1);
    const doomed = await own.connect();
    doomed.on('error', () => undefined);
    const { rows } = await doomed.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    try {
      await doomed.query('BEGIN');
      expect(await enqueueNextDue(doomed)).toBe(true);
      // While it is undecided, another scheduler neither waits for it nor fires the tick again.
      expect(await within(2_000, runDueSchedules(t.db))).toBe(0);
    } finally {
      // The server sees a dead client exactly like this: the backend ends without a COMMIT.
      await t.db.query('SELECT pg_terminate_backend($1)', [rows[0]!.pid]);
      doomed.release(true);
      await own.end();
    }

    await waitFor(async () => (await runDueSchedules(t.db)) === 1);
    expect(await jobs()).toBe(1);
    expect(await runDueSchedules(t.db)).toBe(0);
  });

  it('after an outage, fires once for the missed ticks and continues from now', async () => {
    await putSchedule(t.db, { ...nightly, cron: '* * * * *' });
    await makeDue('3 days');
    expect(await runDueSchedules(t.db)).toBe(1);
    const [s] = await listSchedules(t.db);
    expect(+s!.next_run_at).toBeGreaterThan(Date.now() - 5_000);
    expect(+s!.next_run_at).toBeLessThanOrEqual(Date.now() + 65_000);
  });

  it('re-declaring an unchanged schedule on deploy keeps a tick that is already due', async () => {
    await putSchedule(t.db, nightly);
    await makeDue();
    await putSchedule(t.db, { ...nightly, priority: 5 });
    expect(await runDueSchedules(t.db)).toBe(1);
    expect((await t.db.query('SELECT priority FROM jobs')).rows).toEqual([{ priority: 5 }]);
  });

  it('a disabled schedule does not fire, and does not catch up when enabled again', async () => {
    await putSchedule(t.db, nightly);
    await putSchedule(t.db, { ...nightly, enabled: false });
    await makeDue();
    expect(await runDueSchedules(t.db)).toBe(0);
    await putSchedule(t.db, nightly);
    expect(await runDueSchedules(t.db)).toBe(0);
  });

  it('a corrupt row is disabled and does not block the schedules behind it', async () => {
    await putSchedule(t.db, nightly);
    await putSchedule(t.db, { ...nightly, name: 'broken' });
    await makeDue();
    await t.db.query(`UPDATE schedules SET cron = 'nonsense' WHERE name = 'broken'`);
    await runDueSchedules(t.db);
    expect((await t.db.query('SELECT schedule_name FROM jobs')).rows).toEqual([{ schedule_name: 'nightly' }]);
    expect((await listSchedules(t.db)).map((s) => [s.name, s.enabled])).toEqual([['broken', false], ['nightly', true]]);
  });

  it('end to end: PUT /schedules, several worker pools, one run', async () => {
    const put = await app.inject({
      method: 'PUT',
      url: '/schedules/monthly-report',
      payload: { cron: '0 6 1 * *', type: 'report', payload: { tenant_id: 4, period: '2025-04' } },
    });
    expect(put.statusCode).toBe(200);
    await makeDue();
    await Promise.all([1, 2, 3].map(() => t.startPool({ concurrency: 1 })));
    await waitFor(async () => (await t.count(`SELECT count(*) AS n FROM jobs WHERE status = 'succeeded'`)) === 1);
    expect(await t.count('SELECT count(*) AS n FROM job_runs')).toBe(1);
    expect(await t.count('SELECT count(*) AS n FROM reports')).toBe(1);

    const list = await app.inject({ method: 'GET', url: '/schedules' });
    expect(list.json().schedules).toMatchObject([{ name: 'monthly-report', cron: '0 6 1 * *' }]);
    expect((await app.inject({ method: 'DELETE', url: '/schedules/monthly-report' })).statusCode).toBe(204);
    expect((await app.inject({ method: 'DELETE', url: '/schedules/monthly-report' })).statusCode).toBe(404);
  });

  it('the API rejects bad cron expressions and payloads', async () => {
    const put = (payload: object) => app.inject({ method: 'PUT', url: '/schedules/x', payload });
    expect((await put({ cron: '61 * * * *', type: 'bench' })).statusCode).toBe(400);
    expect((await put({ cron: '0 0 30 2 *', type: 'bench' })).statusCode).toBe(400);
    expect((await put({ cron: '0 0 * * *', type: 'report', payload: {} })).statusCode).toBe(400);
  });
});
