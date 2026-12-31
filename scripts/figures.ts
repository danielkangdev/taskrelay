/**
 * README figures as SVG, in a light and a dark version.
 *
 *   npm run figures              write docs/img/{kills,lease,recovery,results}-{light,dark}.svg
 *   npm run figures -- --check   fail if a committed figure is out of date
 *
 * Every measured value is read from bench/results and compare/results, never typed here.
 * "lease" is the only drawing without measurements: it explains the mechanism.
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const OUT = 'docs/img';
const WIDTH = 820; // GitHub shows a README about this wide, so text keeps its size
const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif";

const THEMES = {
  light: { bg: '#ffffff', ink: '#1c1f3a', soft: '#5d6180', line: '#d9dbe8', run: '#4b4fc4', wash: '#e6e7fa', kill: '#d9361e', retry: '#f5b82e', onRun: '#ffffff', onRetry: '#1c1f3a' },
  dark: { bg: '#0d1117', ink: '#eef0fa', soft: '#a2a7c4', line: '#33384f', run: '#8488f2', wash: '#22264a', kill: '#ff6a4d', retry: '#f5b82e', onRun: '#0d1117', onRetry: '#1c1f3a' },
} as const;
type Theme = keyof typeof THEMES;
type Color = keyof (typeof THEMES)['light'];
interface TextStyle { size?: number; color?: Color; weight?: number; anchor?: 'start' | 'middle' | 'end' }

const n1 = (v: number) => String(Math.round(v * 10) / 10);
const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

class Svg {
  private parts: string[] = [];
  private readonly c: Record<Color, string>;
  constructor(private readonly height: number, theme: Theme, private readonly title: string) {
    this.c = THEMES[theme];
  }
  text(x: number, y: number, s: string, { size = 13, color = 'ink', weight = 400, anchor = 'start' }: TextStyle = {}) {
    this.parts.push(`<text x="${n1(x)}" y="${n1(y)}" fill="${this.c[color]}" font-size="${size}" font-weight="${weight}" text-anchor="${anchor}">${escape(s)}</text>`);
  }
  rect(x: number, y: number, w: number, h: number, fill: Color, r = 0) {
    this.parts.push(`<rect x="${n1(x)}" y="${n1(y)}" width="${n1(w)}" height="${n1(h)}" rx="${r}" fill="${this.c[fill]}"/>`);
  }
  outline(x: number, y: number, w: number, h: number, stroke: Color, r = 0) {
    this.parts.push(`<rect x="${n1(x)}" y="${n1(y)}" width="${n1(w)}" height="${n1(h)}" rx="${r}" fill="none" stroke="${this.c[stroke]}" stroke-width="1.6" stroke-dasharray="4 4"/>`);
  }
  line(points: [number, number][], stroke: Color, { width = 1.6, dashed = false, arrow = false } = {}) {
    const d = 'M' + points.map(([x, y]) => `${n1(x)} ${n1(y)}`).join('L');
    this.parts.push(`<path d="${d}" fill="none" stroke="${this.c[stroke]}" stroke-width="${width}"${dashed ? ' stroke-dasharray="4 4"' : ''}${arrow ? ` marker-end="url(#${stroke})"` : ''}/>`);
  }
  dot(x: number, y: number, r: number, fill: Color, opacity = 1) {
    this.parts.push(`<circle cx="${n1(x)}" cy="${n1(y)}" r="${r}" fill="${this.c[fill]}"${opacity < 1 ? ` fill-opacity="${opacity}"` : ''}/>`);
  }
  cross(x: number, y: number, r: number) {
    this.parts.push(`<path d="M${n1(x - r)} ${n1(y - r)}L${n1(x + r)} ${n1(y + r)}M${n1(x + r)} ${n1(y - r)}L${n1(x - r)} ${n1(y + r)}" stroke="${this.c.kill}" stroke-width="3" stroke-linecap="round"/>`);
  }
  render() {
    const markers = (['soft', 'kill', 'run'] as const)
      .map((k) => `<marker id="${k}" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto"><path d="M0 0L8 4L0 8z" fill="${this.c[k]}"/></marker>`)
      .join('');
    return (
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${WIDTH} ${this.height}" width="${WIDTH}" height="${this.height}" role="img" font-family="${FONT}">` +
      `<title>${escape(this.title)}</title><defs>${markers}</defs><rect width="${WIDTH}" height="${this.height}" fill="${this.c.bg}"/>${this.parts.join('')}</svg>\n`
    );
  }
}

// ---- data -------------------------------------------------------------------------------
const load = <T>(file: string): T => JSON.parse(readFileSync(file, 'utf8')) as T;
const fmt = (n: number) => n.toLocaleString('en-US');
const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

interface Chaos {
  wall_seconds: number;
  kills: number;
  jobs: { total: number; succeeded: number };
  executions: { duplicates: number };
  reports: { dup_keys: number };
  kill_log: { at_s: number; container: string }[];
}
interface Throughput { runs: { batch: number; workers: number; throughput: number }[] }
interface Wakeup { runs: { mode: string; workers: number; latency_ms: { p50: number } }[] }
interface Crash { profile: string; recoveries: { system: string; seconds: number }[] }

const chaos = load<Chaos>('bench/results/e4_chaos_2026-11-17.json');
const throughput = ['', '_wide'].flatMap((s) => load<Throughput>(`bench/results/e1_throughput${s}_2026-11-17.json`).runs);
const wakeup = load<Wakeup>('bench/results/e3_wakeup_2026-11-17.json').runs;
const fixedPoll = load<Wakeup>('bench/results/e3_wakeup_nojitter_2026-11-17.json').runs;
const crashes = readdirSync('compare/results').sort().map((f) => load<Crash>(path.join('compare/results', f)));

function recoveries(profile: string, system: string): number[] {
  return crashes.filter((c) => c.profile === profile).flatMap((c) => c.recoveries.filter((r) => r.system === system).map((r) => r.seconds));
}

// ---- figures ------------------------------------------------------------------------------
/** The real 10,000-job run: one row per worker, a gap wherever that worker was killed. */
function kills(theme: Theme): string {
  const { kill_log: log, wall_seconds: end, jobs, reports } = chaos;
  if (jobs.succeeded !== jobs.total || reports.dup_keys !== 0) throw new Error('the title of this figure is no longer true');
  const workers = [...new Set(log.map((k) => k.container))];
  const g = new Svg(352, theme, `${chaos.kills} worker kills during ${fmt(jobs.total)} jobs, with no job lost`);
  g.text(16, 44, `${fmt(jobs.total)} jobs, ${chaos.kills} kills, nothing lost`, { size: 30, weight: 700 });
  g.text(16, 70, `One real run. Each row is a worker, each red mark is a SIGKILL. The worker is started again 1 s later.`, { size: 14, color: 'soft' });
  const left = 92, right = WIDTH - 16, top = 94, step = 27, bar = 17;
  const x = (s: number) => left + ((right - left) * s) / end;
  workers.forEach((w, i) => {
    const y = top + i * step;
    g.text(16, y + 13, `Worker ${i + 1}`, { color: 'soft' });
    let from = 0;
    for (const { at_s } of log.filter((k) => k.container === w)) {
      if (at_s > from) g.rect(x(from), y, x(at_s) - x(from), bar, 'run');
      from = at_s + 1; // restarted 1 s later, see the method in the results file
    }
    if (from < end) g.rect(x(from), y, x(end) - x(from), bar, 'run');
  });
  for (const k of log) g.rect(x(k.at_s) - 1.5, top + workers.indexOf(k.container) * step - 4, 3.5, bar + 8, 'kill');
  const axis = top + workers.length * step + 14;
  for (let s = 0; s <= end - 15; s += 30) g.text(x(s), axis, s === 0 ? '0 s' : `${s}`, { size: 12.5, color: 'soft', anchor: s === 0 ? 'start' : 'middle' });
  g.text(right, axis, `${end} s`, { size: 12.5, color: 'soft', anchor: 'end' });
  return g.render();
}

/** One job, followed from the worker that loses it to the worker that finishes it. */
function lease(theme: Theme): string {
  const g = new Svg(330, theme, 'How a job survives its worker: the lease runs out, another worker gets a new one, and a late write is refused');
  const label = 16, left = 118, bar = 40;
  const a = 40, b = 142, db = 252;
  const dies = 316, out = 470, taken = 520, done = 716;

  g.text(label, a + 17, 'Worker A', { size: 14, weight: 600 });
  g.rect(left, a, dies - left, bar, 'run', 3);
  g.text(left + 12, a + 25, 'runs the job', { size: 14, weight: 600, color: 'onRun' });
  g.outline(dies, a, out - dies, bar, 'run', 3);
  g.text((dies + out) / 2 + 8, a + 25, 'lease still counts', { color: 'soft', anchor: 'middle' });
  g.cross(dies, a + bar / 2, 8);
  g.text(dies, a - 12, 'killed, or stuck', { color: 'kill', weight: 600, anchor: 'middle' });
  g.text(out, a - 12, 'lease runs out', { weight: 600, anchor: 'middle' });

  g.text(label, b + 17, 'Worker B', { size: 14, weight: 600 });
  g.rect(taken, b, done - taken, bar, 'retry', 3);
  g.text(taken + 12, b + 25, 'runs it, with a new lease', { size: 14, weight: 600, color: 'onRetry' });

  g.text(label, db + 17, 'The job in', { size: 14, weight: 600 });
  g.text(label, db + 34, 'PostgreSQL', { size: 14, weight: 600 });
  const states: [number, number, string, Color, Color][] = [
    [left, out, 'running, held by A', 'wash', 'ink'],
    [out, taken, '', 'line', 'ink'],
    [taken, done, 'running, held by B', 'retry', 'onRetry'],
    [done, WIDTH - 16, 'done', 'run', 'onRun'],
  ];
  for (const [from, to, name, fill, color] of states) {
    g.rect(from, db, to - from - 2, bar, fill, 3);
    g.text((from + to) / 2, db + 25, name, { color, anchor: 'middle', weight: 600 });
  }
  g.text((out + taken) / 2, db + bar + 18, 'queued', { color: 'soft', anchor: 'middle' });
  // Lease renewals reach the database while the worker is alive.
  for (const at of [160, 212, 264]) g.line([[at, a + bar + 2], [at, db - 3]], 'run', { arrow: true });
  g.text(276, 176, 'renews its lease', { color: 'soft' });
  g.line([[out, a + bar + 2], [out, db - 3]], 'soft', { dashed: true, arrow: true });
  g.line([[taken + 1, db - 2], [taken + 1, b + bar + 3]], 'soft', { arrow: true });
  g.line([[done, b + bar + 2], [done, db - 3]], 'run', { arrow: true });
  // A stuck worker that wakes up later still carries the old lease.
  g.line([[out + 8, a + bar / 2], [748, a + bar / 2], [748, 106]], 'kill', { dashed: true });
  g.cross(748, 116, 7);
  g.text(740, a + bar / 2 - 10, 'A wakes up and tries to write', { color: 'soft', anchor: 'end' });
  g.text(WIDTH - 16, 142, 'refused:', { color: 'kill', weight: 600, anchor: 'end' });
  g.text(WIDTH - 16, 159, 'old lease', { color: 'kill', weight: 600, anchor: 'end' });
  return g.render();
}

/** Every lost job of the comparison with pg-boss, one dot each. */
function recovery(theme: Theme): string {
  const g = new Svg(300, theme, 'How long a lost job waits before it starts again, TaskRelay and pg-boss');
  const left = 118, right = 640;
  const panel = (y: number, title: string, note: string, profile: string, max: number, ticks: number[], unit: string, scale: number, label: (s: number) => string) => {
    g.text(16, y, title, { size: 17, weight: 700 });
    g.text(16, y + 20, note, { color: 'soft' });
    const x = (s: number) => left + ((right - left) * s) / scale / max;
    const bottom = y + 98;
    for (const t of ticks) {
      g.line([[x(t * scale), y + 34], [x(t * scale), bottom]], 'line', { width: 1 });
      g.text(x(t * scale), bottom + 16, t === 0 ? '0' : `${t} ${unit}`, { size: 12.5, color: 'soft', anchor: 'middle' });
    }
    (['TaskRelay', 'pg-boss'] as const).forEach((system, i) => {
      const row = y + 50 + i * 30, xs = recoveries(profile, system), main = i === 0;
      g.text(16, row + 5, system, { size: 14, weight: main ? 700 : 400 });
      for (const s of xs) g.dot(x(s), row, 6, main ? 'run' : 'retry', 0.55);
      g.text(right + 20, row + 5, label(median(xs)), { size: 15, weight: 700 });
      g.text(right + 92, row + 5, `${xs.length} kills`, { size: 12.5, color: 'soft' });
    });
  };
  const seconds = (s: number) => `${s.toFixed(1)} s`;
  panel(28, 'Same settings: no real difference', 'Time until a lost job starts again. One dot per kill, median on the right.', 'equal', 12, [0, 2, 4, 6, 8, 10, 12], 's', 1, seconds);
  panel(178, 'Default settings: pg-boss ships with its heartbeat off', 'It waits for the 15-minute job limit instead. Setting heartbeatSeconds fixes that.', 'defaults', 16, [0, 4, 8, 12, 16], 'min', 60, (s) => (s < 60 ? seconds(s) : `${(s / 60).toFixed(1)} min`));
  return g.render();
}

/** Throughput by worker count, and how fast an idle worker notices a new job. */
function results(theme: Theme): string {
  const g = new Svg(300, theme, 'Throughput by number of workers, and median wake-up time');
  const batches = [10, 1].map((batch) => throughput.filter((r) => r.batch === batch).sort((p, q) => p.workers - q.workers));
  const best = batches[0]!.at(-1)!;
  g.text(16, 28, `${fmt(best.throughput)} jobs per second`, { size: 17, weight: 700 });
  g.text(16, 48, `with ${best.workers} workers, every commit written to disk`, { color: 'soft' });
  const left = 56, right = 360, top = 72, bottom = 262, max = 4000;
  const counts = batches[0]!.map((r) => r.workers);
  const x = (i: number) => left + ((right - left) * i) / (counts.length - 1);
  const y = (v: number) => bottom - ((bottom - top) * v) / max;
  for (let v = 0; v <= max; v += 1000) {
    g.line([[left, y(v)], [right, y(v)]], 'line', { width: 1 });
    g.text(left - 8, y(v) + 4, fmt(v), { size: 12.5, color: 'soft', anchor: 'end' });
  }
  counts.forEach((w, i) => g.text(x(i), bottom + 19, `${w}`, { size: 12.5, color: 'soft', anchor: 'middle' }));
  g.text((left + right) / 2, bottom + 36, 'workers', { size: 12.5, color: 'soft', anchor: 'middle' });
  batches.forEach((runs, b) => {
    const color: Color = b === 0 ? 'run' : 'retry';
    g.line(runs.map((r, i) => [x(i), y(r.throughput)]), color, { width: 3 });
    runs.forEach((r, i) => g.dot(x(i), y(r.throughput), 4, color));
    const last = runs.at(-1)!;
    g.text(right + 12, y(last.throughput) + (b === 0 ? 0 : 4), fmt(last.throughput), { weight: 700 });
    g.text(right + 12, y(last.throughput) + (b === 0 ? 15 : 19), b === 0 ? '10 per claim' : '1 per claim', { size: 12.5, color: 'soft' });
  });

  const p50 = (runs: Wakeup['runs'], mode: string) => runs.find((r) => r.mode === mode && r.workers === 4)!.latency_ms.p50;
  const rows: [string, number, Color][] = [
    ['LISTEN/NOTIFY', p50(wakeup, 'notify'), 'run'],
    ['Polling, random interval', p50(wakeup, 'poll'), 'retry'],
    ['Polling every second', p50(fixedPoll, 'poll'), 'retry'],
  ];
  const px = 490, full = WIDTH - 16 - px - 64;
  const slowest = Math.max(...rows.map((r) => r[1]));
  g.text(px, 28, `An idle worker wakes in ${rows[0]![1]} ms`, { size: 17, weight: 700 });
  g.text(px, 48, 'median with 4 workers, from adding a job to its start', { color: 'soft' });
  rows.forEach(([name, ms, color], i) => {
    const top2 = 84 + i * 60;
    g.text(px, top2, name, { weight: i === 0 ? 700 : 400 });
    const w = Math.max(3, (full * ms) / slowest);
    g.rect(px, top2 + 8, w, 20, color);
    g.text(px + w + 8, top2 + 23, `${ms >= 10 ? Math.round(ms) : ms} ms`, { weight: 700 });
  });
  return g.render();
}

const FIGURES = { kills, lease, recovery, results };
const check = process.argv.includes('--check');
const stale: string[] = [];
for (const [name, draw] of Object.entries(FIGURES)) {
  for (const theme of Object.keys(THEMES) as Theme[]) {
    const file = path.join(OUT, `${name}-${theme}.svg`);
    const svg = draw(theme);
    if (!check) writeFileSync(file, svg);
    else {
      let old = '';
      try { old = readFileSync(file, 'utf8').replace(/\r\n/g, '\n'); } catch { /* a missing file is stale too */ }
      if (old !== svg) stale.push(path.basename(file));
    }
  }
}
if (stale.length) {
  console.error(`out of date: ${stale.join(', ')}; run npm run figures`);
  process.exitCode = 1;
}
