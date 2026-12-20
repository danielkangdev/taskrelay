// Writes grafana/crash.json. The dashboard is plain Grafana panels over SQL.
import { writeFileSync } from 'node:fs';
const ds = { type: 'grafana-postgresql-datasource', uid: 'jobs' };
const target = (rawSql, format = 'table', refId = 'A') => ({ refId, datasource: ds, rawQuery: true, editorMode: 'code', format, rawSql });
const color = { TaskRelay: '#5794F2', 'pg-boss': '#FF9830' };
const panels = [];
const add = (p, x, y, w, h) => panels.push({ id: panels.length + 1, datasource: ds, gridPos: { x, y, w, h }, ...p });
const stat = (system) => ({
  type: 'stat', title: system === 'TaskRelay' ? 'TaskRelay' : 'pg-boss 12.43',
  targets: [target(`SELECT (SELECT count(*) FROM demo.jobs WHERE system = '${system}' AND done) AS "finished",
    (SELECT count(*) FROM demo.recoveries WHERE system = '${system}' AND resumed_at IS NULL) AS "stuck jobs",
    (SELECT count(*) - count(DISTINCT job_id) FROM demo.runs WHERE system = '${system}') AS "restarted jobs",
    (SELECT count(*) - count(DISTINCT report_key) FROM demo.reports WHERE system = '${system}') AS "duplicate reports"`)],
  options: { colorMode: 'value', graphMode: 'none', textMode: 'value_and_name', reduceOptions: { calcs: ['lastNotNull'] }, orientation: 'vertical', justifyMode: 'center', text: { titleSize: 14, valueSize: 34 } },
  fieldConfig: { defaults: { color: { mode: 'fixed', fixedColor: 'text' } }, overrides: [
    { matcher: { id: 'byName', options: 'finished' }, properties: [{ id: 'color', value: { mode: 'fixed', fixedColor: color[system] } }] },
    { matcher: { id: 'byName', options: 'stuck jobs' }, properties: [{ id: 'color', value: { mode: 'thresholds' } }, { id: 'thresholds', value: { mode: 'absolute', steps: [{ color: 'text', value: null }, { color: 'red', value: 1 }] } }] }] },
});
const states = (system) => ({
  type: 'state-timeline', title: 'Workers: green up, red killed, yellow redoing a lost job',
  targets: [target(`SELECT at AS time, ${[1, 2, 3, 4].map((i) => `max(state) FILTER (WHERE worker IN ('worker-${i}', 'all')) AS "worker-${i}"`).join(', ')} FROM (SELECT at, worker, state FROM demo.worker_states WHERE system = '${system}'
    UNION ALL SELECT now(), 'all', ' ') s GROUP BY at ORDER BY at`)],
  options: { mergeValues: true, showValue: 'never', rowHeight: 0.8, legend: { showLegend: true, displayMode: 'list', placement: 'bottom' } },
  fieldConfig: { defaults: { custom: { spanNulls: true, fillOpacity: 85, lineWidth: 0 }, mappings: [{ type: 'value', options: {
    up: { color: 'green', index: 0 }, killed: { color: 'red', index: 1 }, 'redoing a lost job': { color: 'yellow', index: 2 }, ' ': { color: 'transparent', index: 3 } } }] }, overrides: [] },
});
const lines = (title, sql, extra = {}, range = {}) => ({
  type: 'timeseries', title, targets: Object.keys(color).map((s, i) => target(sql(s), 'time_series', 'AB'[i])),
  options: { legend: { showLegend: true, displayMode: 'list', placement: 'bottom' }, tooltip: { mode: 'multi' } },
  fieldConfig: { defaults: { min: 0, decimals: 0, ...range, custom: { lineWidth: 2, fillOpacity: 8, showPoints: 'never', ...extra } },
    overrides: Object.entries(color).map(([s, c]) => ({ matcher: { id: 'byName', options: s }, properties: [{ id: 'color', value: { mode: 'fixed', fixedColor: c } }] })) },
});
['TaskRelay', 'pg-boss'].forEach((s, i) => { add(stat(s), i * 12, 0, 12, 4); add(states(s), i * 12, 4, 12, 7); });
add(lines('Jobs finished', (s) => `SELECT finished_at AS time, row_number() OVER (ORDER BY finished_at) AS "${s}" FROM demo.jobs WHERE system = '${s}' AND done ORDER BY 1`), 0, 11, 12, 7);
add(lines('Jobs stuck on a dead worker', (s) => `SELECT t AS time, sum(d) OVER (ORDER BY t) AS "${s}" FROM (
  SELECT killed_at AS t, 1 AS d FROM demo.recoveries WHERE system = '${s}' UNION ALL SELECT resumed_at, -1 FROM demo.recoveries WHERE system = '${s}' AND resumed_at IS NOT NULL
  UNION ALL SELECT greatest(now(), (SELECT min(at) FROM demo.events)), 0) x ORDER BY 1`, { lineInterpolation: 'stepAfter', fillOpacity: 20 }, { max: 2 }), 12, 11, 12, 7);
writeFileSync(new URL('grafana/crash.json', import.meta.url), JSON.stringify({ uid: 'crash', title: 'Crash test: TaskRelay and pg-boss', timezone: 'browser', refresh: '1s', timepicker: { hidden: true }, time: { from: 'now-2m', to: 'now' }, schemaVersion: 41, panels }, null, 2) + '\n');
