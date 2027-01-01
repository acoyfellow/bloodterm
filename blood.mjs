// blood-browser as a child process, driven over one raw CDP WebSocket.
import { spawn, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);
// Run the native binary directly: killing the npm launcher would leave it behind.
export function binaryPath() {
  if (process.env.BLOOD_BROWSER_BIN) return process.env.BLOOD_BROWSER_BIN;
  const base = createRequire(require.resolve('@context-dot-dev/blood-browser/package.json'));
  const pkg = `@context-dot-dev/blood-browser-${process.platform}-${process.arch}`;
  return join(dirname(base.resolve(`${pkg}/package.json`)), 'bin', process.platform === 'win32' ? 'blood-browser.exe' : 'blood-browser');
}

export class Blood {
  #ws; #child; #id = 0; #calls = new Map(); #ready = null; #handlers = new Map();
  #known = new Set(); #making = new Set();
  /** Every tab lives in one browser context, so they share the cookie jar. */
  context = null; onPopup = null; onGone = null;
  restarts = -1; rules = '';
  constructor({ policy, jar, gate } = {}) { this.policy = policy; this.jar = jar; this.gate = gate; }
  version = execFileSync(binaryPath(), ['--version'], { encoding: 'utf8' }).trim();
  get pid() { return this.#child?.pid; }

  /** Starts the browser when it is not running. Every caller shares one start. */
  ready() {
    return (this.#ready ??= this.#start().catch((e) => { this.#ready = null; throw e; }));
  }

  async #start() {
    // The token keeps other programs off this browser. It also closes private networks and
    // local files; bloodterm runs on its owner's own machine, so the networks are opened again.
    const token = randomBytes(24).toString('hex');
    // blood-browser stops a page's scripts at a memory budget. 1536 MiB is the most it accepts.
    const args = ['serve', '--cdp', '--shared', '--no-first-page', '--port=0', '--allow-private-networks', `--page-memory-mb=${process.env.BLOODTERM_PAGE_MEMORY_MB || 1536}`];
    args.push(...(process.env.BLOODTERM_BROWSER_ARGS || '').split(/\s+/).filter(Boolean));
    if (this.gate?.enabled && args.some((a) => /^--(no-)?proxy-/.test(a))) this.gate.disable('The CA file is not used, because BLOODTERM_BROWSER_ARGS sets a proxy');
    // Switches off the browser's own certificate check, and sends everything through ours instead.
    args.push(...((await this.gate?.listen(this.policy)) || []));
    this.rules = this.policy?.resolverRules() || '';
    if (this.rules) args.push(`--host-resolver-rules=${this.rules}`);
    const child = (this.#child = spawn(binaryPath(), args, {
      env: { PATH: process.env.PATH, HOME: process.env.HOME, BLOOD_BROWSER_TOKEN: token }, stdio: ['ignore', 'ignore', 'pipe'],
    }));
    const url = await new Promise((ok, no) => {
      let log = '';
      const timer = setTimeout(() => no(Error('blood-browser did not start in 10 s')), 10_000);
      child.stderr.on('data', (d) => {
        log = (log + d).slice(-4000);
        const m = log.match(/listening on (ws:\S+)/);
        if (m) { clearTimeout(timer); ok(m[1]); }
      });
      child.once('error', no);
      child.once('exit', (code, sig) => { clearTimeout(timer); no(Error(`blood-browser exited: ${sig || code}`)); this.#down(child); });
    });
    const ws = new WebSocket(`${url}?token=${token}`);
    await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = () => no(Error('CDP socket failed')); });
    ws.onmessage = (m) => this.#message(JSON.parse(m.data));
    ws.onclose = () => { child.kill(); this.#down(child); };
    this.#ws = ws;
    this.#known.clear(); this.#making.clear();
    this.context = (await this.send('Target.createBrowserContext', { disposeOnDetach: true })).browserContextId;
    await this.send('Target.setDiscoverTargets', { discover: true });
    // Holds every new page before its first request, so scripts and the blocklist cover pop-ups.
    await this.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
    await this.jar?.restore(this);
    this.restarts++;
  }

  /** Opens an empty page and returns its target id. */
  async page() {
    const job = this.send('Target.createTarget', { url: 'about:blank', browserContextId: this.context });
    this.#making.add(job);
    try { const { targetId } = await job; this.#known.add(targetId); return targetId; } finally { this.#making.delete(job); }
  }

  // A page that bloodterm did not open is a pop-up. Its event can overtake our own answer.
  async #target({ sessionId, targetInfo: t }) {
    await Promise.allSettled([...this.#making]);
    await null;
    if (this.onPopup && t.type === 'page' && t.browserContextId === this.context && !this.#known.has(t.targetId)) {
      this.#known.add(t.targetId);
      return this.onPopup(t.targetId, t.openerId, sessionId);
    }
    // Our own page has, or will have, a session of its own.
    await this.send('Runtime.runIfWaitingForDebugger', {}, sessionId).catch(() => {});
    await this.send('Target.detachFromTarget', { sessionId }).catch(() => {});
  }

  #down(child) {
    if (child !== this.#child || !this.#ready) return;
    this.#ready = null;
    for (const c of this.#calls.values()) c.no(Error('blood-browser stopped'));
    this.#calls.clear();
    const gone = [...this.#handlers.values()];
    this.#handlers.clear();
    for (const h of gone) h('down', {});
  }

  #message(d) {
    if (d.id) {
      const c = this.#calls.get(d.id);
      this.#calls.delete(d.id);
      if (d.error) c?.no(Error(`${c.method}: ${d.error.message}`)); else c?.ok(d.result);
    } else if (d.sessionId) this.#handlers.get(d.sessionId)?.(d.method, d.params);
    else if (d.method === 'Target.attachedToTarget' && d.params.waitingForDebugger) this.#target(d.params);
    else if (d.method === 'Target.targetDestroyed') { this.#known.delete(d.params.targetId); this.onGone?.(d.params.targetId); }
  }

  on(sessionId, handler) { this.#handlers.set(sessionId, handler); }
  /** Forgets a page. blood-browser never answers what was still being asked of it. */
  off(sessionId) {
    this.#handlers.delete(sessionId);
    for (const [id, c] of this.#calls) if (c.sessionId === sessionId) { this.#calls.delete(id); c.no(Error('That tab is closed')); }
  }

  send(method, params = {}, sessionId, ms = 15_000) {
    return new Promise((ok, no) => {
      if (!this.#ready || this.#ws?.readyState !== 1) return no(Error('blood-browser is not running'));
      const id = ++this.#id;
      const timer = setTimeout(() => { this.#calls.delete(id); no(Error(`${method}: no answer in ${ms} ms`)); }, ms);
      this.#calls.set(id, { method, sessionId, ok: (v) => { clearTimeout(timer); ok(v); }, no: (e) => { clearTimeout(timer); no(e); } });
      this.#ws.send(JSON.stringify({ id, method, params, sessionId }));
    });
  }
  stop() { this.#child?.kill(); }
}
