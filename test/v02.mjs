// End-to-end checks of the four v0.2 features. No mocks: real bloodterm processes, real
// blood-browser, local HTTP servers as the sites, and a second blood-browser that uses the
// bloodterm page with real clicks and keys.
// Usage: bun test/v02.mjs [folder for screenshots]
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { binaryPath, Blood } from '../blood.mjs';
import { CookieJar } from '../cookies.mjs';
import { parseBlocklist, Policy } from '../policy.mjs';

const ROOT = new URL('..', import.meta.url).pathname, out = process.argv[2];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DATA = mkdtempSync(join(tmpdir(), 'bloodterm-')), JAR = join(DATA, 'cookies.json');
let passed = 0;
const failures = [];
const check = async (name, run) => {
  try { await run(); passed++; console.log('ok  ', name); }
  catch (e) { failures.push(name); console.log('FAIL', name, '\n    ', e.message.replaceAll('\n', '\n     ')); }
};
const until = async (test, what, ms = 8000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(40)) { const v = await test(); if (v) return v; } throw Error('Timed out: ' + what); };

// ---- The sites
const hits = [];
const html = (body, more = {}) => new Response(`<!doctype html><title>${more.title ?? 'Site'}</title><body style="margin:0;font:16px sans-serif">${body}`, { status: more.status, headers: { 'content-type': 'text/html', ...more.headers } });
const ICON = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="#0a7"/><circle cx="8" cy="8" r="4" fill="#fff"/></svg>';
let flaky = 503;
const site = Bun.serve({
  port: 0, hostname: '127.0.0.1',
  fetch(req, server) {
    const u = new URL(req.url), p = u.pathname;
    hits.push({ host: u.hostname, path: p, cookie: req.headers.get('cookie') || '' });
    if (req.headers.get('upgrade')) return server.upgrade(req) ? undefined : new Response('', { status: 400 });
    const status = /^\/status\/(\d+)$/.exec(p)?.[1];
    if (status === '204') return new Response(null, { status: 204 });
    if (status) return html(u.search ? '' : `<p>Answer ${status}</p>`, { status: +status });
    const to = u.searchParams.get('to');
    if (p === '/redirect') return new Response(null, { status: +(u.searchParams.get('code') || 302), headers: { location: to } });
    if (p === '/link') return html(`<a href="${to}" style="display:block;height:300px;background:#fd9">the link</a>`, { title: 'Links' });
    if (p === '/popup') return html(`<button style="display:block;width:100%;height:300px" onclick="window.open('${to}')">open</button>`, { title: 'Opener' });
    if (p === '/parts') return html(`<p>Parts</p><img src="http://evil.localhost:${site.port}/pixel.png"><script src="http://evil.localhost:${site.port}/x.js"></script><iframe src="http://evil.localhost:${site.port}/frame"></iframe>
      <p id=ws>…</p><script>fetch('http://evil.localhost:${site.port}/fetch').catch(()=>{});const w=new WebSocket('ws://evil.localhost:${site.port}/ws');w.onopen=()=>ws.textContent='socket open';w.onerror=()=>ws.textContent='socket refused'</script>`, { title: 'Parts' });
    if (p === '/challenge') return html(`<noscript>Enable JavaScript and cookies to continue</noscript><script>window._cf_chl_opt={cType:'managed'};</script><script src="/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1?ray=1"></script>`, { title: 'Just a moment...', status: 403, headers: { 'cf-mitigated': 'challenge' } });
    if (p === '/isolated') return html('<script>new RTCPeerConnection()</script>', { title: '', headers: { 'CF-BISO-Version': '1' } });
    if (p === '/challenge-quiet') return html(`<script>window._cf_chl_opt={cType:'managed'};</script>`, { title: 'One moment' });
    if (p === '/guarded') return html(`<p>An ordinary page behind Cloudflare</p><script>window.__CF$cv$params={r:'1'}</script><script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script>`, { title: 'Guarded' });
    if (p === '/flaky') return flaky === 200 ? html('<p>Back again</p>', { title: 'Recovered' }) : html('', { status: flaky });
    if (p === '/icon.svg') return new Response(ICON, { headers: { 'content-type': 'image/svg+xml' } });
    if (p === '/login') {
      const h = new Headers({ 'content-type': 'text/html' });
      for (const c of ['session=s3cret; Path=/; HttpOnly; SameSite=Lax', 'week=1; Path=/; Max-Age=604800', 'brief=1; Path=/; Max-Age=3', 'app=1; Path=/app', 'gone=1; Path=/; Max-Age=0']) h.append('set-cookie', c);
      if (u.hostname === 'a.localhost') h.append('set-cookie', 'wide=1; Domain=a.localhost; Path=/');
      return new Response('<title>In</title>Signed in', { headers: h });
    }
    if (p.endsWith('.js')) return new Response('', { headers: { 'content-type': 'text/javascript' } });
    if (p === '/favicon.ico') return new Response('', { status: 404 });
    return html(`<link rel="icon" href="/icon.svg"><p>Page ${p}</p><input id=f style="display:block;width:300px;height:40px" autofocus><p id=c>cookies: ${req.headers.get('cookie') || 'none'}</p>`, { title: `Page ${p}` });
  },
  websocket: { message() {} },
});
const gone = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('') }), shut = gone.port;
gone.stop(true);
const at = (path, host = '127.0.0.1') => `http://${host}:${site.port}${path}`;
const EVIL = at('/bad', 'evil.localhost');
const lastHit = (path) => hits.findLast((h) => h.path === path);
const sent = (path) => (lastHit(path)?.cookie || '').split('; ').filter(Boolean).sort();

// ---- bloodterm
async function start(env = {}) {
  const child = spawn(process.execPath, [join(ROOT, 'server.mjs')], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PORT: '0', BLOODTERM_DATA_DIR: DATA, BLOODTERM_CONFIG_DIR: join(DATA, 'config'), BLOODTERM_BLOCKLIST: 'evil.localhost, *.ads.localhost', ...env } });
  let log = '';
  const port = await new Promise((ok, no) => {
    const read = (d) => { log += d; const m = log.match(/bloodterm on :(\d+)/); if (m) ok(m[1]); };
    child.stdout.on('data', read); child.stderr.on('data', read); child.on('exit', (code) => no(Error(`bloodterm stopped (${code}): ${log}`)));
  });
  const base = `http://localhost:${port}/`;
  return {
    child, base, log: () => log,
    stop: (signal = 'SIGTERM') => new Promise((ok) => { child.once('exit', ok); child.kill(signal); }),
    op: async (tab, op, init = {}) => (await fetch(`${base}api/op?tab=${tab}`, { method: 'POST', body: JSON.stringify({ mode: 'cosm', ...op }), ...init })).json(),
  };
}
const T = () => crypto.randomUUID();
const find = (s, label) => +Object.entries(s.els).find(([, e]) => e.label.includes(label))[0];
let term = await start();
const open = async (url, tab = T()) => ({ tab, ...(await term.op(tab, { op: 'open', url })) });

// ---- 1. Never a silent blank page
for (const [code, words] of [[419, 'Blocked/rate-limited by'], [403, 'Blocked/rate-limited by'], [429, 'Blocked/rate-limited by'], [500, 'Server error at'], [503, 'Server error at'], [404, 'Page not found on']]) await check(`HTTP ${code}: status and notice, with and without a body`, async () => {
  for (const path of [`/status/${code}`, `/status/${code}?empty`]) {
    const r = await open(at(path));
    assert.equal(r.state.httpStatus, code);
    assert.equal(r.state.notice, `HTTP ${code} · ${words} 127.0.0.1`);
    assert.equal(r.state.banner.kind, 'http');
    assert.equal(r.state.challenge, null);
  }
});
await check('a good page has status 200 and no notice', async () => {
  const { state } = await open(at('/plain'));
  assert.deepEqual([state.httpStatus, state.challenge, state.notice, state.banner], [200, null, '', null]);
});
await check('an empty 200 page says so', async () => {
  const { state } = await open(at('/status/200?empty'));
  assert.equal(state.httpStatus, 200); assert.equal(state.notice, 'Blank page · 127.0.0.1 sent nothing to show');
});
await check('Cloudflare challenge pages are named, by header and by page content', async () => {
  for (const path of ['/challenge', '/challenge-quiet']) { const { state } = await open(at(path)); assert.equal(state.challenge, 'cloudflare'); assert.equal(state.notice, 'Bot challenge · 127.0.0.1'); }
});
await check('a browser isolation page says why it is blank', async () => { const { state } = await open(at('/isolated')); assert.equal(state.banner.kind, 'isolated'); assert.match(state.notice, /opens 127\.0\.0\.1 in browser isolation/); });
await check('an ordinary page behind Cloudflare is not called a challenge', async () => {
  const { state } = await open(at('/guarded')); assert.equal(state.challenge, null); assert.equal(state.banner, null);
});
await check('204, a refused connection and an unknown host each say what happened', async () => {
  const r = await open(at('/status/204')); assert.equal(r.ok, false); assert.equal(r.state.httpStatus, 204); assert.match(r.state.notice, /^HTTP 204 · Nothing to show from 127\.0\.0\.1$/);
  const c = await open(`http://127.0.0.1:${shut}/`); assert.equal(c.ok, false); assert.equal(c.state.notice, 'Could not load 127.0.0.1: connection refused');
  assert.equal((await term.op(c.tab, { op: 'view' })).state.notice, c.state.notice, 'the notice must stay on later pictures');
  const n = await open('http://nope.invalid/'); assert.match(n.state.notice, /nope\.invalid/);
});
await check('Reload clears the notice once the site is well again', async () => {
  flaky = 503;
  const r = await open(at('/flaky')); assert.equal(r.state.httpStatus, 503);
  flaky = 200;
  const s = (await term.op(r.tab, { op: 'reload' })).state;
  assert.deepEqual([s.httpStatus, s.notice, s.title], [200, '', 'Recovered']);
});

// ---- 2. The cookie jar
await check('sign in: the jar is on disk with mode 0600', async () => {
  await open(at('/login')); await open(at('/login', 'a.localhost'));
  const jar = await until(() => { try { const c = JSON.parse(readFileSync(JAR, 'utf8')).cookies; return c.some((x) => x.name === 'wide') && c; } catch { return null; } }, 'cookies.json');
  assert.equal((statSync(JAR).mode & 0o777).toString(8), '600');
  const s = jar.find((c) => c.name === 'session' && c.domain === '127.0.0.1');
  assert.deepEqual([s.value, s.httpOnly, s.sameSite, s.path], ['s3cret', true, 'Lax', '/']);
  assert.ok(!jar.some((c) => c.name === 'gone'));
});
await check('another tab and a reload send the same cookies', async () => {
  const { tab } = await open(at('/app')); assert.deepEqual(sent('/app').filter((c) => c !== 'brief=1'), ['app=1', 'session=s3cret', 'week=1']);
  hits.length = 0; await term.op(tab, { op: 'reload' }); assert.ok(sent('/app').includes('session=s3cret'));
});
const before = term.child.pid;
await term.stop('SIGTERM');
await sleep(3200);
term = await start();
await check('the session cookie survives a restart of the bloodterm process', async () => {
  assert.notEqual(term.child.pid, before);
  const { state } = await open(at('/after')); assert.ok(sent('/after').includes('session=s3cret'), `sent: ${sent('/after')}`); assert.match(state.wire, /session=s3cret/);
});
await check('after the restart: path, expiry and domain rules still hold', async () => {
  assert.deepEqual(sent('/after'), ['session=s3cret', 'week=1']);
  await open(at('/app')); assert.deepEqual(sent('/app'), ['app=1', 'session=s3cret', 'week=1']);
  await open(at('/other', 'b.localhost')); assert.deepEqual(sent('/other'), []);
  await open(at('/sub', 'x.a.localhost')); assert.deepEqual(sent('/sub'), ['wide=1']);
});
await check('the jar also survives a kill without warning', async () => {
  // Its browser cannot notice, so the test ends that one itself. Under launchd, launchd does.
  const kids = Bun.spawnSync(['pgrep', '-P', String(term.child.pid)]).stdout.toString().trim().split('\n');
  await sleep(400); await term.stop('SIGKILL'); for (const k of kids) process.kill(+k); term = await start();
  await open(at('/killed')); assert.ok(sent('/killed').includes('session=s3cret'));
});
await check('the jar survives a crash of blood-browser', async () => {
  const { tab } = await open(at('/crash'));
  const kids = Bun.spawnSync(['pgrep', '-P', String(term.child.pid)]).stdout.toString().trim().split('\n');
  for (const k of kids) process.kill(+k, 'SIGKILL');
  await sleep(300); hits.length = 0;
  const r = await until(async () => { const r = await term.op(tab, { op: 'view' }); return r.ok && r; }, 'recovery');
  assert.match(r.state.notice, /restarted/); assert.ok(sent('/crash').includes('session=s3cret'));
});
await check('restored Secure and other-domain cookies stay where they belong', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bloodterm-')), file = join(dir, 'cookies.json');
  const c = (name, domain, more = {}) => ({ name, value: '1', domain, path: '/', expires: -1, ...more });
  writeFileSync(file, JSON.stringify({ cookies: [c('safe', 'shop.test', { secure: true }), c('plain', 'shop.test'), c('wide', '.shop.test'), c('old', 'shop.test', { expires: 1000 }), c('other', 'bank.test')] }));
  const blood = new Blood({ policy: new Policy({ file: '' }), jar: new CookieJar(file) });
  try {
    await blood.ready();
    const { sessionId } = await blood.send('Target.attachToTarget', { targetId: await blood.page(), flatten: true });
    const names = async (url) => (await blood.send('Network.getCookies', { urls: [url] }, sessionId)).cookies.map((x) => x.name).sort();
    assert.deepEqual(await names('https://shop.test/'), ['plain', 'safe', 'wide']);
    assert.deepEqual(await names('http://shop.test/'), ['plain', 'wide']);
    assert.deepEqual(await names('https://www.shop.test/'), ['wide']);
    assert.deepEqual(await names('https://bank.test/'), ['other']);
    assert.deepEqual(await names('https://notshop.test/'), []);
  } finally { blood.stop(); rmSync(dir, { recursive: true }); }
});
await check('a broken cookies.json is set aside, not fatal', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bloodterm-')); writeFileSync(join(dir, 'cookies.json'), '{"cookies":[');
  const t = await start({ BLOODTERM_DATA_DIR: dir });
  assert.ok(existsSync(join(dir, 'cookies.json.bad'))); await t.stop(); rmSync(dir, { recursive: true });
});

// ---- 4. The blocklist
const BLOCKED = 'Blocked by Bloodterm blocklist: evil.localhost';
const refused = (r, text = BLOCKED) => { assert.equal(r.state.notice, text); assert.equal(r.state.banner.kind, 'blocked'); };
const untouched = () => assert.deepEqual(hits.filter((h) => /evil|ads/.test(h.host)), [], 'the blocked server was reached');
hits.length = 0;
await check('typed address: refused, and the page on show stays', async () => {
  const { tab } = await open(at('/safe')), r = await term.op(tab, { op: 'open', url: EVIL });
  assert.equal(r.ok, false); assert.equal(r.error, BLOCKED); refused(r); assert.equal(r.state.url, at('/safe')); untouched();
});
await check('link click: refused, and the page on show stays', async () => {
  const { tab, state } = await open(at(`/link?to=${EVIL}`)), r = await term.op(tab, { op: 'click', ref: find(state, 'the link'), doc: state.doc });
  refused(r); assert.match(r.state.url, /\/link\?to=/); assert.match(r.state.wire, /the link/); untouched();
});
await check('Ctrl/Cmd+click on a blocked link: refused, no new tab', async () => {
  const { tab, state } = await open(at(`/link?to=${EVIL}`)), r = await term.op(tab, { op: 'click', ref: find(state, 'the link'), doc: state.doc, newTab: true });
  refused(r); assert.equal(r.opened, undefined); assert.ok(!r.tabs.some((t) => t.opener === tab)); untouched();
});
for (const code of [301, 302, 303, 307, 308]) await check(`${code} redirect: refused`, async () => { refused(await open(at(`/redirect?code=${code}&to=${EVIL}`))); untouched(); });
await check('a chain of redirects is checked at every hop', async () => {
  refused(await open(at(`/redirect?to=${encodeURIComponent(at(`/redirect?to=${EVIL}`, 'b.localhost'))}`))); assert.equal(lastHit('/redirect').host, 'b.localhost'); untouched();
});
await check('a link that redirects to a blocked host: refused', async () => {
  const { tab, state } = await open(at(`/link?to=${encodeURIComponent(at(`/redirect?to=${EVIL}`))}`)); refused(await term.op(tab, { op: 'click', ref: find(state, 'the link'), doc: state.doc })); untouched();
});
await check('image, script, frame, fetch and WebSocket to a blocked host never leave', async () => {
  const { tab } = await open(at('/parts'));
  const s = await until(async () => { const { state } = await term.op(tab, { op: 'view' }); return /socket (open|refused)/.test(state.wire) && state; }, 'socket result');
  assert.match(s.wire, /socket refused/); assert.equal(s.httpStatus, 200); assert.equal(s.banner, null, 'a blocked part must not hide a good page');
  assert.ok(s.blockedRequests['evil.localhost'] >= 4, JSON.stringify(s.blockedRequests)); untouched();
});
await check('a pop-up to a blocked host never leaves', async () => {
  const { tab, state } = await open(at(`/popup?to=${EVIL}`)); await term.op(tab, { op: 'click', ref: find(state, 'open'), doc: state.doc }); await sleep(800); untouched();
});
await check('wildcards: subdomains are refused, the bare name is not', async () => {
  refused(await open(at('/x', 'a.ads.localhost')), 'Blocked by Bloodterm blocklist: a.ads.localhost');
  assert.equal((await open(at('/x', 'ads.localhost'))).state.httpStatus, 200); hits.length = 0;
  assert.deepEqual(parseBlocklist(' evil.com, *.ads.net https://Bad.example:443/x '), ['evil.com', '*.ads.net', 'bad.example']);
  assert.throws(() => parseBlocklist('ok.com, *'), /cannot read "\*"/);
});
await check('another site in the same browser cannot drive the tabs', async () => {
  const r = await fetch(`${term.base}api/op?tab=${T()}`, { method: 'POST', body: '{"op":"tabs"}', headers: { 'sec-fetch-site': 'cross-site' } }); assert.equal(r.status, 403);
  const page = await fetch(term.base); assert.equal(page.headers.get('access-control-allow-origin'), null);
  const key = /name="key" content="([^"]+)"/.exec(await page.text())[1];
  assert.equal((await fetch(`${term.base}api/op?tab=${T()}&key=${key}`, { method: 'POST', body: '{"op":"tabs"}', headers: { 'sec-fetch-site': 'cross-site' } })).status, 200);
});

await check('closing a tab at any moment of its start answers at once and leaks no page', async () => {
  const pages = async () => (await (await fetch(`${term.base}healthz`)).json()).pages, first = await pages();
  for (let wait = 0; wait < 40; wait += 2) {
    const tab = T(), t = Date.now(), job = term.op(tab, { op: 'activate', width: 900, height: 600, scale: 1, mode: 'visual' });
    await sleep(wait); await term.op(tab, { op: 'close' }); await job;
    assert.ok(Date.now() - t < 2000, `closing after ${wait} ms took ${Date.now() - t} ms`);
  }
  await until(async () => (await pages()) === first, 'every page to be freed', 3000);
});

// ---- 3. The page itself, behind a reverse proxy with a path prefix
await term.stop(); rmSync(JAR); term = await start();
const PREFIX = '/apps/bloodterm';
const outside = [];
const proxy = Bun.serve({
  port: 0, hostname: '127.0.0.1',
  async fetch(req, server) {
    const u = new URL(req.url);
    if (!u.pathname.startsWith(PREFIX + '/')) { outside.push(u.pathname); return new Response('', { status: 404 }); }
    const to = new URL(u.pathname.slice(PREFIX.length) + u.search, term.base);
    if (req.headers.get('upgrade')) return server.upgrade(req, { data: { to: to.href.replace('http', 'ws'), wait: [] } }) ? undefined : new Response('', { status: 400 });
    const r = await fetch(to, { method: req.method, headers: req.headers, body: req.body }), headers = new Headers(r.headers);
    headers.delete('content-encoding'); headers.delete('content-length');
    return new Response(r.body, { status: r.status, headers });
  },
  websocket: {
    open(ws) { const up = (ws.data.up = new WebSocket(ws.data.to)); up.binaryType = 'arraybuffer'; up.onopen = () => { for (const m of ws.data.wait) up.send(m); ws.data.wait = null; }; up.onmessage = (m) => ws.send(m.data); up.onclose = () => ws.close(); },
    message(ws, m) { if (ws.data.wait) ws.data.wait.push(m); else ws.data.up.send(m); },
    close(ws) { ws.data.up.close(); },
  },
});
const viewer = spawn(binaryPath(), ['serve', '--cdp', '--shared', '--no-first-page', '--port=0'], { stdio: ['ignore', 'ignore', 'pipe'] });
const cdpUrl = await new Promise((ok) => { let log = ''; viewer.stderr.on('data', (d) => { log += d; const m = log.match(/listening on (ws:\S+)/); if (m) ok(m[1]); }); });
const ws = new WebSocket(cdpUrl); await new Promise((ok) => (ws.onopen = ok));
let id = 0; const calls = new Map(), crashes = [];
ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id) { calls.get(d.id)(d); calls.delete(d.id); } else if (d.method === 'Runtime.exceptionThrown') crashes.push(JSON.stringify(d.params.exceptionDetails).slice(0, 400)); };
const send = (method, params = {}, sessionId) => new Promise((ok, no) => { calls.set(++id, (d) => (d.error ? no(Error(method + ': ' + d.error.message)) : ok(d.result))); ws.send(JSON.stringify({ id, method, params, sessionId })); });
const { targetId } = await send('Target.createTarget', { url: 'about:blank' }), { sessionId: S } = await send('Target.attachToTarget', { targetId, flatten: true });
const cdp = (m, p) => send(m, p, S);
const js = async (expression) => { const r = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw Error(JSON.stringify(r.exceptionDetails)); return r.result.value; };
const shot = async (name) => out && Bun.write(`${out}/v02-${name}.png`, Buffer.from((await cdp('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
const mouse = async (x, y, modifiers = 0) => { for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await cdp('Input.dispatchMouseEvent', { type, x, y, modifiers, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: 1 }); };
const click = async (sel) => mouse(...(await js(`(()=>{const r=document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect();return [r.left+r.width/2,r.top+r.height/2]})()`)));
const ALT = 1, CTRL = 2, META = 4;
const CODES = { l: ['KeyL', 76], t: ['KeyT', 84], w: ['KeyW', 87], r: ['KeyR', 82], a: ['KeyA', 65], c: ['KeyC', 67], ArrowLeft: ['ArrowLeft', 37], ArrowRight: ['ArrowRight', 39], Enter: ['Enter', 13] };
const press = async (key, modifiers = 0) => { for (const type of ['keyDown', 'keyUp']) await cdp('Input.dispatchKeyEvent', { type, key, ...(key === 'Enter' && type === 'keyDown' ? { text: '\r' } : {}), code: CODES[key][0], windowsVirtualKeyCode: CODES[key][1], modifiers }); };
const type = async (t) => { await cdp('Input.insertText', { text: t }); };
const ui = () => js(`({tabs:[...document.querySelectorAll('.tab')].map(n=>({title:n.querySelector('.go span').textContent,on:n.classList.contains('on'),icon:!!n.querySelector('.fav img'),letter:n.querySelector('.fav').textContent})),url:document.querySelector('#url').value,busy:!document.querySelector('#busy').hidden,focus:document.activeElement.id,banner:document.querySelector('#banner').hidden?'':document.querySelector('#banner span').textContent,retry:!document.querySelector('#retry').hidden})`);
const on = (s) => s.tabs.findIndex((t) => t.on);
const ready = (test, what) => until(async () => { const s = await ui(); return !s.busy && test(s) && s; }, what, 10000).catch(async (e) => { await shot('failed'); throw Error(`${e.message}\n${JSON.stringify(await ui())}`); });
const visit = async (path) => { await press('l', CTRL); await type(at(path)); await press('Enter'); };
await cdp('Page.enable'); await cdp('Runtime.enable');
await cdp('Emulation.setDeviceMetricsOverride', { width: 1100, height: 700, deviceScaleFactor: 1, mobile: false });
// One tab is already on the server, so the page picks that up and does not load its home page.
await open(at('/one'));
await cdp('Page.navigate', { url: `http://127.0.0.1:${proxy.port}${PREFIX}/` });

await check('the page shows the tabs the server has, with title and icon', async () => {
  const s = await ready((s) => s.tabs.length === 1 && s.tabs[0].title === 'Page /one' && s.tabs[0].icon, 'first tab'); assert.equal(s.url, at('/one'));
});
await check('+ opens a tab with the address bar ready; the old tab keeps its page', async () => {
  await click('#newtab'); let s = await ready((s) => s.tabs.length === 2 && on(s) === 1, 'second tab'); assert.equal(s.focus, 'url'); assert.equal(s.url, '');
  await type(at('/two')); await press('Enter'); s = await ready((s) => s.tabs[1].title === 'Page /two' && s.url === at('/two'), 'page two'); assert.equal(s.tabs[0].title, 'Page /one'); await shot('tabs');
});
await check('click a tab to switch; the server and a second viewer agree', async () => {
  await click('.tab:nth-child(1) .go'); await ready((s) => on(s) === 0 && s.url === at('/one'), 'tab one');
  assert.deepEqual((await term.op(T(), { op: 'tabs' })).tabs.map((t) => t.title), ['Page /one', 'Page /two']);
  await open(at('/elsewhere')); await ready((s) => s.tabs.length === 3 && s.tabs[2].title === 'Page /elsewhere' && on(s) === 0, 'tab opened elsewhere');
});
await check('× closes a tab', async () => { await click('.tab:nth-child(3) .x'); await ready((s) => s.tabs.length === 2 && on(s) === 0, 'closed'); assert.equal((await term.op(T(), { op: 'tabs' })).tabs.length, 2); });
for (const [name, mod] of [['Ctrl', CTRL], ['Cmd', META]]) {
  await check(`${name}+L selects the address`, async () => { await click('#frame'); await press('l', mod); const r = await js(`[document.activeElement.id, document.querySelector('#url').selectionStart, document.querySelector('#url').selectionEnd, document.querySelector('#url').value.length]`); assert.equal(r[0], 'url'); assert.deepEqual(r.slice(1, 3), [0, r[3]]); assert.ok(r[3] > 5); });
  await check(`${name}+T opens a tab and ${name}+W closes it`, async () => { const n = (await ui()).tabs.length; await press('t', mod); await ready((s) => s.tabs.length === n + 1 && on(s) === n, 'new tab'); await press('w', mod); await ready((s) => s.tabs.length === n, 'closed'); assert.equal((await term.op(T(), { op: 'tabs' })).tabs.length, n); });
  await check(`${name}+R reloads the page inside, not bloodterm`, async () => { await js('window.same = 1'); const { url } = await ready((s) => s.url, 'page'), path = new URL(url).pathname; hits.length = 0; await press('r', mod); await until(() => lastHit(path), 'reload'); assert.equal(await js('window.same'), 1); });
}
await check('Alt+Left and Alt+Right go back and forward', async () => {
  await visit('/three'); await ready((s) => s.url === at('/three'), 'three'); await visit('/four'); await ready((s) => s.url === at('/four'), 'four');
  await press('ArrowLeft', ALT); await ready((s) => s.url === at('/three'), 'back'); await press('ArrowRight', ALT); await ready((s) => s.url === at('/four'), 'forward');
});
for (const [name, mod] of [['Ctrl', CTRL], ['Cmd', META]]) await check(`${name}+click opens the link in a tab beside this one and stays here`, async () => {
  await visit(`/link?to=${at('/linked')}`); const s = await ready((s) => s.tabs[on(s)].title === 'Links', 'links'), n = s.tabs.length, i = on(s);
  await mouse(200, 200, mod); const after = await ready((s) => s.tabs.length === n + 1 && s.tabs[i + 1].title === 'Page /linked', 'linked tab'); assert.equal(on(after), i); assert.match(after.url, /\/link\?/);
  await click(`.tab:nth-child(${i + 2}) .x`); await ready((s) => s.tabs.length === n, 'closed');
});
await check('a pop-up becomes a tab and comes to the front', async () => {
  await visit(`/popup?to=${at('/popped')}`); const n = (await ready((s) => s.tabs[on(s)].title === 'Opener', 'opener')).tabs.length;
  await mouse(200, 200); await ready((s) => s.tabs.length === n + 1 && s.tabs[on(s)].title === 'Page /popped' && s.url === at('/popped'), 'pop-up'); await press('w', ALT); await ready((s) => s.tabs.length === n, 'closed with Alt+W');
});
const edit = async (key, command) => { for (const type of ['keyDown', 'keyUp']) await cdp('Input.dispatchKeyEvent', { type, key, code: 'Key' + key.toUpperCase(), windowsVirtualKeyCode: key.toUpperCase().charCodeAt(0), modifiers: CTRL, ...(type === 'keyDown' ? { commands: [command] } : {}) }); };
await check('real copy and paste: address bar to page, and page to address bar', async () => {
  await visit('/paste'); await ready((s) => s.url === at('/paste'), 'page');
  await press('l', CTRL); await type('pasted words'); await edit('a', 'selectAll'); await edit('c', 'copy');
  await mouse(50, 68 + 72); await until(() => js(`!document.querySelector('#caret').hidden`), 'caret'); await edit('v', 'paste'); await sleep(500);
  const { tabs } = await term.op(T(), { op: 'tabs' }), tab = tabs[on(await ui())].id;
  const field = async () => Object.values((await term.op(tab, { op: 'view' })).state.els).find((e) => e.kind === 'input');
  assert.equal((await field()).value, 'pasted words');
  // Add a word, so that what is copied out can only have come from the page.
  await type(' and more'); await sleep(400); await press('a', CTRL); await sleep(400); await edit('c', 'copy');
  await press('l', CTRL); await edit('a', 'selectAll'); await edit('v', 'paste');
  assert.equal(await js(`document.querySelector('#url').value`), 'pasted words and more'); await press('t', CTRL); await press('w', CTRL); await sleep(300);
});
await check('the banner shows HTTP 419 with Reload, and Reload loads again', async () => {
  await visit('/status/419'); const s = await ready((s) => s.banner, 'banner'); assert.equal(s.banner, 'HTTP 419 · Blocked/rate-limited by 127.0.0.1'); assert.ok(s.retry); await shot('419');
  flaky = 503; await visit('/flaky'); await ready((s) => /^HTTP 503/.test(s.banner), '503 banner'); flaky = 200; await click('#retry'); await ready((s) => s.banner === '' && s.tabs[on(s)].title === 'Recovered', 'recovered');
});
await check('the banner shows a bot challenge, and × dismisses it', async () => {
  await visit('/challenge'); const s = await ready((s) => /^Bot/.test(s.banner), 'banner'); assert.equal(s.banner, 'Bot challenge · 127.0.0.1'); assert.ok(s.retry); await shot('challenge'); await click('#dismiss'); await sleep(300); assert.equal((await ui()).banner, '');
});
await check('a click on a blocked link shows the blocklist banner over the same page', async () => {
  hits.length = 0; await visit(`/link?to=${EVIL}`); await ready((s) => s.tabs[on(s)].title === 'Links' && !s.banner, 'links'); await mouse(200, 250);
  const s = await ready((s) => s.banner, 'banner'); assert.equal(s.banner, BLOCKED); assert.equal(s.retry, false); assert.match(s.url, /\/link\?/); untouched(); await shot('blocked');
});
await check('reloading bloodterm brings the tabs back; closing the last one leaves a new tab', async () => {
  const n = (await ui()).tabs.length; await cdp('Page.reload'); await sleep(300); await ready((s) => s.tabs.length === n && s.url, 'tabs after reload');
  for (let k = n; k > 1; k--) { await press('w', ALT); await ready((s) => s.tabs.length === k - 1, 'close'); }
  await press('w', ALT); await ready((s) => s.tabs.length === 1 && s.tabs[0].title === 'New tab' && s.focus === 'url', 'fresh tab');
});
await check('behind a path prefix nothing asks for an address outside it, and nothing threw', async () => { assert.deepEqual(outside.filter((p) => p !== '/favicon.ico'), []); assert.deepEqual(crashes, []); });

viewer.kill(); await term.stop(); rmSync(DATA, { recursive: true, force: true });
console.log(`\n${passed} checks passed${failures.length ? `, ${failures.length} FAILED:\n  ${failures.join('\n  ')}` : ''}`);
process.exit(failures.length ? 1 : 0);
