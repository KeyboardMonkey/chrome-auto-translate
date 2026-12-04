# Auto Translate DE → EN

A Manifest V3 extension for Brave (or any Chromium browser) that translates German pages into English automatically, with no clicks and no prompts.

## Install (Brave)
1. Open `brave://extensions`.
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and pick this folder.
4. Optional: turn off Brave's own translate prompt in `brave://settings/languages` so the two don't fight.

Tabs that were already open need a reload.

## How it works
- **Detection:** if `<html lang="de">` is set, translation starts at `document_start`. Otherwise the browser's offline language detector (`chrome.i18n.detectLanguage`) checks the page text. Hosts that were German before get hidden right away on the next visit, so you don't see a German flash.
- **Speed:**
  - On-screen text goes first, in small parallel batches on a priority queue.
  - The rest of the page goes out in large batches with 10 requests in parallel.
  - Translations are cached: per page, and across pages in `chrome.storage.local` (20k entries).
  - In testing, a full German Wikipedia article (≈3,800 strings) was completely translated in about 1.1 s.
- **Quality:** text is translated sentence by sentence (per block element), with inline markup (links, bold, …) kept through `<a i=N>` markers. Translations are written into the existing text nodes, so the page's DOM, React/Vue apps included, stays intact.
- **Dynamic pages:** a MutationObserver translates anything the page adds or changes later (infinite scroll, SPA navigation, live updates).
- **Skipped:**
  - `code`, `pre`, `textarea`, `script` and `style` elements
  - editable content
  - SVG
  - anything marked `translate="no"` or `.notranslate`
- **Engine:** Google Translate's free web endpoint (`translate.googleapis.com`), called from the background worker. Page text is sent to Google, just like Chrome's built-in translate.

## Popup
- Global on/off switch.
- Disable on the current site.
- Show original / Translate again / Translate this page anyway (forces translation even if the page wasn't detected as German).

## Files
| File | Role |
|---|---|
| `manifest.json` | MV3 manifest |
| `background.js` | Translation service: batching, priority queue, retries, persistent cache |
| `content.js` | Detection, segmenting, DOM updates, mutation tracking |
| `popup.html` / `popup.js` | Toolbar popup |
