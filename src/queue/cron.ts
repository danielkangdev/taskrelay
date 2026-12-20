/**
 * Five-field cron expressions (minute hour day-of-month month day-of-week), in
 * UTC. Supports `*`, lists, ranges and steps. UTC only, so there is no hour that
 * a daylight-saving change skips or repeats.
 */
export interface Cron {
  minutes: Set<number>;
  hours: Set<number>;
  days: Set<number>;
  months: Set<number>;
  weekdays: Set<number>;
  /** Both day fields restricted: cron then matches when either one does. */
  eitherDay: boolean;
}

const FIELDS = [
  ['minute', 0, 59],
  ['hour', 0, 23],
  ['day of month', 1, 31],
  ['month', 1, 12],
  ['day of week', 0, 7], // 0 and 7 are both Sunday
] as const;

function parseField(text: string, [name, min, max]: (typeof FIELDS)[number]): Set<number> {
  const out = new Set<number>();
  for (const part of text.split(',')) {
    const m = /^(?:\*|(\d{1,2})(?:-(\d{1,2}))?)(?:\/(\d{1,2}))?$/.exec(part);
    if (!m) throw new Error(`invalid cron ${name}: "${part}"`);
    const step = m[3] === undefined ? 1 : Number(m[3]);
    const from = m[1] === undefined ? min : Number(m[1]);
    // "*" and "5/10" run to the end of the field; a plain "5" is just 5.
    const to = m[2] !== undefined ? Number(m[2]) : m[1] === undefined || m[3] !== undefined ? max : from;
    if (step < 1 || from < min || to > max || from > to) throw new Error(`cron ${name} out of range: "${part}"`);
    for (let v = from; v <= to; v += step) out.add(v);
  }
  return out;
}

export function parseCron(expr: string): Cron {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error(`cron needs 5 fields, got ${parts.length}: "${expr}"`);
  const [minutes, hours, days, months, weekdays] = parts.map((p, i) => parseField(p, FIELDS[i]!)) as [
    Set<number>,
    Set<number>,
    Set<number>,
    Set<number>,
    Set<number>,
  ];
  if (weekdays.has(7)) weekdays.add(0);
  return { minutes, hours, days, months, weekdays, eitherDay: !parts[2]!.startsWith('*') && !parts[4]!.startsWith('*') };
}

const MINUTE = 60_000;
// The longest gap between matches is 40 years: 29 February on a given weekday
// (e.g. "0 0 29 2 0"), across a century year that is not a leap year. Checked
// over a full 400-year Gregorian cycle. Searching one year further is enough.
const HORIZON_YEARS = 41;

/** First matching minute strictly after `after`. Throws if the expression never matches. */
export function nextTick(expr: string, after: Date): Date {
  const c = parseCron(expr);
  let t = new Date((Math.floor(+after / MINUTE) + 1) * MINUTE);
  const lastYear = after.getUTCFullYear() + HORIZON_YEARS;
  while (t.getUTCFullYear() <= lastYear) {
    const [y, mo, d, h] = [t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate(), t.getUTCHours()];
    const dom = c.days.has(d);
    const dow = c.weekdays.has(t.getUTCDay());
    if (!c.months.has(mo + 1)) t = new Date(Date.UTC(y, mo + 1, 1));
    else if (!(c.eitherDay ? dom || dow : dom && dow)) t = new Date(Date.UTC(y, mo, d + 1));
    else if (!c.hours.has(h)) t = new Date(Date.UTC(y, mo, d, h + 1));
    else if (!c.minutes.has(t.getUTCMinutes())) t = new Date(+t + MINUTE);
    else return t;
  }
  throw new Error(`cron expression never matches: "${expr}"`);
}
