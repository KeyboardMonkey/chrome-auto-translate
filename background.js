// Translation service: receives batches of strings from content scripts,
// answers from a persistent cache, and fetches misses from Google Translate.

// Two language modes:
//  - 'de':   the page is German, translate everything as German.
//  - 'auto': mixed page, Google detects each string; anything not German is
//            returned as `false` ("leave it alone").
const ENDPOINT = 'https://translate.googleapis.com/translate_a/t?client=gtx&tl=en&dj=1&format=html&sl=';
const FALLBACK = 'https://translate.googleapis.com/translate_a/single?client=gtx&tl=en&dt=t&sl=';

// Google's latency is ~650 ms per request almost regardless of size (40k chars ≈ 1.2 s),
// so a high parallelism with big batches is the fastest way through a large page.
const MAX_CONCURRENT = 10;
const CACHE_LIMIT = 20000;
const COOLDOWN_MIN_MS = 5000; // pause after repeated failures, doubles up to the max
const COOLDOWN_MAX_MS = 5 * 60 * 1000;
const CACHE_KEY = 'tcache';

// ---------- persistent LRU cache ----------
let cache = new Map();
const cacheReady = chrome.storage.local
  .get(CACHE_KEY)
  .then((r) => {
    if (Array.isArray(r[CACHE_KEY])) cache = new Map(r[CACHE_KEY]);
  })
  .catch(() => {});

let saveTimer = null;
function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    chrome.storage.local.set({ [CACHE_KEY]: [...cache] }).catch(() => {});
  }, 2000);
}

function cacheGet(k) {
  const v = cache.get(k);
  if (v !== undefined) {
    cache.delete(k);
    cache.set(k, v); // refresh LRU position
  }
  return v;
}

function cacheSet(k, v) {
  cache.delete(k);
  cache.set(k, v);
  while (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value);
  scheduleSave();
}

// ---------- concurrency limiter (on-screen text jumps the queue) ----------
let active = 0;
const waitingPrio = [];
const waiting = [];
async function withSlot(fn, prio) {
  if (active >= MAX_CONCURRENT) await new Promise((r) => (prio ? waitingPrio : waiting).push(r));
  active++;
  try {
    return await fn();
  } finally {
    active--;
    const next = waitingPrio.shift() || waiting.shift();
    if (next) next();
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- Google requests ----------
class HttpError extends Error {
  constructor(status) {
    super('HTTP ' + status);
    this.status = status;
  }
}

// When Google blocks or is unreachable, stop sending for a while. Hammering it
// only extends the block. Content scripts retry on their own.
let blockedUntil = 0;
let cooldown = COOLDOWN_MIN_MS;
function startCooldown() {
  if (Date.now() < blockedUntil) return;
  blockedUntil = Date.now() + cooldown;
  cooldown = Math.min(cooldown * 2, COOLDOWN_MAX_MS);
}

const isGerman = (lang) => /^de\b/i.test(lang || '');

async function fetchBatch(texts, lang) {
  const body = texts.map((t) => 'q=' + encodeURIComponent(t)).join('&');
  const res = await fetch(ENDPOINT + lang, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
    body,
  });
  if (!res.ok) throw new HttpError(res.status);
  let data = await res.json();
  if (!Array.isArray(data)) data = [data];
  // With sl=auto items are [text, lang]; with sl=de they are plain strings.
  const out = data.map((d) => {
    if (!Array.isArray(d)) return d;
    return lang === 'auto' && !isGerman(d[1]) ? false : d[0];
  });
  if (out.length !== texts.length) throw new Error('length mismatch');
  return out;
}

async function fetchSingle(text, lang) {
  // Plain-text endpoint: strip our <a i=N> markers; content.js copes with missing markers.
  const plain = text.replace(/<\/?a(?: i=\d+)?>/g, '');
  const res = await fetch(FALLBACK + lang + '&q=' + encodeURIComponent(plain));
  if (!res.ok) throw new HttpError(res.status);
  const data = await res.json();
  if (lang === 'auto' && !isGerman(data[2])) return false;
  return (data[0] || []).map((s) => s[0] || '').join('');
}

// Blocked (429/403), server trouble (5xx) or no network at all (fetch TypeError).
const isOutage = (e) => e instanceof TypeError || e.status === 429 || e.status === 403 || e.status >= 500;

async function translateMisses(texts, lang, prio) {
  const none = texts.map(() => null);
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const out = await withSlot(() => (Date.now() < blockedUntil ? null : fetchBatch(texts, lang)), prio);
      if (!out) return none;
      cooldown = COOLDOWN_MIN_MS;
      return out;
    } catch (e) {
      console.warn('Translation request failed:', e.message);
      if (e.status === 429 || (attempt === 2 && isOutage(e))) {
        startCooldown();
        return none;
      }
      if (attempt < 2) await sleep(300 * 2 ** attempt);
    }
  }
  // Google rejects this particular batch: go one string at a time.
  return Promise.all(
    texts.map((t) =>
      withSlot(() => (Date.now() < blockedUntil ? null : fetchSingle(t, lang)), prio).catch((e) => {
        if (isOutage(e)) startCooldown();
        return null;
      })
    )
  );
}

// Coalesce identical in-flight strings coming from several tabs/frames.
const inflight = new Map();

async function translate(texts, lang, prio) {
  await cacheReady;
  const keyOf = (t) => (lang === 'auto' ? 'auto|' + t : t);
  const result = new Array(texts.length);
  const misses = [];
  const waits = [];
  texts.forEach((t, i) => {
    const k = keyOf(t);
    const hit = cacheGet(k);
    if (hit !== undefined) result[i] = hit;
    else if (inflight.has(k)) waits.push(inflight.get(k).then((r) => (result[i] = r)));
    else misses.push(i);
  });

  if (misses.length) {
    const missTexts = misses.map((i) => texts[i]);
    const p = translateMisses(missTexts, lang, prio);
    missTexts.forEach((t, j) => inflight.set(keyOf(t), p.then((arr) => arr[j])));
    const arr = await p;
    missTexts.forEach((t, j) => {
      inflight.delete(keyOf(t));
      result[misses[j]] = arr[j];
      if (arr[j] != null) cacheSet(keyOf(t), arr[j]);
    });
  }
  await Promise.all(waits);
  return result;
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg && msg.type === 'tr' && Array.isArray(msg.q)) {
    translate(msg.q, msg.lang === 'auto' ? 'auto' : 'de', !!msg.prio)
      .then((r) => sendResponse({ r }))
      .catch(() => sendResponse({ r: msg.q.map(() => null) }));
    return true; // async response
  }
  if (msg && msg.type === 'retryNow') blockedUntil = 0; // user pressed "Retry now"
  if (msg && msg.type === 'clearCache') {
    cache.clear();
    chrome.storage.local.remove(CACHE_KEY).then(() => sendResponse({ ok: true }));
    return true;
  }
});
