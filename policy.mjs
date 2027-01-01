// What bloodterm refuses to open. Everything is allowed except the hosts in
// ~/.config/bloodterm/blocklist.json, local files, and bloodterm's own address.
//
// tab.mjs asks refuse() about every page, pop-up, redirect hop and subresource that CDP Fetch
// pauses. CDP Fetch does not see WebSockets, so resolverRules() also makes the listed names
// unreachable inside blood-browser. It reads those rules once, when it starts.
import { BlockList, isIP } from 'node:net';
import { join } from 'node:path';
import { configDir, readJson, watch, writeJson } from './config.mjs';

export const hostOf = (url) => { try { return new URL(url).hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase(); } catch { return ''; } };

const LOOPBACK = new BlockList();
LOOPBACK.addSubnet('127.0.0.0', 8, 'ipv4');
LOOPBACK.addAddress('0.0.0.0', 'ipv4');
LOOPBACK.addSubnet('::', 127, 'ipv6');
LOOPBACK.addSubnet('::ffff:7f00:0', 104, 'ipv6');
export const isLoopback = (host) => /(^|\.)localhost$/.test(host) || (!!isIP(host) && LOOPBACK.check(host, isIP(host) === 4 ? 'ipv4' : 'ipv6'));

/** "evil.com" also covers its subdomains. "*.evil.com" covers only the subdomains. */
export function parseBlocklist(text) {
  return (Array.isArray(text) ? text : String(text || '').split(/[\s,]+/)).filter(Boolean).map((entry) => {
    const bare = String(entry).trim().replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/[/?#].*$/, '').replace(/^(\[.*\]|[^:]*):\d+$/, '$1');
    // A star is not allowed in a URL host, so a stand-in goes through the URL parser.
    const host = hostOf(`http://${isIP(bare) === 6 ? `[${bare}]` : bare.replaceAll('*', 'xstarx')}/`).replaceAll('xstarx', '*');
    // A rule that is silently dropped would leave a host open, so a bad one is an error.
    if (!host || !/^[a-z0-9.:_*-]+$/.test(host) || /^[*.]+$/.test(host)) throw Error(`Blocklist: cannot read "${entry}"`);
    return host;
  });
}

export class Policy {
  hosts = []; error = ''; #rules = []; #fixed;
  /** fixed: hosts that are always listed. port: bloodterm's own, which pages may not open. */
  constructor({ file = join(configDir(), 'blocklist.json'), fixed = '', port = 0 } = {}) {
    this.file = file; this.port = port;
    this.#fixed = parseBlocklist(fixed);
    this.#use([]);
    if (file) this.load();
  }
  watch() { return watch(() => [this.file], () => this.load()); }

  /** A file that cannot be read keeps the last good list. */
  load() {
    try { const got = readJson(this.file, []); this.#use(parseBlocklist(got.hosts ?? got)); this.error = ''; }
    catch (e) { this.error = e.message; console.error('The blocklist was not changed.', e.message); }
  }
  save(hosts) { const list = [...new Set(parseBlocklist(hosts))]; writeJson(this.file, { hosts: list }); this.#use(list); this.error = ''; }

  #use(hosts) {
    this.hosts = hosts;
    const glob = (h) => h.split('*').map((s) => s.replace(/[.]/g, '\\.')).join('.*');
    this.#rules = [...this.#fixed, ...hosts].map((h) => new RegExp(h.includes('*') || isIP(h) ? `^${glob(h)}$` : `^(.*\\.)?${glob(h)}$`));
  }

  /** The host to name in the message, or '' when the address may be loaded. */
  refuse(url) {
    let u;
    try { u = new URL(url); } catch { return 'an address that cannot be read'; }
    if (u.protocol === 'file:') return 'local files';
    if (!/^(https?|wss?|ftp):$/.test(u.protocol)) return '';
    const host = hostOf(url);
    // A page that could reach bloodterm could try to add scripts to every site.
    if (this.port && +u.port === this.port && isLoopback(host)) return SELF;
    return this.#rules.some((r) => r.test(host)) ? host : '';
  }

  resolverRules() {
    const names = [...this.#fixed, ...this.hosts].flatMap((h) => (h.includes('*') || isIP(h) ? [h] : [h, `*.${h}`]));
    return names.flatMap((h) => (isIP(h) ? [h] : [h, `${h}.`])).map((h) => `MAP ${h} 255.255.255.255`).join(', ');
  }
}
const SELF = 'its own address';
export const refusal = (host) => (host === SELF ? 'Bloodterm does not open its own address' : `Blocked by Bloodterm blocklist: ${host}`);
