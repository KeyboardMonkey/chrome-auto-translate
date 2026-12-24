# Changelog

Each section becomes the notes of the matching GitHub release.

## 1.1.0

Translates German text on any page, including German parts of English pages such as LinkedIn profiles.

- Fixed: German text on mostly English pages was skipped
- Fixed: pages marked `translate="no"` / `notranslate` were never translated
- Fixed: text inside shadow DOM, some iframes and late-loading text was missed
- Fixed: Google rate limits caused a flood of requests. Requests now pause and retry automatically
- Fixed: the popup said "translated" when nothing was, and "Disable on this site" was always greyed out
- Changed: German-looking text on pages that are not German is now also sent to Google Translate
- Requires Chromium 119 or newer

## 1.0.0

First version.
