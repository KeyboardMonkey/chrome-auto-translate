# Auto Translate DE → EN

A Manifest V3 extension for Chrome, Brave or any Chromium browser (version 119 or newer) that translates German text into English automatically, with no clicks and no prompts. German pages are translated completely. On any other page, only the German parts are.

## Install
1. Download the zip from the [latest release](https://github.com/KeyboardMonkey/chrome-auto-translate/releases/latest) and unpack it.
2. Open `brave://extensions` or `chrome://extensions`.
3. Turn on **Developer mode** (top right).
4. Click **Load unpacked** and pick the unpacked folder.
5. Optional: turn off Brave's own translate prompt in `brave://settings/languages` so the two don't fight.

Tabs that were already open need a reload.

**Updating:** replace the files in the folder, press the reload icon on the extension's card, then reload your open tabs.

## How it works
- **German pages:** if `<html lang="de">` is set, translation starts at `document_start`. Otherwise the browser's offline language detector (`chrome.i18n.detectLanguage`) checks the page text. Hosts that were German before get hidden right away on the next visit, so you don't see a German flash.
- **Mixed pages** (for example a German profile inside LinkedIn's English interface): an offline check looks for German words, umlauts and compounds. Only text that looks German is sent, Google confirms the language of each string, and anything that isn't German stays as it was. Once German is confirmed on a page, strings the offline check can't place are sent too.
- **Speed:**
  - On-screen text goes first, in small parallel batches on a priority queue.
  - The rest of the page goes out in large batches with 10 requests in parallel.
  - Translations are cached: per page, and across pages in `chrome.storage.local` (20k entries).
  - In testing, a full German Wikipedia article (≈3,800 strings) was completely translated in about 1.1 s.
- **Quality:** text is translated sentence by sentence (per block element), with inline markup (links, bold, …) kept through `<a i=N>` markers. Translations are written into the existing text nodes, so the page's DOM, React/Vue apps included, stays intact.
- **Dynamic pages:** a MutationObserver translates anything the page adds or changes later (infinite scroll, SPA navigation, live updates).
- **Everywhere on the page:** iframes and shadow DOM (open and closed) are covered.
- **Rate limits:** if Google blocks or can't be reached, requests pause and are retried automatically. The popup says so.
- **Skipped:**
  - `code`, `pre`, `textarea`, `script` and `style` elements
  - editable content
  - SVG
  - code editors and code viewers
  - inline elements marked `translate="no"` or `.notranslate` (names, icons). Whole pages or blocks marked that way are still translated where the text is German.
- **Engine:** Google Translate's free web endpoint (`translate.googleapis.com`), called from the background worker. Page text is sent to Google, just like Chrome's built-in translate. Pages without any German-looking text send nothing.

## Popup
- Global on/off switch.
- Disable on the current site.
- Show original / Translate again / Translate this page anyway (checks every string on the page, ignoring the offline check and all opt-out markers).
- Status: how many texts were translated and how many are left, that Google isn't answering, or that an error occurred.

## Files
| File | Role |
|---|---|
| `manifest.json` | MV3 manifest |
| `background.js` | Translation service: batching, priority queue, retries, persistent cache |
| `content.js` | Detection, segmenting, DOM updates, mutation tracking |
| `popup.html` / `popup.js` | Toolbar popup |
| `scripts/package.py` | Builds and checks the zips |
| `tests/` | Browser test: loads the extension in Chromium with a stand-in for Google |
| `releases/` | Zip of every version. The current one is also in the root |
| `CHANGELOG.md` | Release notes |

## Releasing a new version
1. Raise `version` in `manifest.json` and add a matching section to `CHANGELOG.md`.
2. Run `python3 scripts/package.py` and commit the zips it creates.
3. Merge to `main`. GitHub Actions checks the zip against the source, runs the browser test and publishes the release.

To run the browser test yourself: `node --test tests/extension.test.js` (needs Node.js 22 or newer, the `playwright` package and its Chromium).
