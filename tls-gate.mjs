// Certificate checks against a CA file you choose: a private CA, or a proxy that re-signs traffic.
// blood-browser has no option to add a CA, and does not accept every kind of root (P-521, for one).
// So its own check is switched off, and this file does the checking instead, in two places:
//
//   verifyHost()  tab.mjs asks before each https request goes on, to refuse it with a clear reason.
//   listen()      a SOCKS relay on 127.0.0.1 that carries all of the browser's traffic. It makes
//                 the one TLS connection to the site and checks it, so what was verified is what
//                 is used. It also covers WebSockets, which CDP Fetch never sees.
//
// The browser is only told to skip its check together with the relay, never without it.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import net from 'node:net';
import tls from 'node:tls';

// Homebrew's bundle also holds the authorities added to the macOS keychain. Apple's own file does not.
const HOMEBREW = ['/opt/homebrew/etc/ca-certificates/cert.pem', '/usr/local/etc/ca-certificates/cert.pem'];
const SYSTEM = { darwin: [...HOMEBREW, '/etc/ssl/cert.pem'], linux: ['/etc/ssl/certs/ca-certificates.crt', '/etc/pki/tls/certs/ca-bundle.crt', '/etc/ssl/ca-bundle.pem', '/etc/ssl/cert.pem'] };
/** The file a BLOODTERM_CA_FILE value stands for, or '' for no relay. Empty: Homebrew's on a Mac, else none. */
export function caFileFor(setting = '', platform = process.platform, exists = existsSync) {
  if (setting === 'none') return '';
  if (setting && setting !== 'system') return setting;
  const file = (setting ? SYSTEM[platform] || [] : platform === 'darwin' ? HOMEBREW : []).find((f) => exists(f));
  if (setting && !file) throw Error('no system CA bundle was found. Give the path of a PEM file');
  return file || '';
}
const GOOD_MS = 5 * 60_000, BAD_MS = 10_000, WAIT_MS = 8000;
const UNKNOWN = 'its certificate comes from an unknown authority';
const REASONS = {
  CERT_HAS_EXPIRED: 'its certificate has expired', CERT_NOT_YET_VALID: 'its certificate is not valid yet', DEPTH_ZERO_SELF_SIGNED_CERT: 'its certificate is self-signed',
  SELF_SIGNED_CERT_IN_CHAIN: UNKNOWN, UNABLE_TO_GET_ISSUER_CERT: UNKNOWN, UNABLE_TO_GET_ISSUER_CERT_LOCALLY: UNKNOWN, UNABLE_TO_VERIFY_LEAF_SIGNATURE: UNKNOWN,
  ERR_TLS_CERT_ALTNAME_INVALID: 'its certificate is for another site',
};
// Failures that are about the network, by their CDP name. Everything else is about trust.
const NETWORK = { ENOTFOUND: 'NameNotResolved', EAI_AGAIN: 'NameNotResolved', ECONNREFUSED: 'ConnectionRefused', ETIMEDOUT: 'TimedOut', ECONNRESET: 'ConnectionReset', EHOSTUNREACH: 'AddressUnreachable', ENETUNREACH: 'AddressUnreachable' };
export const networkReason = (code) => NETWORK[code] || '';
export const certText = (host, code) => `Refused ${host}: ${REASONS[code] || 'its TLS connection could not be verified'} (${code})`;
const failure = (code, text = code) => Object.assign(Error(text), { code });

export class TlsGate {
  enabled = false; caFile = ''; error = ''; port = 0; refused = 0;
  #ca; #server; #own; #seen = new Map(); #down = new Map();
  /** caFile: a PEM file, 'system', 'none' to leave the checks to blood-browser, or empty for the default. */
  constructor({ caFile = process.env.BLOODTERM_CA_FILE } = {}) {
    try {
      const file = caFileFor(caFile);
      if (!file) return;
      this.#ca = readFileSync(file, 'utf8');
      if (!this.#ca.includes('-----BEGIN CERTIFICATE-----')) throw Error(`${file} has no certificates`);
      this.caFile = file; this.enabled = true;
    } catch (e) { if (caFile) this.disable(`BLOODTERM_CA_FILE: ${e.message}`); }
  }
  /** blood-browser then checks certificates itself, so nothing is let through. */
  disable(why) { this.enabled = false; this.error = why; console.error(why); }
  get status() { return { enabled: this.enabled, relay: this.port ? `127.0.0.1:${this.port}` : null, refused: this.refused, ...(this.error ? { error: this.error } : {}) }; }

  #tcp(host, port) {
    return new Promise((ok, no) => {
      const s = net.connect({ host: /\.localhost$/.test(host) ? 'localhost' : host, port });
      const fail = (e) => { clearTimeout(timer); s.destroy(); no(e); };
      const timer = setTimeout(() => fail(failure('ETIMEDOUT')), WAIT_MS);
      s.on('error', fail).once('connect', () => { clearTimeout(timer); s.setNoDelay(true); ok(s); });
    });
  }
  // Resolves only after the chain, the dates and the name are all good.
  #tls(host, socket) {
    return new Promise((ok, no) => {
      const s = tls.connect({ socket, host, ...(net.isIP(host) ? {} : { servername: host }), ca: this.#ca, rejectUnauthorized: true, ALPNProtocols: ['http/1.1'] });
      const fail = (e) => { clearTimeout(timer); s.destroy(); socket.destroy(); no(e); };
      const timer = setTimeout(() => fail(failure('ETIMEDOUT')), WAIT_MS);
      s.on('error', fail).once('close', () => fail(failure('ECONNRESET')));
      s.once('secureConnect', () => {
        if (!s.authorized) return fail(failure(s.authorizationError?.code || String(s.authorizationError)));
        clearTimeout(timer); ok(s);
      });
    });
  }

  /** Resolves when host:port shows a certificate the CA file vouches for. Rejects with a code. */
  verifyHost(host, port = 443) {
    host = host.replace(/^\[|\]$/g, '');
    const key = `${host} ${port}`, was = this.#seen.get(key);
    if (was && was.until > Date.now()) return was.job;
    const entry = { until: Infinity };
    entry.job = this.#tcp(host, +port).then((s) => this.#tls(host, s)).then(
      (s) => { s.destroy(); entry.until = Date.now() + GOOD_MS; },
      (e) => { entry.until = Date.now() + BAD_MS; throw failure(e.code || 'TLS_ERROR', `${host}: ${e.message}`); });
    entry.job.catch(() => {});
    if (this.#seen.size > 2000) this.#seen.clear();
    this.#seen.set(key, entry);
    return entry.job;
  }

  /** Why the relay's last connection for this address failed, as a code, or ''. The browser only says that its proxy failed. */
  why(url) { try { const u = new URL(url); return this.#down.get(`${u.hostname.replace(/^\[|\]$/g, '')} ${u.port || (u.protocol === 'https:' ? 443 : 80)}`) || ''; } catch { return ''; } }
  #note(host, port, code) { const key = `${host} ${port}`; this.#down.delete(key); if (code) this.#down.set(key, code); if (this.#down.size > 500) this.#down.delete(this.#down.keys().next().value); }

  /** Starts the relay once and returns the arguments that send the browser through it. */
  async listen(policy) {
    if (!this.enabled) return [];
    if (!this.#server) {
      // Only for the hop from the browser to this process. Nothing trusts it, and it is never written down.
      // The shell's pipe matters: Linux cannot open /dev/stdout when it is the socket that Bun hands a child.
      const pem = execFileSync('sh', ['-c', 'openssl req -x509 -newkey rsa:2048 -nodes -keyout /dev/stdout -out /dev/stdout -days 3650 -subj /CN=bloodterm 2>/dev/null | cat'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      const part = (name) => { const m = pem.match(new RegExp(`-----BEGIN ${name}-----[^]+?-----END ${name}-----`)); if (!m) throw Error('BLOODTERM_CA_FILE needs the openssl command, and it did not make a certificate'); return m[0]; };
      this.#own = { key: part('(?:RSA )?PRIVATE KEY'), cert: part('CERTIFICATE') };
      const server = net.createServer((c) => { c.on('error', () => c.destroy()); this.#relay(c, policy).catch(() => c.destroy()); });
      await new Promise((ok, no) => server.once('error', no).listen(0, '127.0.0.1', ok));
      this.#server = server; this.port = server.address().port;
    }
    // Without the last one, addresses on this machine would skip the relay and so every check.
    return ['--ignore-certificate-errors', `--proxy-server=socks5h://127.0.0.1:${this.port}`, '--proxy-bypass-list=<-loopback>'];
  }

  // One SOCKS5 connection (RFC 1928): greeting, address, then the browser's own bytes.
  async #relay(c, policy) {
    const read = reader(c), [version, methods] = await read(2);
    if (version !== 5) return c.destroy();
    await read(methods);
    c.write(Buffer.from([5, 0]));
    const [, command, , kind] = await read(4);
    const raw = await read(kind === 1 ? 4 : kind === 4 ? 16 : (await read(1))[0]);
    const host = kind === 1 ? raw.join('.') : kind === 4 ? raw.toString('hex').match(/.{4}/g).join(':') : raw.toString().toLowerCase();
    const port = (await read(2)).readUInt16BE();
    const answer = (code) => { const b = Buffer.from([5, code, 0, 1, 0, 0, 0, 0, 0, 0]); if (code) c.end(b); else c.write(b); };
    if (command !== 1) return answer(7);
    // The browser's own name rules do not apply to names it leaves to a proxy.
    if (policy?.refuse(`http://${net.isIP(host) === 6 ? `[${host}]` : host}:${port}/`)) return answer(2);
    let up;
    try { up = await this.#tcp(host, port); } catch (e) { this.#note(host, port, e.code); return answer(e.code === 'ECONNREFUSED' ? 5 : 4); }
    up.on('close', () => c.destroy()); c.on('close', () => up.destroy());
    answer(0);
    // TLS starts with byte 22. Anything else is plain http or ws, and is passed on as it is.
    const first = await read(1), secure = first[0] === 22;
    c.pause(); c.unshift(Buffer.concat([first, read.rest()]));
    if (!secure) { this.#note(host, port); return join(c, up); }
    let site;
    try { site = await this.#tls(host, up); }
    catch (e) { this.#note(host, port, e.code); this.refused++; console.error(`Refused a connection to ${host}:${port}: ${e.code || e.message}`); return c.destroy(); }
    this.#note(host, port);
    join(new tls.TLSSocket(c, { isServer: true, ...this.#own, ALPNProtocols: ['http/1.1'] }), site);
  }
}

function join(a, b) {
  for (const [x, y] of [[a, b], [b, a]]) { x.on('error', () => y.destroy()); x.on('close', () => y.destroy()); x.pipe(y); }
}
// Reads exact numbers of bytes from the start of a connection.
function reader(socket) {
  let have = Buffer.alloc(0), want = null;
  const look = () => { if (want && have.length >= want.n) { const { n, ok } = want, out = have.subarray(0, n); want = null; have = have.subarray(n); ok(out); } };
  const data = (d) => { have = Buffer.concat([have, d]); look(); };
  socket.on('data', data); socket.on('close', () => want?.no(Error('closed')));
  const read = (n) => new Promise((ok, no) => { want = { n, ok, no }; look(); });
  read.rest = () => { socket.off('data', data); return have; };
  return read;
}
