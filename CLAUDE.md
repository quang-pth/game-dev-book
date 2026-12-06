# Multi-book trilingual reader site

Static, responsive reader for online books, with English / Japanese / Vietnamese UI. Ships with the free online edition of *Data-Oriented Design* by Richard Fabian (hand-translated), and can auto-ingest new books from PDF / DOCX. See `README.md` for the user-facing description; this file is the working contract for Claude.

## Structure

- `index.html` — **generated** library home (card per book). Never edit by hand.
- `assets/css/style.css` — all styling, one stylesheet for the whole site. Theme-aware (`prefers-color-scheme` + `[data-theme]` override).
- `assets/js/i18n.js` — language switcher. Toggles every `[data-lang]` element and rewrites `[data-i18n]` chrome strings from an inline `UI_STRINGS` dictionary; persists the choice in `localStorage`.
- `assets/js/nav.js` — sidebar TOC / mobile menu behaviour.
- `books/<slug>/` — one folder per book:
  - `source/` — the PDF/DOCX the user drops in (auto books only).
  - `book.json` — metadata + chapter list (see below).
  - `index.html` — **generated** contents page for the book.
  - `chapters/NN-kebab-title.html` — one page per chapter.
  - `images/` — chapter images (auto books: extracted; DOD: `images/chapterN/` dropped in manually).
  - `original/` — (DOD only) raw LaTeX2HTML scrape. Reference material, never linked from the site.
  - `src/` — (original engine books only) chapter body fragments; `tools/engine-book/assemble.mjs` generates `chapters/` from them.
- `tools/` — Node build tooling (`npm run build | rebuild | dev | scrape`):
  - `build.mjs` CLI; `lib/library.mjs` scan/ingest/sync; `lib/layout.mjs` HTML templates; `lib/extractors/{index,pdf,docx}.mjs` one extractor per format; `lib/png.mjs`, `lib/util.mjs`.
  - `scrape.mjs` CLI; `lib/scraper/index.mjs` fetch (cache in `.scrape-cache/`, robots.txt, delay) + crawl + write; `lib/scraper/html.mjs` web HTML → IR blocks (LaTeX → MathML via `temml`); `lib/scraper/sites/*.mjs` one profile per site (`generic.mjs` is the selector/heuristic fallback, `learnopengl.mjs` the reference profile).

## Kinds of books (`book.json` → `"mode"`)

- **`"auto"`** — produced by the build from `books/<slug>/source/<file>.pdf|docx`. The build owns `chapters/`, `images/`, `index.html` and the `mode/detected/source/chapters` keys of `book.json`; a re-ingest (source SHA-256 changed, or `npm run rebuild`) **wipes and rewrites** them. Don't hand-edit generated chapter pages — fix the parser, or override metadata in `book.json` (user keys beat `detected`).
- **`"manual"`** — hand-curated (*Data-Oriented Design*). The build never touches `chapters/`; it only regenerates that book's `index.html` and the library home from `book.json`. `book.json.chapters[]` holds `{file, num, title{en,ja,vi}, summary{en,ja,vi}, originalUrl}` and is the source of truth for the contents page — keep it in sync when adding a chapter.
- **`"scraped"`** — produced by `npm run scrape -- <url>` from a website. The scraper owns `chapters/`, `images/chapterN/` (DOD-style folders) and the `mode/detected/scrape/chapters` keys, and wipes/rewrites them on every scrape; the build treats the book like a manual one (index pages only). Chapters carry `part: ["In Practice", "2D Game"]` (their place in the site's menu tree); `layout.mjs` → `chapterTree()` renders any book whose chapters have `part` as a collapsible tree on its contents page (a chapter titled like the part that follows it becomes that part's heading link) and adds the path to the chapter kicker. Books without `part` render exactly as before. `scrape.selectors` / `scrape.site` in `book.json` make `npm run scrape -- --slug <slug>` reproducible. The scraper refuses to write into a folder holding a manual/auto book.

A folder that has a source file *and* an existing `chapters/` but no `"mode"` is skipped with a message rather than overwritten.

## Adding a book / format

- New book: put the file in `books/<slug>/source/` (or loose in `books/`), run `npm run build`. Verify the result (chapter split, headings, code, images) — PDF parsing is heuristic; known limits are listed in README.
- New website: try `npm run scrape -- <url> --limit 3 --slug zz-test` first (generic profile; tune with `--toc/--content/--title/--remove`), check the pages in a browser, delete the test book. Add `lib/scraper/sites/<site>.mjs` (exports `name, match, defaults, book, toc, content, title, remove, inline, callouts`, optional `block` hook) only when selectors aren't enough, and register it in `PROFILES` before `generic`. Iterating on the converter is cheap: re-runs come from `.scrape-cache/`.
- New format: add `tools/lib/extractors/<fmt>.mjs` (`extensions`, `async extract(file, opts)` returning the IR documented in `extractors/index.mjs`) and register it in `EXTRACTORS`. Keep extractors free of HTML — they emit blocks; `layout.mjs` renders.
- Path depth matters: chapter pages sit at `books/<slug>/chapters/` so assets are `../../../assets/…`, images `../images/…`, and `../index.html` is the book's contents page. `layout.mjs` already encodes this; any hand-written chapter must match.

## i18n content model

Hand-translated chapters triple every piece of translatable content inline, once per language:

```html
<div data-lang="en" class="lang-active"><p>...</p></div>
<div data-lang="ja"><p>...</p></div>
<div data-lang="vi"><p>...</p></div>
```

or, for short inline strings, `<span data-lang="en" class="lang-active">Text</span><span data-lang="ja">テキスト</span><span data-lang="vi">Văn bản</span>`.

CSS default: `[data-lang] { display: none; }`, only `.lang-active` is shown. `i18n.js` moves `.lang-active` to the selected language regardless of nesting, so grouping several paragraphs under one wrapper `<div>` per language is fine and preferred.

Site chrome (header, footer labels, pager labels, library/book page text) uses `data-i18n="key"` and lives in `UI_STRINGS` in `assets/js/i18n.js`. Book-specific text (titles, descriptions, footer notices) lives in that book's `book.json` as a string or `{en, ja, vi}`; `layout.mjs` renders the latter as `[data-lang]` elements. Auto-ingested chapter bodies are single-language plain HTML (wrapped in `<div lang="…">`) with no `data-lang`, so they stay visible whichever UI language is selected.

## Translating a Data-Oriented Design chapter

Use the `/translate-chapter` skill (`.claude/skills/translate-chapter/SKILL.md`). It encodes the full workflow (paragraph-preserving translation, table reconstruction, image wiring, incremental-edit discipline, HTML balance checks, navigation wiring) learned from translating Chapters 2–12. Point it at `books/data-oriented-design/original/ChapterN.*.html` or a chapter number.

## Writing an original chapter (Inside Cocos Engine and similar)

- **From an engine source repo and a topic** (e.g. "analyse the task graph of this engine"): use the `/engine-deep-dive` skill (`.claude/skills/engine-deep-dive/SKILL.md`). It covers the whole pipeline: research with `path:line` facts, an outline, the book setup, writing the fragments, and verification.
- **Pipeline:**
  - Chapter bodies are fragments in `books/<slug>/src/<stem>/NN.html`.
  - `node tools/engine-book/assemble.mjs <slug>` wraps them into `chapters/<stem>.html`, using `book.json` for titles, pager and footer, and runs static checks.
  - `node tools/engine-book/check-pages.mjs <slug>` renders the pages in a browser, checks them and screenshots the diagrams into `.layout-check/<slug>/`.
  - `tools/engine-book/ja-blocks.mjs` adds Japanese on request.
  - Edit the fragments, never the generated chapter pages.

The `/write-engine-chapter` skill (`.claude/skills/write-engine-chapter/SKILL.md`) holds the book owner's house rules:

- EN + VI by default, with a JA fallback to English; Japanese is added only on request (procedure in the skill, §1.1);
- hierarchical 1 / 1.1 / 1.1.1 numbering and a nested sidebar TOC, plus appendices 1.A…;
- function cards (parameters, thread, caller);
- member declarations above each implementation listing;
- mandatory worked examples for long or arithmetic code;
- inline SVG diagrams styled by the per-book `book.css` (copy it from `books/cocos-engine-internals/`);
- `<pre>` lines of at most 72 columns (CJK characters count as 2).

## Known quirks of the DOD source material

- The `original/` files are LaTeX2HTML output and openly disclaim "expect some odd formatting and some broken images and listings." Two recurring issues:
  - **Corrupted tables**: shifted/misaligned columns or glued cell strings. Reconstruct by cross-referencing the surrounding prose (and any available code-listing image) before reproducing as real `<table>` markup — see the skill for the procedure and how to disclose the fix.
  - **Missing images**: code listings/diagrams are referenced (`imgN.png`) but not in the scrape. If the user later drops the file into `books/data-oriented-design/images/chapterN/`, wire it in as a real `<figure>`; until then drop the dead cross-reference from the prose rather than leaving a broken link.

## Working notes

- Files in this repo may have CRLF endings (Windows checkout); don't churn line endings.
- After touching `tools/` or `layout.mjs`, run `npm run rebuild` against a throwaway PDF in `books/` and delete the test book afterwards — don't leave fixtures in `books/`.
- After changing the PDF extractor, rebuild the auto books and run `npm run check`; read the contact sheets in `.layout-check/<book>/` (and compare against the PDF page) before claiming a layout fix. `extract(file, { pages: [first, last] })` parses only a page range, which is the fast way to iterate on one page.
