// The Scripts panel: user scripts, what they log, and the blocklist.
const el = (tag, props = {}, ...kids) => { const n = Object.assign(document.createElement(tag), props); n.append(...kids); return n; };
const base = new URL('./', location.href), key = document.querySelector('meta[name=key]').content;
async function api(method, path, body) {
  const url = new URL(`api/${path}`, base);
  url.searchParams.set('key', key);
  let r;
  try { r = await (await fetch(url, { method, ...(body ? { body: JSON.stringify(body) } : {}) })).json(); } catch { throw Error('bloodterm is not reachable. Try again.'); }
  if (!r.ok) throw Error(r.error);
  return r;
}
const START = `// This page's own window. Kept values and logs:\n//   await window.__blood.kv.get(key) / set(key, value) / del(key)\n//   window.__blood.log(...anything)\nwindow.__blood.log('hello from', location.href);\n`;
const WHEN = [['document-start', 'Before the page'], ['document-end', 'When the page is read'], ['document-idle', 'When everything loaded']];

const box = document.getElementById('scripts');
const field = (label, input) => el('label', {}, el('span', { textContent: label }), input);
const say = el('p', { className: 'say', hidden: true }); say.setAttribute('role', 'status');
const tell = (text, bad = true) => { say.textContent = text; say.hidden = !text; say.classList.toggle('bad', bad); };
const attempt = (run) => async (ev) => { ev?.preventDefault(); tell(''); try { await run(); } catch (e) { tell(e.message); } };

// ---- The list
const items = el('ul', { className: 'items' });
let shown = '';
async function refresh() {
  const { scripts, error } = await api('GET', 'scripts');
  if (error) tell(error);
  const now = JSON.stringify(scripts);
  if (now === shown) return;
  shown = now;
  items.replaceChildren(...scripts.map((s) => {
    const on = el('input', { type: 'checkbox', checked: s.enabled });
    on.setAttribute('aria-label', `Run ${s.name}`);
    on.onchange = attempt(async () => { try { await api('PATCH', `scripts/${s.id}`, { enabled: on.checked }); } finally { shown = ''; await refresh(); } });
    const go = el('button', { type: 'button', className: 'edit', title: 'Edit' }, el('b', { textContent: s.name }), el('span', { textContent: s.error || s.matches.join('  ') }));
    go.classList.toggle('bad', !!s.error);
    go.onclick = attempt(async () => edit((await api('GET', `scripts/${s.id}`)).script));
    return el('li', {}, on, go);
  }));
  if (!scripts.length) items.replaceChildren(el('li', { className: 'none', textContent: 'No scripts yet.' }));
}

// ---- The editor
const name = el('input', { type: 'text', required: true, id: 's-name' }), matches = el('textarea', { rows: 2, spellcheck: false, id: 's-matches', placeholder: '*://example.com/*' });
const when = el('select', { id: 's-when' }, ...WHEN.map(([value, textContent]) => el('option', { value, textContent }))), frames = el('input', { type: 'checkbox' });
const code = el('textarea', { rows: 14, spellcheck: false, id: 's-code' });
code.onkeydown = (ev) => { if (ev.key === 's' && (ev.metaKey || ev.ctrlKey)) { ev.preventDefault(); form.requestSubmit(); } };
const save = el('button', { type: 'submit', className: 'main', textContent: 'Save' }), cancel = el('button', { type: 'button', textContent: 'Cancel' }), remove = el('button', { type: 'button', textContent: 'Delete' });
const form = el('form', { hidden: true }, field('Name', name), field('Runs on, one per line', matches), field('Starts', when), el('label', { className: 'line' }, frames, 'Also in frames'), field('Code', code), el('div', { className: 'acts' }, save, cancel, remove));
let editing = null;
function edit(s) {
  editing = s;
  name.value = s?.name ?? ''; matches.value = s?.matches.join('\n') ?? '<all_urls>'; when.value = s?.runAt ?? 'document-end'; frames.checked = !!s?.allFrames; code.value = s?.code ?? START;
  remove.hidden = !s; remove.textContent = 'Delete'; form.hidden = false; front.hidden = true;
  name.focus();
}
const done = () => { form.hidden = true; front.hidden = false; editing = null; };
form.onsubmit = attempt(async () => {
  const s = { name: name.value, matches: matches.value.split('\n'), runAt: when.value, allFrames: frames.checked, code: code.value };
  await (editing ? api('PUT', `scripts/${editing.id}`, s) : api('POST', 'scripts', s));
  done(); tell('Saved. It runs from the next page load on.', false); await refresh();
});
cancel.onclick = () => { tell(''); done(); };
remove.onclick = attempt(async () => {
  if (remove.textContent === 'Delete') { remove.textContent = 'Delete it and its kept values?'; return; }
  await api('DELETE', `scripts/${editing.id}`); done(); await refresh();
});

// ---- Logs
const lines = el('div', { className: 'lines', tabIndex: 0 }); lines.setAttribute('role', 'log'); lines.setAttribute('aria-label', 'Script log');
let since = 0;
async function follow() {
  for (const l of (await api('GET', `scripts/logs?since=${since}`)).logs) {
    const low = lines.scrollHeight - lines.scrollTop - lines.clientHeight < 30;
    lines.append(el('p', { className: l.level, title: l.url }, el('time', { textContent: new Date(l.at).toLocaleTimeString() }), el('b', { textContent: l.script }), l.text));
    if (lines.childElementCount > 500) lines.firstChild.remove();
    if (low) lines.scrollTop = lines.scrollHeight;
    since = l.n;
  }
}

// ---- Blocklist
const hosts = el('textarea', { rows: 4, spellcheck: false, id: 's-hosts', placeholder: 'ads.example.com' });
const keep = el('button', { type: 'button', textContent: 'Save blocklist' });
async function loadHosts() { const r = await api('GET', 'blocklist'); hosts.value = r.hosts.join('\n'); if (r.error) tell(r.error); }
keep.onclick = attempt(async () => {
  const r = await api('PUT', 'blocklist', { hosts: hosts.value.split(/\s+/).filter(Boolean) });
  hosts.value = r.hosts.join('\n');
  tell(r.webSocketsNeedRestart ? 'Saved. WebSockets follow this list after bloodterm restarts.' : 'Saved.', false);
});

const add = el('button', { type: 'button', className: 'main', id: 's-new', textContent: 'New script' }); add.onclick = () => { tell(''); edit(null); };
const clear = el('button', { type: 'button', textContent: 'Clear' }); clear.onclick = attempt(async () => { await api('DELETE', 'scripts/logs'); lines.replaceChildren(); });
const front = el('div', {}, items, el('div', { className: 'acts' }, add), el('div', { className: 'head' }, el('h3', { textContent: 'Log' }), clear), lines,
  el('h3', { textContent: 'Blocklist' }), field('Hosts never to load, one per line', hosts), el('div', { className: 'acts' }, keep));
box.append(say, form, front);

let timer = null;
export function watchScripts(on) {
  if (!on) { clearInterval(timer); timer = null; return; }
  if (timer) return;
  let busy = false;
  const look = async () => { if (busy) return; busy = true; try { await refresh(); await follow(); } catch (e) { tell(e.message); } busy = false; };
  timer = setInterval(look, 700);
  look();
  if (document.activeElement !== hosts) loadHosts().catch((e) => tell(e.message));
}
