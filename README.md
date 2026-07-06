# Data-Oriented Design — unofficial reader (EN / JA / VI)

An unofficial, responsive, trilingual reader for the free online edition of
**Data-Oriented Design** by Richard Fabian. Plain HTML/CSS/JS — no build step,
no dependencies. Deploy as-is to GitHub Pages.

Original book: https://www.dataorienteddesign.com/dodbook/

This project only reformats and translates the free, publicly released
"reduced" online edition. It is not affiliated with the author. Every page
keeps the author's attribution notice and links to the official GitHub source
code, the Amazon paper edition, and the support email, as required by the
spirit of the original free release.

## Structure

```
index.html                          Home page (book intro + chapter list)
chapters/
  02-data-oriented-design.html      Chapter 2
assets/
  css/style.css                    Layout, typography, responsive, theme
  js/i18n.js                       Language switch + UI string dictionary
  js/nav.js                        Mobile menu toggle + TOC scroll-spy
  favicon.svg
```

## How language switching works

Each chapter page embeds all three languages inline, wrapped in blocks like:

```html
<div data-lang="en" class="lang-active">...</div>
<div data-lang="ja">...</div>
<div data-lang="vi">...</div>
```

`assets/js/i18n.js` shows/hides these based on the selected language (stored
in `localStorage`, so it persists across pages) and swaps UI chrome text via
`data-i18n="key"` attributes, using the dictionary at the top of that file.

No `fetch()` is used, so pages work even opened directly from disk
(`file://`), with no local server required.

## Adding a new chapter

1. Copy `chapters/02-data-oriented-design.html` as a template.
2. Replace the chapter title, sidebar TOC links/section ids, and body
   sections — keep the `data-lang="en"/"ja"/"vi"` block pattern per section.
3. Add a card for it in `index.html`'s `.chapter-list`, and fix the
   prev/next links in the chapter pager of neighbouring chapters.

## Adding/editing a translation

Find the matching English `<div data-lang="en">` block and add sibling
`<div data-lang="ja">` / `<div data-lang="vi">` blocks with the same number
of `<p>` elements, translated. No other file needs to change.

## Deploying to GitHub Pages

1. Push this repository to GitHub.
2. Repo Settings → Pages → Source: deploy from branch (`main`, root `/`).
3. The site will be published at `https://<user>.github.io/<repo>/`.

## Status

- Chapter 2 ("Data-Oriented Design"): English complete. Japanese/Vietnamese
  in progress — translations are AI-assisted and should be reviewed for
  terminology accuracy before wide distribution.
- Remaining chapters: not yet crawled/added.
