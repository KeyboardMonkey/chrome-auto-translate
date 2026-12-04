// Translation service: receives batches of strings from content scripts,
// answers from a persistent cache, and fetches misses from Google Translate.

const ENDPOINT =
  'https://translate.googleapis.com/translate_a/t?client=gtx&sl=de&tl=en&dj=1&format=html';
const FALLBACK = 'https://translate.googleapis.com/translate_a/single?client=gtx&sl=de&tl=en&dt=t&q=';

// Google's latency is ~650 ms per request almost regardless of size (40k chars ≈ 1.2 s),
// so a high parallelism with big batches is the fastest way through a large page.
const MAX_CONCURRENT = 10;
const CACHE_LIMIT = 20000;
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
async function fetchBatch(texts) {
  const body = texts.map((t) => 'q=' + encodeURIComponent(t)).join('&');
  const res = await fetch(ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
    body,
  });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  let data = await res.json();
  if (!Array.isArray(data)) data = [data];
  // With sl=auto items are [text, lang]; with sl=de they are plain strings.
  const out = data.map((d) => (Array.isArray(d) ? d[0] : d));
  if (out.length !== texts.length) throw new Error('length mismatch');
  return out;
}

async function fetchSingle(text) {
  // Plain-text endpoint: strip our <a i=N> markers; content.js copes with missing markers.
  const plain = text.replace(/<\/?a(?: i=\d+)?>/g, '');
  const res = await fetch(FALLBACK + encodeURIComponent(plain));
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const data = await res.json();
  return (data[0] || []).map((s) => s[0] || '').join('');
}

async function translateMisses(texts, prio) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await withSlot(() => fetchBatch(texts), prio);
    } catch (e) {
      if (attempt < 2) await sleep(300 * 2 ** attempt);
    }
  }
  // Batch endpoint keeps failing: go one string at a time, never break the page.
  return Promise.all(
    texts.map((t) => withSlot(() => fetchSingle(t), prio).catch(() => null))
  );
}

// Coalesce identical in-flight strings coming from several tabs/frames.
const inflight = new Map();

async function translate(texts, prio) {
  await cacheReady;
  const result = new Array(texts.length);
  const misses = [];
  const waits = [];
  texts.forEach((t, i) => {
    const hit = cacheGet(t);
    if (hit !== undefined) result[i] = hit;
    else if (inflight.has(t)) waits.push(inflight.get(t).then((r) => (result[i] = r)));
    else misses.push(i);
  });

  if (misses.length) {
    const missTexts = misses.map((i) => texts[i]);
    const p = translateMisses(missTexts, prio);
    missTexts.forEach((t, j) => inflight.set(t, p.then((arr) => arr[j])));
    const arr = await p;
    missTexts.forEach((t, j) => {
      inflight.delete(t);
      result[misses[j]] = arr[j];
      if (arr[j] != null) cacheSet(t, arr[j]);
    });
  }
  await Promise.all(waits);
  return result;
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg && msg.type === 'tr' && Array.isArray(msg.q)) {
    translate(msg.q, !!msg.prio)
      .then((r) => sendResponse({ r }))
      .catch(() => sendResponse({ r: msg.q.map(() => null) }));
    return true; // async response
  }
  if (msg && msg.type === 'clearCache') {
    cache.clear();
    chrome.storage.local.remove(CACHE_KEY).then(() => sendResponse({ ok: true }));
    return true;
  }
});
