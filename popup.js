const $ = (id) => document.getElementById(id);

let tab = null;
let host = '';
let state = null; // status from the tab's top frame

// Status of the top frame, plus translated/failing totals over all frames.
async function getStatus() {
  const frames = [];
  const collect = (msg, sender) => {
    if (msg && msg.type === 'frameStatus' && sender.tab && sender.tab.id === tab.id) frames.push(msg.status);
  };
  chrome.runtime.onMessage.addListener(collect);
  try {
    const top = await chrome.tabs.sendMessage(tab.id, { type: 'status' }, { frameId: 0 });
    chrome.tabs.sendMessage(tab.id, { type: 'report' }).catch(() => {});
    await new Promise((r) => setTimeout(r, 120));
    if (frames.length) {
      top.translated = frames.reduce((n, f) => n + f.translated, 0);
      top.failing = frames.some((f) => f.failing);
      top.broken = frames.some((f) => f.broken);
      top.remaining = frames.reduce((n, f) => n + f.remaining, 0);
    }
    return top;
  } catch {
    return null; // no content script (chrome://, store pages, tab opened before install)
  } finally {
    chrome.runtime.onMessage.removeListener(collect);
  }
}

const texts = (n) => `${n} text${n === 1 ? '' : 's'}`;

function render() {
  const btn = $('toggle');
  if (!state) {
    $('status').textContent = "This page can't be translated (reload it if it was open before the extension was installed).";
    btn.disabled = true;
    btn.textContent = 'Unavailable';
    return;
  }
  btn.disabled = false;
  if (state.active && state.showingOriginal) {
    $('status').textContent = 'Showing the original German.';
    btn.textContent = 'Translate again';
  } else if (state.active && state.failing) {
    $('status').textContent = 'Google Translate is not answering (rate limit or network). Retrying automatically.';
    btn.textContent = 'Retry now';
  } else if (state.active && state.broken) {
    $('status').textContent = 'An error interrupted the translation. Some text may still be German.';
    btn.textContent = 'Try again';
  } else if (state.active && state.remaining) {
    $('status').textContent = `Translating: ${state.translated} done, ${state.remaining} to go.`;
    btn.textContent = state.translated ? 'Show original' : 'Try again';
  } else if (state.active && state.translated) {
    $('status').textContent = `Translated to English (${texts(state.translated)}).`;
    btn.textContent = 'Show original';
  } else {
    $('status').textContent = state.active ? 'No German text found so far.' : 'Not translating this page.';
    btn.textContent = 'Translate this page anyway';
  }
}

async function init() {
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  // tab.url needs an extra permission; the content script knows the host anyway.
  state = await getStatus();
  host = state ? state.host : '';
  $('siteLabel').textContent = host ? `Disable on ${host}` : 'Disable on this site';

  const s = await chrome.storage.sync.get({ enabled: true, excluded: [] });
  $('enabled').checked = s.enabled;
  $('excluded').checked = !!host && s.excluded.includes(host);
  $('excluded').disabled = !host;

  render();
  // Keep the numbers live while the popup is open.
  setInterval(async () => ((state = await getStatus()), render()), 1000);
}

$('enabled').addEventListener('change', async (e) => {
  await chrome.storage.sync.set({ enabled: e.target.checked });
  setTimeout(async () => ((state = await getStatus()), render()), 300);
});

$('excluded').addEventListener('change', async (e) => {
  const { excluded } = await chrome.storage.sync.get({ excluded: [] });
  const set = new Set(excluded);
  e.target.checked ? set.add(host) : set.delete(host);
  await chrome.storage.sync.set({ excluded: [...set] });
  setTimeout(async () => ((state = await getStatus()), render()), 300);
});

$('toggle').addEventListener('click', async () => {
  const type = state && state.active && state.translated && !state.failing && !state.broken && !state.showingOriginal ? 'showOriginal' : 'forceTranslate';
  try {
    if (state && state.failing) await chrome.runtime.sendMessage({ type: 'retryNow' }).catch(() => {});
    await chrome.tabs.sendMessage(tab.id, { type }); // all frames
  } catch {}
  state = await getStatus();
  render();
});

init();
