const $ = (id) => document.getElementById(id);

let tab = null;
let host = '';
let state = null; // status from the tab's top frame

async function getStatus() {
  try {
    return await chrome.tabs.sendMessage(tab.id, { type: 'status' }, { frameId: 0 });
  } catch {
    return null; // no content script (chrome://, store pages, tab opened before install)
  }
}

function render() {
  const btn = $('toggle');
  if (!state) {
    $('status').textContent = "This page can't be translated (reload it if it was open before the extension was installed).";
    btn.disabled = true;
    btn.textContent = 'Unavailable';
    return;
  }
  btn.disabled = false;
  if (state.active && !state.showingOriginal) {
    $('status').textContent = 'German page: translated to English.';
    btn.textContent = 'Show original';
  } else if (state.active && state.showingOriginal) {
    $('status').textContent = 'Showing the original German.';
    btn.textContent = 'Translate again';
  } else {
    $('status').textContent =
      state.detected === 'other' ? 'Not a German page: left untouched.' : 'Not translating this page.';
    btn.textContent = 'Translate this page anyway';
  }
}

async function init() {
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  try {
    host = new URL(tab.url).hostname;
  } catch {}
  $('siteLabel').textContent = host ? `Disable on ${host}` : 'Disable on this site';

  const s = await chrome.storage.sync.get({ enabled: true, excluded: [] });
  $('enabled').checked = s.enabled;
  $('excluded').checked = !!host && s.excluded.includes(host);
  $('excluded').disabled = !host;

  state = await getStatus();
  render();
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
  const type = state && state.active && !state.showingOriginal ? 'showOriginal' : 'forceTranslate';
  try {
    await chrome.tabs.sendMessage(tab.id, { type }); // all frames
  } catch {}
  state = await getStatus();
  render();
});

init();
