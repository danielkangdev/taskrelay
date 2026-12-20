// Runs the crash test and films the live Grafana page: node record.mjs <out dir> <browser.exe>
import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
const [out, browser] = process.argv.slice(2);
rmSync(`${out}/frames`, { recursive: true, force: true }); mkdirSync(`${out}/frames`, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
const run = spawn('node', ['run.mjs'], { stdio: ['ignore', 'pipe', 'inherit'] });
let log = ''; run.stdout.on('data', (d) => { log += d; process.stdout.write(d); });
const exited = new Promise((r) => run.on('exit', r));
while (!/"start":\d+/.test(log)) await sleep(50);
const t0 = Number(log.match(/"start":(\d+)/)[1]);
const edge = spawn(browser, ['--headless=new', '--remote-debugging-port=9333', `--user-data-dir=${out}/profile`, '--no-first-run', '--hide-scrollbars', 'about:blank'], { stdio: 'ignore' });
let page;
while (!page) { await sleep(200); try { page = (await (await fetch('http://127.0.0.1:9333/json')).json()).find((t) => t.type === 'page'); } catch { /* starting */ } }
const ws = new WebSocket(page.webSocketDebuggerUrl); await new Promise((r) => (ws.onopen = r));
let id = 0; const wait = {};
ws.onmessage = (e) => { const m = JSON.parse(e.data); wait[m.id]?.(m.result); };
const cdp = (method, params = {}) => new Promise((r) => { wait[++id] = r; ws.send(JSON.stringify({ id, method, params })); });
await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1.5, mobile: false });
await cdp('Page.navigate', { url: `http://127.0.0.1:3001/d/crash?kiosk&theme=dark&refresh=1s&from=${t0}&to=${t0 + 66_000}` });
await sleep(t0 - Date.now());
let n = 0;
// Grafana does not refresh a fixed time range by itself, so press its refresh shortcut (d, then r).
const key = async (k) => { for (const type of ['keyDown', 'keyUp']) await cdp('Input.dispatchKeyEvent', { type, key: k, code: `Key${k.toUpperCase()}`, text: type === 'keyDown' ? k : undefined, windowsVirtualKeyCode: k.toUpperCase().charCodeAt(0) }); };
for (let t = t0; t < t0 + 69_000; t += 250) {
  await sleep(t - Date.now());
  if (n % 2 === 0) { await key('d'); await key('r'); }
  const s = await cdp('Page.captureScreenshot', { format: 'jpeg', quality: 92, clip: { x: 0, y: 28, width: 1280, height: 720, scale: 1 } });
  writeFileSync(`${out}/frames/${String(n++).padStart(4, '0')}.jpg`, Buffer.from(s.data, 'base64'));
}
console.log(`${n} frames, last at ${(Date.now() - t0) / 1000}s`);
await exited; ws.close(); edge.kill();
