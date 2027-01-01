// Opens ten everyday sites in bloodterm and writes benchmark.json. See BENCHMARK.md.
// Each load has a bloodterm of its own, with no cookies and no cache, so its memory is its own.
// BLOODTERM_CA_FILE works as it does for bloodterm itself. Certificate checks are always on.
// Usage: bun test/bench.mjs [folder for screenshots] [runs]
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, release, tmpdir, totalmem } from 'node:os';
import { join } from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname, out = process.argv[2], RUNS = +(process.argv[3] || 3), SETTLE = 6000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
if (out) mkdirSync(out, { recursive: true });

const js = (s) => new Response(s, { headers: { 'content-type': 'text/javascript' } });
const app = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
  const p = new URL(req.url).pathname;
  if (p === '/') return new Response('<!doctype html><title>starting</title><div id=root></div><script type="module" src="/main.js"></script>', { headers: { 'content-type': 'text/html' } });
  if (p === '/main.js') return js(`import { double } from './lib.js'; const d = await (await fetch('/api', { method: 'POST', body: '21' })).json(); window.appAnswer = double(d.n); document.title = 'ESM answer ' + window.appAnswer; document.querySelector('#root').textContent = document.title;`);
  if (p === '/lib.js') return js('export const double = (n) => n * 2;');
  if (p === '/api') return Response.json({ n: +(await req.text()) });
  return new Response('', { status: 404 });
} });
const SITES = ['https://example.com/', 'https://news.ycombinator.com/', 'https://coey.dev/blog', 'https://github.com/oven-sh/bun', 'https://developer.mozilla.org/en-US/docs/Web/JavaScript', 'https://en.wikipedia.org/wiki/Web_browser', 'https://lobste.rs/', 'https://x.com/', 'https://www.npmjs.com/', `http://127.0.0.1:${app.port}/`];

// Looks from inside the page: what its own scripts did, and which of them failed.
const START = `const had = new Set(Object.getOwnPropertyNames(window)); let errors = [];
addEventListener('error', (e) => { if (e.message) errors.push(e.message); }); addEventListener('unhandledrejection', (e) => errors.push(String(e.reason?.message || e.reason)));
setTimeout(() => { const n = performance.getEntriesByType('navigation')[0] || {};
  __blood.log(JSON.stringify({ url: location.href, title: document.title, ready: document.readyState, scripts: document.scripts.length, files: performance.getEntriesByType('resource').filter((r) => r.initiatorType === 'script' || /\\.m?js(\\?|$)/.test(r.name)).length,
    globals: Object.getOwnPropertyNames(window).filter((k) => !had.has(k) && !/^(\\d+|__b[th].*)$/.test(k) && !document.getElementById(k)).length, errors: errors.length, first: (errors[0] || '').slice(0, 160), text: (document.body?.innerText || '').trim().length, response: Math.round(n.responseStart || 0), dcl: Math.round(n.domContentLoadedEventEnd || 0), load: Math.round(n.loadEventEnd || 0) })); }, ${SETTLE - 500});`;

// Everything bloodterm starts is the browser. On Linux its page processes have another name.
function memory(pid) {
  const rows = Bun.spawnSync(['ps', '-axo', 'pid=,ppid=,rss=']).stdout.toString().trim().split('\n').map((l) => l.trim().split(/\s+/));
  const under = (p) => rows.filter((r) => r[1] === String(p)).flatMap((r) => [r, ...under(r[0])]);
  const mb = (list) => list.reduce((n, r) => n + +r[2] / 1024, 0);
  return { browser: mb(under(pid)), all: mb([...rows.filter((r) => r[0] === String(pid)), ...under(pid)]) };
}

async function visit(url, name) {
  const dir = mkdtempSync(join(tmpdir(), 'bloodterm-bench-')), scripts = join(dir, 'scripts');
  mkdirSync(scripts);
  writeFileSync(join(scripts, 'look.js'), START);
  writeFileSync(join(scripts, 'manifest.json'), JSON.stringify({ scripts: [{ id: 'look', matches: ['<all_urls>'], runAt: 'document-start' }] }));
  const child = spawn(process.execPath, [join(ROOT, 'server.mjs')], { stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, PORT: '0', BLOODTERM_DATA_DIR: dir, BLOODTERM_CONFIG_DIR: dir, BLOODTERM_BLOCKLIST: '', BLOODTERM_BROWSER_ARGS: '' } });
  const port = await new Promise((ok) => child.stdout.on('data', (d) => { const m = String(d).match(/on :(\d+)/); if (m) ok(m[1]); }));
  const base = `http://127.0.0.1:${port}/`, tab = crypto.randomUUID();
  const op = async (o) => (await fetch(`${base}api/op?tab=${tab}`, { method: 'POST', body: JSON.stringify({ mode: 'visual', ...o }) })).json();
  let peak = { browser: 0, all: 0 };
  await op({ op: 'resize', width: 1280, height: 800, scale: 1 });
  const idle = memory(child.pid), timer = setInterval(() => { const m = memory(child.pid); peak = { browser: Math.max(peak.browser, m.browser), all: Math.max(peak.all, m.all) }; }, 100);
  const t = performance.now(), first = await op({ op: 'open', url }), shown = Math.round(performance.now() - t);
  let look = null;
  for (const end = Date.now() + SETTLE + 6000; Date.now() < end && !look; await sleep(250)) { const { logs } = await (await fetch(`${base}api/scripts/logs`)).json(); look = logs.at(-1) && JSON.parse(logs.at(-1).text); }
  const late = await op({ op: 'view' }), { restarts, browser, tlsGate } = await (await fetch(`${base}healthz`)).json();
  clearInterval(timer);
  if (out && late.state?.frame) writeFileSync(join(out, `${name}.webp`), Buffer.from(late.state.frame.split(',')[1], 'base64'));
  await new Promise((ok) => { child.once('exit', ok); child.kill('SIGTERM'); });
  rmSync(dir, { recursive: true, force: true });
  return { first: first.state?.httpStatus ?? null, status: late.state?.httpStatus ?? null, shown, notice: late.state?.notice || first.error || '', challenge: late.state?.challenge ?? null, look, idle: Math.round(idle.browser), peak: Math.round(peak.browser), peakAll: Math.round(peak.all), restarts, browser, caRelay: tlsGate.enabled };
}

const median = (a) => [...a].sort((x, y) => x - y)[a.length >> 1];
const results = [];
for (const [i, url] of SITES.entries()) {
  const runs = [], name = String(i + 1).padStart(2, '0');
  for (let r = 0; r < RUNS; r++) { runs.push(await visit(url, `${name}-${r + 1}`)); console.log(url, JSON.stringify(runs.at(-1))); await sleep(1500); }
  results.push({ url: i === 9 ? 'http://127.0.0.1 ESM app' : url, runs });
}
app.stop(true);
writeFileSync(join(ROOT, 'benchmark.json'), JSON.stringify({ at: new Date().toISOString(), machine: `${cpus()[0].model}, ${Math.round(totalmem() / 2 ** 30)} GB, ${process.platform} ${release()} ${process.arch}`, browser: results[0].runs[0].browser, caRelay: results[0].runs[0].caRelay, runs: RUNS, settleMs: SETTLE, results }, null, 1) + '\n');
for (const { url, runs } of results) console.log([url, runs.map((r) => r.status).join('/'), `${median(runs.map((r) => r.shown))} ms`, `${Math.max(...runs.map((r) => r.peak))} MB`, runs[0].look?.globals].join(' | '));
