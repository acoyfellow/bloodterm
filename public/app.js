import { parseCOSM } from './cosm2-parser.js';
import { watchScripts } from './scripts.js';

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...kids) => { const n = Object.assign(document.createElement(tag), props); n.append(...kids); return n; };
const newId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
const HOME = 'https://coey.dev/design-styles';
const key = document.querySelector('meta[name=key]').content;
let tab = '', tabs = [], seen = null;
const base = new URL('./', location.href);
let state = {}, mode = 'visual', seq = 0, ws = null, wsFails = 0, busy = 0, busyTimer;
const waiting = new Map();

// ---- Wire to the server. A message is a JSON length, the JSON, then picture bytes.
function unpack(buf) {
  const n = new DataView(buf).getUint32(0, true);
  const r = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 4, n)));
  if (r.state && buf.byteLength > 4 + n) r.state.frame = new Blob([new Uint8Array(buf, 4 + n)], { type: 'image/webp' });
  return r;
}
function connect() {
  const url = new URL(`ws?tab=${tab || newId()}&key=${key}`, base);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return new Promise((done) => {
    const s = new WebSocket(url);
    s.binaryType = 'arraybuffer';
    const timer = setTimeout(() => s.close(), 4000);
    s.onopen = () => { clearTimeout(timer); ws = s; wsFails = 0; done(); };
    s.onmessage = (m) => {
      const r = unpack(m.data);
      if (r.push) { if (r.tabs) setTabs(r.tabs); else if (r.tab === tab && r.state.mode === mode) show(r.state, true); return; }
      waiting.get(r.id)?.(r); waiting.delete(r.id);
    };
    s.onclose = () => {
      clearTimeout(timer);
      if (ws === s) ws = null; else wsFails++;
      for (const w of waiting.values()) w({ ok: false, error: 'Connection lost. Try again.' });
      waiting.clear();
      done();
    };
  });
}
// The server runs one tab's operations in order, so an open socket needs no waiting here.
let chain = Promise.resolve();
function call(op) {
  const msg = { mode, tab, ...op, id: ++seq };
  const viaSocket = () => new Promise((ok) => { waiting.set(msg.id, ok); ws.send(JSON.stringify(msg)); });
  if (ws?.readyState === 1) return viaSocket();
  const job = chain.then(async () => {
    if (!ws && wsFails < 2) await connect();
    if (ws) return viaSocket();
    // A proxy blocks WebSockets. Plain requests work, without later page changes arriving alone.
    try {
      const r = await (await fetch(new URL(`api/op?tab=${msg.tab}&key=${key}`, base), { method: 'POST', body: JSON.stringify(msg) })).json();
      if (r.tabs) setTabs(r.tabs);
      if (r.state?.frame) r.state.frame = await (await fetch(r.state.frame)).blob();
      if (!/^(hover|peek|view|tabs|close)$/.test(op.op)) { clearTimeout(again); again = setTimeout(() => act({ op: 'view' }, true), 400); }
      return r;
    } catch { return { ok: false, error: 'bloodterm is not reachable. Try again.' }; }
  });
  chain = job.then(() => {});
  return job;
}
let again;
async function act(op, quiet) {
  if (!quiet && !busy++) busyTimer = setTimeout(() => ($('busy').hidden = false), 180);
  const r = await call(op);
  if (!quiet && !--busy) { clearTimeout(busyTimer); $('busy').hidden = true; }
  // The answer belongs to a tab that is no longer on show.
  if (r.tab && r.tab !== tab) return r;
  if (!r.ok && !r.state) { if (!quiet) notice(r.error); showAddress(); return r; }
  if (r.state.mode === mode) show(r.state, quiet);
  return r;
}
let noticeTimer;
function notice(text) {
  clearTimeout(noticeTimer);
  $('notice').textContent = text || ''; $('notice').hidden = !text;
  if (text) noticeTimer = setTimeout(() => ($('notice').hidden = true), 7000);
}
const shortUrl = (u) => (u || '').replace('https://bloodterm.test/', '/');
function showAddress(url = shortUrl(state.url)) {
  if (url === 'about:blank') url = '';
  if (document.activeElement !== $('url')) $('url').value = url;
  const m = url.match(/^https?:\/\/(?:www\.)?([^/]+)(.*)$/);
  $('addr').replaceChildren(...(m ? [el('b', { textContent: m[1] }), m[2] === '/' ? '' : m[2]] : [el('b', { textContent: url })]));
}

function show(s, push) {
  const newPage = state.doc !== s.doc;
  state = { ...state, ...s };
  if (newPage) { hideLink(); closeMenu(); }
  showAddress();
  $('nav').title = state.title || '';
  $('back').disabled = !s.canBack; $('forward').disabled = !s.canForward;
  if (!push) { notice(s.notice === s.banner?.text ? '' : s.notice); times = s.ms; }
  banner(s);
  $('frame').classList.remove('stale');
  if (s.stats) {
    const { stripped, injectionFlags: flags } = s.stats;
    $('shield').classList.toggle('flagged', flags > 0);
    $('shield').lastChild.textContent = flags ? `${flags} flagged` : stripped;
    $('shield').title = `${stripped} parts left out of the COSM view, ${flags} flagged as injection`;
    $('shield').setAttribute('aria-label', `Shield: ${$('shield').title}`);
  }
  if (s.wire !== null) { cosm(state, newPage); $('wire').textContent = s.wire; }
  if (drawer === 'shield') report();
  if (s.menu) openMenu(s.menu, s.doc);
  thumb(newPage);
  if (s.frame) paint(s);
}

// ---- Why a page is not what was asked for. Stays until it is dismissed or another page arrives.
let dismissed = '';
function banner(s) {
  const b = s.banner, id = b && `${tab} ${s.doc} ${b.text}`;
  if (!b) dismissed = '';
  $('banner').hidden = !b || id === dismissed;
  $('start').hidden = !s.blank;
  $('start').textContent = b ? 'Nothing was loaded.' : 'Type an address above.';
  if (!b) return;
  $('banner').dataset.kind = b.kind;
  if ($('banner').firstElementChild.textContent !== b.text) $('banner').firstElementChild.textContent = b.text;
  // Loading a blocked address again cannot help.
  $('retry').hidden = b.kind === 'blocked';
  $('dismiss').onclick = () => { dismissed = id; $('banner').hidden = true; };
}
$('retry').onclick = () => act(state.banner?.retry ? { op: 'open', url: state.banner.retry } : { op: 'reload' });
$('start').onclick = () => $('url').focus();

// ---- The page picture
let order = 0, painted = 0;
async function paint(s) {
  const turn = ++order, mine = tab;
  let img;
  try { img = await createImageBitmap(s.frame); } catch { return; }
  if (turn < painted || mine !== tab) return img.close();
  painted = turn;
  const c = $('frame'), { width, height, scale } = s.size;
  const w = s.fast ? Math.round(width * scale) : img.width, h = s.fast ? Math.round(height * scale) : img.height;
  // Setting the size clears the canvas; drawing in the same task means that is never seen.
  if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
  c.style.width = width + 'px'; c.style.height = height + 'px';
  const g = c.getContext('2d', { alpha: false });
  g.imageSmoothingQuality = 'high';
  g.drawImage(img, 0, 0, w, h);
  img.close();
  caret(s.focus?.caret);
}
function caret(p) {
  const i = $('caret');
  i.hidden = !p || document.activeElement !== $('kb');
  if (!p) return;
  Object.assign(i.style, { left: p.x + 'px', top: p.y + 'px', height: p.h + 'px', background: p.color });
  // Start the blink again, so the caret is solid while typing.
  i.style.animation = 'none'; void i.offsetWidth; i.style.animation = '';
}
let thumbTimer, lastY = 0;
function thumb(newPage) {
  const { y, h, vh } = state.scroll, t = $('thumb');
  if (newPage) lastY = y;
  if (y === lastY || h <= vh) return;
  lastY = y;
  const size = Math.max(28, (vh * vh) / h);
  t.style.height = size + 'px';
  t.style.transform = `translateY(${2 + (y / (h - vh)) * (vh - size - 4)}px)`;
  t.classList.add('on');
  clearTimeout(thumbTimer);
  thumbTimer = setTimeout(() => t.classList.remove('on'), 800);
}

// ---- Pointer
const at = (ev) => { const r = $('frame').getBoundingClientRect(); return { x: Math.round(ev.clientX - r.left), y: Math.round(ev.clientY - r.top) }; };
let wheel = null, flying = 0;
function scroll(p, dx, dy) {
  closeMenu(); hideLink(); $('caret').hidden = true;
  wheel = { ...p, dx: (wheel?.dx || 0) + dx, dy: (wheel?.dy || 0) + dy };
  pump();
}
// Two scrolls may be on their way at once. Everything after that is added up.
async function pump() {
  if (!wheel || flying >= 2) return;
  const w = wheel;
  wheel = null; flying++;
  await act({ op: 'scroll', fast: true, ...w });
  flying--;
  pump();
}
$('frame').addEventListener('wheel', (ev) => {
  if (ev.ctrlKey) return;
  ev.preventDefault();
  const k = ev.deltaMode === 1 ? 16 : ev.deltaMode === 2 ? state.size?.height || 600 : 1;
  scroll(at(ev), ev.deltaX * k, ev.deltaY * k);
}, { passive: false });

function hideLink() { $('link').hidden = true; }
let hoverAt = null, hovering = false, lookTimer;
async function hover() {
  if (hovering || !hoverAt) return;
  hovering = true;
  const p = hoverAt;
  hoverAt = null;
  const r = await call({ op: 'hover', ...p });
  if (r.ok && !drag) {
    const { cursor, href, changed } = r.state.hover;
    $('frame').style.cursor = cursor;
    $('link').textContent = href; $('link').hidden = !href;
    // Show the page's own hover style.
    if (changed) { clearTimeout(lookTimer); lookTimer = setTimeout(() => act({ op: 'peek' }, true), 40); }
  }
  setTimeout(() => { hovering = false; hover(); }, 30);
}
let drag = null, move = null, moving = false;
async function dragOn() {
  if (moving || !move) return;
  moving = true;
  const m = move;
  move = null;
  await act({ op: 'move', ...m }, true);
  moving = false;
  dragOn();
}
$('frame').addEventListener('pointerdown', (ev) => {
  if (ev.button > 1) return;
  if (ev.button) ev.preventDefault();
  closeMenu();
  drag = { from: at(ev), x: ev.clientX, y: ev.clientY, moved: false, newTab: ev.button === 1 || ev.ctrlKey || ev.metaKey };
  $('frame').setPointerCapture(ev.pointerId);
});
$('frame').addEventListener('pointermove', (ev) => {
  const touch = ev.pointerType !== 'mouse';
  if (!drag) { if (!touch) { hoverAt = at(ev); hover(); } return; }
  const dx = drag.x - ev.clientX, dy = drag.y - ev.clientY;
  if (!drag.moved && Math.hypot(dx, dy) < (touch ? 8 : 4)) return;
  if (touch) { drag = { ...drag, x: ev.clientX, y: ev.clientY, moved: true }; return scroll(at(ev), dx, dy); }
  if (drag.newTab) return;
  if (!drag.moved) { drag.moved = true; hideLink(); act({ op: 'down', ...drag.from }, true); }
  move = at(ev);
  dragOn();
});
$('frame').addEventListener('pointerup', (ev) => {
  if (!drag) return;
  const { moved, newTab } = drag, p = at(ev);
  drag = null;
  if (moved && ev.pointerType === 'mouse') { move = null; act({ op: 'up', ...p }); }
  if (!moved) {
    const dot = el('i', { className: 'dot' });
    dot.style.left = p.x + 'px'; dot.style.top = p.y + 'px';
    dot.onanimationend = () => dot.remove();
    $('view').append(dot);
    flushText();
    act(newTab ? { op: 'click', ...p, newTab } : { op: 'click', ...p, count: clicks(p) }).then(() => {
      // Phones open the keyboard only for a field.
      if (ev.pointerType !== 'mouse' && !state.editable) $('kb').blur();
    });
  }
  if (!moved || ev.pointerType === 'mouse') $('kb').focus({ preventScroll: true });
});
let last = { t: 0, x: 0, y: 0, n: 0 };
function clicks(p) {
  const t = performance.now(), near = t - last.t < 400 && Math.hypot(p.x - last.x, p.y - last.y) < 5;
  last = { t, ...p, n: near ? last.n + 1 : 1 };
  return last.n;
}
$('frame').addEventListener('pointercancel', () => (drag = null));
$('frame').addEventListener('pointerleave', () => { hoverAt = null; if (!drag) hideLink(); });
$('frame').addEventListener('mousedown', (ev) => ev.preventDefault());
$('frame').addEventListener('contextmenu', (ev) => { if (ev.ctrlKey) ev.preventDefault(); });

function openMenu(m, doc) {
  const box = $('menu');
  box.replaceChildren(...m.options.map((o) => {
    const b = el('button', { type: 'button', textContent: o.t || ' ', disabled: o.off });
    b.setAttribute('role', 'option'); b.setAttribute('aria-selected', o.v === m.value);
    b.onclick = () => { closeMenu(); $('kb').focus({ preventScroll: true }); act({ op: 'select', ref: m.ref, doc, value: o.v }); };
    return b;
  }));
  box.hidden = false;
  box.style.minWidth = m.w + 'px';
  const v = $('view').getBoundingClientRect(), b = box.getBoundingClientRect();
  const below = m.y + m.h + 4;
  box.style.left = Math.max(4, Math.min(m.x, v.width - b.width - 4)) + 'px';
  box.style.top = (below + b.height > v.height && m.y - b.height - 4 > 0 ? m.y - b.height - 4 : Math.max(4, Math.min(below, v.height - b.height - 4))) + 'px';
  (box.querySelector('[aria-selected=true]') || box.firstChild)?.focus();
}
function closeMenu() { $('menu').hidden = true; }
$('menu').onkeydown = (ev) => {
  const step = { ArrowDown: 'nextElementSibling', ArrowUp: 'previousElementSibling' }[ev.key];
  if (step) { ev.preventDefault(); document.activeElement[step]?.focus(); }
  if (ev.key === 'Escape') { ev.stopPropagation(); closeMenu(); $('kb').focus({ preventScroll: true }); }
};

// ---- Keyboard. A hidden field takes the typing, so composed text and paste work.
let text = '', textTimer;
function flushText() { clearTimeout(textTimer); if (text) { act({ op: 'type', text }); text = ''; } }
$('kb').addEventListener('input', (ev) => { if (!ev.isComposing) take(); });
$('kb').addEventListener('compositionend', take);
function take() { text += $('kb').value; $('kb').value = ''; clearTimeout(textTimer); textTimer = setTimeout(flushText, 20); }
$('kb').addEventListener('keydown', (ev) => {
  if (ev.isComposing) return;
  const command = ev.metaKey || ev.ctrlKey;
  if (command && ev.key.toLowerCase() === 'a') { ev.preventDefault(); flushText(); act({ op: 'key', key: 'all' }); return; }
  if (command || ev.altKey) return;
  const { height = 600 } = state.size || {}, edge = state.scroll?.h || 0;
  const by = { ArrowDown: 60, ArrowUp: -60, PageDown: height * 0.88, PageUp: height * -0.88, ' ': height * (ev.shiftKey ? -0.88 : 0.88), Home: -edge, End: edge }[ev.key];
  if (by && !state.editable) {
    if (ev.key !== ' ') act({ op: 'key', key: ev.key, shift: ev.shiftKey }, true);
    ev.preventDefault();
    return scroll({ x: Math.round((state.size?.width || 0) / 2), y: Math.round(height / 2) }, 0, by);
  }
  if (/^(Enter|Backspace|Tab|Escape|Arrow\w+|Delete|Home|End|Page\w+)$/.test(ev.key)) { ev.preventDefault(); flushText(); act({ op: 'key', key: ev.key, shift: ev.shiftKey }); }
});
const copy = (ev) => { if (!state.sel) return false; ev.preventDefault(); ev.clipboardData.setData('text/plain', state.sel); return true; };
$('kb').addEventListener('copy', copy);
$('kb').addEventListener('cut', (ev) => { if (copy(ev) && state.editable) act({ op: 'key', key: 'Backspace' }); });
$('kb').addEventListener('focus', () => caret(state.focus?.caret));
$('kb').addEventListener('blur', () => ($('caret').hidden = true));

// ---- COSM view: only what the wire says, drawn with text nodes.
function cosm(s, newPage) {
  const box = $('page'), top = newPage ? 0 : box.scrollTop;
  const held = document.activeElement?.dataset?.ref, draft = held && document.activeElement.value;
  let root;
  try { root = parseCOSM(s.wire).root; } catch (e) { box.replaceChildren(el('p', { textContent: `The COSM/2 wire did not parse: ${e.message}` })); return; }
  box.replaceChildren(...node(root, s).flat());
  box.scrollTop = top;
  if (held && !newPage) {
    const f = box.querySelector(`[data-ref="${held}"]`);
    if (f) { if (f.type !== 'checkbox' && f.tagName === 'INPUT') f.value = draft; f.focus({ preventScroll: true }); }
  }
}
function node(n, s) {
  const ref = n.id && +n.id.slice(1), e = ref && s.els[ref];
  const send = (op) => act({ ...op, ref, doc: s.doc });
  const name = () => { const [, num, text] = n.label.match(/^\[(\d+)\] ([^]*)$/) || [0, '', n.label]; return [el('span', { className: 'n', textContent: num }), text]; };
  switch (n.type) {
    case 'win': return [el('div', { className: 'win', textContent: n.title }), ...n.children.map((c) => node(c, s))];
    case 'col': return el('section', { className: 'col' }, ...n.children.map((c) => node(c, s)));
    case 'row': return el('div', { className: 'row' }, ...n.children.map((c) => node(c, s)));
    case 'h': return el('h2', { textContent: n.text });
    case 't': return el('p', { textContent: n.text });
    case 'btn': {
      const b = el('button', { className: n.variant || 'secondary', disabled: !!e?.disabled, title: e?.href || '' }, ...name());
      b.dataset.ref = ref;
      b.onclick = (ev) => send({ op: 'click', ...(ev.ctrlKey || ev.metaKey ? { newTab: true } : {}) });
      return b;
    }
    case 'tgl': {
      const c = el('input', { type: 'checkbox', checked: n.on });
      c.dataset.ref = ref;
      c.onchange = () => send({ op: 'click' });
      return el('label', {}, c, ...name());
    }
    case 'm': {
      if (!e) return el('p', { textContent: `${n.label}: ${n.value}` });
      let f;
      if (e.kind === 'select') {
        f = el('select', {}, ...e.options.map((o) => el('option', { value: o.v, textContent: o.t, selected: o.t === n.value })));
        f.onchange = () => send({ op: 'select', value: f.value });
      } else {
        f = el('input', { type: e.type === 'password' ? 'password' : 'text', value: n.value });
        let sent = n.value;
        f.onkeydown = (ev) => { if (ev.key === 'Enter' && !ev.isComposing) { sent = f.value; send({ op: 'fill', value: f.value, submit: true }); } };
        // Hand the text over when focus leaves, so a click on Submit finds it there.
        f.onblur = () => { if (f.isConnected && f.value !== sent) { sent = f.value; send({ op: 'fill', value: f.value }); } };
      }
      f.dataset.ref = ref; f.disabled = !!e.disabled;
      return el('label', {}, ...name(), f);
    }
  }
}

// ---- Drawer
const COUNTS = { scripts: 'Scripts', iframes: 'Frames', trackers: 'Trackers', hidden: 'Hidden text', invisibleChars: 'Invisible characters', comments: 'Comments', visibleFlags: 'Flags in visible text' };
const PARTS = { page: 'Page work', read: 'Read page', sanitize: 'Sanitize', capture: 'Capture picture', wire: 'Write COSM/2', total: 'Total' };
let drawer = '', times = {};
const list = (pairs) => el('dl', {}, ...pairs.map(([k, v]) => el('div', {}, el('dt', { textContent: k }), el('dd', { textContent: v }))));
const plural = (n, one) => `${n} ${one}${n === 1 ? '' : 's'}`;
function report() {
  const { stats: c, findings } = state;
  if (!c) return;
  const hits = findings.filter((f) => f.rules.length), rest = findings.filter((f) => !f.rules.length);
  const item = (f) => el('li', { className: f.rules.length ? 'hit' : '' }, el('b', { textContent: f.reason + (f.removed ? ', removed from the live page' : '') }), el('q', { textContent: f.text || f.tag }));
  $('report').replaceChildren(
    el('h3', { textContent: hits.length ? `${plural(hits.length, 'hidden instruction')} found` : 'No hidden instructions found' }),
    el('p', { textContent: hits.length ? 'A person cannot see this text, but an AI reading the page could. None of it reaches the COSM view.' : 'Checked against known wordings only. Text you can see on the page is still untrusted.' }),
    el('ul', {}, ...hits.map(item)),
    el('h3', { textContent: `${plural(c.stripped, 'part')} left out of the COSM view` }),
    list(Object.entries(COUNTS).map(([k, v]) => [v, c[k]])),
    ...(Object.keys(state.blockedRequests || {}).length ? [el('h3', { textContent: 'Requests blocked by the blocklist' }), list(Object.entries(state.blockedRequests))] : []),
    ...(rest.length ? [el('ul', {}, ...rest.map(item))] : []),
    el('h3', { textContent: 'Last action' }),
    el('p', { textContent: 'Timed on the server, without the network.' }),
    list(Object.entries(times).map(([k, v]) => [PARTS[k], `${v} ms`])));
}
function openDrawer(tab) {
  const was = drawer;
  drawer = tab;
  for (const b of document.querySelectorAll('.tabs button')) b.setAttribute('aria-selected', b.dataset.tab === tab);
  $('page').hidden = tab !== 'page'; $('report').hidden = tab !== 'shield'; $('wire').hidden = tab !== 'wire'; $('scripts').hidden = tab !== 'scripts';
  watchScripts(tab === 'scripts');
  $('drawer').classList.toggle('open', !!tab); $('drawer').inert = !tab;
  $('cosm').setAttribute('aria-expanded', !!tab && tab !== 'scripts'); $('js').setAttribute('aria-expanded', tab === 'scripts');
  if (tab === 'shield') report();
  const reads = (t) => !!t && t !== 'scripts';
  mode = reads(tab) ? 'both' : 'visual';
  if (reads(tab) && !reads(was)) act({ op: 'view' }, true);
}
$('cosm').onclick = () => openDrawer(drawer ? '' : 'page');
$('shield').onclick = () => openDrawer(drawer === 'shield' ? '' : 'shield');
$('js').onclick = () => openDrawer(drawer === 'scripts' ? '' : 'scripts');
$('close').onclick = () => { openDrawer(''); $('cosm').focus(); };
$('wide').onclick = () => $('wide').setAttribute('aria-pressed', $('drawer').classList.toggle('wide'));
for (const b of document.querySelectorAll('.tabs button')) b.onclick = () => openDrawer(b.dataset.tab);
$('drawer').addEventListener('keydown', (ev) => { if (ev.key === 'Escape') $('close').click(); });

// ---- Bar
const open = (url) => { document.activeElement.blur(); showAddress(shortUrl(url)); act({ op: 'open', url }); };
$('nav').onsubmit = (ev) => { ev.preventDefault(); if ($('url').value.trim()) open($('url').value.trim()); };
$('url').onfocus = () => $('url').select();
$('url').onblur = () => showAddress();
$('url').onkeydown = (ev) => { if (ev.key === 'Escape') $('url').blur(); };
for (const id of ['back', 'forward', 'reload']) $(id).onclick = () => act({ op: id });
for (const b of document.querySelectorAll('#picks button')) {
  b.onpointerdown = (ev) => ev.preventDefault();
  b.onclick = () => open(b.dataset.url);
}

// ---- Tabs. The server holds the list, so a reload and a second pane show the same tabs.
const kept = { get: () => { try { return sessionStorage.getItem('tab'); } catch { return null; } }, set: (v) => { try { sessionStorage.setItem('tab', v); } catch { /* a sandboxed frame has no storage */ } } };
const nameOf = (t) => t.title || shortUrl(t.url).replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, '') || 'New tab';
function setTabs(next) {
  const before = seen;
  seen = new Set(next.map((t) => t.id));
  const gone = tabs.findIndex((t) => t.id === tab);
  // Our own new tab may not have reached the server yet.
  if (tab && !seen.has(tab) && !before?.has(tab)) next = [...next, tabs[gone] || { id: tab, title: '', url: '' }];
  tabs = next;
  drawTabs();
  if (!tab || !before) return;
  if (!tabs.some((t) => t.id === tab)) return leave(gone);
  const popup = tabs.find((t) => t.popup && t.opener === tab && !before.has(t.id));
  if (popup) switchTab(popup.id);
}
const HUES = ['#d99a5b', '#8fbc7a', '#93bbe0', '#d08a9b', '#b9a3dc', '#c9bd6a', '#77bdb4'];
function drawTabs() {
  const box = $('tablist'), have = new Map([...box.children].map((n) => [n.dataset.id, n]));
  tabs.forEach((t, i) => {
    let n = have.get(t.id);
    have.delete(t.id);
    if (!n) {
      const go = el('button', { className: 'go', type: 'button' }, el('i', { className: 'fav' }), el('span'));
      const x = el('button', { className: 'x', type: 'button' });
      go.setAttribute('role', 'tab');
      x.innerHTML = '<svg viewBox="0 0 16 16"><path d="m4 4 8 8M12 4l-8 8"/></svg>';
      n = el('div', { className: 'tab' }, go, x);
      n.setAttribute('role', 'presentation');
      n.dataset.id = t.id;
      go.onclick = () => switchTab(t.id);
      x.onclick = () => closeTab(t.id);
      n.onauxclick = (ev) => { if (ev.button === 1) { ev.preventDefault(); closeTab(t.id); } };
    }
    const [go, x] = n.children, [fav, label] = go.children, name = nameOf(t), on = t.id === tab;
    if (label.textContent !== name) label.textContent = name;
    go.title = t.url && t.url !== name ? `${name}\n${t.url}` : name;
    go.setAttribute('aria-selected', on);
    x.setAttribute('aria-label', `Close ${name}`); x.title = on ? 'Close (Ctrl/Cmd+W or Alt+W)' : 'Close';
    n.classList.toggle('on', on); n.classList.toggle('loading', !!t.loading); n.classList.toggle('trouble', !!t.trouble);
    const look = t.icon || name[0].toUpperCase();
    if (fav.dataset.look !== look) {
      const letter = () => { fav.className = 'fav'; fav.textContent = name[0].toUpperCase(); fav.style.background = HUES[[...nameOf({ url: t.url })].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 0) % HUES.length]; };
      fav.dataset.look = look;
      if (t.icon) { fav.className = 'fav pic'; fav.style.background = ''; const img = el('img', { alt: '', src: t.icon }); img.onerror = letter; fav.replaceChildren(img); } else letter();
    }
    if (box.children[i] !== n) box.insertBefore(n, box.children[i] || null);
  });
  for (const n of have.values()) n.remove();
}
const fine = matchMedia('(pointer: fine)');
async function switchTab(id) {
  if (id === tab) return;
  flushText(); closeMenu(); hideLink(); notice(''); document.activeElement?.blur();
  tab = id; kept.set(id); state = {}; drag = null; wheel = null; hoverAt = null; dismissed = '';
  $('banner').hidden = true; $('caret').hidden = true; $('frame').classList.add('stale');
  if (!tabs.some((t) => t.id === id)) tabs = [...tabs, { id, title: '', url: '' }];
  drawTabs(); showAddress(shortUrl(tabs.find((t) => t.id === id).url));
  $('tablist').querySelector('.on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  // Focus only where it does not raise a phone's keyboard.
  if (fine.matches) $('kb').focus({ preventScroll: true });
  return act({ op: 'activate', ...paneSize() });
}
function newTab(url) {
  const done = switchTab(newId());
  if (url) return open(url);
  $('start').hidden = false; $('start').textContent = 'Type an address above.';
  $('url').focus();
  return done;
}
// Moves on from a tab that was at place `at`.
function leave(at) {
  const rest = tabs.filter((t) => t.id !== tab), to = rest[Math.min(Math.max(at, 0), rest.length - 1)];
  if (to) switchTab(to.id); else newTab();
}
async function closeTab(id) {
  const at = tabs.findIndex((t) => t.id === id);
  if (at < 0) return;
  if (id === tab) leave(at);
  tabs = tabs.filter((t) => t.id !== id);
  drawTabs();
  const r = await call({ op: 'close', tab: id });
  if (r.tabs) setTabs(r.tabs);
}
$('newtab').onclick = () => newTab();

// ---- Shortcuts. Browsers keep Ctrl/Cmd+T and +W for themselves unless bloodterm runs as an
// installed app or full screen, so Alt+T and Alt+W do the same everywhere.
const mac = /Mac|iP(hone|ad)/.test(navigator.platform);
document.addEventListener('keydown', (ev) => {
  if (ev.isComposing || ev.shiftKey || ev.getModifierState('AltGraph')) return;
  const command = ev.metaKey || ev.ctrlKey;
  let run;
  if (command && !ev.altKey) run = { l: () => { $('url').focus(); $('url').select(); }, t: () => newTab(), w: () => closeTab(tab), r: () => act({ op: 'reload' }) }[ev.key.toLowerCase()];
  else if (ev.altKey && !command) {
    // On a Mac, Option+arrow moves by a word in a field of our own.
    if (mac && /^Arrow/.test(ev.key) && ev.target !== $('kb') && ev.target.matches('input,textarea,select')) return;
    run = { ArrowLeft: () => act({ op: 'back' }), ArrowRight: () => act({ op: 'forward' }), KeyT: () => newTab(), KeyW: () => closeTab(tab) }[ev.code || ev.key];
  }
  if (!run) return;
  ev.preventDefault(); ev.stopPropagation();
  if (ev.repeat) return;
  flushText();
  run();
}, true);

// ---- The page is laid out at the size of this pane, at this screen's sharpness.
const night = matchMedia('(prefers-color-scheme: dark)');
let sized = '', fitTimer;
function paneSize() {
  const { clientWidth: width, clientHeight: height } = $('view');
  return { width, height, scale: Math.min(devicePixelRatio || 1, 2), dark: night.matches };
}
function fit() {
  const size = paneSize();
  if (!tab || JSON.stringify(size) === sized || size.width < 50 || size.height < 50) return;
  sized = JSON.stringify(size);
  act({ op: 'resize', ...size }, true);
}
new ResizeObserver(() => { clearTimeout(fitTimer); fitTimer = setTimeout(fit, 120); }).observe($('view'));
night.addEventListener('change', fit);
{
  const r = await call({ op: 'tabs' }), last = kept.get();
  sized = JSON.stringify(paneSize());
  if (r.tabs) setTabs(r.tabs);
  if (tabs.length) switchTab((tabs.find((t) => t.id === last) || tabs[tabs.length - 1]).id); else newTab(HOME);
}
