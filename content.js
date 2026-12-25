// Syed Ishaq B. | ishaqzafar.com
// Auto Translate DE → EN: content script.
// Translates German text wherever it appears (viewport first), and keeps
// translating whatever the page adds or changes later.
//  - German page: everything is translated.
//  - Any other page: only the German fragments are translated.
(() => {
  'use strict';
  if (window.__autoTranslateDeEn) return;
  window.__autoTranslateDeEn = true;

  const HOST = location.hostname;
  // Site shown in the address bar, so per-site settings also cover its iframes.
  const TOP_HOST = (() => {
    try {
      const up = location.ancestorOrigins;
      return up && up.length ? new URL(up[up.length - 1]).hostname : HOST;
    } catch {
      return HOST;
    }
  })();
  const REVEAL_CAP_MS = 1200; // never keep the page hidden longer than this
  const FLUSH_DELAY_MS = 40; // batch DOM changes this long before translating
  // On-screen text: small batches, so several go out in parallel and land fast.
  // Everything else: big batches (request latency barely grows with size).
  const CHUNK = { prio: { items: 40, chars: 2500 }, rest: { items: 150, chars: 20000 } };
  const SEG_MAX_ITEMS = 40;
  const SEG_MAX_CHARS = 3000;
  const SHADOW_SWEEP_MS = 3000; // attachShadow() fires no mutation, so look for new roots
  const RETRY_MIN_MS = 5000;
  const RETRY_MAX_MS = 5 * 60 * 1000;

  const SKIP_TAGS = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEXTAREA', 'CODE', 'PRE', 'TEMPLATE', 'IFRAME',
    'CANVAS', 'VIDEO', 'AUDIO', 'OBJECT', 'EMBED', 'KBD', 'SAMP', 'VAR',
  ]);
  const INLINE_TAGS = new Set([
    'A', 'ABBR', 'B', 'BDI', 'BDO', 'BIG', 'CITE', 'DATA', 'DFN', 'EM', 'FONT', 'I',
    'INS', 'DEL', 'LABEL', 'MARK', 'Q', 'RUBY', 'RT', 'RP', 'S', 'SMALL', 'SPAN',
    'STRIKE', 'STRONG', 'SUB', 'SUP', 'TIME', 'TT', 'U', 'WBR', 'NOBR', 'ACRONYM',
  ]);
  const ATTRS = ['title', 'alt', 'placeholder', 'aria-label'];
  const ATTR_SELECTOR =
    '[title],[alt],[placeholder],[aria-label],input[type=submit],input[type=button],input[type=reset]';
  const HTML_NS = 'http://www.w3.org/1999/xhtml';
  const HAS_LETTER = /\p{L}/u;
  const CODE_VIEWS = ['monaco-editor', 'cm-editor', 'CodeMirror', 'blob-code', 'react-code-lines'];

  // ---------- local language hints ----------
  // Cheap offline check that decides what may be sent to Google on pages that
  // aren't German. Google confirms the language, so a wrong 'de' is harmless.
  const DE_WORDS = new Set(
    ('und der das ist nicht mit für von auf ein eine einen einem einer eines zu dem im bei oder auch sich wir sie ich ' +
      'ihr ihre ihren ihrem ihrer mein meine unser unsere als nach aus über werden wird wurde wurden sind haben ' +
      'kann können zum zur vom beim durch noch nur wenn aber wie mehr alle sehr hier jetzt keine kein ' +
      'weiter zurück anmelden abmelden suche suchen startseite einstellungen datenschutz impressum anzeigen ' +
      'speichern abbrechen löschen teilen antworten nachricht nachrichten heute gestern morgen uhr jahre monate')
      .split(' ')
  );
  const EN_WORDS = new Set(
    ('the and of to you your for with is are from this that it be on by we our at or as in not have has can will ' +
      'more all about new what how who when').split(' ')
  );
  const DE_MORPH =
    /(?:.{4}(?:ungen|ung|ungs\p{L}+|keit|keiten|heit|heiten|schaft|schaften|leiter|leiterin|leitung|berater|beraterin|entwickler|entwicklerin|mitarbeiter|beauftragter?|verwalter|techniker|ingenieur|kaufmann|kauffrau|gruppe|bereich)|^(?:netzwerk|sicherheit|schwachstell|geschäft|abteilung|bereich|unternehm|entwickl|verwaltung|wirtschaft|versicherung|anwendung|applikation|fach|vertrieb|projektleit|kunden|arbeits|gesellschaft|informations(?:sicherheit|technik))\p{L}{3,})$/iu;

  function classify(text) {
    const words = text.toLowerCase().match(/\p{L}+/gu) || [];
    let en = 0;
    let long = false;
    for (const w of words) {
      if (/[äöüß]/.test(w) || DE_WORDS.has(w) || DE_MORPH.test(w)) return 'de';
      if (EN_WORDS.has(w)) en++;
      if (w.length >= 14) long = true; // possibly a German compound
    }
    if (en && en / words.length >= 0.15 && (!long || words.length >= 8)) return 'en';
    return 'unknown';
  }

  // ---------- state ----------
  let settings = { enabled: true, excluded: [] };
  let active = false; // currently translating this document
  let full = false; // whole page is German: translate everything as German
  let forced = false; // user asked for this page: skip the local language filter
  let germanSeen = false; // Google confirmed German text on this (non-German) page
  let failing = false; // last request failed; a retry is scheduled
  let broken = false; // the last full scan hit an error, so text may be left over
  let retryTimer = null;
  let retryDelay = RETRY_MIN_MS;
  let translatedCount = 0;
  let showingOriginal = false;
  let detected = null; // 'de' | 'other' | null
  let observer = null;
  let observedRoots = new WeakSet();
  let flushTimer = null;
  const pendingRoots = new Set();
  const textState = new WeakMap(); // Text -> {orig, trans}
  const attrState = new WeakMap(); // Element -> {attr: {orig, trans}}
  // Keys are "<lang>|<source>". Values: translation, or false for "not German".
  const localCache = new Map();
  const inflight = new Map(); // key -> Promise<translation|false|null>
  let lastUrl = location.href;

  // ---------- anti-flash ----------
  let hideStyle = null;
  let revealTimer = null;
  function hidePage() {
    if (hideStyle || window !== window.top) return;
    hideStyle = document.createElement('style');
    hideStyle.textContent = 'html{opacity:0!important}';
    (document.head || document.documentElement).appendChild(hideStyle);
    revealTimer = setTimeout(revealPage, REVEAL_CAP_MS);
  }
  function revealPage() {
    clearTimeout(revealTimer);
    if (hideStyle) hideStyle.remove();
    hideStyle = null;
  }

  // ---------- helpers ----------
  const escapeHtml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
  const decodeHtml = (s) =>
    s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
      if (e[0] === '#') {
        const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return Number.isFinite(code) ? String.fromCodePoint(code) : m;
      }
      return ENTITIES[e.toLowerCase()] ?? m;
    });
  const splitWs = (s) => {
    const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(s);
    return [m[1], m[2], m[3]];
  };
  const fixCase = (src, out) => {
    // German labels start uppercase; Google sometimes lowercases single words ("Impressum" -> "imprint").
    const s = src.trimStart()[0];
    const o = out.trimStart()[0];
    if (s && o && s !== s.toLowerCase() && o !== o.toUpperCase()) {
      const i = out.indexOf(o);
      return out.slice(0, i) + o.toUpperCase() + out.slice(i + 1);
    }
    return out;
  };

  // Parent element, continuing from a shadow root to its host.
  const parentOf = (n) => n.parentElement || (n.parentNode && n.parentNode.host) || null;

  const shadowOf = (el) => {
    try {
      return chrome.dom.openOrClosedShadowRoot(el);
    } catch {
      return el.shadowRoot || null;
    }
  };

  // root plus every shadow root below it (open or closed).
  function scopesIn(root, out = []) {
    out.push(root);
    const visit = (el) => {
      const sr = el.namespaceURI === HTML_NS && shadowOf(el);
      if (sr) scopesIn(sr, out);
    };
    if (root.nodeType === 1) visit(root);
    for (const el of root.querySelectorAll('*')) visit(el);
    return out;
  }

  const hasOptOut = (el) =>
    el.getAttribute('translate') === 'no' || (!!el.classList && el.classList.contains('notranslate'));

  function isSkippedEl(el) {
    if (el.namespaceURI !== HTML_NS) return true; // SVG / MathML
    if (SKIP_TAGS.has(el.tagName)) return true;
    // Inline opt-outs protect names, tokens and icon ligatures. Block-level ones
    // are handled by optedOut(), because sites put them on whole pages.
    if (!forced && isInline(el) && hasOptOut(el)) return true;
    if (CODE_VIEWS.some((c) => el.classList.contains(c))) return true;
    const ce = el.getAttribute('contenteditable');
    if (ce !== null && ce !== 'false') return true;
    return false;
  }

  function insideSkipped(node) {
    for (let e = node.nodeType === 1 ? node : parentOf(node) || node.host; e; e = parentOf(e)) {
      if (isSkippedEl(e)) return true;
    }
    return false;
  }

  // Inside a block marked translate="no": only text that is really German gets
  // translated there. On <html>/<body> the marker is ignored completely.
  function optedOut(node) {
    for (let e = node.nodeType === 1 ? node : node.host; e; e = parentOf(e)) {
      if (e !== document.documentElement && e !== document.body && hasOptOut(e)) return true;
    }
    return false;
  }

  const isInline = (el) => INLINE_TAGS.has(el.tagName) && el.namespaceURI === HTML_NS;

  function blockOf(node) {
    // Parent may be a shadow root: text and inline elements can sit directly in it.
    const up = (n) => n.parentElement || (n.parentNode && n.parentNode.host ? n.parentNode : null);
    let el = node.nodeType === 3 ? up(node) : node;
    while (el && el.nodeType === 1 && isInline(el) && up(el)) el = up(el);
    return el;
  }

  // ---------- segment building ----------
  // A segment is a run of text nodes inside one block element, translated together
  // so Google sees whole sentences. Inline markup is preserved with <a i=N> markers.
  function buildSegments(block) {
    const segs = [];
    let cur = [];
    let gap = false;

    const close = () => {
      if (cur.length) pushSegment(cur, segs);
      cur = [];
      gap = false;
    };

    const walk = (el) => {
      for (let n = el.firstChild; n; n = n.nextSibling) {
        if (n.nodeType === 3) {
          const st = textState.get(n);
          const value = n.nodeValue;
          const src = st && value === st.trans ? st.orig : value;
          if (!HAS_LETTER.test(src)) {
            if (/\s/.test(src)) gap = true;
            continue;
          }
          const [lead, core, trail] = splitWs(src);
          cur.push({ node: n, expected: value, src, lead, core, trail, spaceBefore: gap || !!lead });
          gap = !!trail;
        } else if (n.nodeType === 1) {
          if (n.tagName === 'BR' || !isInline(n) || isSkippedEl(n)) {
            close(); // nested blocks are separate segments, scanned on their own
          } else {
            walk(n);
          }
        }
      }
    };
    walk(block);
    close();
    return segs;
  }

  function pushSegment(entries, segs) {
    // Split very long runs so one request never gets huge.
    let part = [];
    let len = 0;
    for (const e of entries) {
      if (part.length && (part.length >= SEG_MAX_ITEMS || len + e.core.length > SEG_MAX_CHARS)) {
        segs.push(makeSegment(part));
        part = [];
        len = 0;
      }
      part.push(e);
      len += e.core.length;
    }
    if (part.length) segs.push(makeSegment(part));
  }

  function makeSegment(entries) {
    let src;
    if (entries.length === 1) {
      src = escapeHtml(entries[0].core);
    } else {
      src = entries
        .map((e, i) => (i && e.spaceBefore ? ' ' : '') + `<a i=${i}>${escapeHtml(e.core)}</a>`)
        .join('');
    }
    return { src, plain: entries.map((e) => e.core).join(' '), apply: (out) => applySegment(entries, out) };
  }

  const PUNCT_START = /^[.,;:!?…)\]}]/;
  const joinText = (a, b) => {
    b = b.trim();
    if (!b) return a;
    if (!a.trim()) return b;
    return PUNCT_START.test(b) ? a.trimEnd() + b : a + ' ' + b;
  };

  function parseMarked(out, n) {
    const parts = new Array(n).fill('');
    const re = /<a i=(\d+)>([\s\S]*?)<\/a>/g;
    let m;
    let last = 0;
    let curIdx = 0;
    let found = 0;
    while ((m = re.exec(out))) {
      const between = out.slice(last, m.index).replace(/<\/?a[^>]*>/g, '');
      parts[curIdx] = joinText(parts[curIdx], between);
      const idx = +m[1];
      if (idx < n) {
        parts[idx] = joinText(parts[idx], m[2]);
        curIdx = idx;
        found++;
      }
      last = re.lastIndex;
    }
    const tail = out.slice(last).replace(/<\/?a[^>]*>/g, '');
    parts[curIdx] = joinText(parts[curIdx], tail);
    if (!found) {
      // Markers lost: put the whole sentence in the first node.
      parts.fill('');
      parts[0] = out.replace(/<\/?a[^>]*>/g, '');
    }
    return parts.map((p) => decodeHtml(p).trim());
  }

  function applySegment(entries, out) {
    if (typeof out !== 'string' || !active || showingOriginal) return;
    const parts =
      entries.length === 1 ? [decodeHtml(out.replace(/<\/?a[^>]*>/g, '')).trim()] : parseMarked(out, entries.length);
    entries.forEach((e, i) => {
      const n = e.node;
      if (!n.isConnected || n.nodeValue !== e.expected) return; // page changed it meanwhile
      let text = parts[i];
      if (i === 0) text = fixCase(e.core, text);
      // Google likes to end fragments with a period the source never had.
      if (/[^.]\.$/.test(text) && !/[.!?…:;]$/.test(e.core)) text = text.slice(0, -1);
      // "War</a> , the city": no space before punctuation.
      const lead = PUNCT_START.test(text) && i > 0 ? '' : e.lead;
      const val = text ? lead + text + e.trail : e.lead || e.trail ? ' ' : '';
      if (!textState.has(n) && val !== e.src) translatedCount++;
      textState.set(n, { orig: e.src, trans: val });
      if (n.nodeValue !== val) n.nodeValue = val;
    });
  }

  // ---------- attributes ----------
  function attrSegments(root, out) {
    const els = [...root.querySelectorAll(ATTR_SELECTOR)];
    if (root.nodeType === 1) els.push(root);
    for (const el of els) {
      if (guard(() => insideSkippedCached(el), true)) continue;
      const names = [...ATTRS];
      if (el.tagName === 'INPUT' && /^(submit|button|reset)$/i.test(el.type)) names.push('value');
      for (const name of names) {
        const value = el.getAttribute(name);
        if (!value || !HAS_LETTER.test(value)) continue;
        const map = attrState.get(el) || {};
        const st = map[name];
        const src = st && value === st.trans ? st.orig : value;
        out.push({
          block: el, // for viewport priority (link titles off-screen can wait)
          src: escapeHtml(src.trim()),
          plain: src,
          apply: (res) => {
            if (typeof res !== 'string' || !active || showingOriginal) return;
            if (el.getAttribute(name) !== value) return;
            const val = fixCase(src, decodeHtml(res).trim());
            const m = attrState.get(el) || {};
            m[name] = { orig: src, trans: val };
            attrState.set(el, m);
            if (value !== val) el.setAttribute(name, val);
          },
        });
      }
    }
  }

  let skipCache = new WeakMap();
  function insideSkippedCached(el) {
    if (!skipCache.has(el)) skipCache.set(el, insideSkipped(el));
    return skipCache.get(el);
  }

  // ---------- collecting from roots ----------
  function collectFrom(roots) {
    skipCache = new WeakMap();
    const blocks = new Set();
    const segs = [];
    const scopes = new Set();
    for (const root of roots) {
      if (!root.isConnected) continue;
      if (root.nodeType === 3) scopes.add(root);
      else for (const sc of scopesIn(root)) scopes.add(sc);
    }
    for (const root of scopes) {
      if (root.nodeType === 3) {
        const b = blockOf(root);
        if (b) blocks.add(b);
        continue;
      }
      if (root.nodeType === 11) observe(root);
      // Every text node under root, grouped by its block.
      const b0 = blockOf(root);
      if (b0) blocks.add(b0);
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
        acceptNode: (n) =>
          n.nodeType === 1
            ? n !== root && isSkippedEl(n)
              ? NodeFilter.FILTER_REJECT
              : NodeFilter.FILTER_SKIP
            : NodeFilter.FILTER_ACCEPT,
      });
      for (let t = walker.nextNode(); t; t = walker.nextNode()) {
        if (HAS_LETTER.test(t.nodeValue)) {
          const b = blockOf(t);
          if (b) blocks.add(b);
        }
      }
      attrSegments(root, segs);
    }
    for (const b of blocks) {
      if (!b.isConnected || insideSkippedCached(b)) continue;
      segs.push(...guard(() => buildSegments(b), []).map((s) => ({ ...s, block: b })));
    }
    return segs.filter(wanted);
  }

  // Decides whether a segment is translated, and tags it with the language mode:
  // 'de' = treat as German, 'auto' = let Google detect and keep it only if German.
  function wanted(seg) {
    const asGerman = full && (forced || !optedOut(seg.block));
    seg.key = (asGerman ? 'de|' : 'auto|') + seg.src;
    if (asGerman || forced) return true;
    const c = classify(seg.plain);
    return c === 'de' || (c === 'unknown' && germanSeen);
  }

  // ---------- translation transport ----------
  function sendChunk(chunk, lang, prio) {
    const failed = chunk.map(() => null);
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({ type: 'tr', q: chunk, lang, prio }, (resp) => {
          if (chrome.runtime.lastError || !resp) return resolve(failed);
          resolve(resp.r);
        });
      } catch {
        resolve(failed); // extension reloaded / context gone
      }
    });
  }

  function onChunkResult(chunk, arr, lang) {
    if (arr.includes(null)) {
      scheduleRetry();
    } else {
      failing = false;
      retryDelay = RETRY_MIN_MS;
    }
    // First confirmed German text on a non-German page: also check the strings
    // the local hints couldn't place. Unchanged results (names) don't count.
    if (lang === 'auto' && !germanSeen && arr.some((r, i) => typeof r === 'string' && r !== chunk[i])) {
      germanSeen = true;
      rescan();
    }
  }

  // Failed strings aren't cached, so a full scan requests exactly those again.
  function scheduleRetry() {
    failing = true;
    if (retryTimer || !chrome.runtime?.id) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      failing = false; // set again if the retry fails too
      rescan();
    }, retryDelay);
    retryDelay = Math.min(retryDelay * 2, RETRY_MAX_MS);
  }

  function rescan() {
    if (!active || showingOriginal) return;
    pendingRoots.add(document.documentElement);
    scheduleFlush();
  }

  function requestAll(segs, lang, prio) {
    // segs: unique keys, not in localCache and not in flight.
    const lim = prio ? CHUNK.prio : CHUNK.rest;
    let chunk = [];
    let len = 0;
    const flush = () => {
      if (!chunk.length) return;
      const c = chunk;
      const sources = c.map((s) => s.src);
      const p = sendChunk(sources, lang, prio);
      c.forEach(({ key }, i) =>
        inflight.set(
          key,
          p.then((arr) => {
            inflight.delete(key);
            const r = arr[i];
            if (r != null) localCache.set(key, r);
            return r;
          })
        )
      );
      p.then((arr) => onChunkResult(sources, arr, lang));
      chunk = [];
      len = 0;
    };
    for (const s of segs) {
      if (chunk.length >= lim.items || (chunk.length && len + s.src.length > lim.chars)) flush();
      chunk.push(s);
      len += s.src.length;
    }
    flush();
  }

  function translateSegments(segs, prio) {
    const waits = [];
    const fresh = new Map();
    for (const s of segs) {
      if (localCache.has(s.key)) guard(() => s.apply(localCache.get(s.key)));
      else if (!inflight.has(s.key)) fresh.set(s.key, s);
    }
    for (const lang of ['de', 'auto']) {
      requestAll([...fresh.values()].filter((s) => s.key.startsWith(lang + '|')), lang, prio);
    }
    for (const s of segs) {
      const p = inflight.get(s.key);
      if (p) waits.push(p.then((r) => guard(() => s.apply(r))));
    }
    return Promise.all(waits);
  }

  // ---------- scanning ----------
  function inViewport(el) {
    // Only a shadow root stands for its host. Links have a .host too: a string.
    const r = (el.nodeType === 11 ? el.host : el).getBoundingClientRect();
    return r.bottom > -50 && r.top < innerHeight * 1.5 && (r.width || r.height);
  }

  // One odd element must never stop the rest of the page from being translated.
  function guard(fn, fallback) {
    try {
      return fn();
    } catch (e) {
      broken = true;
      console.error('Auto Translate:', e);
      return fallback;
    }
  }

  // Translate on-screen segments first (own fast queue), then the rest.
  async function translateRoots(roots) {
    if (roots.includes(document.documentElement)) broken = false;
    const segs = guard(() => collectFrom(roots), []);
    if (!segs.length) return;
    const first = [];
    const rest = [];
    for (const s of segs) (guard(() => !s.block || inViewport(s.block), true) ? first : rest).push(s);
    const firstDone = translateSegments(first, true);
    translateSegments(rest, false);
    await firstDone;
    if (document.readyState !== 'loading') revealPage();
  }

  const fullScan = () => translateRoots([document.documentElement]);

  function scheduleFlush() {
    if (flushTimer) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      if (!active || showingOriginal) return pendingRoots.clear();
      const roots = [...pendingRoots];
      pendingRoots.clear();
      translateRoots(roots);
    }, FLUSH_DELAY_MS);
  }

  function onMutations(records) {
    if (location.href !== lastUrl) {
      lastUrl = location.href;
      onUrlChange();
    }
    if (!active || showingOriginal) return;
    for (const rec of records) {
      const t = rec.target;
      if (rec.type === 'characterData') {
        const st = textState.get(t);
        if (st && t.nodeValue === st.trans) continue; // our own write
        pendingRoots.add(t);
      } else if (rec.type === 'attributes') {
        const st = (attrState.get(t) || {})[rec.attributeName];
        if (st && t.getAttribute(rec.attributeName) === st.trans) continue;
        pendingRoots.add(t);
      } else {
        for (const n of rec.addedNodes) {
          if (n.nodeType === 1 || n.nodeType === 3) pendingRoots.add(n);
        }
        // Inline additions/removals change the surrounding sentence.
        if (rec.addedNodes.length && t.nodeType === 1 && isInline(t)) pendingRoots.add(t);
      }
    }
    if (pendingRoots.size) scheduleFlush();
  }

  function observe(root) {
    if (!observer || observedRoots.has(root)) return;
    observedRoots.add(root);
    observer.observe(root, {
      childList: true,
      characterData: true,
      subtree: true,
      attributes: true,
      attributeFilter: [...ATTRS, 'value'],
    });
  }

  function startObserver() {
    if (observer) return;
    observer = new MutationObserver(onMutations);
    observedRoots = new WeakSet();
    observe(document.documentElement);
  }

  function stopObserver() {
    if (observer) observer.disconnect();
    observer = null;
  }

  function sweepShadowRoots() {
    if (!active || showingOriginal || document.hidden || !document.documentElement) return;
    for (const sc of scopesIn(document.documentElement)) {
      if (sc.nodeType === 11 && !observedRoots.has(sc)) pendingRoots.add(sc);
    }
    if (pendingRoots.size) scheduleFlush();
  }
  // Runs when the browser is idle, and less often on huge pages (about 1% of the time at most).
  function scheduleSweep(delay) {
    setTimeout(
      () =>
        requestIdleCallback(
          () => {
            const start = performance.now();
            sweepShadowRoots();
            scheduleSweep(Math.max(SHADOW_SWEEP_MS, (performance.now() - start) * 100));
          },
          { timeout: 2000 }
        ),
      delay
    );
  }
  scheduleSweep(SHADOW_SWEEP_MS);

  // ---------- restore originals ----------
  function restoreOriginals() {
    stopObserver();
    for (const scope of scopesIn(document.documentElement)) {
      const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
      for (let t = walker.nextNode(); t; t = walker.nextNode()) {
        const st = textState.get(t);
        if (st && t.nodeValue === st.trans) t.nodeValue = st.orig;
      }
      const els = [...scope.querySelectorAll(ATTR_SELECTOR)];
      if (scope.nodeType === 1) els.push(scope);
      for (const el of els) {
        const map = attrState.get(el);
        if (!map) continue;
        for (const [name, st] of Object.entries(map)) {
          if (el.getAttribute(name) === st.trans) el.setAttribute(name, st.orig);
        }
      }
    }
  }

  // ---------- activation ----------
  const allowed = () =>
    settings.enabled && !settings.excluded.includes(HOST) && !settings.excluded.includes(TOP_HOST);

  // sig:U3llZCBJc2hhcSBCLiB8IGlzaGFxemFmYXIuY29t

  function activate() {
    if (active) return;
    active = true;
    showingOriginal = false;
    startObserver();
    if (document.readyState !== 'loading') fullScan();
    else {
      // Page still streaming in: translate what's parsed so far; the observer
      // picks up the rest as it arrives. Reveal once the parse is done and the
      // requests in flight have landed.
      pendingRoots.add(document.documentElement);
      scheduleFlush();
      document.addEventListener(
        'DOMContentLoaded',
        () => setTimeout(() => Promise.all([...inflight.values()]).then(revealPage), FLUSH_DELAY_MS + 5),
        { once: true }
      );
    }
  }

  // The page as a whole turned out to be German.
  function activateFull() {
    detected = 'de';
    if (full) return;
    full = true;
    rememberGermanHost();
    if (active) rescan();
    else activate();
  }

  function deactivate() {
    active = false;
    full = false;
    forced = false;
    clearTimeout(retryTimer);
    retryTimer = null;
    failing = false;
    revealPage();
    restoreOriginals();
  }

  function rememberGermanHost() {
    if (window !== window.top || !HOST) return;
    chrome.storage.local.get('deHosts').then((r) => {
      const hosts = r.deHosts || {};
      if (hosts[HOST]) return;
      hosts[HOST] = Date.now();
      const keys = Object.keys(hosts);
      if (keys.length > 2000) keys.sort((a, b) => hosts[a] - hosts[b]).slice(0, 500).forEach((k) => delete hosts[k]);
      chrome.storage.local.set({ deHosts: hosts });
    }).catch(() => {});
  }

  const langAttr = () => (document.documentElement && document.documentElement.getAttribute('lang')) || '';
  const langIsGerman = () => /^de\b/i.test(langAttr());

  function sampleText(max = 3000) {
    if (!document.body) return '';
    let out = '';
    for (const scope of scopesIn(document.body)) {
      const walker = document.createTreeWalker(scope, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
        acceptNode: (n) =>
          n.nodeType === 1
            ? isSkippedEl(n)
              ? NodeFilter.FILTER_REJECT
              : NodeFilter.FILTER_SKIP
            : NodeFilter.FILTER_ACCEPT,
      });
      for (let t = walker.nextNode(); t && out.length < max; t = walker.nextNode()) {
        const st = textState.get(t); // judge the original, not our translation
        const s = (st && t.nodeValue === st.trans ? st.orig : t.nodeValue).trim();
        if (s.length > 1 && HAS_LETTER.test(s)) out += s + ' ';
      }
      if (out.length >= max) break;
    }
    return out;
  }

  async function detect() {
    const text = sampleText();
    if (text.length < 40) return null; // not enough text yet
    try {
      const res = await chrome.i18n.detectLanguage(text);
      const de = (res.languages || []).find((l) => l.language === 'de');
      if (de && de.percentage >= 60) return 'de'; // less than that: mixed page
      return 'other';
    } catch {
      return null;
    }
  }

  async function decide() {
    if (!allowed() || full) return;
    if (langIsGerman()) return activateFull();
    const d = await detect();
    if (d) detected = d;
    if (d === 'de' && allowed()) activateFull();
    else revealPage(); // fragments are still translated as they are found
  }

  function onUrlChange() {
    if (!allowed()) return;
    // The next view of a single-page app may be in another language.
    if (full && !langIsGerman()) full = false;
    detected = null;
    setTimeout(decide, 500);
    setTimeout(decide, 2000);
  }

  // Watch for SPA URL changes even when the page doesn't mutate.
  addEventListener('popstate', onUrlChange);
  setInterval(() => {
    if (location.href !== lastUrl) {
      lastUrl = location.href;
      onUrlChange();
    }
  }, 1000);

  // ---------- boot ----------
  // Hide immediately if the page declares German, before storage even answers.
  if (langIsGerman()) hidePage();

  Promise.all([
    chrome.storage.sync.get({ enabled: true, excluded: [] }),
    chrome.storage.local.get('deHosts'),
  ])
    .then(([s, l]) => {
      settings = s;
      if (!allowed()) return revealPage();
      // A host that was German before is probably German again: hide now,
      // confirm once there's text (decide() reveals if it isn't).
      if ((l.deHosts || {})[HOST]) hidePage();
      if (langIsGerman()) {
        activateFull();
      } else {
        activate();
        waitForText();
      }
    })
    .catch(() => revealPage());

  function waitForText() {
    const tryIt = () => decide();
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', tryIt, { once: true });
      // <html lang> may only become readable once parsing reaches it.
      const iv = setInterval(() => {
        if (full || document.readyState !== 'loading') return clearInterval(iv);
        if (langIsGerman()) {
          clearInterval(iv);
          decide();
        }
      }, 20);
    } else tryIt();
    addEventListener('load', tryIt, { once: true });
    setTimeout(tryIt, 1500); // late-rendering apps
    setTimeout(tryIt, 4000);
  }

  // ---------- settings / popup ----------
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'sync') return;
    if (changes.enabled) settings.enabled = changes.enabled.newValue;
    if (changes.excluded) settings.excluded = changes.excluded.newValue || [];
    if (!allowed() && active) deactivate();
    else if (allowed() && !active) {
      activate();
      decide();
    }
  });

  // Texts on the page right now that should be English but have no answer yet.
  // Counted from the page itself, so the popup can't claim success too early.
  function countRemaining() {
    if (!active || showingOriginal || !document.documentElement) return 0;
    return guard(() => collectFrom([document.documentElement]).filter((s) => !localCache.has(s.key)).length, 0);
  }

  const status = () => ({
    active,
    showingOriginal,
    detected,
    failing,
    remaining: countRemaining(),
    broken,
    translated: translatedCount,
    lang: langAttr(),
    host: HOST,
  });

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg) return;
    if (msg.type === 'status') {
      sendResponse(status());
    } else if (msg.type === 'report') {
      // Every frame answers separately; the popup adds them up.
      chrome.runtime.sendMessage({ type: 'frameStatus', status: status() }).catch(() => {});
    } else if (msg.type === 'forceTranslate') {
      // User explicitly asked for this page: check every string on it.
      forced = true;
      showingOriginal = false;
      retryDelay = RETRY_MIN_MS;
      if (detected === 'de') full = true;
      if (active) {
        startObserver();
        fullScan();
      } else activate();
      sendResponse(status());
    } else if (msg.type === 'showOriginal') {
      if (active && !showingOriginal) {
        showingOriginal = true;
        restoreOriginals();
      }
      sendResponse(status());
    }
  });
})();
