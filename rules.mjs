// Changes to requests, from ~/.config/bloodterm/rules.json:
//   { "rules": [
//     { "matches": ["*://api.example.com/*"], "headers": { "x-team": "me" } },
//     { "matches": ["*://*/*tracker.js*"], "block": true },
//     { "matches": ["https://example.com/old/*"], "rewrite": { "from": "/old/", "to": "/new/" } } ] }
// They run in CDP Fetch, before the request leaves. Every rule that matches applies, in order.
import { join } from 'node:path';
import { configDir, readJson, watch } from './config.mjs';
import { toList, toRegExp } from './match.mjs';

function read(rule, i) {
  const at = `Rule ${i + 1}: `;
  try {
    if (!rule || typeof rule !== 'object') throw Error('it is not an object');
    const headers = Object.entries(rule.headers || {}).map(([name, value]) => {
      if (!/^[!#$%&'*+.^_`|~\w-]+$/.test(name) || /[\r\n\0]/.test(value)) throw Error(`header "${name}" is not valid`);
      return { name, value: String(value) };
    });
    const rewrite = rule.rewrite && { from: new RegExp(rule.rewrite.from), to: String(rule.rewrite.to) };
    if (!headers.length && !rewrite && !rule.block) throw Error('it has no headers, rewrite or block');
    return { on: toList(rule.matches, 'matches').map(toRegExp), headers, rewrite, block: !!rule.block };
  } catch (e) { throw Error(at + e.message); }
}

export class Rules {
  list = []; error = '';
  constructor(file = join(configDir(), 'rules.json')) { this.file = file; this.load(); }
  watch() { return watch(() => [this.file], () => this.load()); }
  /** A file that cannot be read keeps the last good rules. */
  load() {
    try { this.list = (readJson(this.file, {}).rules || []).filter((r) => r?.enabled !== false).map(read); this.error = ''; }
    catch (e) { this.error = e.message; console.error('The rules were not changed.', e.message); }
  }

  /** What to do with one request: { block } or { url?, headers? } for Fetch.continueRequest. */
  apply({ url, headers }) {
    const out = {}, was = url;
    for (const r of this.list) {
      if (!r.on.some((re) => re.test(was))) continue;
      if (r.block) return { block: true };
      if (r.rewrite) url = url.replace(r.rewrite.from, r.rewrite.to);
      if (r.headers.length) {
        // CDP replaces the whole list, so what the page sends has to be repeated.
        const names = new Set(r.headers.map((h) => h.name.toLowerCase()));
        out.headers = [...(out.headers || Object.entries(headers).map(([name, value]) => ({ name, value }))).filter((h) => !names.has(h.name.toLowerCase())), ...r.headers];
      }
    }
    if (url !== was) { try { const to = new URL(url); if (/^https?:$/.test(to.protocol)) out.url = to.href; } catch { /* the rewrite made no address */ } }
    return out;
  }
}
