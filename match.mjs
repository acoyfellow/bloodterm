// Which addresses a script or rule is for. Four ways to write it:
//   <all_urls>                  every http and https page
//   *://*.example.com/shop/*    scheme, host, optional port, path, as in browser extensions
//   *example*                   any text with stars
//   /^https:\/\/a\d+\./i        a regular expression
const text = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
const stars = (s) => s.split('*').map(text).join('.*');

export function toRegExp(pattern) {
  const p = String(pattern ?? '').trim(), bad = (why) => Error(`Cannot read the match pattern "${p}": ${why}`);
  if (p === '<all_urls>') return /^https?:\/\//i;
  const re = /^\/(.+)\/([imsu]*)$/.exec(p);
  if (re) { try { return new RegExp(re[1], re[2]); } catch (e) { throw bad(e.message); } }
  const m = /^(\*|https?):\/\/(\*|(?:\*\.)?[^/*:?#[\]\s]+|\[[0-9a-f:.]+\])(?::(\*|\d+))?(\/.*)?$/i.exec(p);
  if (m) {
    const [, scheme, host, port, path = '/*'] = m;
    const name = host === '*' ? '(?:\\[[^\\]]+\\]|[^/:?#]+)' : host.startsWith('*.') ? `(?:[^/:?#]+\\.)?${text(host.slice(2))}` : text(host);
    // Browsers leave the usual port out of an address.
    const usual = (port === '80' && scheme !== 'https') || (port === '443' && scheme !== 'http');
    const at = port === undefined || port === '*' ? '(?::\\d+)?' : usual ? `(?::${port})?` : `:${port}`;
    return new RegExp(`^${scheme === '*' ? 'https?' : scheme}:\\/\\/${name}${at}${stars(path)}(?:#.*)?$`, 'i');
  }
  if (p.includes('*') && !/\s/.test(p) && !/^\*+$/.test(p)) return new RegExp(`^${stars(p)}$`, 'i');
  throw bad(/^[\w-]+(\.[\w-]+)+$/.test(p) ? `write *://${p}/*` : 'use <all_urls>, *://host/*, text with *, or /regex/');
}
export function toList(value, what) {
  const list = (Array.isArray(value) ? value : String(value ?? '').split(/\n/)).map((s) => String(s).trim()).filter(Boolean);
  if (what && !list.length) throw Error(`${what} is empty`);
  return list;
}
