// Loads the unpacked extension in Chromium and checks real pages with it.
// Google is replaced by a stand-in, so the test needs no network.
//   node --test tests/extension.test.js   (needs the "playwright" package and its Chromium)
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright');

const EXT = process.env.EXTENSION_DIR || path.resolve(__dirname, '..');

const PAGES = {
  // Every link has a tooltip, as on Wikipedia. 1.1.0 translated nothing here.
  '/links': `<!doctype html><html lang="de"><meta charset="utf-8"><body><h2>Willkommen bei Wikipedia</h2>
    <p id="p"><a href="/a" title="Enzyklopädie">Enzyklopädie</a> aus freien Inhalten</p>
    <ul><li><a id="tip" href="/b" title="Weihnachten">Weihnachten</a></li></ul>
    <p><a href="/c" aria-label="Startseite öffnen">Startseite</a></p>
    <map name="m"><area href="/d" alt="Karte von Köln" title="Köln"></map></body></html>`,
  '/english': `<!doctype html><html lang="en"><meta charset="utf-8"><body><h1>Welcome to the news</h1>
    <p>This is an English page and <a href="/a" title="Read more about it">all of it</a> must stay as it is.</p></body></html>`,
  '/mixed': `<!doctype html><html lang="en"><meta charset="utf-8"><body>
    <p id="en">This is what you will see in the profile of this person.</p>
    <p>You can read about the work they have done, how long they have been with the company, and who they know there.
      There is also a list of the schools they went to and the languages they speak.</p>
    <p id="de"><a href="/a" title="Leiter der Abteilung für Sicherheit">Leiter der Abteilung für Sicherheit</a></p></body></html>`,
  '/shadow': `<!doctype html><html lang="de"><meta charset="utf-8"><body><div id="h"></div><script>
    document.getElementById('h').attachShadow({ mode: 'open' }).innerHTML =
      'Nachrichten <a href="/a" title="Mehr über uns">Mehr über uns</a>';</script></body></html>`,
};

let server, context, worker, page, base;

before(async () => {
  server = http.createServer((req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(PAGES[req.url] || '');
  });
  await new Promise((r) => server.listen(0, r));
  base = `http://localhost:${server.address().port}`;
  context = await chromium.launchPersistentContext(fs.mkdtempSync(path.join(os.tmpdir(), 'ext-')), {
    channel: 'chromium',
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`],
  });
  worker = context.serviceWorkers()[0] || (await context.waitForEvent('serviceworker'));
  // Stand-in for Google: marks each text with "EN:", and calls a text German if it has a German word.
  await worker.evaluate(() => {
    globalThis.sent = [];
    globalThis.fetch = async (url, { body }) => {
      const auto = url.endsWith('sl=auto');
      const out = new URLSearchParams(body).getAll('q').map((q) => {
        sent.push(q);
        const en = q.includes('<a i=') ? q.replace(/(<a i=\d+>)/g, '$1EN:') : 'EN:' + q;
        return auto ? [en, /der|für|über/.test(q) ? 'de' : 'en'] : en;
      });
      return new Response(JSON.stringify(out));
    };
  });
  page = context.pages()[0];
});

after(async () => {
  await context?.close();
  server?.close();
});

const status = () =>
  worker.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ active: true });
    return chrome.tabs.sendMessage(tab.id, { type: 'status' }, { frameId: 0 });
  });

async function open(url) {
  await worker.evaluate(() => void (sent.length = 0));
  await page.goto(base + url);
  await page.waitForTimeout(1000);
  return status();
}

test('a German page full of links with tooltips is translated completely', async () => {
  const s = await open('/links');
  assert.equal(await page.textContent('h2'), 'EN:Willkommen bei Wikipedia');
  assert.equal(await page.textContent('#p'), 'EN:Enzyklopädie EN:aus freien Inhalten');
  assert.equal(await page.textContent('#tip'), 'EN:Weihnachten');
  assert.equal(await page.getAttribute('#tip', 'title'), 'EN:Weihnachten');
  assert.equal(await page.getAttribute('area', 'title'), 'EN:Köln');
  assert.deepEqual([s.broken, s.failing, s.remaining, s.translated], [false, false, 0, 5]);
});

test('an English page stays untouched and sends nothing', async () => {
  const s = await open('/english');
  assert.ok(!(await page.content()).includes('EN:'));
  assert.deepEqual(await worker.evaluate(() => sent), []);
  assert.equal(s.remaining, 0);
});

test('a German link inside an English page is translated, the English around it is not', async () => {
  await open('/mixed');
  assert.equal(await page.textContent('#de'), 'EN:Leiter der Abteilung für Sicherheit');
  assert.equal(await page.textContent('#en'), 'This is what you will see in the profile of this person.');
});

test('text and links inside shadow DOM are translated', async () => {
  await open('/shadow');
  assert.equal(
    await page.evaluate(() => document.getElementById('h').shadowRoot.textContent),
    'EN:Nachrichten EN:Mehr über uns'
  );
});

test('an error in one element does not stop the page, and the status reports it', async () => {
  // Break measuring of headings inside the extension's own JavaScript world.
  const cdp = await context.newCDPSession(page);
  const contexts = [];
  cdp.on('Runtime.executionContextCreated', (e) => contexts.push(e.context));
  await cdp.send('Runtime.enable');
  await open('/links');
  const isolated = contexts.filter((c) => c.origin.startsWith('chrome-extension://')).at(-1);
  await cdp.send('Runtime.evaluate', {
    contextId: isolated.id,
    expression: `HTMLHeadingElement.prototype.getBoundingClientRect = () => { throw new Error('test') }`,
  });
  await page.evaluate(() => {
    document.body.insertAdjacentHTML('beforeend', '<h3>Neue Überschrift</h3><p id="late">Neuer Absatz</p>');
  });
  await page.waitForTimeout(500);
  assert.equal(await page.textContent('#late'), 'EN:Neuer Absatz');
  assert.equal(await page.textContent('h3'), 'EN:Neue Überschrift');
  assert.equal((await status()).broken, true);
});
