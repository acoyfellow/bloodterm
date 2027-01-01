// bloodterm server. Run with: bun server.mjs
import { Blood } from './blood.mjs';
import { Tab } from './tab.mjs';
import { demoPage } from './demo.mjs';
import { CookieJar } from './cookies.mjs';
import { isLoopback, Policy } from './policy.mjs';
import { Rules } from './rules.mjs';
import { Scripts } from './scripts.mjs';
import { TlsGate } from './tls-gate.mjs';

const PORT = Number(process.env.PORT ?? 7890);
// Tabs beyond MAX_LIVE, and tabs nobody has used for a while, sleep until they are looked at.
const MAX_TABS = 100, MAX_LIVE = 24, IDLE_MS = 60 * 60_000;
const policy = new Policy({ fixed: process.env.BLOODTERM_BLOCKLIST, port: PORT }), rules = new Rules(), scripts = new Scripts();
const jar = new CookieJar(), gate = new TlsGate();
const blood = new Blood({ policy, jar, gate });
const tabs = new Map(), closed = new Set();
const FILES = { '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'], '/scripts.js': ['scripts.js', 'text/javascript'], '/style.css': ['style.css', 'text/css'], '/cosm2-parser.js': ['cosm2-parser.js', 'text/javascript'] };
// The page may be framed by a sandboxed parent, so its origin can be "null".
const HEADERS = { 'access-control-allow-origin': '*', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' };
// For answers that other sites must not read: the page with the key, and /healthz with its paths.
const { 'access-control-allow-origin': _, ...OWN } = HEADERS;
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self' ws: wss: data:; img-src data:; base-uri 'none'; form-action 'none'";

function tabFor(id) {
  if (!/^[a-z0-9-]{16,64}$/i.test(id || '')) throw Error('Bad tab id');
  if (closed.has(id)) throw Error('That tab is closed');
  return tabs.get(id) || addTab(id);
}
const oldest = (list) => [...list].sort((a, b) => a[1].used - b[1].used);
function addTab(id, options = {}) {
  if (tabs.size >= MAX_TABS) closeTab(oldest(tabs)[0][0]);
  const tab = new Tab(blood, { policy, rules, scripts, gate, onChange: tell, ...options }), rest = [];
  // A tab opened from another one goes right beside it.
  if (tabs.has(options.opener)) { const all = [...tabs], at = all.findIndex(([k]) => k === options.opener) + 1; rest.push(...all.slice(at)); for (const [k] of rest) tabs.delete(k); }
  for (const [k, t] of [[id, tab], ...rest]) tabs.set(k, t);
  for (const [, t] of oldest([...tabs].filter(([, t]) => t !== tab && t.live)).slice(0, -(MAX_LIVE - 1))) t.sleep();
  tell();
  return tab;
}
function closeTab(id) {
  const t = tabs.get(id);
  closed.add(id);
  if (closed.size > 500) closed.delete(closed.values().next().value);
  if (!t) return;
  tabs.delete(id);
  t.close();
  tell();
}
setInterval(() => { for (const t of tabs.values()) if (Date.now() - t.used > IDLE_MS) t.sleep(); }, 60_000);

// The tab list is the same for every viewer. It is sent again when it changes.
const list = () => [...tabs].map(([id, t]) => ({ id, title: t.title, url: t.url, icon: t.icon, loading: t.loading, trouble: t.trouble, opener: t.opener, popup: t.popup }));
let told = '', telling;
function tell() {
  telling ??= setTimeout(() => {
    telling = null;
    const now = JSON.stringify(list());
    if (now !== told) { told = now; server.publish('tabs', pack({ push: true, tabs: JSON.parse(now) })); }
  }, 40);
}
for (const file of [policy, rules, scripts]) file.watch();
scripts.onChange = () => { for (const t of tabs.values()) t.rescript().catch((e) => console.error('Scripts were not updated:', e.message)); };
blood.onPopup = (target, openerTarget, session) => {
  const [opener = '', from] = [...tabs].find(([, t]) => t.target === openerTarget) || [];
  addTab(crypto.randomUUID(), { target, session, opener, popup: true, size: from?.size }).run({ op: 'view' }).catch(() => {});
};
blood.onGone = (target) => { for (const [id, t] of tabs) if (t.target === target) closeTab(id); };

async function handle(raw, tabId) {
  let op;
  try {
    op = JSON.parse(raw);
    tabId = op.tab ?? tabId;
    if (op.op === 'tabs') return { id: op.id, ok: true, tabs: list() };
    if (op.op === 'close') { closeTab(String(tabId)); return { id: op.id, ok: true, tabs: list() }; }
    const tab = tabFor(tabId);
    if (op.op === 'click' && op.newTab) {
      const { href } = await tab.run({ ...op, op: 'link' });
      if (href && policy.refuse(href)) op = { ...op, op: 'open', url: href };
      else if (href) {
        const opened = crypto.randomUUID();
        addTab(opened, { opener: tabId, size: tab.size }).run({ op: 'open', url: href }).catch(() => {});
        return { id: op.id, tab: tabId, ok: true, opened, state: await tab.run({ op: 'peek', mode: op.mode }) };
      }
    }
    const { error, ...state } = await tab.run(op);
    return { id: op.id, tab: tabId, ok: !error, ...(error ? { error } : {}), state };
  } catch (e) { return { id: op?.id, tab: tabId, ok: false, error: e.message }; }
}

// One binary message: the JSON length, the JSON, then the picture bytes.
function pack(reply) {
  const { frame, ...state } = reply.state || {};
  const json = Buffer.from(JSON.stringify({ ...reply, ...(reply.state ? { state } : {}) }));
  const head = Buffer.alloc(4);
  head.writeUInt32LE(json.length);
  return Buffer.concat([head, json, Buffer.from(frame || '', 'base64')]);
}
// Pictures are already compressed.
const send = (ws, reply) => { if (ws.readyState === 1) ws.send(pack(reply), !reply.state?.frame || !!reply.state.wire); };

// Pages keep changing after they load. Look again a few times and send what changed.
const LATER = [[250, 'view'], [500, 'peek'], [1000, 'view'], [2000, 'peek'], [3000, 'view']];
const AFTER_SCROLL = [[90, 'peek'], [500, 'peek'], [1500, 'view']];
function follow(ws, reply) {
  clearTimeout(ws.data.timer);
  if (!reply.state) return;
  const { tab } = reply;
  const plan = [...(reply.state.op === 'scroll' ? AFTER_SCROLL : LATER)];
  const facts = (s) => JSON.stringify([s.wire, s.stats]), side = (s) => JSON.stringify([s.banner, s.url, s.title]);
  let was = side(reply.state);
  let frame = reply.state.frame, known = reply.state.light ? '' : facts(reply.state);
  const next = () => {
    const [wait, op] = plan.shift() || [];
    if (!wait) return;
    ws.data.timer = setTimeout(async () => {
      const seq = ws.data.seq;
      if (!tabs.has(tab)) return;
      const r = await handle(JSON.stringify({ op }), tab);
      if (seq !== ws.data.seq || !r.ok) return;
      const now = r.state.light ? known : facts(r.state);
      if (r.state.frame !== frame || now !== known || side(r.state) !== was) { frame = r.state.frame; known = now; was = side(r.state); send(ws, { ...r, push: true }); }
      next();
    }, wait);
  };
  next();
}

// The tabs are signed in as their owner, so another site open in the same browser must not
// drive them. Our own page carries this key, which lets it work inside a sandboxed frame too.
const KEY = crypto.randomUUID();
function foreign(req, url) {
  if (url.searchParams.get('key') === KEY) return false;
  const origin = req.headers.get('origin');
  return /^(cross-site|same-site)$/.test(req.headers.get('sec-fetch-site') || '') || (origin !== null && !(URL.canParse(origin) && new URL(origin).host === req.headers.get('host')));
}
// A site can point its own name at 127.0.0.1, and would then count as this very page. Only
// names that always mean this machine are answered, and those in BLOODTERM_HOSTS.
const HOSTS = new Set((process.env.BLOODTERM_HOSTS || '').toLowerCase().split(/[\s,]+/).filter(Boolean));
const known = (url) => { const h = url.hostname.replace(/^\[|\]$/g, ''); return isLoopback(h) || HOSTS.has(h); };

const json = (body, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } });
const brief = ({ code, ...s }) => s;
async function api(req, url) {
  const path = url.pathname.slice('/api/'.length), on = `${req.method} ${path}`;
  const body = async () => { const b = await req.json().catch(() => null); if (!b || typeof b !== 'object') throw Error('Send a JSON object'); return b; };
  if (on === 'GET scripts') return json({ ok: true, dir: scripts.dir, error: scripts.error, scripts: scripts.scripts.map(brief) });
  if (on === 'POST scripts') return json({ ok: true, script: scripts.put(null, await body()) }, 201);
  if (on === 'GET scripts/logs') return json({ ok: true, logs: scripts.logs(+url.searchParams.get('since') || 0, url.searchParams.get('script') || '') });
  if (on === 'DELETE scripts/logs') { scripts.clearLogs(); return json({ ok: true }); }
  const blocklist = () => ({ ok: true, file: policy.file, error: policy.error, hosts: policy.hosts, webSocketsNeedRestart: blood.rules !== policy.resolverRules() });
  if (on === 'GET blocklist') return json(blocklist());
  if (on === 'PUT blocklist') { const b = await body(); policy.save(Array.isArray(b) ? b : b.hosts ?? []); return json(blocklist()); }
  const id = /^scripts\/([a-z0-9-]+)$/.exec(path)?.[1];
  if (!id) return json({ ok: false, error: 'No such address' }, 404);
  const gone = () => json({ ok: false, error: `No script "${id}"` }, 404);
  if (req.method === 'GET') return scripts.get(id) ? json({ ok: true, script: scripts.get(id) }) : gone();
  if (req.method === 'PUT' || req.method === 'PATCH') { const script = scripts.put(id, await body()); return script ? json({ ok: true, script }) : gone(); }
  if (req.method === 'DELETE') return scripts.remove(id) ? json({ ok: true }) : gone();
  return json({ ok: false, error: 'Use GET, PUT or DELETE' }, 405);
}

const server = Bun.serve({
  port: PORT, hostname: process.env.BLOODTERM_BIND || '127.0.0.1', idleTimeout: 60, maxRequestBodySize: 8e6,
  async fetch(req, srv) {
    const url = new URL(req.url);
    if (!known(url)) return new Response('bloodterm does not answer to this name. See BLOODTERM_HOSTS.', { status: 403 });
    if (/^\/(ws$|api\/)/.test(url.pathname) && foreign(req, url)) return new Response('Another site may not use bloodterm', { status: 403 });
    if (url.pathname === '/ws') return srv.upgrade(req, { data: { id: url.searchParams.get('tab'), seq: 0 } }) ? undefined : new Response('WebSocket only', { status: 426 });
    if (url.pathname === '/api/op' && req.method === 'POST') {
      const r = await handle(await req.text(), url.searchParams.get('tab'));
      if (r.state?.frame) r.state.frame = `data:image/webp;base64,${r.state.frame}`;
      return Response.json({ ...r, tabs: list() }, { headers: HEADERS });
    }
    if (url.pathname.startsWith('/api/')) try { return await api(req, url); } catch (e) { return json({ ok: false, error: e.message }, 400); }
    if (url.pathname === '/healthz') {
      await blood.ready();
      return Response.json({ ok: true, browser: blood.version, restarts: blood.restarts, scripts: scripts.scripts.length, rules: rules.list.length, caFile: gate.enabled ? gate.caFile : null, tlsGate: gate.status, errors: [scripts.error, rules.error, policy.error, gate.error].filter(Boolean), tabs: tabs.size, pages: (await blood.send('Target.getTargets')).targetInfos.length }, { headers: OWN });
    }
    if (url.pathname === '/test-injection') { const p = demoPage(url); return new Response(p.body, { status: p.status, headers: { ...HEADERS, 'content-type': 'text/html; charset=utf-8' } }); }
    const f = FILES[url.pathname];
    if (!f) return new Response('Not found', { status: 404 });
    if (url.pathname === '/') {
      const html = await Bun.file(new URL('./public/index.html', import.meta.url)).text();
      return new Response(html.replace('name="key" content=""', `name="key" content="${KEY}"`), { headers: { ...OWN, 'content-type': 'text/html; charset=utf-8', 'content-security-policy': CSP } });
    }
    return new Response(Bun.file(new URL(`./public/${f[0]}`, import.meta.url)), { headers: { ...HEADERS, 'content-type': `${f[1]}; charset=utf-8`, 'content-security-policy': CSP } });
  },
  websocket: {
    maxPayloadLength: 65536, perMessageDeflate: true,
    open(ws) { ws.subscribe('tabs'); },
    async message(ws, raw) {
      raw = String(raw);
      // Pointer moves must not cancel the later looks at the page.
      if (/"op":"(hover|peek|tabs|close)"/.test(raw)) return send(ws, await handle(raw, ws.data.id));
      const seq = ++ws.data.seq;
      clearTimeout(ws.data.timer);
      const reply = await handle(raw, ws.data.id);
      send(ws, reply);
      if (seq === ws.data.seq && ws.readyState === 1) follow(ws, reply);
    },
    close(ws) { clearTimeout(ws.data.timer); },
  },
});
policy.port = server.port;
await blood.ready();
console.log(`bloodterm on :${server.port}, ${blood.version}`);
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, async () => {
  await Promise.race([jar.save().catch(() => {}), Bun.sleep(1500)]);
  blood.stop(); process.exit(0);
});
