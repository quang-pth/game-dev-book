# Data-Oriented Design — trilingual reader site

Unofficial, static, responsive reader for the free online edition of *Data-Oriented Design* by Richard Fabian, with English / Japanese / Vietnamese translations rendered client-side.

## Structure

- `index.html` — home page, chapter list (`.chapter-list` of `.chapter-card` links).
- `chapters/NN-kebab-title.html` — one file per chapter (e.g. `chapters/02-data-oriented-design.html`, `chapters/03-relational-databases.html`).
- `assets/css/style.css` — all styling. Theme-aware (`prefers-color-scheme` + `[data-theme]` override), single stylesheet for the whole site.
- `assets/js/i18n.js` — language switcher. Toggles visibility of every `[data-lang]` element and rewrites `[data-i18n]` UI strings from an inline dictionary. Persists choice in `localStorage`.
- `assets/js/nav.js` — sidebar TOC / mobile menu behaviour.
- `assets/images/chapterN/` — chapter-specific images (code listings, diagrams) that the user drops in manually; see the translation skill for how these get wired up.
- `original/ChapterN.<Title>.html` — raw scraped source (auto-generated LaTeX2HTML export of the real book's free online edition). **Reference material only** — never linked from the site, not polished, known to contain rendering bugs (see the skill).

## i18n content model

Every piece of translatable content is tripled inline, once per language, e.g.:

```html
<div data-lang="en" class="lang-active"><p>...</p></div>
<div data-lang="ja"><p>...</p></div>
<div data-lang="vi"><p>...</p></div>
```

or, for short inline strings (headings, TOC labels, nav links):

```html
<span data-lang="en" class="lang-active">Text</span><span data-lang="ja">テキスト</span><span data-lang="vi">Văn bản</span>
```

CSS default: `[data-lang] { display: none; }`, only `.lang-active` is shown (`assets/css/style.css`). `i18n.js` moves the `.lang-active` class to whichever block matches the selected language — it does not care how the `data-lang` blocks are grouped or nested, so grouping multiple paragraphs under one wrapper `<div>` per language (rather than one wrapper per paragraph) is fine and preferred for readability.

Site-chrome strings (header, footer, pager labels) use `data-i18n="key"` and live in the `UI_STRINGS` dictionary inside `assets/js/i18n.js`, not inline — only add new keys there if a new piece of *chrome* (not chapter body content) needs translating.

## Translating a chapter

Use the `/translate-chapter` skill (`.claude/skills/translate-chapter/SKILL.md`). It encodes the full workflow (paragraph-preserving translation, table reconstruction, image wiring, incremental-edit discipline, HTML balance checks, navigation wiring) learned from translating Chapters 2–3. Point it at an `original/ChapterN.*.html` file or a chapter number and it runs end-to-end.

## Known quirks of the source material

- The `original/` files are LaTeX2HTML output and openly disclaim "expect some odd formatting and some broken images and listings." Two recurring issues:
  - **Corrupted tables**: some tables have shifted/misaligned columns from the conversion (values land under the wrong header, or two fragments get glued into one cell string). These need to be reconstructed by cross-referencing the surrounding prose (and any available code-listing image) before being reproduced as real `<table>` markup — see the skill for the exact procedure and how to disclose the fix transparently.
  - **Missing images**: code listings and diagrams are referenced (`imgN.png`) but not included in the scrape. If the user later drops the file into `assets/images/chapterN/`, wire it in as a real `<figure>`; until then, drop the dead cross-reference from the prose rather than leaving a broken link.
