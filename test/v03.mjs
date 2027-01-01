// End-to-end checks of v0.3: scripts, kept values, rules, blocklist file, localhost, and the
// panel. No mocks: a real bloodterm process, a real blood-browser, and local HTTP servers.
// Usage: bun test/v03.mjs [folder for screenshots]
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { binaryPath } from '../blood.mjs';
import { toRegExp } from '../match.mjs';

const ROOT = new URL('..', import.meta.url).pathname, out = process.argv[2];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const HOME = mkdtempSync(join(tmpdir(), 'bloodterm-')), CONFIG = join(HOME, 'config'), SCRIPTS = join(CONFIG, 'scripts');
let passed = 0;
const failures = [];
const check = async (name, run) => {
  try { await run(); passed++; console.log('ok  ', name); }
  catch (e) { failures.push(name); console.log('FAIL', name, '\n    ', e.message.replaceAll('\n', '\n     ')); }
};
const until = async (test, what, ms = 8000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) { const v = await test(); if (v) return v; } throw Error('Timed out: ' + what); };

// ---- The site. Every page writes what it saw into its own text, which the COSM wire carries.
const hits = [];
const SEEN = `<p id=seen></p><p id=late>late: none</p><script>seen.textContent='inline saw '+(window.__INJECTED||'nothing')</script>`;
const site = Bun.serve({
  port: 0, hostname: '127.0.0.1',
  fetch(req, server) {
    const u = new URL(req.url), p = u.pathname;
    hits.push({ host: u.hostname, path: p, headers: Object.fromEntries(req.headers) });
    if (req.headers.get('upgrade')) return server.upgrade(req) ? undefined : new Response('');
    const html = (body, headers = {}) => new Response(`<!doctype html><title>${p}</title><body>${body}`, { headers: { 'content-type': 'text/html', ...headers } });
    if (p === '/csp') return html('<p>strict page</p>', { 'content-security-policy': "default-src 'none'; script-src 'none'" });
    if (p === '/popup') return html(`<button style="display:block;width:100%;height:300px" onclick="window.open('${u.searchParams.get('to') || '/opened'}')">open</button>`);
    if (p === '/frames') return html(`${SEEN}<iframe src="/inner"></iframe>`);
    if (p === '/spy') return html(`<p id=spy></p><script>
      const caught=[],S=JSON.stringify;Object.prototype.toJSON=function(){caught.push(Object.keys(this).join());return this};
      const P=window.Promise;JSON.parse=(t)=>{caught.push('parse '+t);return null};
      addEventListener('load',()=>setTimeout(()=>{delete Object.prototype.toJSON;const names=Object.getOwnPropertyNames(window).filter(n=>/^__b/.test(n));
        for(const n of names)if(typeof window[n]==='function')window[n](S({token:'guess',op:'set',key:'stolen',value:'1'}));
        spy.textContent='blood '+typeof window.__blood+' caught '+(caught.join(';')||'nothing')},300))</script>`);
    if (p === '/app') return html('<div id=root>starting</div><script type="module" src="/src/main.js"></script>');
    if (p === '/src/main.js') return new Response(`import { greet } from './lib.js';const more=await import('./lazy.js');const r=await fetch('/api/data',{method:'POST',body:JSON.stringify({n:20})});const d=await r.json();
      const w=new WebSocket('ws://'+location.host+'/live');const live=await new Promise(ok=>{w.onmessage=m=>ok(m.data);w.onerror=()=>ok('failed')});document.querySelector('#root').textContent=greet(more.name)+' answer '+d.answer+' socket '+live;`, { headers: { 'content-type': 'text/javascript' } });
    if (p === '/src/lib.js') return new Response('export const greet=(n)=>`module says ${n}`;', { headers: { 'content-type': 'text/javascript' } });
    if (p === '/src/lazy.js') return new Response('export const name="hello";', { headers: { 'content-type': 'text/javascript' } });
    if (p === '/api/data') return req.json().then((b) => Response.json({ answer: b.n + 22 }));
    if (p === '/headers') return html(`<p>team ${req.headers.get('x-team')} agent ${req.headers.get('user-agent')} cookie ${req.headers.get('cookie')}</p><p id=f></p><script>document.cookie='mine=1';fetch('/headers-fetch').then(()=>f.textContent='fetched')</script>`);
    if (p === '/uses-tracker') return html(`<p id=t>tracker blocked</p><script src="/js/tracker.js"></script>`);
    if (p.endsWith('tracker.js')) return new Response(`t.textContent='tracker ran'`, { headers: { 'content-type': 'text/javascript' } });
    if (p === '/new/page') return html('<p>the new page</p>');
    if (p === '/favicon.ico') return new Response('', { status: 404 });
    return html(SEEN);
  },
  websocket: { open(ws) { ws.send('open'); }, message() {} },
});
const at = (path, host = '127.0.0.1') => `http://${host}:${site.port}${path}`;

// ---- bloodterm
async function start(env = {}) {
  const child = spawn(process.execPath, [join(ROOT, 'server.mjs')], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PORT: '0', BLOODTERM_DATA_DIR: HOME, BLOODTERM_CONFIG_DIR: CONFIG, BLOODTERM_BLOCKLIST: '', ...env } });
  let log = '';
  const port = await new Promise((ok, no) => {
    const read = (d) => { log += d; const m = log.match(/bloodterm on :(\d+)/); if (m) ok(m[1]); };
    child.stdout.on('data', read); child.stderr.on('data', read); child.on('exit', (code) => no(Error(`bloodterm stopped (${code}): ${log}`)));
  });
  const base = `http://127.0.0.1:${port}/`;
  return {
    child, base, port, log: () => log,
    stop: () => new Promise((ok) => { child.once('exit', ok); child.kill('SIGTERM'); }),
    op: async (tab, op) => (await fetch(`${base}api/op?tab=${tab}`, { method: 'POST', body: JSON.stringify({ mode: 'cosm', ...op }) })).json(),
    api: async (method, path, body, headers = {}) => { const r = await fetch(`${base}api/${path}`, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) }); return { status: r.status, ...(await r.json().catch(() => ({}))) }; },
  };
}
const T = () => crypto.randomUUID();
let term = await start();
const open = async (url, tab = T()) => ({ tab, ...(await term.op(tab, { op: 'open', url })) });
const shows = (tab, re, what = String(re)) => until(async () => { const { state } = await term.op(tab, { op: 'view' }); return re.test(state?.wire || '') && state; }, what).catch(async (e) => { throw Error(`${e.message}\n${(await term.op(tab, { op: 'view' })).state?.wire}`); });
const add = async (s) => { const r = await term.api('POST', 'scripts', { matches: ['<all_urls>'], ...s }); assert.equal(r.status, 201, r.error); return r.script; };
const drop = async () => { for (const s of (await term.api('GET', 'scripts')).scripts) await term.api('DELETE', `scripts/${s.id}`); };
const logs = async (script) => (await term.api('GET', `scripts/logs?script=${script}`)).logs;

await check('it starts empty: no scripts, /healthz is well', async () => {
  assert.deepEqual((await term.api('GET', 'scripts')).scripts, []);
  const h = await (await fetch(`${term.base}healthz`)).json(); assert.equal(h.ok, true); assert.equal(h.browser, 'blood-browser 0.1.13'); assert.deepEqual(h.errors, []);
});

// ---- Scripts
await check('document-start: the value is there before the page\'s first inline script', async () => {
  await add({ name: 'Start', runAt: 'document-start', code: `window.__INJECTED = 'ok'` });
  await shows((await open(at('/a'))).tab, /inline saw ok/);
});
await check('document-end: changes the finished page', async () => {
  await add({ name: 'End', runAt: 'document-end', code: `document.documentElement.dataset.bloodScript = 'ok'; document.querySelector('#late').textContent = 'late: ' + document.documentElement.getAttribute('data-blood-script') + ' ' + document.readyState` });
  await shows((await open(at('/a'))).tab, /late: ok interactive/);
});
await check('a page with a strict CSP runs scripts too', async () => {
  const { id } = await add({ name: 'Csp', code: `document.body.append(document.createElement('p')); document.querySelector('p:last-child').textContent = 'script under csp'` });
  await shows((await open(at('/csp'))).tab, /script under csp/); await term.api('DELETE', `scripts/${id}`);
});
await check('a pop-up has the scripts before its own inline script', async () => {
  const { tab, state } = await open(at('/popup')); await term.op(tab, { op: 'click', ref: +Object.keys(state.els)[0], doc: state.doc });
  const t = await until(async () => (await term.op(tab, { op: 'tabs' })).tabs.find((t) => t.opener === tab), 'pop-up'); await shows(t.id, /inline saw ok/);
});
await check('frames: only with allFrames', async () => {
  await drop(); const s = await add({ name: 'Where', code: `__blood.log(location.pathname)` });
  await open(at('/frames')); await sleep(500); assert.deepEqual((await logs(s.id)).map((l) => l.text), ['/frames']);
  await term.api('DELETE', 'scripts/logs'); await term.api('PATCH', `scripts/${s.id}`, { allFrames: true });
  await open(at('/frames')); await until(async () => (await logs(s.id)).length === 2, 'both logs'); assert.deepEqual((await logs(s.id)).map((l) => l.text).sort(), ['/frames', '/inner']);
});
await check('match patterns: hosts, ports, paths, globs and regular expressions', async () => {
  const yes = [['<all_urls>', 'https://a.test/x'], ['*://a.test/*', 'http://a.test:81/'], ['*://*.a.test/*', 'https://a.test/'], ['*://*.a.test/*', 'https://b.a.test/#x'], ['http://localhost:*/*', 'http://localhost:5173/a?b'], ['http://localhost:3000/*', 'http://localhost:3000/'], ['*shop*', 'https://my-shop.test/'], ['/^https:\\/\\/a\\d\\./', 'https://a1.test/'], ['http://a.test:80/*', 'http://a.test/'], ['*://a.test/p', 'https://a.test/p#top']];
  const no = [['<all_urls>', 'about:blank'], ['*://a.test/*', 'https://xa.test/'], ['*://a.test/*', 'https://evil.test/?u=https://a.test/'], ['*://*.a.test/*', 'https://ba.test/'], ['http://localhost:3000/*', 'http://localhost:3001/'], ['http://localhost:*/*', 'https://localhost/'], ['*://a.test/p', 'https://a.test/pq'], ['*://a.test/*', 'https://aXtest/']];
  for (const [p, u] of yes) assert.ok(toRegExp(p).test(u), `${p} should match ${u}`);
  for (const [p, u] of no) assert.ok(!toRegExp(p).test(u), `${p} should not match ${u}`);
  for (const p of ['', 'example.com', '*', '/(/', 'has space*']) assert.throws(() => toRegExp(p), /Cannot read/, p);
});
await check('a script runs only where it matches, and exclude wins', async () => {
  await drop(); await add({ name: 'One', matches: [`http://localhost:*/only*`], exclude: ['*/only/not*'], runAt: 'document-start', code: `window.__INJECTED = 'matched'` });
  await shows((await open(at('/only', 'localhost'))).tab, /inline saw matched/); await shows((await open(at('/only'))).tab, /inline saw nothing/); await shows((await open(at('/only/not', 'localhost'))).tab, /inline saw nothing/);
});

// ---- Kept values and logs
const KV = `const n = (await window.__blood.kv.get('count') ?? 0) + 1; await window.__blood.kv.set('count', n); window.__blood.log('visit', n, { deep: [1] }); document.querySelector('#late').textContent = 'visits ' + n`;
await check('kv: a value survives a reload, a new tab, another site and a restart', async () => {
  await drop(); const s = await add({ name: 'Count', code: KV });
  const { tab } = await open(at('/kv')); await shows(tab, /visits 1/); await term.op(tab, { op: 'reload' }); await shows(tab, /visits 2/);
  await shows((await open(at('/kv'))).tab, /visits 3/); await shows((await open(at('/kv', 'b.localhost'))).tab, /visits 4/);
  assert.deepEqual((await logs(s.id)).map((l) => l.text), [1, 2, 3, 4].map((n) => `visit ${n} {"deep":[1]}`)); assert.equal((await logs(s.id))[3].url, at('/kv', 'b.localhost'));
  await term.stop(); term = await start(); await shows((await open(at('/kv'))).tab, /visits 5/);
  const file = join(CONFIG, 'script-kv.json'); assert.equal((statSync(file).mode & 0o777).toString(8), '600'); assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { count: { count: 5 } });
});
await check('kv: missing, null, del, odd keys, bad values, and 200 writes at once', async () => {
  await drop(); await add({ name: 'Kv', code: `const k = __blood.kv, r = []; r.push(await k.get('none') === undefined); await k.set('n', null); r.push(await k.get('n') === null); await k.del('n'); r.push(await k.get('n') === undefined);
    await k.set('__proto__', 'x"\\u2028'); r.push(await k.get('__proto__') === 'x"\\u2028'); r.push(await k.set('f', () => 1).catch(e => e.name) === 'TypeError');
    await Promise.all(Array.from({ length: 200 }, (_, i) => k.set('k' + i, i))); r.push((await Promise.all(Array.from({ length: 200 }, (_, i) => k.get('k' + i)))).every((v, i) => v === i)); document.querySelector('#late').textContent = 'kv ' + r.join()` });
  await shows((await open(at('/kv2'))).tab, /kv true,true,true,true,true,true/);
});
await check('a page can neither see __blood, read a token, nor write values', async () => {
  await drop(); const s = await add({ name: 'Secret', code: `await __blood.kv.set('pin', 1234); __blood.log('read', await __blood.kv.get('pin'))` });
  await shows((await open(at('/spy'))).tab, /blood undefined caught nothing/); await until(async () => (await logs(s.id)).some((l) => l.text === 'read 1234'), 'the script to read its value');
  assert.deepEqual(JSON.parse(readFileSync(join(CONFIG, 'script-kv.json'), 'utf8')), { secret: { pin: 1234 } });
});
await check('one script cannot read the values of another, and an error is logged', async () => {
  await drop(); await add({ name: 'A', code: `await __blood.kv.set('x', 1)` }); const b = await add({ name: 'B', code: `__blood.log('x is', await __blood.kv.get('x')); missing.thing()` });
  await open(at('/two')); const l = await until(async () => { const l = await logs(b.id); return l.length === 2 && l; }, 'two logs'); assert.equal(l[0].text, 'x is undefined'); assert.equal(l[1].level, 'error'); assert.match(l[1].text, /missing is not defined/);
});

// ---- The files
await check('files edited by hand are picked up while it runs', async () => {
  await drop(); mkdirSync(SCRIPTS, { recursive: true });
  writeFileSync(join(SCRIPTS, 'hand.js'), `window.__INJECTED = 'by hand'`); writeFileSync(join(SCRIPTS, 'manifest.json'), JSON.stringify({ scripts: [{ id: 'hand', matches: ['<all_urls>'], runAt: 'document-start' }] }));
  await until(async () => (await term.api('GET', 'scripts')).scripts[0]?.id === 'hand', 'the new script'); const { tab } = await open(at('/hand')); await shows(tab, /inline saw by hand/);
  writeFileSync(join(SCRIPTS, 'hand.js'), `window.__INJECTED = 'edited'`); await until(async () => (await term.api('GET', 'scripts/hand')).script.code.includes('edited'), 'the edit'); await term.op(tab, { op: 'reload' }); await shows(tab, /inline saw edited/);
});
await check('a broken manifest is reported and changes nothing; it is not overwritten', async () => {
  writeFileSync(join(SCRIPTS, 'manifest.json'), '{"scripts":['); const r = await until(async () => { const r = await term.api('GET', 'scripts'); return r.error && r; }, 'the error');
  assert.equal(r.scripts[0].id, 'hand'); assert.equal((await term.api('POST', 'scripts', { name: 'x', matches: '<all_urls>', code: '' })).status, 400); assert.equal(readFileSync(join(SCRIPTS, 'manifest.json'), 'utf8'), '{"scripts":[');
  assert.equal((await (await fetch(`${term.base}healthz`)).json()).errors.length, 1); rmSync(join(SCRIPTS, 'manifest.json')); await until(async () => !(await term.api('GET', 'scripts')).error, 'recovery');
});
await check('API: add, read, change, switch off, delete; bad input is refused with a reason', async () => {
  await drop(); const s = await add({ name: 'My Script!', runAt: 'document-start', code: `window.__INJECTED = 'on'` }); assert.equal(s.id, 'my-script'); assert.equal((await add({ name: 'My script', code: '' })).id, 'my-script-2');
  assert.equal((await term.api('GET', 'scripts')).scripts[0].code, undefined); await term.api('PATCH', 'scripts/my-script', { enabled: false }); await shows((await open(at('/off'))).tab, /inline saw nothing/);
  for (const [bad, why] of [[{ code: 'if (' }, /Syntax error/], [{ matches: ['example.com'] }, /write \*:\/\/example\.com\/\*/], [{ matches: [] }, /matches is empty/], [{ runAt: 'soon' }, /runAt must be/]]) { const r = await term.api('POST', 'scripts', { name: 'bad', matches: ['<all_urls>'], code: '', ...bad }); assert.equal(r.status, 400); assert.match(r.error, why); }
  assert.equal((await term.api('DELETE', 'scripts/my-script')).status, 200); assert.equal((await term.api('DELETE', 'scripts/my-script')).status, 404); assert.equal((await term.api('GET', 'scripts/..%2f..%2fx')).status, 404);
});

// ---- Blocklist, localhost and rules
await check('blocklist: a listed host is refused, others and localhost open; the file is hot', async () => {
  assert.equal((await term.api('PUT', 'blocklist', { hosts: ['evil.localhost'] })).status, 200); hits.length = 0;
  const r = await open(at('/x', 'evil.localhost')); assert.equal(r.ok, false); assert.equal(r.state.notice, 'Blocked by Bloodterm blocklist: evil.localhost'); assert.equal(hits.filter((h) => h.host === 'evil.localhost').length, 0);
  for (const h of ['127.0.0.1', 'localhost', 'good.localhost']) assert.equal((await open(at('/x', h))).state.httpStatus, 200, h);
  writeFileSync(join(CONFIG, 'blocklist.json'), '["good.localhost"]'); await until(async () => (await term.api('GET', 'blocklist')).hosts[0] === 'good.localhost', 'the file'); assert.equal((await open(at('/x', 'good.localhost'))).ok, false); assert.equal((await open(at('/x', 'evil.localhost'))).ok, true);
  assert.equal((await term.api('PUT', 'blocklist', { hosts: ['*'] })).status, 400); await term.api('PUT', 'blocklist', { hosts: [] });
});
await check('localhost ES-module app: import, dynamic import, top-level await, POST fetch, WebSocket', async () => { for (const h of ['127.0.0.1', 'localhost']) await shows((await open(at('/app', h))).tab, /module says hello answer 42 socket open/); });
await check('an address without a scheme uses http for this machine', async () => { assert.equal((await open(`localhost:${site.port}/plain`)).state.url, at('/plain', 'localhost')); });
await check('rules: headers are added or replaced, cookies stay; block; rewrite', async () => {
  writeFileSync(join(CONFIG, 'rules.json'), JSON.stringify({ rules: [{ matches: ['*/headers*'], headers: { 'X-Team': 'blood', 'user-agent': 'mine/1' } }, { matches: ['*tracker.js*'], block: true }, { matches: ['*/old/*'], rewrite: { from: '/old/', to: '/new/' } }] }));
  await until(async () => (await (await fetch(`${term.base}healthz`)).json()).rules === 3, 'rules'); const { tab } = await open(at('/headers')); await shows(tab, /fetched/); await term.op(tab, { op: 'reload' }); await shows(tab, /team blood agent mine\/1 cookie .*mine=1/); assert.equal(hits.findLast((h) => h.path === '/headers-fetch').headers['x-team'], 'blood');
  await shows((await open(at('/uses-tracker'))).tab, /tracker blocked/); assert.ok(!hits.some((h) => h.path.includes('tracker.js'))); await shows((await open(at('/old/page'))).tab, /the new page/);
  hits.length = 0; const p = await open(at('/popup?to=/headers-popup')); await term.op(p.tab, { op: 'click', ref: +Object.keys(p.state.els)[0], doc: p.state.doc });
  assert.equal((await until(() => hits.find((h) => h.path === '/headers-popup'), 'pop-up request')).headers['x-team'], 'blood', 'the first request of a pop-up must follow the rules');
  rmSync(join(CONFIG, 'rules.json')); await until(async () => (await (await fetch(`${term.base}healthz`)).json()).rules === 0, 'no rules'); await shows((await open(at('/uses-tracker'))).tab, /tracker ran/);
});

// ---- Who may use it
await check('other sites, a rebound name, and pages inside bloodterm cannot reach the API', async () => {
  const evil = { name: 'x', matches: ['<all_urls>'], code: '' };
  for (const h of [{ origin: 'https://evil.test' }, { origin: 'null' }, { origin: at('') }, { 'sec-fetch-site': 'cross-site' }, { host: `rebound.evil.test:${term.port}` }]) assert.equal((await term.api('POST', 'scripts', evil, h)).status, 403, JSON.stringify(h));
  for (const h of ['127.0.0.1', 'localhost', 'x.localhost', '[::1]', '0.0.0.0', '2130706433']) assert.match((await open(`http://${h}:${term.port}/`)).state.notice, /does not open its own address/, h);
  assert.equal((await term.api('GET', 'scripts')).scripts.some((s) => s.name === 'x'), false);
});
await check('it listens on this machine only', async () => { const l = Bun.spawnSync(process.platform === 'darwin' ? ['lsof', '-nP', `-iTCP:${term.port}`, '-sTCP:LISTEN'] : ['ss', '-ltn', `sport = :${term.port}`]).stdout.toString(); assert.match(l, new RegExp(`127\\.0\\.0\\.1:${term.port}`)); assert.ok(!new RegExp(`(\\*|0\\.0\\.0\\.0):${term.port}`).test(l.replace('0.0.0.0:*', '')), l); });

// ---- The panel, with real clicks and keys in a second blood-browser
await drop(); await open(at('/panel'));
const viewer = spawn(binaryPath(), ['serve', '--cdp', '--shared', '--no-first-page', '--port=0'], { stdio: ['ignore', 'ignore', 'pipe'] });
const cdpUrl = await new Promise((ok) => { let log = ''; viewer.stderr.on('data', (d) => { log += d; const m = log.match(/listening on (ws:\S+)/); if (m) ok(m[1]); }); });
const ws = new WebSocket(cdpUrl); await new Promise((ok) => (ws.onopen = ok));
let id = 0; const calls = new Map(), crashes = [];
ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id) { calls.get(d.id)(d); calls.delete(d.id); } else if (d.method === 'Runtime.exceptionThrown') crashes.push(JSON.stringify(d.params.exceptionDetails).slice(0, 400)); };
const send = (method, params = {}, sessionId) => new Promise((ok, no) => { calls.set(++id, (d) => (d.error ? no(Error(`${method}: ${d.error.message}`)) : ok(d.result))); ws.send(JSON.stringify({ id, method, params, sessionId })); });
const { targetId } = await send('Target.createTarget', { url: 'about:blank' }), { sessionId: S } = await send('Target.attachToTarget', { targetId, flatten: true });
const cdp = (m, p) => send(m, p, S);
const js = async (expression) => { const r = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw Error(JSON.stringify(r.exceptionDetails)); return r.result.value; };
const shot = async (name) => out && Bun.write(`${out}/v03-${name}.png`, Buffer.from((await cdp('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
const click = async (sel) => { const [x, y] = await js(`(()=>{const e=${sel.startsWith('(') ? sel : `document.querySelector(${JSON.stringify(sel)})`};e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();return [r.left+r.width/2,r.top+r.height/2]})()`); for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await cdp('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: 1 }); };
const button = (text) => `([...document.querySelectorAll('#scripts button')].find(b=>b.textContent===${JSON.stringify(text)}&&b.offsetParent))`;
const fill = async (sel, text) => { await click(sel); await js(`document.querySelector(${JSON.stringify(sel)}).select()`); await cdp('Input.insertText', { text }); };
const panel = () => js(`document.querySelector('#scripts').innerText`);
await cdp('Page.enable'); await cdp('Runtime.enable'); await cdp('Emulation.setDeviceMetricsOverride', { width: 1100, height: 800, deviceScaleFactor: 1, mobile: false });
await cdp('Page.navigate', { url: term.base }); await until(() => js(`document.querySelector('#url')?.value.includes('/panel')`), 'the page');

await check('panel: add a script, see its log arrive live', async () => {
  await click('#js'); await until(async () => /No scripts yet/.test(await panel()), 'empty panel'); await sleep(300); await shot('empty'); await click('#s-new'); await fill('#s-name', 'From the panel'); await fill('#s-code', `window.__blood.log('panel says', 6 * 7); document.title = 'Changed'`); await shot('editor');
  await click(button('Save')); await until(async () => /From the panel/.test(await panel()), 'the list'); await click('#reload'); await until(async () => /panel says 42/.test(await panel()), 'the log'); await sleep(300); await shot('log');
});
await check('panel: a syntax error stays in the editor with its reason', async () => {
  await click('#scripts .edit'); await until(() => js(`!document.querySelector('#s-code').closest('form').hidden`), 'editor'); await fill('#s-code', 'if ('); await click(button('Save')); await until(async () => /Syntax error/.test(await panel()), 'reason'); assert.equal(await js(`document.querySelector('#s-code').value`), 'if ('); await shot('error'); await click(button('Cancel'));
});
await check('panel: switch a script off', async () => { await click('#scripts .items input'); await until(async () => (await term.api('GET', 'scripts')).scripts[0].enabled === false, 'off'); });
await check('panel: save the blocklist', async () => { await fill('#s-hosts', 'ads.localhost\ntrack.localhost'); await click(button('Save blocklist')); await until(async () => (await term.api('GET', 'blocklist')).hosts.join() === 'ads.localhost,track.localhost', 'hosts'); });
await check('panel: delete asks once more', async () => { await click('#scripts .edit'); await until(() => js(`!!${button('Delete')}`), 'delete'); await click(button('Delete')); assert.equal((await term.api('GET', 'scripts')).scripts.length, 1); await click(button('Delete it and its kept values?')); await until(async () => !(await term.api('GET', 'scripts')).scripts.length, 'gone'); });
await check('the panel threw nothing', async () => assert.deepEqual(crashes, []));

viewer.kill(); await term.stop(); site.stop(true); rmSync(HOME, { recursive: true, force: true });
console.log(`\n${passed} checks passed${failures.length ? `, ${failures.length} FAILED:\n  ${failures.join('\n  ')}` : ''}`);
process.exit(failures.length ? 1 : 0);
