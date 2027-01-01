// One tab: its own page and history, one operation at a time. All tabs share the cookie jar.
import { libSource, toCosm } from './sanitize.mjs';
import { DEMO, demoPage } from './demo.mjs';
import { isIP } from 'node:net';
import { hostOf, isLoopback, Policy, refusal } from './policy.mjs';
import { certText, networkReason } from './tls-gate.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const LOAD_MS = 15_000;
const KEYS = { Enter: 13, Backspace: 8, Tab: 9, Escape: 27, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Delete: 46, Home: 36, End: 35, PageUp: 33, PageDown: 34 };

// Operations that leave the page content alone, and ones the next look can catch up on.
const STILL = new Set(['scroll', 'move', 'peek']);
const QUICK = new Set(['click', 'type', 'key', 'down', 'up', 'select', 'fill', 'resize']);

// What to tell the person when a page answered, but not with a page.
function statusText(status, host) {
  const why = { 401: 'Sign-in required by', 403: 'Blocked/rate-limited by', 419: 'Blocked/rate-limited by', 429: 'Blocked/rate-limited by', 404: 'Page not found on', 410: 'Page removed from', 451: 'Withheld for legal reasons by' }[status]
    || (status >= 500 ? 'Server error at' : status >= 400 ? 'Refused by' : status >= 300 ? 'Unfinished redirect from' : 'Nothing to show from');
  return `HTTP ${status} · ${why} ${host}`;
}
const plainError = (e) => ({ 'net::ERR_NAME_NOT_RESOLVED': 'no such host', 'net::ERR_CONNECTION_REFUSED': 'connection refused', 'net::ERR_EMPTY_RESPONSE': 'the site closed the connection', 'net::ERR_TIMED_OUT': 'timed out', 'net::ERR_CONNECTION_TIMED_OUT': 'timed out' })[e] || String(e).replace(/^net::/, '');

export function normalizeUrl(input) {
  const s = String(input || '').trim();
  if (s.startsWith('/test-injection')) return DEMO + s;
  let url = new URL(/^[a-z][a-z0-9+.-]*:(?!\d)/i.test(s) ? s : 'https://' + s);
  // localhost:5173, 192.168.1.4 and nas.local rarely have a certificate.
  if (!s.includes('://') && (isLoopback(hostOf(url.href)) || isIP(hostOf(url.href)) || /(^[^.]+|\.local)$/.test(url.hostname))) url = new URL('http://' + s);
  if (!/^https?:$/.test(url.protocol)) throw Error('Only http and https pages can be opened');
  return url.href;
}

export class Tab {
  #blood; #s; #world; #policy; #rules; #scripts; #gate; #paused = null; #added = []; #adding = Promise.resolve(); #at = ''; #change; #queue = Promise.resolve(); #navs = 0; #loading = false; #committed = false; #wake = []; #notice = ''; #seen = -1; #drawn = 1;
  // About the page on show: the server's answer, and anything that was refused or failed since.
  #request = {}; #replies = new Map(); #reply = null; #refused = ''; #failed = null; #blocked = new Map(); #since = 0; #iconFor = -1;
  #why = ''; title = ''; icon = ''; trouble = ''; opener = ''; popup = false; asleep = false; gone = false; target = null;
  doc = 0; url = ''; size = { width: 1100, height: 700, scale: 1, dark: false }; mode = 'visual'; used = Date.now();
  constructor(blood, { policy = new Policy({ file: '' }), rules = null, scripts = null, gate = null, onChange = () => {}, target = null, session = null, opener = '', popup = false, size } = {}) {
    this.#blood = blood; this.#policy = policy; this.#rules = rules; this.#scripts = scripts; this.#gate = gate; this.#paused = session; this.#change = onChange;
    Object.assign(this, { target, opener, popup });
    if (size) this.size = { ...size };
  }
  get loading() { return this.#loading; }
  get live() { return !!this.#s; }

  /** Runs one operation and returns the state the viewer should show. */
  run(op) {
    this.used = Date.now();
    const job = this.#queue.then(() => this.#run(op));
    this.#queue = job.catch(() => {});
    return job;
  }

  // Without a session the command would go to the browser itself.
  async #cdp(method, params, ms) {
    if (!this.#s) throw Error(this.gone ? 'That tab is closed' : 'The page is not running');
    return this.#blood.send(method, params, this.#s, ms);
  }

  async #open() {
    if (this.gone) throw Error('That tab is closed');
    if (this.#s) return;
    await this.#blood.ready();
    const adopted = !!this.target, targetId = this.target || (await this.#blood.page());
    // A pop-up comes with a session, and waits until we are ready for it.
    const sessionId = this.#paused || (await this.#blood.send('Target.attachToTarget', { targetId, flatten: true })).sessionId;
    this.#paused = null;
    // Closed while it was starting: nobody else knows about this page.
    if (this.gone) { this.target = targetId; await this.#free(); throw Error('That tab is closed'); }
    this.#s = sessionId; this.target = targetId; this.#world = null; this.asleep = false;
    this.#blood.on(sessionId, (m, p) => this.#event(m, p));
    // Always on: the blocklist, the rules and the certificate check all work from it.
    // A waiting pop-up takes Fetch.enable at once but answers it only after it goes on.
    const fetching = this.#cdp('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
    fetching.catch(() => {});
    await Promise.all([
      this.#cdp('Page.enable'), this.#cdp('Runtime.enable'), this.#cdp('Network.enable'),
      this.#viewport(), this.rescript(), adopted ? null : fetching,
    ]);
    if (!adopted) return;
    await Promise.all([this.#cdp('Runtime.runIfWaitingForDebugger'), fetching]);
    await this.#until(() => this.#committed || this.#refused, 1500);
  }

  /** Gives the page the scripts as they are now. They run from its next load on. */
  rescript() {
    return (this.#adding = this.#adding.catch(() => {}).then(async () => {
      if (!this.#s || !this.#scripts) return;
      const session = this.#s, sources = this.#scripts.sources();
      if (sources.length) await this.#cdp('Runtime.addBinding', { name: this.#scripts.bind });
      // Sent together, so no page can start between the old set and the new one.
      const [added] = await Promise.all([
        Promise.all(sources.map((source) => this.#cdp('Page.addScriptToEvaluateOnNewDocument', { source }))),
        ...this.#added.splice(0).map((identifier) => this.#cdp('Page.removeScriptToEvaluateOnNewDocument', { identifier }).catch(() => {})),
      ]);
      if (session === this.#s) this.#added = added.map((a) => a.identifier);
    }));
  }

  // While the page scrolls it is drawn at one pixel per CSS pixel, which is about three times
  // faster on heavy pages. The next look puts the full sharpness back.
  #viewport(fast = false) {
    const { width, height, dark } = this.size, scale = fast ? 1 : this.size.scale;
    this.#drawn = scale;
    this.#cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: dark ? 'dark' : 'light' }] }).catch(() => {});
    return this.#cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: scale, mobile: false });
  }

  #event(method, p) {
    const main = p.frameId === this.target;
    if (method === 'down') { this.#s = null; this.#added = []; this.target = null; this.#world = null; this.#loading = false; }
    else if (method.startsWith('Network.')) { if (!this.#network(method, p)) return; }
    else if (method === 'Page.frameStartedLoading' && main) { this.#navs++; this.#loading = true; this.#committed = false; this.#change(); }
    else if (method === 'Page.frameStoppedLoading' && main) { this.#loading = false; this.#change(); }
    else if (method === 'Page.frameNavigated' && !p.frame.parentId) {
      this.#world = null; this.#committed = true; this.doc++; this.#at = p.frame.url;
      this.#reply = this.#replies.get(p.frame.loaderId) || null;
      if (p.frame.url !== 'about:blank') { this.#refused = ''; this.#failed = null; this.#blocked.clear(); this.#since = performance.now(); }
    }
    else if (method === 'Runtime.executionContextsCleared') this.#world = null;
    else if (method === 'Runtime.bindingCalled') {
      if (p.name !== this.#scripts?.bind) return;
      this.#scripts.call(p.payload, this.#at).then((expression) => expression && this.#cdp('Runtime.evaluate', { expression, contextId: p.executionContextId })).catch(() => {});
      return;
    }
    else if (method === 'Page.javascriptDialogOpening') {
      this.#notice = `Page dialog dismissed: ${String(p.message).slice(0, 200)}`;
      this.#cdp('Page.handleJavaScriptDialog', { accept: false }).catch(() => {});
    } else if (method === 'Fetch.requestPaused' && !p.request.url.startsWith(DEMO + '/')) {
      // Every page, redirect hop and subresource stops here first.
      const { block, ...edit } = this.#rules?.apply(p.request) || {};
      const host = this.#policy.refuse(p.request.url) || (block ? `${hostOf(p.request.url)} (rules.json)` : edit.url && this.#policy.refuse(edit.url));
      if (host) this.#refuse(host, main && p.resourceType === 'Document');
      if (!host) { this.#pass(p, edit, main && p.resourceType === 'Document'); return; }
      this.#cdp('Fetch.failRequest', { requestId: p.requestId, errorReason: 'BlockedByClient' }).catch(() => {});
    } else if (method === 'Fetch.requestPaused') {
      const page = demoPage(new URL(p.request.url));
      this.#cdp('Fetch.fulfillRequest', { requestId: p.requestId, responseCode: page.status,
        responseHeaders: [{ name: 'content-type', value: 'text/html; charset=utf-8' }], body: Buffer.from(page.body).toString('base64') }).catch(() => {});
    } else return;
    for (const w of this.#wake.splice(0)) w();
  }

  #failure(url, errorText) {
    const code = (this.#gate?.enabled && this.#gate.why(url)) || '', network = networkReason(code);
    if (code && !network) return certText(hostOf(url), code);
    return `Could not load ${hostOf(url)}: ${plainError(network ? 'net::ERR' + network.replace(/[A-Z]/g, (c) => '_' + c).toUpperCase() : errorText)}`;
  }

  // Lets a request go on, once its site has shown a good certificate.
  async #pass({ requestId, request }, edit, page) {
    const session = this.#s, to = new URL(edit.url || request.url);
    const answer = (method, params) => this.#blood.send(method, { requestId, ...params }, session).catch(() => {});
    if (this.#gate?.enabled && to.protocol === 'https:') {
      try { await this.#gate.verifyHost(to.hostname, to.port || 443); }
      catch ({ code }) {
        const network = networkReason(code), host = hostOf(to.href);
        if (session === this.#s && !network) {
          if (page) this.#failed = { url: request.url, text: certText(host, code), cert: true };
          else this.#blocked.set(`${host} (${code})`, (this.#blocked.get(`${host} (${code})`) || 0) + 1);
        }
        await answer('Fetch.failRequest', { errorReason: network || 'CertificateError' });
        for (const w of this.#wake.splice(0)) w();
        return;
      }
    }
    await answer('Fetch.continueRequest', edit);
  }

  #refuse(host, page) { if (page) this.#refused = host; else this.#blocked.set(host, (this.#blocked.get(host) || 0) + 1); }

  // Follows the page's own request. Returns true when the state changed.
  #network(method, p) {
    const own = p.requestId === this.#request.id;
    if (method === 'Network.requestWillBeSent') {
      if (p.type === 'Document' && p.frameId === this.target) this.#request = { id: p.requestId, url: p.request.url };
    } else if (method === 'Network.responseReceivedExtraInfo') {
      if (Object.keys(p.headers).some((h) => h.toLowerCase() === 'set-cookie')) this.#blood.jar?.touch();
    } else if (method === 'Network.responseReceived' && own) {
      const head = Object.fromEntries(Object.entries(p.response.headers).map(([k, v]) => [k.toLowerCase(), v]));
      this.#request.status = p.response.status; this.#request.file = /attachment/i.test(head['content-disposition'] || '');
      this.#replies.set(p.loaderId, { status: p.response.status, challenge: head['cf-mitigated'] === 'challenge' ? 'cloudflare' : '', isolated: 'cf-biso-version' in head });
      if (this.#replies.size > 40) this.#replies.delete(this.#replies.keys().next().value);
    } else if (method === 'Network.loadingFailed') {
      if (own && p.errorText !== 'net::ERR_BLOCKED_BY_CLIENT' && !this.#failed?.cert) {
        const { url, status, file } = this.#request, host = hostOf(url);
        if (p.errorText !== 'net::ERR_ABORTED') this.#failed = { url, text: this.#failure(url, p.errorText) };
        else if (file) this.#failed = { text: `${host} sent a file. Bloodterm cannot save downloads.` };
        else if (status === 204 || status === 205) this.#failed = { status, text: statusText(status, host) };
      }
      return own;
    }
    return false;
  }

  async #until(done, ms) {
    const end = performance.now() + ms;
    while (!done()) {
      const left = end - performance.now();
      if (left <= 0) return false;
      await Promise.race([new Promise((r) => this.#wake.push(r)), sleep(left)]);
    }
    return true;
  }

  // Calls a page helper in the isolated world, where page scripts cannot replace it.
  async #lib(expr) {
    for (let tries = 0; ; tries++) {
      try {
        if (!this.#world) {
          const { executionContextId } = await this.#cdp('Page.createIsolatedWorld', { frameId: this.target, worldName: 'bloodterm' });
          await this.#cdp('Runtime.evaluate', { expression: libSource(), contextId: executionContextId });
          this.#world = executionContextId;
        }
        const r = await this.#cdp('Runtime.evaluate', { expression: `JSON.stringify(__bt.${expr}) ?? 'null'`, contextId: this.#world, returnByValue: true });
        if (r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
        return JSON.parse(r.result.value);
      } catch (e) {
        // The page moved on while we were reading it.
        if (tries >= 2 || !/context|__bt/i.test(e.message)) throw e;
        this.#world = null;
        await sleep(30);
      }
    }
  }

  // blood-browser 0.1.12 can commit a page and then never parse it when the page it
  // replaces is still busy (github.com to github.com does this). Passing through
  // about:blank first avoids it, so history code skips those entries.
  async #blank() {
    const before = this.#navs;
    await this.#cdp('Page.navigate', { url: 'about:blank' });
    await this.#until(() => this.#navs > before && !this.#loading, 1000);
  }
  async #again() {
    const h = await this.#cdp('Page.getNavigationHistory');
    await this.#blank();
    const before = this.#navs;
    await this.#cdp('Page.navigateToHistoryEntry', { entryId: h.entries[h.currentIndex].id });
    await this.#until(() => this.#navs > before, 500);
  }
  static #near(h, step) {
    for (let i = h.currentIndex + step; h.entries[i]; i += step) if (h.entries[i].url !== 'about:blank') return h.entries[i];
  }

  // Waits for a navigation the last input may have started, then for the DOM to hold still.
  async #settle(navsBefore, grace) {
    await this.#until(() => this.#navs > navsBefore, grace);
    await this.#until(() => !this.#loading || this.#committed, LOAD_MS);
    if (!(await this.#until(() => !this.#loading, 800)) && (await this.#lib('pulse()')) === '') await this.#again();
    const loaded = await this.#until(() => !this.#loading, LOAD_MS);
    if (!loaded) this.#notice = 'Still loading. Showing what has arrived.';
    let last = '';
    for (const end = performance.now() + 8000, quiet = performance.now() + 250; performance.now() < end;) {
      const now = await this.#lib('pulse()');
      if (now && (now === last || performance.now() > quiet)) break;
      last = now;
      await sleep(25);
    }
  }

  async #run(op) {
    const t0 = performance.now();
    this.#notice = '';
    if (/^(cosm|visual|both)$/.test(op.mode)) this.mode = op.mode;
    const lost = !this.#s && this.url, slept = this.asleep;
    this.#why = '';
    await this.#open();
    if (lost && op.op !== 'open') {
      await this.#go(this.url);
      this.#notice = slept ? '' : 'blood-browser restarted. The page was loaded again.';
      if (!/^(view|activate)$/.test(op.op)) op = { op: 'view' };
    }
    if (op.op === 'link') return { op: 'link', href: await this.#lib(op.ref ? (op.doc === this.doc ? `linkOf(${op.ref | 0})` : 'linkAt(-1,-1)') : `linkAt(${+op.x},${+op.y})`) };
    if (op.op === 'hover') return { op: 'hover', hover: await this.#hover(+op.x, +op.y) };
    const fast = !!op.fast && this.size.scale > 1;
    if (this.#drawn !== (fast ? 1 : this.size.scale)) await this.#viewport(fast);
    const menu = await this.#act(op);
    const t1 = performance.now(), state = await this.#state(t0, t1, op, fast, menu?.options ? menu : null);
    if (!/^(hover|peek|scroll|move)$/.test(op.op)) this.#blood.jar?.touch();
    return state;
  }

  async #hover(x, y) {
    await this.#cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    return this.#lib(`hover(${x},${y})`);
  }

  async #go(url) {
    this.#refused = this.#policy.refuse(url.startsWith(DEMO + '/') ? DEMO : url);
    // Refused before anything moves: the page on show stays.
    if (this.#refused) { this.#why = refusal(this.#refused); return; }
    this.#failed = null;
    if (this.url) await this.#blank();
    const before = this.#navs;
    this.url = url;
    const r = await this.#cdp('Page.navigate', { url }, LOAD_MS + 5000).catch((e) => ({ errorText: e.message }));
    if (r.errorText) {
      if (!this.#refused) this.#failed = { url, ...(this.#failed || { text: this.#failure(url, r.errorText) }) };
      this.#why = this.#refused ? refusal(this.#refused) : this.#failed.text;
      return;
    }
    await this.#settle(before, 1000);
  }

  #resize(op) {
    const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, Math.round(+v) || lo));
    this.size = { width: clamp(op.width, 280, 2000), height: clamp(op.height, 200, 1600), scale: Math.round(Math.min(2, Math.max(1, +op.scale || 1)) * 100) / 100, dark: !!op.dark };
    return this.#viewport();
  }

  async #act(op) {
    const before = this.#navs;
    if (/^(reload|back|forward|click|fill|select|type|key|up)$/.test(op.op)) { this.#refused = ''; if (this.url && this.#committed) this.#failed = null; }
    const stale = op.ref && op.doc !== this.doc;
    if (stale) { this.#notice = 'The page changed before that click. Nothing was clicked.'; return; }
    switch (op.op) {
      case 'open': return this.#go(normalizeUrl(op.url));
      case 'reload':
        // The last address never arrived, so there is no page to load again.
        if (this.url && (await this.#lib('brief()')).url === 'about:blank') return this.#go(this.url);
        await this.#again(); return this.#settle(before, 1000);
      case 'back': case 'forward': {
        const h = await this.#cdp('Page.getNavigationHistory');
        const to = Tab.#near(h, op.op === 'back' ? -1 : 1);
        if (!to) { this.#notice = 'No more history'; return; }
        await this.#cdp('Page.navigateToHistoryEntry', { entryId: to.id });
        return this.#settle(before, 500);
      }
      case 'click': {
        if (op.ref) {
          const p = await this.#lib(`point(${op.ref | 0})`);
          if (!p) { this.#notice = 'That element is gone'; return; }
          // Something may cover the element. A script click still reaches it.
          if (p.hit) await this.#press(p.x, p.y); else await this.#lib(`jsClick(${op.ref | 0})`);
        } else {
          const menu = await this.#lib(`menuAt(${+op.x},${+op.y})`);
          if (menu) return menu;
          await this.#lib(`sameTab(${+op.x},${+op.y})`);
          await this.#press(+op.x, +op.y, Math.min(3, op.count | 0 || 1));
        }
        return this.#settle(before, 30);
      }
      case 'fill': {
        if (!(await this.#lib(`focusAll(${op.ref | 0})`))) { this.#notice = 'That field is gone'; return; }
        if (op.value) await this.#cdp('Input.insertText', { text: String(op.value).slice(0, 5000) }); else await this.#key('Backspace');
        if (op.submit) await this.#key('Enter');
        return this.#settle(before, op.submit ? 30 : 15);
      }
      case 'select': await this.#lib(`choose(${op.ref | 0},${JSON.stringify(String(op.value))})`); return this.#settle(before, 40);
      // A drag: select text, move a slider.
      case 'down': case 'move': case 'up': {
        const type = { down: 'mousePressed', move: 'mouseMoved', up: 'mouseReleased' }[op.op];
        await this.#cdp('Input.dispatchMouseEvent', { type, x: +op.x, y: +op.y, button: 'left', buttons: op.op === 'up' ? 0 : 1, clickCount: op.op === 'move' ? 0 : 1 });
        return op.op === 'up' ? this.#settle(before, 15) : undefined;
      }
      case 'type': {
        const text = String(op.text).slice(0, 5000);
        // Real key events, so page shortcuts and live search see them. Pasted text goes in at once.
        if (text.length <= 12) for (const c of text) await this.#char(c); else await this.#cdp('Input.insertText', { text });
        return this.#settle(before, 10);
      }
      case 'key':
        if (op.key === 'all') await this.#cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2, commands: ['selectAll'] });
        else if (KEYS[op.key]) await this.#key(op.key, op.shift ? 8 : 0);
        return this.#settle(before, op.key === 'Enter' ? 30 : 10);
      case 'scroll':
        await this.#cdp('Input.dispatchMouseEvent', { type: 'mouseWheel', x: +op.x || 5, y: +op.y || 5, deltaX: +op.dx || 0, deltaY: +op.dy || 0 });
        return sleep(16);
      case 'resize': {
        await this.#resize(op);
        return sleep(20);
      }
      // The viewer switched to this tab. Its pane may have another size than last time.
      case 'activate':
        if (op.width && ['width', 'height', 'scale', 'dark'].some((k) => op[k] !== this.size[k])) { await this.#resize(op); return sleep(20); }
        return;
      case 'view': case 'peek': return;
      default: throw Error(`Unknown operation: ${op.op}`);
    }
  }

  async #press(x, y, clickCount = 1) {
    const at = { x, y, button: 'left', clickCount };
    await this.#cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await this.#cdp('Input.dispatchMouseEvent', { type: 'mousePressed', ...at });
    await this.#cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', ...at });
  }

  async #char(c) {
    const up = c.toUpperCase(), letter = /[A-Z0-9]/.test(up) && up.length === 1;
    const k = { key: c, code: letter ? (/\d/.test(up) ? 'Digit' : 'Key') + up : c === ' ' ? 'Space' : '', windowsVirtualKeyCode: letter || c === ' ' ? up.charCodeAt(0) : 0 };
    await this.#cdp('Input.dispatchKeyEvent', { type: 'keyDown', ...k, text: c });
    await this.#cdp('Input.dispatchKeyEvent', { type: 'keyUp', ...k });
  }

  async #key(key, modifiers = 0) {
    const k = { key, code: key, windowsVirtualKeyCode: KEYS[key], modifiers };
    await this.#cdp('Input.dispatchKeyEvent', { type: 'keyDown', ...k, ...(key === 'Enter' ? { text: '\r' } : {}) });
    await this.#cdp('Input.dispatchKeyEvent', { type: 'keyUp', ...k });
  }

  // Says in one line why the page is not what was asked for, or null when all is well.
  #banner(snap) {
    const { status = 0 } = this.#reply || {}, host = hostOf(this.url), blank = snap.url === 'about:blank';
    if (this.#refused) return { kind: 'blocked', text: refusal(this.#refused) };
    if (this.#failed) return { kind: 'error', text: this.#failed.text, retry: this.#failed.url };
    if (blank) return null;
    // Some networks answer with a remote browser's player instead of the site, and it needs WebRTC.
    if (this.#reply?.isolated) return { kind: 'isolated', text: `Your network opens ${host} in browser isolation, which needs WebRTC. blood-browser has none` };
    if (this.#reply?.challenge || snap.challenge) return { kind: 'challenge', text: `Bot challenge · ${host}` };
    if (status >= 300 && status !== 304) return { kind: 'http', text: statusText(status, host) };
    // A page with scripts may only need a moment.
    if (snap.empty && !this.#loading && (snap.bare || performance.now() - this.#since > 1500)) return { kind: 'empty', text: `Blank page · ${host} sent nothing to show` };
    return null;
  }

  async #findIcon() {
    this.#iconFor = this.doc;
    const doc = this.doc, was = hostOf(this.url);
    const r = await this.#cdp('Runtime.evaluate', { expression: '__bt.icon()', contextId: this.#world, returnByValue: true, awaitPromise: true }).catch(() => null);
    if (doc !== this.doc) return;
    const icon = r?.result?.value;
    this.icon = /^data:image\/[a-z0-9.+-]+;base64,/i.test(icon || '') ? icon : '';
    this.iconHost = was;
    this.#change();
  }

  // `light` states leave out what the last full look already said: stats, findings, wire.
  async #state(t0, t1, op, fast, menu) {
    const pixels = this.mode !== 'cosm', words = this.mode !== 'visual';
    const light = pixels && this.#seen === this.doc && (STILL.has(op.op) || (!words && QUICK.has(op.op)));
    const { blocks, els, ...snap } = await this.#lib(light ? 'brief()' : 'snapshot(1500)');
    if (!light) this.#seen = this.doc;
    const t2 = performance.now();
    const shot = pixels ? await this.#cdp('Page.captureScreenshot', { format: 'webp', quality: 82 }) : null;
    const t3 = performance.now();
    const wire = words && !light ? toCosm({ ...snap, blocks, els }) : null;
    const t4 = performance.now();
    const h = await this.#cdp('Page.getNavigationHistory');
    const blank = snap.url === 'about:blank';
    if (!blank) this.url = snap.url;
    if (blank && this.url) snap.url = this.url;
    const banner = this.#banner({ ...snap, url: blank ? 'about:blank' : snap.url });
    this.title = blank ? '' : snap.title; this.trouble = banner?.kind || '';
    if (this.iconHost !== hostOf(this.url)) this.icon = '';
    if (!light && !blank && !this.#loading && this.#world && this.#iconFor !== this.doc) this.#findIcon();
    this.#change();
    const ms = (a, b) => Math.round((b - a) * 10) / 10;
    return { ...snap, op: op.op, mode: this.mode, doc: this.doc, light, fast, menu,
      ...(light ? {} : { blocks: blocks.length, elements: Object.keys(els).length }), ...(wire === null ? {} : { els }),
      wire, frame: shot && shot.data, size: this.size, blank,
      httpStatus: this.#failed?.status || (blank ? null : this.#reply?.status || null), challenge: (!blank && (this.#reply?.challenge || snap.challenge)) || null, blocked: this.#refused || null,
      blockedRequests: Object.fromEntries(this.#blocked), banner, notice: this.#notice || banner?.text || '', error: this.#why, canBack: !!Tab.#near(h, -1), canForward: !!Tab.#near(h, 1),
      ms: { page: ms(t0, t1), [light ? 'read' : 'sanitize']: ms(t1, t2), ...(pixels ? { capture: ms(t2, t3) } : {}), ...(wire === null ? {} : { wire: ms(t3, t4) }), total: ms(t0, t4) } };
  }

  close() { this.gone = true; return this.#free(); }
  async #free() {
    const { target } = this;
    if (this.#s) this.#blood.off(this.#s);
    this.#s = null; this.target = null; this.#loading = false; this.#added = [];
    if (target) await this.#blood.send('Target.closeTarget', { targetId: target }).catch(() => {});
  }

  /** Frees the page but keeps the tab. The next look at it loads the address again. */
  sleep() { this.#queue = this.#queue.then(() => { if (this.#s && this.url) { this.asleep = true; return this.#free(); } }).catch(() => {}); }
}
