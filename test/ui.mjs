// Heights: 30 px of tabs and the 38 px bar.
// Drives the bloodterm page itself in a second blood-browser, with real clicks.
// Usage: bun test/ui.mjs [folder for screenshots]
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { binaryPath } from '../blood.mjs';

const out = process.argv[2];
const child = spawn(binaryPath(), ['serve', '--cdp', '--shared', '--no-first-page', '--port=0'], { stdio: ['ignore', 'ignore', 'pipe'] });
const url = await new Promise((ok) => { let log = ''; child.stderr.on('data', (d) => { log += d; const m = log.match(/listening on (ws:\S+)/); if (m) ok(m[1]); }); });
const ws = new WebSocket(url);
await new Promise((ok) => (ws.onopen = ok));
let id = 0; const calls = new Map();
ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id) { calls.get(d.id)(d); calls.delete(d.id); } else if (d.method === 'Runtime.exceptionThrown') { console.error(d.params.exceptionDetails); process.exitCode = 1; } };
const send = (method, params = {}, sessionId) => new Promise((ok, no) => { calls.set(++id, (d) => (d.error ? no(Error(method + ': ' + d.error.message)) : ok(d.result))); ws.send(JSON.stringify({ id, method, params, sessionId })); });
const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
const { sessionId: s } = await send('Target.attachToTarget', { targetId, flatten: true });
const cdp = (m, p) => send(m, p, s);
const js = async (expression) => { const r = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw Error(JSON.stringify(r.exceptionDetails)); return r.result.value; };
const until = async (expr, what) => { for (let i = 0; i < 200; i++) { if (await js(`!!(${expr})`)) return; await new Promise((r) => setTimeout(r, 50)); } if (out) await shot('failed'); throw Error('Timed out: ' + what); };
const shot = async (name) => out && Bun.write(`${out}/${name}.png`, Buffer.from((await cdp('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
const tap = async (x, y) => { for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await cdp('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: 1 }); };
const click = async (sel) => { const r = await js(`(()=>{const r=document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect();return [r.left+r.width/2,r.top+r.height/2]})()`); await tap(...r); };
const ok = (name) => console.log('ok  ', name);

const type = async (t) => { for (const c of t) { await cdp('Input.insertText', { text: c }); await sleep(15); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const opened = (u) => until(`document.querySelector('#url').value.includes(${JSON.stringify(u)}) && document.querySelector('#busy').hidden && window.drawn`, u);
const go = async (u) => { await click('#url'); await until(`getComputedStyle(document.querySelector('#picks')).display === 'block'`, 'address suggestions'); await click(`#picks [data-url="${u}"]`); await sleep(300); await opened(u.replace('https://', '')); await sleep(2200); };
const TOP = 30 + 38, W = 1280, H = 760, SCALE = +(process.env.SCALE || 2);

await cdp('Page.enable'); await cdp('Runtime.enable');
await cdp('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: SCALE, mobile: false });
// The server keeps its tabs, so close what an earlier run left.
const BASE = process.env.BLOODTERM || 'http://localhost:7890/';
const api = async (op) => (await fetch(new URL(`api/op?tab=${crypto.randomUUID()}`, BASE), { method: 'POST', body: JSON.stringify(op) })).json();
for (const t of (await api({ op: 'tabs' })).tabs) await api({ op: 'close', tab: t.id });
await cdp('Page.navigate', { url: BASE });
await until(`document.querySelector('#frame')?.style.width`, 'first picture');
await js(`window.drawn = true`);
await opened('coey.dev/design-styles'); await sleep(2500);
const f = await js(`(()=>{const c=document.querySelector('#frame'),r=c.getBoundingClientRect();return {left:r.left,top:r.top,w:r.width,h:r.height,cw:c.width,ch:c.height}})()`);
assert.deepEqual(f, { left: 0, top: TOP, w: W, h: H - TOP, cw: W * SCALE, ch: (H - TOP) * SCALE });
ok(`picture fills the pane below the tabs and a 38 px bar, ${f.cw}x${f.ch} pixels for ${f.w}x${f.h}`);
await shot('1-design-styles');

const px = () => js(`(()=>{const c=document.querySelector('#frame'),d=c.getContext('2d').getImageData(0,0,c.width,c.height).data;let h=0;for(let i=0;i<d.length;i+=997)h=(h*31+d[i])|0;return h})()`);
let was = await px();
await cdp('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 640, y: 400, deltaX: 0, deltaY: 500 });
await sleep(900);
assert.notEqual(await px(), was); ok('wheel scrolls the page');
await shot('2-scrolled');

await go('https://github.com/acoyfellow/cloudterm');
await shot('3-github');
assert.equal(await js(`document.querySelector('#banner').hidden ? '' : document.querySelector('#banner span').textContent`), '', 'GitHub did not answer with a page'); ok('GitHub from the address suggestions');
await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 90, y: TOP + 220 });
for (let y = 200; y < 700 && !(await js(`!document.querySelector('#link').hidden`)); y += 12) { await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 100, y }); await sleep(120); }
assert.ok(await js(`!document.querySelector('#link').hidden && document.querySelector('#frame').style.cursor === 'pointer'`)); ok('hover shows the link address: ' + await js(`document.querySelector('#link').textContent`));
await shot('4-hover');
await click('#cosm'); await until(`document.querySelector('#page').innerText.includes('cloudterm')`, 'drawer'); await sleep(400);
await shot('5-github-cosm'); ok('COSM drawer over GitHub');
await click('#close');

await go('/test-injection');
await until(`document.querySelector('#shield').innerText.includes('4 flagged')`, 'shield'); ok('shield shows 4 flagged in the visual view');
await click('#shield'); await sleep(400);
assert.equal(await js(`document.querySelectorAll('#report li.hit').length`), 4); await shot('6-shield');
await click('[data-tab=page]');
await until(`document.querySelector('#page').innerText.includes('Limpets counted: 0')`, 'COSM page');
was = await px();
await click('#page .secondary');
await until(`document.querySelector('#page').innerText.includes('Limpets counted: 1')`, 'COSM click'); await sleep(200);
assert.notEqual(await px(), was); ok('a click in the drawer changes the picture behind it');
await shot('7-injection-cosm');
await click('#wide'); await sleep(300); await shot('8-reader'); await click('#wide');
await click('#close'); await sleep(300);

// Find the text field by its cursor, then type into the picture.
let field;
for (let y = 300; y < 740 && !field; y += 10) { await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 520, y }); await sleep(110); await tap(520, y); await sleep(260); if (await js(`!document.querySelector('#caret').hidden`)) field = y; }
assert.ok(field, 'no field took focus');
await type('Jordan'); await sleep(500); await shot('9-typing');
for (const type of ['keyDown', 'keyUp']) await cdp('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
await until(`document.querySelector('#url').value.includes('name=Jordan')`, 'form submit'); ok('click a field in the picture, type, press Enter');
await click('#back'); await until(`!document.querySelector('#url').value.includes('name=')`, 'back'); ok('Back');

await cdp('Emulation.setDeviceMetricsOverride', { width: 420, height: 700, deviceScaleFactor: SCALE, mobile: false });
await until(`document.querySelector('#frame').style.width === '420px' && document.querySelector('#frame').width === ${420 * SCALE}`, 'resize'); await sleep(500);
await shot('10-narrow'); ok('the page is laid out again when the pane changes size');
child.kill();
process.exit();
