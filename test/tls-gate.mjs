// Checks of the certificate gate. No mocks: a real bloodterm, a real blood-browser, local TLS
// servers with a CA made for this run, and then real sites on the internet. The real sites are
// left out when bloodterm has no CA file by default: on Linux, and on a Mac without Homebrew's.
// Usage: bun test/tls-gate.mjs [address of a running bloodterm, for the real sites]
//        BLOODTERM_CA_FILE=system bun test/tls-gate.mjs    real sites on Linux too
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TlsGate } from '../tls-gate.mjs';

const ROOT = new URL('..', import.meta.url).pathname, HOME = mkdtempSync(join(tmpdir(), 'bloodterm-')), LIVE = process.argv[2];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
const failures = [];
const check = async (name, run) => {
  try { await run(); passed++; console.log('ok  ', name); }
  catch (e) { failures.push(name); console.log('FAIL', name, '\n    ', e.message.replaceAll('\n', '\n     ')); }
};
const openssl = (...args) => execFileSync('openssl', args, { cwd: HOME, stdio: ['ignore', 'pipe', 'pipe'] });
const file = (name) => join(HOME, name), text = (name) => readFileSync(file(name), 'utf8');

// ---- A CA, a certificate from it, and a self-signed one
openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.pem', '-days', '2', '-subj', '/CN=Test CA');
openssl('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'good.key', '-out', 'good.csr', '-subj', '/CN=localhost');
writeFileSync(file('ext'), 'subjectAltName=DNS:localhost,IP:127.0.0.1\n');
openssl('x509', '-req', '-in', 'good.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'good.pem', '-days', '2', '-extfile', 'ext');
openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'bad.key', '-out', 'bad.pem', '-days', '2', '-subj', '/CN=localhost');
const hits = [];
const serve = (cert, port = 0) => Bun.serve({
  port, hostname: '127.0.0.1', ...(cert ? { tls: { key: text(`${cert}.key`), cert: text(`${cert}.pem`) } } : {}),
  fetch(req, server) {
    const u = new URL(req.url); hits.push(`${cert} ${u.pathname}`);
    if (req.headers.get('upgrade')) return server.upgrade(req) ? undefined : new Response('');
    if (u.pathname === '/ws') return new Response(`<title>ws</title><p id=o>waiting</p><script>const w=new WebSocket(${JSON.stringify(u.searchParams.get('to'))});w.onmessage=e=>o.textContent='socket '+e.data;w.onerror=()=>o.textContent='socket refused'</script>`, { headers: { 'content-type': 'text/html' } });
    return new Response(`<title>${cert}</title><p>page from ${cert}</p>`, { headers: { 'content-type': 'text/html' } });
  },
  websocket: { open(ws) { ws.send('open'); }, message() {} },
});
const good = serve('good'), bad = serve('bad'), plain = serve('');

async function start(env) {
  const child = spawn(process.execPath, [join(ROOT, 'server.mjs')], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PORT: '0', BLOODTERM_DATA_DIR: join(HOME, 'data'), BLOODTERM_CONFIG_DIR: join(HOME, 'config'), BLOODTERM_BLOCKLIST: '', BLOODTERM_BROWSER_ARGS: '', ...env } });
  let log = '';
  const port = await new Promise((ok, no) => {
    const read = (d) => { log += d; const m = log.match(/bloodterm on :(\d+)/); if (m) ok(m[1]); };
    child.stdout.on('data', read); child.stderr.on('data', read); child.on('exit', (code) => no(Error(`bloodterm stopped (${code}): ${log}`)));
  });
  return { base: `http://127.0.0.1:${port}`, stop: () => new Promise((ok) => { child.once('exit', ok); child.kill('SIGTERM'); }) };
}
const op = async (base, tab, body) => (await fetch(`${base}/api/op?tab=${tab}`, { method: 'POST', body: JSON.stringify({ mode: 'cosm', ...body }) })).json();
const visit = async (base, url, use = (r) => r) => { const tab = crypto.randomUUID(); try { return await use(await op(base, tab, { op: 'open', url }), tab); } finally { await op(base, tab, { op: 'close' }); } };
const health = async (base) => (await fetch(`${base}/healthz`)).json();
const socket = (base, to) => visit(base, `${plain.url}ws?to=${encodeURIComponent(to)}`, async (r, tab) => {
  for (let i = 0; i < 60; i++, await sleep(100)) { const m = /socket (open|refused)/.exec((await op(base, tab, { op: 'view' })).state?.wire || ''); if (m) return m[1]; }
  return 'no answer';
});
const refused = (r, code) => { assert.equal(r.ok, false, `it opened: ${r.state?.wire}`); assert.match(r.error, code); assert.match(r.state.notice, code); assert.equal(r.state.banner.kind, 'error'); };

// ---- The settings
await check('CA file: none, missing, empty and unreadable leave the browser\'s own check on', async () => {
  for (const [caFile, error] of [['none', /^$/], [file('nowhere.pem'), /ENOENT/], [file('ext'), /no certificates/]]) { const g = new TlsGate({ caFile }); assert.equal(g.enabled, false); assert.match(g.error, error); assert.deepEqual(await g.listen(), []); }
});
await check('verifyHost: shares a check under way, keeps a good answer, and rejects with a code', async () => {
  const g = new TlsGate({ caFile: file('ca.pem') }), a = g.verifyHost('localhost', good.port);
  assert.equal(g.verifyHost('localhost', good.port), a); await a; assert.equal(g.verifyHost('localhost', good.port), a);
  await assert.rejects(g.verifyHost('127.0.0.1', bad.port), (e) => /SELF_SIGNED|UNABLE/.test(e.code)); await g.verifyHost('127.0.0.1', good.port);
  await assert.rejects(g.verifyHost('a.localhost', good.port), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' });
});

// ---- Local servers
let term = await start({ BLOODTERM_CA_FILE: file('ca.pem') });
const SELF_SIGNED = /SELF_SIGNED/;
await check('/healthz names the CA file', async () => { const h = await health(term.base); assert.equal(h.caFile, file('ca.pem')); assert.equal(h.tlsGate.enabled, true); assert.match(h.tlsGate.relay, /^127\.0\.0\.1:\d+$/); });
await check('https: a certificate from the CA opens, a self-signed one is refused before any request', async () => {
  const r = await visit(term.base, good.url.href); assert.equal(r.state.httpStatus, 200); assert.match(r.state.wire, /page from good/);
  refused(await visit(term.base, bad.url.href), SELF_SIGNED); assert.ok(!hits.some((h) => h.startsWith('bad')));
});
await check('wss: the same, though CDP Fetch never sees WebSockets; plain ws still works', async () => {
  assert.equal(await socket(term.base, `wss://localhost:${good.port}/s`), 'open'); assert.equal(await socket(term.base, `wss://127.0.0.1:${bad.port}/s`), 'refused'); assert.equal(await socket(term.base, `ws://127.0.0.1:${plain.port}/s`), 'open');
  assert.ok(!hits.some((h) => h.startsWith('bad')));
});
await check('a server that changes its certificate after the check gets nothing', async () => {
  const { port } = good; await good.stop(true); const swapped = serve('bad', port);
  const r = await visit(term.base, `https://localhost:${port}/secret`); refused(r, SELF_SIGNED); assert.doesNotMatch(r.state.wire || '', /page from/); assert.ok(!hits.includes('bad /secret')); await swapped.stop(true);
});
await term.stop();
await check('BLOODTERM_CA_FILE=none: off, and the browser refuses a self-signed certificate itself', async () => {
  const t = await start({ BLOODTERM_CA_FILE: 'none' }); const h = await health(t.base); assert.equal(h.caFile, null); assert.equal(h.tlsGate.enabled, false);
  const r = await visit(t.base, bad.url.href); assert.equal(r.ok, false); assert.ok(!hits.some((x) => x.startsWith('bad'))); await t.stop();
});

// ---- Real sites
term = LIVE ? { base: LIVE.replace(/\/$/, ''), stop() {} } : await start({});
if ((await health(term.base)).tlsGate?.enabled) {
  for (const url of ['https://coey.dev/', 'https://example.com/', 'https://en.wikipedia.org/wiki/Web_browser', 'https://github.com/oven-sh/bun']) await check(`${url} opens`, async () => {
    const r = await visit(term.base, url); assert.equal(r.ok, true, r.error); assert.equal(r.state.httpStatus, 200); assert.equal(r.state.banner, null); assert.ok(r.state.title); assert.ok(r.state.wire.length > 100);
    console.log(`       ${r.state.httpStatus} "${r.state.title}" ${r.state.wire.length} characters, ${r.state.ms.total} ms`);
  });
  for (const [host, code] of [['expired', /CERT_HAS_EXPIRED/], ['self-signed', SELF_SIGNED], ['wrong.host', /ALTNAME_INVALID/]]) await check(`https://${host}.badssl.com/ is refused`, async () => { 
    // The site sometimes drops connections. That is no answer about its certificate, so ask again once the failure is forgotten.
    let r; for (let i = 0; i < 8; i++) { r = await visit(term.base, `https://${host}.badssl.com/`); if (r.ok || !/CONNECTION_RESET|TIMED_OUT|timed out/.test(r.error)) break; await sleep(10_500); }
    refused(r, code); console.log(`       ${r.state.notice}`); });
} else console.log('skip  real sites: no CA file here');

await term.stop(); for (const s of [good, bad, plain]) s.stop(true); rmSync(HOME, { recursive: true, force: true });
console.log(`\n${passed} checks passed${failures.length ? `, ${failures.length} FAILED:\n  ${failures.join('\n  ')}` : ''}`);
process.exit(failures.length ? 1 : 0);
