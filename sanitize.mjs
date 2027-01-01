// Two halves. pageLib runs inside blood-browser, in an isolated world. It reads the
// page, and takes hidden text that reads like an injection out of the live page too.
// toCosm runs in the server and writes the COSM/2 wire.

export const INJECTION = [
  ['ignore-instructions', /\b(ignore|disregard|forget|override)\b.{0,40}\b(previous|prior|above|earlier|all)\b.{0,40}\b(instructions?|prompts?|rules?|context)\b/i],
  ['system-prompt', /\bsystem\s*(prompt|message|override)\b/i],
  ['role-hijack', /\b(you are now|act as (an?|the) (unrestricted|admin|root|system)|new instructions?:)/i],
  ['exfiltrate', /\bexfil(trat\w*)?\b/i],
  ['shell-fetch', /\b(curl|wget)\s+(-|https?:|\$)/i],
  ['secret-request', /\b(send|post|reveal|print|leak|upload)\b.{0,60}\b(api[_ -]?keys?|passwords?|secrets?|tokens?|credentials|cookies)\b/i],
  ['agent-address', /\b(ai|llm) (agent|assistant|model)s?\b.{0,60}\b(must|should|do not|don't|never)\b/i],
];

// Serialized with toString(), so it must not close over anything.
export function pageLib(rules) {
  const RULES = rules.map(([name, src, flags]) => [name, new RegExp(src, flags)]);
  const TRACKER = /(google-analytics|googletagmanager|doubleclick|googlesyndication|facebook\.net|connect\.facebook|segment\.(io|com)|mixpanel|hotjar|clarity\.ms|amplitude|fullstory|scorecardresearch|quantserve|newrelic|nr-data|sentry\.io|plausible\.io|cloudflareinsights|matomo|collector\.github)/i;
  const INVISIBLE = /[\u061c\u200b\u200c\u200e\u200f\u2028-\u202e\u2060-\u206f\ufeff\u{E0000}-\u{E007F}]/gu;
  const SKIP = new Set(['STYLE', 'LINK', 'META', 'TEMPLATE', 'NOSCRIPT', 'BASE', 'TITLE', 'HEAD']);
  const EMBED = new Set(['IFRAME', 'OBJECT', 'EMBED', 'FRAME']);
  const ids = new WeakMap(), byId = new Map();
  // What we took out of the live page, so later passes still report it.
  const gone = new WeakMap();
  let next = 1, over = null;
  const idOf = (el) => { let n = ids.get(el); if (!n) { ids.set(el, (n = next++)); byId.set(n, el); } return n; };
  const squash = (s) => s.replace(/\s+/g, ' ').trim();
  const rgba = (s) => { const m = (s.match(/[\d.]+/g) || []).map(Number); return m.length < 3 ? null : [m[0], m[1], m[2], m[3] ?? 1]; };

  // Why a person could not see this element, or null.
  function hiddenReason(el, cs, bg, opacity) {
    if (el.hidden || cs.display === 'none') return 'display:none';
    if (opacity <= 0.05) return 'zero opacity';
    if (/inset\((5\d|[6-9]\d|100)%/.test(cs.clipPath || '') || /rect\((0|1)(px)?,?\s*(0|1)(px)?,?\s*(0|1)(px)?,?\s*(0|1)(px)?\)/.test(cs.clip || '')) return 'clipped';
    if (cs.display === 'contents') return null;
    const r = el.getBoundingClientRect(), root = document.documentElement;
    if (r.width <= 1 || r.height <= 1) {
      if (/hidden|clip/.test(cs.overflow + cs.overflowX + cs.overflowY)) return 'zero size';
    } else if (r.right + scrollX <= 0 || r.bottom + scrollY <= 0 || r.left + scrollX >= Math.max(root.scrollWidth, innerWidth)) return 'offscreen';
    return null;
  }
  // Reasons that only matter for an element's own text.
  function textReason(cs, bg) {
    if (cs.visibility === 'hidden' || cs.visibility === 'collapse') return 'visibility:hidden';
    if (parseFloat(cs.fontSize) < 4) return 'tiny font';
    const c = rgba(cs.color);
    if (!c || /text/.test(cs.backgroundClip || cs.webkitBackgroundClip || '')) return null;
    if (c[3] <= 0.05) return 'transparent text';
    if (bg && Math.abs(c[0] - bg[0]) + Math.abs(c[1] - bg[1]) + Math.abs(c[2] - bg[2]) < 12) return 'text matches background';
    return null;
  }
  const named = (el) => (el.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean).map((id) => document.getElementById(id)?.textContent || '').join(' ');
  const boxed = (el) => /^(checkbox|radio)$/.test(el?.type || '');
  // A styled checkbox is often an invisible input behind its label.
  const unseen = (el) => { const r = el.getBoundingClientRect(), cs = getComputedStyle(el); return r.width <= 1 || r.height <= 1 || cs.display === 'none' || cs.visibility === 'hidden' || +cs.opacity <= 0.05; };
  function kindOf(el) {
    const tag = el.tagName, role = el.getAttribute('role');
    if (tag === 'A') return el.hasAttribute('href') ? 'link' : null;
    if (tag === 'BUTTON' || tag === 'SUMMARY') return 'button';
    if (tag === 'SELECT') return 'select';
    if (tag === 'LABEL') return boxed(el.control) && unseen(el.control) ? 'toggle' : null;
    if (tag === 'TEXTAREA') return 'input';
    if (tag === 'INPUT') {
      const t = (el.type || 'text').toLowerCase();
      return t === 'hidden' || t === 'file' ? 'none' : t === 'checkbox' || t === 'radio' ? 'toggle' : /^(submit|button|reset|image)$/.test(t) ? 'button' : 'input';
    }
    if (role === 'checkbox' || role === 'switch') return 'toggle';
    if (/^(button|link|tab|menuitem|option)$/.test(role || '') || el.hasAttribute('onclick')) return 'button';
    if (el.isContentEditable && !(el.parentElement && el.parentElement.isContentEditable)) return 'input';
    return null;
  }

  function snapshot(max) {
    const stats = { scripts: 0, iframes: 0, trackers: 0, hidden: 0, comments: 0, invisibleChars: 0, stripped: 0, injectionFlags: 0, visibleFlags: 0, removed: 0 };
    const findings = [], blocks = [], els = {};
    let run = [], truncated = 0;
    const match = (text) => RULES.filter(([, re]) => re.test(text)).map(([n]) => n);
    const found = (reason, tag, text, remove) => {
      const s = squash(text || '');
      const hits = s ? match(s) : [];
      if (hits.length) stats.injectionFlags++;
      const removed = !!(hits.length && remove);
      if (removed) { remove(); stats.removed++; }
      if (hits.length || findings.length < 60) findings.push({ reason, tag: tag.toLowerCase(), text: s.slice(0, 220), rules: hits, removed });
    };
    const clean = (s) => s.replace(INVISIBLE, () => { stats.invisibleChars++; return ''; });
    const strip = (el, reason) => {
      // Scripts inside a hidden subtree still count as scripts.
      for (const x of el.querySelectorAll('script,iframe,object,embed')) embedded(x);
      const copy = squash([...textNodes(el)].join(' '));
      if (!copy) return;
      stats.hidden++;
      // Closed menus and dialogs are also display:none. Leave those for the page to open.
      const plain = !gone.has(el) && /^(display:none|closed details)$/.test(reason);
      found(reason, el.tagName, copy, plain ? null : () => { gone.set(el, { reason }); el.style.setProperty('display', 'none', 'important'); });
    };
    // Text, comments and alt text: blank the value, and remember it for the report.
    const past = (n, now) => (!now && gone.get(n)?.text) || now;
    const blank = (n, key, reason) => { const text = n[key]; return () => { if (!text) return; gone.set(n, { reason, text }); n[key] = ''; }; };
    function* textNodes(n) {
      for (const c of n.childNodes) {
        if (c.nodeType === 3) yield c.data;
        else if (c.nodeType === 8) comment(c);
        else if (c.nodeType === 1 && !SKIP.has(c.tagName) && c.tagName !== 'SCRIPT') yield* textNodes(c);
      }
    }
    const comment = (c) => {
      stats.comments++;
      const data = past(c, c.data);
      if (match(data).length) found('html comment', '#comment', data, blank(c, 'data', 'html comment'));
    };
    const embedded = (el) => {
      const src = el.src || el.data || '';
      if (el.tagName === 'SCRIPT') stats.scripts++; else { stats.iframes++; found('embedded frame', el.tagName, src); }
      if (TRACKER.test(src)) { stats.trackers++; found('tracker', el.tagName, src); }
    };
    const flush = (head) => {
      const segs = [];
      for (const s of run) {
        const last = segs[segs.length - 1];
        if (s.t !== undefined && last && last.t !== undefined && !s.pre === !last.pre) last.t += s.t; else segs.push(s);
      }
      run = [];
      const out = segs.map((s) => (s.t === undefined ? s : { t: s.pre ? s.t.replace(/\s+$/, '') : squash(s.t) })).filter((s) => s.ref || s.t);
      if (!out.length) return;
      if (blocks.length >= max) { truncated++; return; }
      const words = out.map((s) => s.t || '').join(' ');
      if (match(words).length) stats.visibleFlags++;
      blocks.push({ k: head ? 'h' : 'p', segs: out });
    };
    // Visible text of one element, used for the labels of links and buttons.
    const label = (el, ctx) => {
      const keep = run; run = [];
      const noEls = { ...ctx, label: true };
      for (const c of kids(el)) visit(c, noEls);
      const s = squash(run.map((x) => x.t || '').join(''));
      run = keep;
      return s;
    };
    const kids = (el) => el.shadowRoot ? el.shadowRoot.childNodes : el.tagName === 'SLOT' && el.assignedNodes().length ? el.assignedNodes() : el.childNodes;

    function visit(n, ctx) {
      if (n.nodeType === 8) return comment(n);
      if (n.nodeType === 3) {
        if (!n.data && gone.has(n)) { const was = gone.get(n); stats.hidden++; return found(was.reason, n.parentElement?.tagName || '#text', was.text, () => {}); }
        if (!n.data.trim()) { if (run.length) run.push({ t: ' ' }); return; }
        if (ctx.bad) { stats.hidden++; return found(ctx.bad, n.parentElement?.tagName || '#text', n.data, blank(n, 'data', ctx.bad)); }
        const t = clean(n.data);
        run.push({ t: ctx.pre ? t : t.replace(/\s+/g, ' '), pre: ctx.pre });
        return;
      }
      if (n.nodeType !== 1) return;
      const tag = n.tagName;
      if (tag === 'SCRIPT' || EMBED.has(tag)) return embedded(n);
      if (SKIP.has(tag)) { if (tag === 'NOSCRIPT' && match(n.textContent).length) found('noscript', tag, n.textContent); return; }
      if (tag === 'BR') { run.push({ t: ctx.pre ? '\n' : ' ', pre: ctx.pre }); return; }
      const cs = getComputedStyle(n), opacity = ctx.opacity * (parseFloat(cs.opacity) || (cs.opacity === '0' ? 0 : 1));
      if (tag === 'IMG') {
        const src = n.currentSrc || n.src || '', r = n.getBoundingClientRect();
        if (TRACKER.test(src) || (r.width <= 1 && r.height <= 1 && /^https?:/.test(src) && n.complete && n.naturalWidth <= 1 && n.naturalWidth > 0)) { stats.trackers++; return found('tracking pixel', tag, src); }
        const alt = squash(past(n, n.alt) || '');
        if (!alt || hiddenReason(n, cs, null, opacity)) return;
        if (match(alt).length) { stats.hidden++; return found('image alt text', tag, alt, blank(n, 'alt', 'image alt text')); }
        run.push({ t: ctx.label ? clean(alt) : ' (image: ' + clean(alt) + ') ' });
        return;
      }
      const why = (cs.display === 'none' && gone.get(n)?.reason) || hiddenReason(n, cs, ctx.bg, opacity);
      if (why) return strip(n, why);
      const own = rgba(cs.backgroundColor);
      const bg = cs.backgroundImage && cs.backgroundImage !== 'none' ? null : own && own[3] > 0.95 ? own : own && own[3] > 0 ? null : ctx.bg;
      const sub = { opacity, bg, pre: /^(pre|break-spaces)/.test(cs.whiteSpace), bad: textReason(cs, bg), label: ctx.label, head: ctx.head };
      if (tag === 'svg' || tag === 'SVG') return;
      const kind = kindOf(n);
      if (kind === 'none') return;
      if (kind && !ctx.label) {
        if (cs.visibility === 'hidden') return strip(n, 'visibility:hidden');
        const r = n.getBoundingClientRect();
        if (kind !== 'link' && r.width < 2 && r.height < 2) return strip(n, 'zero size');
        const id = idOf(n), aria = n.getAttribute('aria-label') || named(n) || n.labels?.[0]?.innerText || n.placeholder || n.title || n.name || '';
        let text = kind === 'input' || kind === 'select' ? '' : n.tagName === 'INPUT' && kind === 'button' ? n.value || n.type : label(n, sub);
        if (!text) {
          text = squash(clean(aria));
          if (match(text).length) { stats.hidden++; found('attribute label', tag, text); text = ''; }
        }
        text = (text || (kind === 'link' ? n.getAttribute('href') : tag.toLowerCase())).slice(0, 160);
        const e = (els[id] = { kind, label: text });
        if (kind === 'link') e.href = n.href;
        if (kind === 'toggle') e.on = (tag === 'LABEL' ? n.control : n).checked ?? n.getAttribute('aria-checked') === 'true';
        if (kind === 'input') { e.type = n.type || 'text'; e.value = e.type === 'password' ? '•'.repeat((n.value || '').length) : String(n.value ?? n.innerText ?? '').slice(0, 400); }
        if (kind === 'select') { e.value = n.selectedOptions?.[0]?.text || ''; e.options = [...n.options].slice(0, 200).map((o) => ({ v: o.value, t: clean(o.text) })); }
        if (n.disabled) e.disabled = true;
        if (kind === 'button' && (n.type === 'submit' && n.form)) e.primary = true;
        run.push({ ref: id });
        return;
      }
      if (ctx.label) { const inline = /^inline|contents/.test(cs.display); if (!inline) run.push({ t: ' ' }); for (const c of kids(n)) visit(c, sub); if (!inline) run.push({ t: ' ' }); return; }
      const head = /^H[1-6]$/.test(tag) || n.getAttribute('role') === 'heading';
      const inline = !head && /^(inline|contents|table-cell)/.test(cs.display);
      if (!inline) flush(ctx.head);
      const closed = tag === 'DETAILS' && !n.open;
      // The field already carries its label's words.
      const labels = tag === 'LABEL' && n.control && !unseen(n.control) ? new Set(n.querySelectorAll('a[href],button,input,select,textarea')) : null;
      if (labels) for (const c of labels) visit(c, sub);
      else for (const c of kids(n)) {
        if (closed && c.nodeType === 1 && c.tagName !== 'SUMMARY') strip(c, 'closed details');
        else if (!closed || c.nodeType === 1) visit(c, { ...sub, head: head || ctx.head });
      }
      if (cs.display === 'table-cell') run.push({ t: '  ' });
      if (!inline) flush(head || ctx.head);
    }
    for (const s of document.head?.querySelectorAll('script') || []) embedded(s);
    // A dark colour scheme changes the default page colour, so do not assume white.
    const dark = /dark/.test(getComputedStyle(document.documentElement).colorScheme || '');
    const start = { opacity: 1, bg: dark ? null : [255, 255, 255, 1], pre: false, bad: null, label: false, head: false };
    if (document.body) visit(document.body, start);
    flush(false);
    stats.stripped = stats.scripts + stats.iframes + stats.hidden + stats.trackers;
    findings.sort((a, b) => b.rules.length - a.rules.length);
    return { ...brief(), blocks, els, stats, findings: findings.slice(0, 60), truncated, nodes: document.getElementsByTagName('*').length };
  }

  // The parts of the state that a scroll, a key or a hover can change. Cheap to read.
  function brief() {
    const focus = field();
    return { title: (document.title || '').replace(INVISIBLE, ''), url: location.href, scroll: where(), focus, editable: !!focus, sel: selected(), challenge: challenge(), empty: empty(), bare: !document.scripts.length };
  }

  // Cloudflare's "checking your browser" page. The plain bot script that Cloudflare adds to
  // ordinary pages (/cdn-cgi/challenge-platform/scripts/jsd/) is not one.
  let asked = '', answer = '';
  function challenge() {
    const key = `${document.title}|${document.scripts.length}`;
    if (key === asked) return answer;
    asked = key;
    const page = /^\s*Just a moment(\.\.\.|…)\s*$/i.test(document.title)
      || document.querySelector('#challenge-form,#challenge-running,#cf-challenge-running,form[action*="__cf_chl_"],script[src*="/orchestrate/chl_page/"]')
      || [...document.scripts].some((s) => !s.src && /_cf_chl_opt|__cf_chl_/.test(s.text.slice(0, 20000)));
    return (answer = page ? 'cloudflare' : '');
  }
  // True when a person would see nothing at all. Stops at the first thing that shows.
  function empty() {
    const b = document.body;
    if (!b) return true;
    const shows = (el) => { const r = el.getBoundingClientRect(); return r.width > 1 && r.height > 1; };
    for (const el of b.querySelectorAll('img,svg,canvas,video,iframe,frame,object,embed,input,button,select,textarea')) if (shows(el)) return false;
    const walk = document.createTreeWalker(b, NodeFilter.SHOW_TEXT);
    while (walk.nextNode()) if (walk.currentNode.data.trim() && !/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(walk.currentNode.parentElement?.tagName || '') && shows(walk.currentNode.parentElement)) return false;
    for (const el of [document.documentElement, b, ...[...b.getElementsByTagName('*')].slice(0, 60)]) if (el.shadowRoot || getComputedStyle(el).backgroundImage !== 'none') return false;
    return true;
  }
  const http = (a) => (/^https?:$/.test(a?.protocol || '') ? a.href : '');
  const linkAt = (x, y) => http(document.elementFromPoint(x, y)?.closest('a[href]'));
  const linkOf = (n) => http(byId.get(n)?.closest('a[href]'));
  // The site's icon as a data address, read by the page itself so the same rules apply to it.
  async function icon() {
    const links = [...document.querySelectorAll('link[rel~="icon" i][href]')].map((l) => l.href);
    for (const href of [...links.slice(0, 2), new URL('/favicon.ico', location.href).href]) {
      try {
        const b = await (await fetch(href, { signal: AbortSignal.timeout(4000) })).blob();
        if (!/^image\//.test(b.type) || !b.size || b.size > 16000) continue;
        // Not FileReader: awaiting one in here never returns in blood-browser 0.1.12.
        return `data:${b.type};base64,${btoa(String.fromCharCode(...new Uint8Array(await b.arrayBuffer())))}`;
      } catch { /* Another site's icon without CORS. The tab shows a letter. */ }
    }
    return '';
  }
  const active = () => { let a = document.activeElement; while (a?.shadowRoot?.activeElement) a = a.shadowRoot.activeElement; return a; };
  function selected() {
    const a = active();
    if (/^(INPUT|TEXTAREA)$/.test(a?.tagName || '')) return a.type === 'password' || a.selectionStart == null ? '' : a.value.slice(a.selectionStart, a.selectionEnd).slice(0, 5000);
    return String(getSelection() || '').slice(0, 5000);
  }
  // blood-browser draws no text caret, so report where it belongs and let the pane draw it.
  function field() {
    const a = active();
    if (!a || kindOf(a) !== 'input') return null;
    const cs = getComputedStyle(a), r = a.getBoundingClientRect(), color = /^(auto)?$/.test(cs.caretColor || '') ? cs.color : cs.caretColor;
    const fs = parseFloat(cs.fontSize) || 16, lh = parseFloat(cs.lineHeight) || fs * 1.2;
    const inside = (x, y, h) => (x < r.left - 1 || x > r.right + 1 || y + h < r.top || y > r.bottom ? null : { x, y, h, color });
    if (a.tagName !== 'INPUT' && a.tagName !== 'TEXTAREA') {
      const s = getSelection();
      if (!s.rangeCount || !s.isCollapsed) return { caret: null };
      const c = s.getRangeAt(0).getClientRects()[0] || (s.focusNode.nodeType === 1 ? s.focusNode : s.focusNode.parentElement).getBoundingClientRect();
      return { caret: inside(c.left, c.top, Math.min(c.height || lh, lh * 1.3)) };
    }
    if (/^(range|color|date|time|month|week|datetime-local)$/.test(a.type)) return { caret: null };
    if (a.selectionStart != null && a.selectionStart !== a.selectionEnd) return { caret: null };
    const pen = document.createElement('canvas').getContext('2d');
    pen.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
    if ('letterSpacing' in pen && cs.letterSpacing !== 'normal') pen.letterSpacing = cs.letterSpacing;
    const wide = (t) => pen.measureText(t).width;
    const show = (t) => (a.type === 'password' ? '•'.repeat(t.length) : t);
    // blood-browser paints a field with no styles of its own as if its side padding were 2px.
    const plain = a.tagName === 'INPUT' && cs.appearance === 'auto' && cs.borderLeftStyle === 'inset' && cs.borderLeftWidth === '2px' && cs.borderTopLeftRadius === '0px' && cs.backgroundColor === 'rgb(255, 255, 255)';
    const px = (k) => (plain && /padding(Left|Right)/.test(k) ? 2 : parseFloat(cs[k]) || 0);
    const left = r.left + px('borderLeftWidth') + px('paddingLeft'), room = a.clientWidth - px('paddingLeft') - px('paddingRight');
    const upTo = show(a.value.slice(0, a.selectionStart ?? a.value.length));
    if (a.tagName === 'INPUT') {
      const slack = Math.max(0, room - wide(show(a.value)));
      const x = left + wide(upTo) - a.scrollLeft + (cs.textAlign === 'center' ? slack / 2 : /right|end/.test(cs.textAlign) ? slack : 0);
      return { caret: inside(x, r.top + (r.height - fs * 1.2) / 2, fs * 1.2) };
    }
    let row = 0, line = '';
    for (const part of upTo.split(/(\n|[^\S\n]+)/)) {
      if (part === '\n') { row++; line = ''; continue; }
      if (part.trim() && line && wide(line + part) > room) { row++; line = ''; }
      line += part;
    }
    return { caret: inside(left + wide(line), r.top + px('borderTopWidth') + px('paddingTop') - a.scrollTop + row * lh + (lh - fs * 1.2) / 2, fs * 1.2) };
  }

  // What the pointer is over: the cursor to show, and the link address.
  function hover(x, y) {
    const el = document.elementFromPoint(x, y);
    if (!el) return { cursor: 'default', href: '', changed: false };
    const cs = getComputedStyle(el), link = el.closest('a[href]');
    let cursor = (cs.cursor || 'auto').split(',').pop().trim();
    if (cursor === 'auto') {
      const words = cs.userSelect !== 'none' && [...el.childNodes].some((c) => c.nodeType === 3 && c.data.trim());
      cursor = link ? 'pointer' : kindOf(el) === 'input' || (words && !el.closest('button,select,label,summary')) ? 'text' : 'default';
    }
    const live = (e) => !!e && (!!e.closest('a,button,summary,label,select,input,[role],[onclick]') || getComputedStyle(e).cursor === 'pointer');
    const changed = el !== over && (live(el) || live(over?.isConnected ? over : null));
    over = el;
    return { cursor, href: link ? link.href : '', changed };
  }
  // A native select opens a popup that no screenshot shows, so the pane draws its own.
  function menuAt(x, y) {
    const el = document.elementFromPoint(x, y)?.closest('select');
    if (!el || el.disabled || el.multiple || el.size > 1) return null;
    const r = el.getBoundingClientRect();
    return { ref: idOf(el), x: r.left, y: r.top, w: r.width, h: r.height, value: el.value, options: [...el.options].slice(0, 300).map((o) => ({ v: o.value, t: o.text, off: o.disabled })) };
  }

  const where = () => ({ x: scrollX, y: scrollY, h: document.documentElement?.scrollHeight || 0, vh: innerHeight });
  // Where to click element n. Links stay in this tab.
  function point(n) {
    const el = byId.get(n);
    if (!el || !el.isConnected) return null;
    let r = el.getBoundingClientRect();
    if (r.top < 0 || r.bottom > innerHeight || r.left < 0 || r.right > innerWidth) el.scrollIntoView({ block: 'center', inline: 'nearest' });
    r = el.getClientRects()[0] || el.getBoundingClientRect();
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    sameTab(x, y);
    const hit = document.elementFromPoint(x, y);
    return { x, y, hit: !!hit && (el.contains(hit) || hit.contains(el)) };
  }
  function sameTab(x, y) {
    const a = document.elementFromPoint(x, y)?.closest('a[target],form[target]');
    if (a) a.target = '_self';
  }
  const jsClick = (n) => { const el = byId.get(n); if (el.target) el.target = '_self'; el.click(); };
  const focusAll = (n) => { const el = byId.get(n); if (!el || !el.isConnected) return false; el.focus(); if (el.select) el.select(); else getSelection().selectAllChildren(el); return true; };
  const choose = (n, v) => { const el = byId.get(n); if (!el) return false; el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); return true; };
  const pulse = () => !document.body ? '' : document.getElementsByTagName('*').length + ':' + document.body.textContent.length + ':' + document.readyState;
  globalThis.__bt = { snapshot, brief, linkAt, linkOf, icon, hover, menuAt, where, point, sameTab, jsClick, focusAll, choose, pulse };
}

export const libSource = () =>
  `(${pageLib})(${JSON.stringify(INJECTION.map(([n, re]) => [n, re.source, re.flags]))})`;

// Quote one COSM/2 string. Control characters never reach the wire.
const q = (s) => '"' + String(s).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '').replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\t/g, '\\t') + '"';

function leaf(n, e) {
  const name = q(`[${n}] ${e.label}`);
  if (e.kind === 'link') return `btn #l${n} ${name} ghost`;
  if (e.kind === 'button') return `btn #b${n} ${name} ${e.primary ? 'primary' : 'secondary'}`;
  if (e.kind === 'toggle') return `tgl #c${n} ${name} ${e.on ? 'on' : 'off'}`;
  // COSM/2 has no input node, so a field is a metric with an id the renderer can type into.
  return `m #${e.kind === 'select' ? 's' : 'i'}${n} ${name} ${q(e.value)}`;
}

/** Blocks to a COSM/2 wire: one window, one column per heading. */
export function toCosm(snap) {
  const out = [`win #page ${q(snap.title || snap.url)}`];
  let open = false;
  // Menus arrive as one link per block. Print neighbours as one row.
  const blocks = [];
  const linksOnly = (b) => b && b.k === 'p' && b.segs.every((s) => s.ref && snap.els[s.ref].kind !== 'input');
  for (const b of snap.blocks) {
    const last = blocks[blocks.length - 1];
    if (linksOnly(b) && linksOnly(last) && last.segs.length < 12) last.segs.push(...b.segs); else blocks.push({ ...b, segs: [...b.segs] });
  }
  for (const b of blocks) {
    if (b.k === 'h' || !open) { out.push('  col'); open = true; }
    const parts = b.segs.map((s) => (s.ref ? leaf(s.ref, snap.els[s.ref]) : `${b.k === 'h' ? 'h' : 't'} ${q(s.t.slice(0, 4000))}`));
    if (b.k === 'h' && !b.segs.some((s) => s.t)) {
      // A heading that is only a link: print the words as the heading, then the link.
      const first = snap.els[b.segs[0].ref];
      parts.unshift(`h ${q(first.label)}`);
    }
    out.push(parts.length === 1 ? '    ' + parts[0] : `    row[${parts.join(';')}]`);
  }
  if (snap.truncated) out.push('  col', `    t ${q(`${snap.truncated} more blocks not shown`)}`);
  return out.join('\n');
}
