# Book reader — multi-book, multilingual (EN / JA / VI)

A static, responsive reader for online books. Plain HTML/CSS/JS output — no
framework, deployable as-is to GitHub Pages. It currently hosts the free online
edition of **Data-Oriented Design** by Richard Fabian (hand-translated into
Japanese and Vietnamese) and can ingest further books straight from **PDF** or
**DOCX** files.

## Add a book (the 10-second version)

```bash
npm install                       # once
cp "My Book.pdf" books/           # or books/my-book/source/My Book.pdf
npm run build                     # parses it into chapters + updates the library
```

That's it: the book appears on the home page, with one HTML page per chapter,
a sidebar table of contents, prev/next navigation and extracted images.
Re-running `npm run build` is a no-op for books whose source file hasn't
changed.

`npm run dev` does the same continuously: it serves the site on
<http://localhost:8080> and rebuilds whenever you drop a file into `books/`.

| Command           | What it does                                                          |
| ----------------- | --------------------------------------------------------------------- |
| `npm run build`   | Ingest new/changed sources, regenerate book + library index pages     |
| `npm run rebuild` | Same, but re-parse every source (after upgrading the parser)          |
| `node tools/build.mjs --force --only <slug>` | Re-parse just one book                     |
| `npm run dev`     | Build, watch `books/`, serve on localhost                             |
| `npm run check`   | Open every chapter of the auto books in a browser and flag broken layout |
| `npm run scrape -- <url>` | Scrape a website (tutorial / online book) into a new book — see [Scraping a website](#scraping-a-website) |

Requires Node ≥ 20. The generated pages are plain files — commit them and push;
no build is needed on the server.

## Layout

```
index.html                     Library home (generated — lists every book)
assets/                        Shared CSS, JS (language switch, nav), favicon
books/
  <slug>/
    source/                    ← drop the PDF / DOCX here
    book.json                  Metadata (auto-created; edit to override)
    index.html                 Book contents page (generated)
    chapters/NN-title.html     One page per chapter
    images/                    Images extracted from the source (scraped books: images/chapterN/)
tools/
  build.mjs                    CLI (build / --force / --watch / --serve)
  scrape.mjs                   CLI: website -> book
  lib/scraper/                 Crawler, HTML -> blocks converter, site profiles (sites/*.mjs)
  lib/library.mjs              Scans books/, decides what to (re)ingest
  lib/layout.mjs               HTML templates (library, book index, chapter)
  lib/extractors/              One module per source format
    index.mjs                  Registry + the intermediate representation
    pdf.mjs  docx.mjs
```

`books/data-oriented-design/` is a *manual* book (`"mode": "manual"` in its
`book.json`): its chapters are hand-written trilingual pages that the build
never touches — it only regenerates that book's contents page from `book.json`.

## How ingestion works

1. `build` scans `books/`. A loose `books/Foo.pdf` is moved to
   `books/foo/source/Foo.pdf`.
2. For each book with a source file whose SHA-256 differs from the one stored
   in `book.json` (or whose chapters are missing), the matching extractor runs.
3. The extractor returns a format-independent structure (title, author,
   language, chapters → blocks: heading / paragraph / list / code / image /
   html, plus image assets).
4. The renderer writes one HTML page per chapter, copies images to `images/`,
   writes `book.json`, then rebuilds the book index and the library home.

**PDF** (`pdf.mjs`, via pdf.js): chapters come from the PDF outline
(bookmarks) if present, otherwise from "Chapter N" headings / the largest
repeated heading size, otherwise from fixed 12-page chunks. Running headers,
footers and page numbers are stripped; two-column pages are read column by
column; headings are ranked by font size; monospaced text becomes code blocks
with indentation kept (measured from each page's own margin, so a listing that runs
onto a facing page keeps its left edge); ruled tables with a header set on two lines
keep one column per header; bullets/numbered lists, bold/italic and hyphenated line
breaks are handled.

*Images:* embedded bitmaps are extracted as PNG. **Vector diagrams, charts and
ruled tables** (drawn with path operators, so they are not images in the PDF)
are detected by clustering the drawing operators on each page, rendered to PNG
with `@napi-rs/canvas` (the text inside them is part of the picture, so it is
not duplicated as paragraphs), and inserted at the right place. Logos/watermarks
repeated on many pages and tiny decorations are ignored. Tables therefore come
out as pictures, not as `<table>` markup.

*Captions:* a paragraph like "Figure 1.2: …", "Table 3 – …", "Hình 2: …" or
"図 4 …" right after (else right before) an image becomes its `<figcaption>`
and alt text (all formats). Prose such as "Figure 1.2 shows…" is left alone.

*Text clean-up:* running headers/footers and page numbers (including
"2 Chapter 1 Introduction"-style heads) are removed; superscripts/subscripts
are kept; **footnotes** (small type at the page bottom starting with a raised
number) are lifted out of the flow and listed at the end of the chapter, linked
both ways; a printed **table of contents** becomes a clean list (dot leaders and
page numbers dropped) whose entries link to the chapter page and section they name; pictures
set side by side with their captions side by side each get their own caption (two plots that
ran together into one drawing are cut apart at the gap between their captions, and vertical
axis titles stay in the picture); panels (a), (b), … of one figure are shown together, side by
side or stacked as printed, under their one caption; a row of panel labels between a picture
and its caption becomes the picture's label; drop caps are re-attached to their word; multi-line
headings are merged; chapter-opener artwork stays with its chapter; **display formulas** are rebuilt as HTML text from the glyph positions — fraction bars become stacked fractions, bracket pieces become matrices / cases, radical overbars become square roots, small raised/lowered glyphs become superscripts/subscripts, accents and big-operator limits are attached, equation numbers are right-aligned; multi-line derivations are aligned on their
"=" signs; TeX/MathTime math fonts are recognised (math italic, and extension-font
∑ ∫ ( { glyphs that hang below their baseline; symbols MathTime keeps in control-code slots —
Δ ℓ ϵ Θ ⌊ ⌋ ⌈ ⌉ ≪ ≠ — are restored, and text overprinted to fake bold is merged; an opening and closing big bracket get one size); block
matrices with drawn partition rules ("[M | B]") keep their "|"; a formula whose rebuild comes
apart (brackets out of balance or closed before they open, an empty "( )", a stray operator row) and a ruled table whose cells are
stacked fractions are shown as pictures instead; inline square roots in prose become
"√(…)"; text-size ∑ in a sentence keeps its limits as scripts ("∑ᵢ₌₀²"), "≐" is restored
from its "=" and dot, and a sentence that only runs into a formula stays prose; a figure
framed by rules whose content is several small ruled grids is one picture; sub-figure
labels "(a)" "(b)" stay under their own picture; labels in the left margin
("Example 2.1") are lifted to the start of their paragraph; formulas inside sentences stay in the sentence with <sup>/<sub>; boxes/callouts
around prose stay as text (only real drawings become pictures) and are shown as a highlighted
**note box** — a shaded or framed panel ("Important", "Caveat emptor", a panel continued on the
next page included) or a paragraph led by "Warning:", "Note:", "Hint:" — whose title is not a
section heading; TeX spacing accents are put back on their letter ("B´ezier" → "Bézier"); drawings
of several panels that ran together are cut apart at their row of labels "(a) (b) (c)", and one
row of labels under side-by-side panels is shared out, one label per panel; a table header
centred over its column ("Coefficients" over "a₀ = …  a₁ = …") keeps those cells in that column,
and a cell's second line stays in its row; a double sum "∑∑" stays on one line, a "∑" carries
limits wider than itself and limits set to its right, and one before a fraction sits on its bar;
big brackets on consecutive lines ("= 0.5 ( … )" row under row) stay one pair per line, a sum
broken over two lines keeps its "(" and ")" on their own lines, and two "cases" braces side by
side ("V = { … } = { … }") stay on one row; a panel drawn as a single stroke beside the
others ("(a)" the curve, "(b)" the surface) is kept; a captioned figure or table floated to
the top of a page in the middle of a code listing or a sentence is moved after it and the
listing / sentence joined again (after the formula the sentence introduces, if any); an
equation number on its own line under a wide formula stays its number; a spacing accent set on
its letter's baseline ("˙" over "q") is attached; the raised "√" of roots in a symbol-heavy
line of prose stays in that line; a number that merely starts the next line of an unfinished
sentence ("… known to be" / "0. If …") is not a list item; a formula whose brackets are out of
balance only because the book's own glyphs are is kept as text; a 2×2 block
matrix "[M | B] / [0ᵀ | 1]" keeps both its partition rules. Formulas wider than the text column
are set smaller to fit (down to 70%, then they scroll).

Not handled: margin notes (they can end up inside the neighbouring paragraph),
tables without ruling lines, text drawn with icon/symbol fonts (comes out as
stray characters or gaps), scanned PDFs without a text layer (no OCR — the
build warns). The text of such pages is simply not recoverable from the PDF's
text layer; fixing them needs a vision/OCR model, not more parsing.

**DOCX** (`docx.mjs`, via mammoth): chapters split at the shallowest heading
level that occurs at least twice (Heading 1, else 2…); tables, lists, links and
images are kept; Word `Caption`-style/"Figure N:" paragraphs become figure captions.

PDF extraction is heuristic, so check the result and fix it by overriding
`book.json` (below) or re-exporting the PDF with bookmarks.

## Checking the layout

`npm run check` (`tools/check-layout.mjs`) drives the installed Edge or Chrome
through Playwright (`playwright-core`, no browser download) and opens every
chapter of every auto-ingested book. It flags typical extraction breakage —
formula rows that are stray fragments, unbalanced brackets, leftover bracket
pieces, runs of loose digits (lost subscripts), number-only headings, broken or
oversized images, horizontal overflow — screenshots each suspect element and
writes `.layout-check/<book>/report.md` plus contact sheets (`sheet-NN.png`).
Add `--overview` for scaled page slices of every chapter (`overview-NN.png`), and
`--book <slug>` to check one book. Flags are heuristics: look at the sheets.

## Scraping a website

```bash
npm run scrape -- https://learnopengl.com/                 # known site: has its own profile
npm run scrape -- https://example.com/book/ --slug my-book  # any other site: generic profile
npm run scrape -- --slug learnopengl                        # re-scrape with the saved settings
```

The scraper reads the site's table of contents, downloads every chapter page and
writes a normal book: `books/<slug>/chapters/NN-title.html`, images (and videos)
in `books/<slug>/images/chapterN/` (the same layout as *Data-Oriented Design*),
and `book.json` with `"mode": "scraped"` and the original URL of each chapter.
Links between chapters point at the local pages; LaTeX math (MathJax/KaTeX:
`\( \)`, `\[ \]`, `$$ $$`) is converted to MathML, so pages need no math script.
It then regenerates the book's contents page and the library home.

The nesting of the site's menu is kept: each chapter gets a `part` path in
`book.json` (e.g. `["In Practice", "2D Game", "Collisions"]`), and the contents
page shows the chapters as a collapsible tree of parts. A menu entry that is a
page *and* has sub-pages becomes a part whose heading links to that page. You
can add or edit `part` by hand in any book; books without it keep the flat list.

For a site without a profile, the generic profile guesses the table of contents
(the navigation/list block with the most links into the start page's folder)
and the article body (the `article`/`main`/`#content`-like element with the most
text). When it guesses wrong, point it at the right elements; the selectors are
saved in `book.json` → `scrape.selectors`, so re-scrapes don't need them again:

| Option             | Meaning                                                            |
| ------------------ | ------------------------------------------------------------------ |
| `--toc <css>`      | element(s) holding the chapter links, in reading order             |
| `--content <css>`  | article body on each chapter page                                  |
| `--title <css>`    | chapter title on each chapter page                                 |
| `--remove <css>`   | extra elements to strip from the body (comma-separated)            |
| `--single`         | the URL is the only chapter                                        |
| `--slug <name>`    | book folder (default: from the site)                               |
| `--limit <n>` / `--only <regex>` | scrape only some chapters (quick test)                |
| `--no-video`       | keep a poster image + link instead of downloading videos           |
| `--delay <ms>`     | pause between page requests (default 800)                          |
| `--refresh`        | download again instead of using `.scrape-cache/`                  |

Downloads are cached in `.scrape-cache/` (git-ignored), so re-running after a
parser change is offline and takes about a second. Pages are fetched one at a
time and `robots.txt` is respected. A site that needs more than selectors (custom
tags, a menu the heuristic can't find) gets a profile in
`tools/lib/scraper/sites/` — copy `learnopengl.mjs`, list it in `PROFILES` in
`tools/lib/scraper/index.mjs`.

Scraped content belongs to its authors: check the site's licence before
publishing a scraped book.

## `book.json`

Created on first ingest; every field is optional and **your values win over
detected ones**:

```jsonc
{
  "title": "My Book",              // string, or {"en": "...", "ja": "...", "vi": "..."}
  "author": "Jane Doe",
  "lang": "en",                    // content language (detected otherwise)
  "description": "Shown on the cards and the contents page.",
  "order": 10,                     // sort position in the library (default: by title)
  "links": [{ "label": "Publisher site", "href": "https://example.com" }],
  "footer": { "notice": "Custom attribution text" }
}
```

Machine-written keys (`mode`, `detected`, `source`, `scrape`, `chapters`) track the last
ingest — edit chapter titles there and run `npm run build` to refresh the
contents page (the chapter pages themselves keep the old titles until
`npm run rebuild`).

Any user-facing string can be a plain string or a `{en, ja, vi}` object; the
latter becomes switchable text.

## Languages

Chrome (header, buttons, pager labels) is translated through the dictionary in
`assets/js/i18n.js`. Chapter text of auto-ingested books is shown as-is in its
source language. Translated chapters (like *Data-Oriented Design*) embed all
three languages inline:

```html
<div data-lang="en" class="lang-active">...</div>
<div data-lang="ja">...</div>
<div data-lang="vi">...</div>
```

No `fetch()` is used, so pages also work from `file://`.

## Adding a new source format

Create `tools/lib/extractors/<format>.mjs` exporting `extensions` (e.g.
`['.epub']`) and `async extract(file, opts)` that returns the structure
documented at the top of `tools/lib/extractors/index.mjs`, then add it to
`EXTRACTORS` there. Nothing else changes.

## Deploying to GitHub Pages

Repo Settings → Pages → deploy from branch `main`, root `/`.

## Attribution

The *Data-Oriented Design* pages only reformat and translate the free, publicly
released reduced online edition and keep the author's notices and links. This
is not affiliated with the author. Only add books you have the right to
republish.
