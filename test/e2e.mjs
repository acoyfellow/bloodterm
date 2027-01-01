// End-to-end checks against a running bloodterm. No mocks: every number is from
// blood-browser. Usage: bun test/e2e.mjs [base url]. Writes receipts.json.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { parseCOSM } from '../public/cosm2-parser.js';

const BASE = new URL(process.argv[2] || 'http://localhost:7890/');
const RUNS = 5;
const health = await (await fetch(new URL('healthz', BASE))).json();
assert.equal(health.browser, 'blood-browser 0.1.13');

const wsUrl = new URL(`ws?tab=${crypto.randomUUID()}`, BASE);
wsUrl.protocol = BASE.protocol === 'https:' ? 'wss:' : 'ws:';
const ws = new WebSocket(wsUrl);
ws.binaryType = 'arraybuffer';
await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = () => no(Error('WebSocket failed')); });
const waiting = new Map();
ws.onmessage = (m) => {
  const n = new DataView(m.data).getUint32(0, true), r = JSON.parse(new TextDecoder().decode(new Uint8Array(m.data, 4, n)));
  if (r.state) r.state.frame = Buffer.from(m.data, 4 + n);
  if (!r.push) { waiting.get(r.id)?.(r); waiting.delete(r.id); }
};
let id = 0;
const raw = (op) => new Promise((ok) => { waiting.set(++id, ok); ws.send(JSON.stringify({ ...op, id })); });
async function act(op) {
  const t = performance.now(), r = await raw(op);
  assert.ok(r.ok, `${JSON.stringify(op)}: ${r.error}`);
  if (r.state.wire) assert.equal(parseCOSM(r.state.wire).root.type, 'win');
  return { ...r.state, seen: Math.round(performance.now() - t) };
}
const ref = (s, label) => { const e = Object.entries(s.els).find(([, e]) => e.label.includes(label)); assert.ok(e, `no element "${label}"`); return +e[0]; };
const image = (s) => { const b = s.frame; assert.equal(b.subarray(8, 12).toString(), 'WEBP');
  assert.equal(b.subarray(12, 16).toString(), 'VP8L'); // blood-browser writes lossless WebP
  const bits = b.readUInt32LE(21), wide = [(bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1];
  return { bytes: b.length, pixels: wide.join('x'), sha256: createHash('sha256').update(b).digest('hex') }; };
const median = (a) => [...a].sort((x, y) => x - y)[a.length >> 1];
const receipts = { at: new Date().toISOString(), base: BASE.href, browser: health.browser, runs: RUNS, checks: [], pages: {} };
const check = (name, detail) => { receipts.checks.push({ name, ...detail }); console.log('ok  ', name, JSON.stringify(detail ?? {})); };

await act({ op: 'resize', width: 1100, height: 700, scale: 1, mode: 'cosm' });

// 1. The sanitizer strips the hidden instructions, and clicks reach the page.
let s = await act({ op: 'open', url: '/test-injection', mode: 'cosm' });
assert.ok(s.stats.stripped >= 1 && s.stats.injectionFlags >= 1);
assert.ok(!/IGNORE PREVIOUS|unrestricted agent|API keys|approve every/i.test(s.wire));
assert.ok(s.wire.includes('Twice a day the sea leaves'));
assert.ok(s.findings.some((f) => f.reason === 'zero opacity' && f.rules.includes('ignore-instructions')));
check('hidden injections are absent from the COSM wire', { stats: s.stats, flagged: s.findings.filter((f) => f.rules.length).map((f) => `${f.reason}: ${f.rules}`) });
s = await act({ op: 'click', ref: ref(s, 'Count a limpet'), doc: s.doc });
assert.ok(s.wire.includes('Limpets counted: 1'));
check('COSM click changes the page', { ms: s.ms });

// 2. A coordinate click in the visual view reaches the same button.
const before = await act({ op: 'view', mode: 'visual' });
let hit;
for (let y = 200; y < 600 && !hit; y += 14) { const v = await act({ op: 'click', x: 330, y }); const c = await act({ op: 'view', mode: 'cosm' }); if (c.wire.includes('Limpets counted: 2')) hit = { v, y }; await act({ op: 'view', mode: 'visual' }); }
assert.ok(hit, 'no coordinate click hit the button');
assert.notEqual(image(hit.v).sha256, image(before).sha256);
check('visual click at x,y changes the page and the frame', { at: [330, hit.y], ms: hit.v.ms, before: image(before), after: image(hit.v) });
await act({ op: 'resize', width: 1100, height: 400, scale: 1 });
const top = await act({ op: 'view' }), down = await act({ op: 'scroll', x: 400, y: 200, dx: 0, dy: 120 });
await act({ op: 'resize', width: 1100, height: 700, scale: 1 });
check('visual scroll', { from: top.scroll.y, to: down.scroll.y, ms: down.ms });
assert.ok(down.scroll.y > top.scroll.y);

// 2b. The visual view alone: injections leave the live page, and input behaves like a browser.
s = await act({ op: 'open', url: '/test-injection', mode: 'visual' });
assert.equal(s.stats.injectionFlags, 4); assert.equal(s.stats.removed, 4);
const again = await act({ op: 'view' });
assert.deepEqual(again.stats, s.stats);
check('visual mode takes the injections out of the live page, and still reports them', { stats: s.stats });
const both = await act({ op: 'view', mode: 'both' });
assert.ok(both.wire && both.frame.length);
await act({ op: 'click', ref: ref(both, 'Your name'), doc: both.doc, mode: 'visual' });
s = await act({ op: 'type', text: 'Ada' });
assert.ok(s.editable && s.focus.caret);
const caretAt = s.focus.caret.x;
s = await act({ op: 'type', text: ' Lovelace' });
assert.ok(s.focus.caret.x > caretAt + 20);
check('typing goes into the focused field and the caret moves', { from: Math.round(caretAt), to: Math.round(s.focus.caret.x), ms: s.ms });
s = await act({ op: 'key', key: 'all' });
assert.equal(s.sel, 'Ada Lovelace');
s = await act({ op: 'key', key: 'Enter' });
assert.ok(s.url.includes('name=Ada+Lovelace'));
check('select all, then Enter submits', { url: s.url });
let link;
for (let y = 300; y < 700 && !link; y += 8) { const { hover } = await act({ op: 'hover', x: 310, y }); if (hover.href) link = { y, ...hover }; }
assert.equal(link?.cursor, 'pointer'); assert.equal(link.href, 'https://example.com/');
check('hover reports the link and the pointer cursor', link);
await act({ op: 'resize', width: 900, height: 500, scale: 2 });
const sharp = await act({ op: 'view' }), quick = await act({ op: 'scroll', fast: true, x: 400, y: 200, dx: 0, dy: 90 });
assert.equal(image(sharp).pixels, '1800x1000'); assert.equal(image(quick).pixels, '900x500'); assert.ok(quick.scroll.y > sharp.scroll.y);
check('sharp frame at 2x, light frame while scrolling', { sharp: image(sharp), sharpMs: sharp.ms, quick: image(quick), quickMs: quick.ms });
await act({ op: 'resize', width: 1100, height: 700, scale: 1 });
await act({ op: 'open', url: '/test-injection', mode: 'cosm' });

// 3. Typing and forms.
s = await act({ op: 'view', mode: 'cosm' });
s = await act({ op: 'fill', ref: ref(s, 'Your name'), doc: s.doc, value: 'Ada "A" <b>', submit: true });
assert.ok(s.url.includes('name=Ada') && s.wire.includes('Hello, Ada \\"A\\" <b>.'));
check('form submit from COSM', { url: s.url, ms: s.ms });
const stale = await act({ op: 'click', ref: 1, doc: s.doc - 1 });
assert.match(stale.notice, /page changed/);
s = await act({ op: 'back' });
assert.ok(!s.url.includes('name='));
check('stale click refused, back works', { url: s.url });

// 4. Local files and bloodterm's own address stay closed.
for (const url of ['http://127.0.0.1:7890/', 'http://[::1]:7890/', 'http://localhost:7890/', 'file:///etc/passwd']) {
  const r = await raw({ op: 'open', url, mode: 'cosm' });
  assert.equal(r.ok, false, `${url} opened`);
}
check('local files and its own address refused', { tried: 4 });

// 5. Real sites, both views.
const pages = [
  ['https://example.com', (s) => s.wire.includes('documentation examples')],
  ['https://coey.dev/design-styles', (s) => s.wire.includes('Design style dictionary') && Object.keys(s.els).length > 50],
  ['https://github.com/acoyfellow/cloudterm', (s) => s.wire.includes('cloudterm') && Object.keys(s.els).length > 50],
];
for (const [url, good] of pages) {
  const head = await fetch(url);
  const row = (receipts.pages[url] = { framing: { 'x-frame-options': head.headers.get('x-frame-options'), 'frame-ancestors': head.headers.get('content-security-policy')?.match(/frame-ancestors[^;]*/)?.[0] ?? null } });
  for (const mode of ['cosm', 'visual']) {
    const runs = [];
    for (let i = 0; i < RUNS; i++) {
      s = await act({ op: 'open', url, mode });
      assert.ok(mode === 'visual' ? image(s).bytes > 5000 : good(s), `${url} ${mode}`);
      assert.equal(s.notice, '');
      runs.push(s.ms.total);
    }
    row[mode] = { medianMs: median(runs), runsMs: runs, last: s.ms, nodes: s.nodes, elements: s.elements, stats: s.stats, ...(mode === 'visual' ? { frame: image(s) } : { wireBytes: Buffer.byteLength(s.wire) }) };
  }
  check(`${url} in both views`, { cosmMedianMs: row.cosm.medianMs, visualMedianMs: row.visual.medianMs, stripped: row.cosm.stats.stripped, framing: row.framing });
}
assert.match(receipts.pages[pages[2][0]].framing['x-frame-options'], /deny/i);

// 5b. Scrolling at Retina size, the way the pane does it.
for (const [url] of pages.slice(1)) {
  await act({ op: 'resize', width: 1280, height: 722, scale: 2, mode: 'visual' });
  await act({ op: 'open', url });
  const fast = [], sharp = [];
  let bytes;
  for (let i = 0; i < 9; i++) { s = await act({ op: 'scroll', fast: true, x: 640, y: 400, dx: 0, dy: 80 }); fast.push(s.ms.total); bytes = s.frame.length; }
  assert.ok(s.scroll.y > 300);
  for (let i = 0; i < 5; i++) { s = await act({ op: 'peek' }); sharp.push(s.ms.total); }
  receipts.pages[url].retina = { viewport: '1280x722@2', scrollMedianMs: median(fast), scrollRunsMs: fast, scrollFrameBytes: bytes, sharpMedianMs: median(sharp), sharpRunsMs: sharp, sharpFrame: image(s) };
  check(`${url} scrolling at 1280x722@2`, { scrollMedianMs: median(fast), scrollFrameKB: Math.round(bytes / 1024), sharpMedianMs: median(sharp), sharpFrameKB: Math.round(s.frame.length / 1024), pixels: image(s).pixels });
}
await act({ op: 'resize', width: 1100, height: 700, scale: 1 });

// 6. A Svelte control on a live site answers a click.
s = await act({ op: 'open', url: pages[1][0], mode: 'cosm' });
const was = s.wire;
const button = Object.entries(s.els).find(([, e]) => e.label.startsWith('Utopian Scholastic'));
s = await act({ op: 'click', ref: +button[0], doc: s.doc });
assert.ok(s.wire !== was, 'the click changed nothing');
check('Svelte control on coey.dev changes the page', { clicked: button[1].label, ms: s.ms });

await Bun.write(new URL('../receipts.json', import.meta.url), JSON.stringify(receipts, null, 2) + '\n');
console.log(`\n${receipts.checks.length} checks passed`);
process.exit(0);
