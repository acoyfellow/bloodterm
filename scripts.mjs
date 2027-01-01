// User scripts. They live in ~/.config/bloodterm/scripts: manifest.json says what runs where,
// and each script is <id>.js. CDP puts them in every new document before the page's own code.
//
// A script runs in the page's own world, so it can change what the page sees. Its `__blood`
// object is not a property of the page: the name is local to each script, and
// `window.__blood` in the code means the same thing. Calls travel over a CDP binding with a
// token that only that script holds, so a page can neither read nor write a script's values.
import { randomBytes } from 'node:crypto';
import { renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { configDir, readJson, readText, watch, writeJson, writePrivate } from './config.mjs';
import { toList, toRegExp } from './match.mjs';

export const RUN_AT = ['document-start', 'document-end', 'document-idle'];
const ID = /^[a-z0-9][a-z0-9-]{0,63}$/, MAX_LOGS = 1000, MAX_VALUE = 5e6;
const AsyncFunction = (async () => {}).constructor;
const secret = () => randomBytes(16).toString('hex');
const lit = (v) => JSON.stringify(v).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');

// Runs first in every document, and keeps its own copies of what it uses, because the page
// may replace them later. The token never goes through JSON.stringify: a page could see it
// there by adding Object.prototype.toJSON.
function bridge(bindName, hookName) {
  const send = window[bindName];
  if (!send || window[hookName]) return;
  const { stringify, parse } = JSON, { random } = Math, P = Promise, Text = String, Err = Error, { freeze, defineProperty } = Object;
  const waiting = { __proto__: null };
  let n = 0;
  const show = (v) => {
    if (typeof v === 'string') return v;
    if (v instanceof Err) return Text(v.stack || v);
    try { return stringify(v) ?? Text(v); } catch { return Text(v); }
  };
  const say = (token, op, args) => {
    let s = '';
    for (let i = 0; i < args.length; i++) s += (i ? ' ' : '') + show(args[i]);
    send('{"token":"' + token + '","op":"' + op + '","text":' + stringify(s.slice(0, 10000)) + '}');
  };
  const connect = (token) => {
    const ask = (op, key, value) => new P((ok, no) => {
      const id = ++n + '-' + random() + '-' + random();
      waiting[id] = { __proto__: null, ok, no };
      send('{"token":"' + token + '","id":"' + id + '","op":"' + op + '","key":' + stringify(Text(key)) + (value === undefined ? '' : ',"value":' + stringify(value)) + '}');
    });
    return freeze({
      kv: freeze({
        get: (key) => ask('get', key),
        set: (key, value) => {
          const text = stringify(value);
          return text === undefined ? P.reject(new TypeError('kv.set: this value cannot be kept as JSON')) : ask('set', key, text);
        },
        del: (key) => ask('del', key),
      }),
      log: (...args) => say(token, 'log', args),
    });
  };
  const reply = (id, ok, text) => {
    const w = waiting[id];
    if (!w) return;
    delete waiting[id];
    if (ok) w.ok(text === undefined ? undefined : parse(text)); else w.no(new Err(text));
  };
  defineProperty(window, hookName, { value: freeze({ __proto__: null, connect, reply, fail: (token, e) => say(token, 'error', [e]) }) });
}

export class Scripts {
  scripts = []; error = ''; onChange = null;
  bind = `__bt${randomBytes(6).toString('hex')}`; #hook = `__bh${randomBytes(6).toString('hex')}`;
  #tokens = new Map(); #kv = new Map(); #logs = []; #n = 0; #flush = null; #seen = '';

  constructor(root = configDir()) {
    this.dir = join(root, 'scripts'); this.manifest = join(this.dir, 'manifest.json'); this.kvFile = join(root, 'script-kv.json');
    try { for (const [id, values] of Object.entries(readJson(this.kvFile, {}))) this.#kv.set(id, new Map(Object.entries(values))); }
    catch (e) { renameSync(this.kvFile, this.kvFile + '.bad'); console.error(`${e.message}. It was moved to script-kv.json.bad and starts empty.`); }
    this.load();
  }
  #file(id) { return join(this.dir, `${id}.js`); }
  watch() { return watch(() => [this.manifest, ...this.scripts.map((s) => this.#file(s.id))], () => this.load()); }

  /** Reads the folder. A manifest that cannot be read keeps the last good scripts. */
  load() {
    try {
      const { scripts = [] } = readJson(this.manifest, {}), ids = new Set();
      this.scripts = scripts.map((raw) => {
        const s = this.#shape(raw, String(raw?.id));
        if (!ID.test(s.id) || ids.has(s.id)) throw Error(`${this.manifest}: "${s.id}" is not a usable id, or it is there twice`);
        ids.add(s.id);
        const code = readText(this.#file(s.id));
        s.code = code ?? '';
        s.error = code === null ? `${s.id}.js is missing` : this.#fault(s);
        return s;
      });
      this.error = '';
    } catch (e) { this.error = e.message; console.error('The scripts were not changed.', e.message); }
    const now = JSON.stringify(this.scripts);
    if (now !== this.#seen) { this.#seen = now; this.onChange?.(); }
  }
  #shape(raw, id) {
    return { id, name: String(raw?.name || id).slice(0, 200), enabled: raw?.enabled !== false, runAt: raw?.runAt ?? 'document-end',
      matches: toList(raw?.matches), exclude: toList(raw?.exclude), allFrames: !!raw?.allFrames };
  }
  // Says why a script cannot run, or ''. The function is only compiled here, never called.
  #fault(s) {
    try {
      if (!RUN_AT.includes(s.runAt)) throw Error(`runAt must be one of: ${RUN_AT.join(', ')}`);
      toList(s.matches, 'matches'); [...s.matches, ...s.exclude].forEach(toRegExp);
      new AsyncFunction('__blood', s.code);
      return '';
    } catch (e) { return `${e.name === 'SyntaxError' ? 'Syntax error: ' : ''}${e.message}`; }
  }

  #save() { writeJson(this.manifest, { version: 1, scripts: this.scripts.map(({ code, error, ...s }) => s) }); }
  get(id) { return this.scripts.find((s) => s.id === id); }
  /** Adds a script, or changes the parts of one that are given. */
  put(id, input) {
    const old = id === null ? null : this.get(id);
    if (id !== null && !old) return null;
    if (this.error) throw Error(`Mend the manifest first. ${this.error}`);
    if (!old) {
      const stem = String(input.id ?? input.name ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 56).replace(/-+$/, '') || 'script';
      id = stem;
      for (let i = 2; this.get(id) || id === 'logs'; i++) id = `${stem}-${i}`;
    }
    const s = this.#shape({ ...old, ...input }, id);
    s.code = String(input.code ?? old?.code ?? '');
    const fault = this.#fault(s);
    // Switching a broken script off must stay possible.
    if (fault && (s.enabled || !old)) throw Error(fault);
    s.error = fault;
    if (s.code !== old?.code) writePrivate(this.#file(id), s.code);
    this.scripts = old ? this.scripts.map((x) => (x === old ? s : x)) : [...this.scripts, s];
    this.#save(); this.load();
    return this.get(id);
  }
  remove(id) {
    if (!this.get(id)) return false;
    this.scripts = this.scripts.filter((s) => s.id !== id);
    this.#save();
    rmSync(this.#file(id), { force: true });
    this.#tokens.delete(id);
    if (this.#kv.delete(id)) this.#keep();
    this.load();
    return true;
  }

  /** The sources to add to a page, in order. Empty when there is nothing to run. */
  sources() {
    const run = this.scripts.filter((s) => s.enabled && !s.error);
    if (!run.length) return [];
    return [`(${bridge})(${lit(this.bind)},${lit(this.#hook)})`, ...run.map((s) => this.#wrap(s))];
  }
  #wrap(s) {
    if (!this.#tokens.has(s.id)) this.#tokens.set(s.id, secret());
    const res = (list) => `[${list.map(toRegExp).map((r) => `new RegExp(${lit(r.source)},${lit(r.flags)})`)}]`;
    const code = s.code.replace(/\b(?:window|globalThis|self)\s*\??\.\s*__blood\b/g, '__blood');
    const when = { 'document-start': 'go()', 'document-end': `document.readyState==='loading'?document.addEventListener('DOMContentLoaded',go,{once:true}):go()`, 'document-idle': `document.readyState==='complete'?go():addEventListener('load',go,{once:true})` }[s.runAt];
    return `(()=>{const at=location.href,hook=window[${lit(this.#hook)}];if(!hook${s.allFrames ? '' : '||window!==window.top'})return;`
      + `if(!${res(s.matches)}.some(r=>r.test(at))||${res(s.exclude)}.some(r=>r.test(at)))return;const token=${lit(this.#tokens.get(s.id))},go=()=>{run(hook.connect(token)).catch(e=>hook.fail(token,e))};`
      + `const run=async function(__blood){\n${code}\n};${when}})()\n//# sourceURL=bloodterm-${s.id}.js`;
  }

  /** One call from a page. Answers with the expression that hands the result back, if any. */
  async call(payload, url) {
    let m;
    try { m = JSON.parse(payload); } catch { return; }
    const id = [...this.#tokens].find(([, t]) => t === m?.token)?.[0];
    if (!id) return;
    if (m.op === 'log' || m.op === 'error') return void this.#log(id, m.op, m.text, url);
    let ok = true, value;
    try { value = await this.#store(id, m); } catch (e) { ok = false; value = e.message; }
    return `window[${lit(this.#hook)}]?.reply(${lit(String(m.id))},${ok}${value === undefined ? '' : `,${lit(value)}`})`;
  }
  async #store(id, { op, key, value }) {
    const kv = this.#kv.get(id) || new Map();
    if (op === 'get') return kv.has(key) ? JSON.stringify(kv.get(key)) : undefined;
    if (op === 'set') {
      if (value.length > MAX_VALUE) throw Error('kv.set: this value is larger than 5 MB');
      kv.set(key, JSON.parse(value));
    } else if (op === 'del') kv.delete(key);
    else throw Error('Unknown call');
    this.#kv.set(id, kv);
    await this.#keep();
  }
  // Calls that arrive together share one write. Each is answered after its value is on disk.
  #keep() {
    return (this.#flush ??= new Promise((r) => setTimeout(r, 10)).then(() => {
      this.#flush = null;
      writeJson(this.kvFile, Object.fromEntries([...this.#kv].map(([id, m]) => [id, Object.fromEntries(m)])));
    }));
  }

  #log(script, level, text, url) {
    this.#logs.push({ n: ++this.#n, at: new Date().toISOString(), script, level, url, text: String(text) });
    if (this.#logs.length > MAX_LOGS) this.#logs.shift();
  }
  logs(since = 0, script = '') { return this.#logs.filter((l) => l.n > since && (!script || l.script === script)); }
  clearLogs() { this.#logs = []; }
}
