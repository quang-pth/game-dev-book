/**
 * HTML templates shared by every generated page (library home, book index,
 * auto-generated chapters). Output mirrors the markup the hand-translated
 * chapters already use, so assets/css/style.css and assets/js/*.js need no
 * special cases.
 *
 * "i18n values": any user-facing string in book.json may be either a plain
 * string (one language, shown as-is) or an object {en, ja, vi} (rendered as
 * switchable [data-lang] elements, missing languages fall back to English).
 */
import { LANGS, escapeHtml as esc, slugify, uniqueId } from './util.mjs';

// ---------------------------------------------------------------------------
// i18n helpers
// ---------------------------------------------------------------------------

const isI18n = (v) => v && typeof v === 'object' && !Array.isArray(v);

/** Plain-text version of an i18n value (English, else first available). */
export function plain(v) {
  if (v == null) return '';
  if (!isI18n(v)) return String(v);
  return String(v.en ?? Object.values(v)[0] ?? '');
}

function filled(v) {
  const base = plain(v);
  const out = {};
  for (const l of LANGS) out[l] = v[l] ?? base;
  return out;
}

/** Inline (span) rendering. */
export function inline(v) {
  if (!isI18n(v)) return esc(plain(v));
  const f = filled(v);
  return LANGS.map((l) => `<span data-lang="${l}"${l === 'en' ? ' class="lang-active"' : ''}>${esc(f[l])}</span>`).join('');
}

/** Block rendering: one element per language. */
export function block(tag, v, attrs = '') {
  const a = attrs ? ' ' + attrs : '';
  if (!isI18n(v)) return `<${tag}${a}>${esc(plain(v))}</${tag}>`;
  const f = filled(v);
  return LANGS.map((l) => `<${tag}${a} data-lang="${l}"${l === 'en' ? ' class="lang-active"' : ''}>${esc(f[l])}</${tag}>`).join('\n');
}

/** Description values may contain several paragraphs separated by blank lines. */
function paragraphs(v) {
  if (v == null || v === '') return '';
  if (!isI18n(v)) return String(v).split(/\n{2,}/).map((p) => `<p>${esc(p.trim())}</p>`).join('\n');
  const f = filled(v);
  return LANGS.map((l) => {
    const cls = l === 'en' ? ' class="lang-active"' : '';
    return `<div data-lang="${l}"${cls}>${String(f[l]).split(/\n{2,}/).map((p) => `<p>${esc(p.trim())}</p>`).join('')}</div>`;
  }).join('\n');
}

// ---------------------------------------------------------------------------
// page chrome
// ---------------------------------------------------------------------------

/** English fallbacks for data-i18n keys (the browser swaps them via assets/js/i18n.js). */
const EN = {
  'site.title': 'Library',
  'pager.prev': 'Previous',
  'pager.next': 'Next',
  'pager.contents': 'Contents',
  'nav.toc': 'On this page',
  'book.chapters': 'Chapters',
  'footer.library': 'Back to the library',
  'footer.auto': 'This edition was converted automatically from the book’s source file. Layout, tables, code and figures may contain errors — refer to the original for authoritative content.',
  'footer.library-notice': 'Unofficial reader. All books remain the property of their respective authors and publishers.',
};
const t = (key) => `data-i18n="${key}">${esc(EN[key] || '')}`;

const LOGO = `<svg width="26" height="26" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <rect x="2" y="4" width="7" height="7" rx="1.2" fill="currentColor" opacity="0.85"/>
      <rect x="15" y="4" width="7" height="7" rx="1.2" fill="currentColor" opacity="0.55"/>
      <rect x="2" y="15" width="7" height="7" rx="1.2" fill="currentColor" opacity="0.55"/>
      <rect x="15" y="15" width="7" height="7" rx="1.2" fill="currentColor" opacity="0.85"/>
    </svg>`;

const MENU_TOGGLE = `<button class="menu-toggle" aria-label="Toggle menu" aria-expanded="false">
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <path d="M3 6h18M3 12h18M3 18h18" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
    </svg>
  </button>`;

export function siteHeader(root, { menu = false } = {}) {
  return `<header class="site-header">
  <a class="site-header__brand" href="${root}index.html">
    ${LOGO}
    <span class="site-header__title" ${t('site.title')}</span>
  </a>
  ${menu ? MENU_TOGGLE : ''}
  <div class="lang-switch" role="group" aria-label="Language">
    <button type="button" data-set-lang="en" aria-pressed="true">EN</button>
    <button type="button" data-set-lang="ja" aria-pressed="false">日本語</button>
    <button type="button" data-set-lang="vi" aria-pressed="false">Tiếng Việt</button>
  </div>
</header>`;
}

/**
 * @param {object} footer  { notice?: i18n | { key: 'footer.auto' }, links?: [{label: i18n, href}] }
 */
export function siteFooter(root, footer = {}) {
  const parts = [];
  if (footer.notice) {
    parts.push(footer.notice.i18nKey ? `<p ${t(footer.notice.i18nKey)}</p>` : block('p', footer.notice));
  }
  const links = [...(footer.links || [])].map(
    (l) => `<a href="${esc(l.href)}"${/^https?:/.test(l.href) ? ' target="_blank" rel="noopener"' : ''}>${inline(l.label)}</a>`,
  );
  if (root) links.push(`<a href="${root}index.html" ${t('footer.library')}</a>`);
  if (links.length) parts.push(`<p>\n      ${links.join('\n      &nbsp;·&nbsp;\n      ')}\n    </p>`);
  return `<footer class="site-footer">
  <div class="footer-inner">
    ${parts.join('\n    ')}
  </div>
</footer>`;
}

export function pageShell({ root, title, description, body, menu = false, footer = {} }) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}">
<link rel="icon" href="${root}assets/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="${root}assets/css/style.css">
</head>
<body>

${siteHeader(root, { menu })}

${body}

${siteFooter(root, footer)}

<script src="${root}assets/js/i18n.js"></script>
<script src="${root}assets/js/nav.js"></script>
</body>
</html>
`;
}

// ---------------------------------------------------------------------------
// library home  (/index.html)
// ---------------------------------------------------------------------------

export function libraryPage(books) {
  const cards = books
    .map((b) => {
      const meta = [plain(b.author), b.chapters?.length ? `${b.chapters.length} ch.` : ''].filter(Boolean).join(' · ');
      return `  <a class="chapter-card book-card" href="books/${esc(b.slug)}/index.html">
    ${meta ? `<span class="num">${esc(meta)}</span>` : ''}
    ${block('h3', b.title)}
    ${b.description ? block('p', firstParagraph(b.description)) : ''}
  </a>`;
    })
    .join('\n\n');

  const body = `<section class="hero">
  <p class="chapter-kicker" data-i18n="library.kicker">Reader</p>
  <h1 data-i18n="library.title">Library</h1>
  <p data-i18n="library.lead">Choose a book to start reading. Chapters are shown in the language of the source, and where a translation exists you can switch languages from the top bar.</p>
</section>

${books.length ? `<h2 class="chapter-list-heading" data-i18n="library.books">Books</h2>

<div class="chapter-list">
${cards}
</div>` : '<p class="empty-note" data-i18n="library.empty">No books yet.</p>'}`;

  return pageShell({
    root: '',
    title: 'Library',
    description: 'A multilingual reader for online books.',
    body,
    footer: { notice: { i18nKey: 'footer.library-notice' } },
  });
}

function firstParagraph(v) {
  const cut = (s) => String(s).split(/\n{2,}/)[0].trim();
  if (!isI18n(v)) return cut(v);
  return Object.fromEntries(Object.entries(v).map(([k, s]) => [k, cut(s)]));
}

// ---------------------------------------------------------------------------
// book index  (/books/<slug>/index.html)
// ---------------------------------------------------------------------------

export function bookFooter(book) {
  const f = book.footer || {};
  const notice =
    f.notice ?? (book.mode === 'auto' ? { i18nKey: 'footer.auto' } : null);
  return { notice, links: f.links || [] };
}

/**
 * Chapters with a `part` path (["In Practice", "2D Game"]) form a tree of parts; a chapter
 * whose title names the part that follows it ("Design Patterns Revisited" then its patterns)
 * becomes that part's heading link instead of a card of its own.
 */
export function chapterTree(chapters) {
  const root = { children: [] };
  for (const c of chapters) {
    let node = root;
    for (const name of c.part || []) {
      const last = node.children[node.children.length - 1];
      if (last?.isPart && plain(last.name) === plain(name)) node = last;
      else if (last && !last.isPart && plain(last.title) === plain(name)) {
        node.children[node.children.length - 1] = { isPart: true, name, chapter: last, children: [] };
        node = node.children[node.children.length - 1];
      } else {
        node.children.push({ isPart: true, name, children: [] });
        node = node.children[node.children.length - 1];
      }
    }
    node.children.push(c);
  }
  return root.children;
}

function chapterCard(c, i) {
  const num = c.num ?? String(i + 1).padStart(2, '0');
  return `  <a class="chapter-card" href="${esc(c.file)}">
    <span class="num">${esc(num)}</span>
    ${block('h3', c.title)}
    ${c.summary ? block('p', c.summary) : ''}
  </a>`;
}

function renderTree(nodes, chapters, depth = 0) {
  const count = (n) => (n.isPart ? (n.chapter ? 1 : 0) + n.children.reduce((s, k) => s + count(k), 0) : 1);
  return nodes
    .map((n) => {
      if (!n.isPart) return chapterCard(n, chapters.indexOf(n));
      const title = n.chapter
        ? `<a class="part-title" href="${esc(n.chapter.file)}"><span class="num">${esc(n.chapter.num ?? '')}</span> ${inline(n.name)}</a>`
        : `<span class="part-title">${inline(n.name)}</span>`;
      return `<details class="part part-depth-${depth}" open>
  <summary>${title}<span class="part-count">${count(n)}</span></summary>
  <div class="part-body">
${renderTree(n.children, chapters, depth + 1)}
  </div>
</details>`;
    })
    .join('\n\n');
}

export function bookIndexPage(book) {
  const root = '../../';
  const chapters = book.chapters || [];
  const tree = chapters.some((c) => c.part?.length);
  const cards = tree ? renderTree(chapterTree(chapters), chapters) : chapters.map(chapterCard).join('\n\n');

  const links = (book.links || [])
    .map((l) => `<a href="${esc(l.href)}" target="_blank" rel="noopener">${inline(l.label)}</a>`)
    .join(' &nbsp;·&nbsp; ');

  const body = `<section class="hero">
  ${book.author ? `<p class="chapter-kicker">${esc(plain(book.author))}</p>` : ''}
  ${block('h1', book.title)}
  ${paragraphs(book.description)}
  ${links ? `<p>${links}</p>` : ''}
</section>

<h2 class="chapter-list-heading" ${t('book.chapters')}</h2>

<div class="chapter-list${tree ? ' chapter-tree' : ''}">
${cards}
</div>`;

  return pageShell({
    root,
    title: `${plain(book.title)} — Library`,
    description: plain(firstParagraph(book.description || '')) || `${plain(book.title)}${book.author ? ' by ' + plain(book.author) : ''}`,
    body,
    footer: bookFooter(book),
  });
}

// ---------------------------------------------------------------------------
// auto-generated chapter  (/books/<slug>/chapters/NN-*.html)
// ---------------------------------------------------------------------------

export function renderBlocks(blocks) {
  const ids = new Set();
  const toc = []; // {level, id, text}
  const rewrite = (html) => html.replace(/(["'])asset:/g, '$1../images/');
  let inNote = false;
  const out = blocks.map((b) => {
    // the source page (PDF books), so a block can be compared with the original
    const src = b.page || (b.pos?.page != null ? b.pos.page + 1 : null);
    // (and for formulas, tables and figures where on that page: PDF user space, bottom,top)
    const at = b.pos && b.type !== 'paragraph' ? ` data-pos="${Math.round(b.pos.y0)},${Math.round(b.pos.y1)}"` : '';
    const dp = src ? ` data-page="${src}"${at}` : '';
    switch (b.type) {
      // a boxed note ("Important", "Warning"): an aside around the blocks between the markers
      case 'callout-start': {
        const close = inNote ? '</aside>\n' : '';
        inNote = true;
        return `${close}<aside class="callout callout-${esc(b.kind || 'note')}">`;
      }
      case 'callout-title':
        return `<p class="callout-title">${esc(b.text)}</p>`;
      case 'callout-end':
        if (!inNote) return '';
        inNote = false;
        return '</aside>';
      case 'heading': {
        const id = uniqueId(slugify(b.text, 'section'), ids);
        if (b.level <= 3) toc.push({ level: b.level, id, text: b.text });
        return `<h${b.level} id="${id}"${dp}>${esc(b.text)}</h${b.level}>`;
      }
      case 'paragraph':
        return `<p${dp}>${rewrite(b.html)}</p>`;
      case 'list': {
        const tag = b.ordered ? 'ol' : 'ul';
        return `<${tag}>\n${b.items.map((i) => `  <li>${rewrite(i)}</li>`).join('\n')}\n</${tag}>`;
      }
      case 'code':
        return `<pre${dp}><code>${esc(b.text)}</code></pre>`;
      case 'image': {
        const dims = b.width && b.height ? ` width="${b.width}" height="${b.height}"` : '';
        const cap = b.caption ? `\n  <figcaption class="figure-caption">${rewrite(b.caption)}</figcaption>` : '';
        const label = b.label ? `\n  <div class="figure-label">${esc(b.label)}</div>` : '';
        const cls = b.math ? 'table-wrap figure-math' : 'table-wrap figure-img';
        if (b.panels?.length) {
          // a figure of several panels side by side, one caption for all of them
          const panel = (p) => {
            const d = p.width && p.height ? ` width="${p.width}" height="${p.height}"` : '';
            // (panels share the row in proportion to their own widths: a two-graph panel stays twice as wide)
            return `${p.newRow ? '\n    <div class="figure-row-break"></div>' : ''}\n    <div class="figure-panel"${p.width ? ` style="flex-grow:${p.width}"` : ''}><img src="../images/${esc(p.file)}" alt="${esc(p.alt || b.alt || '')}"${d} loading="lazy">${p.label ? `<div class="figure-label">${esc(p.label)}</div>` : ''}</div>`;
          };
          return `<figure class="${cls} figure-group"${dp}>\n  <div class="figure-panels">${[...b.panels, b].map(panel).join('')}\n  </div>${cap}\n</figure>`;
        }
        return `<figure class="${cls}"${dp}>\n  <img src="../images/${esc(b.file)}" alt="${esc(b.alt || '')}"${dims} loading="lazy">${label}${cap}\n</figure>`;
      }
      case 'html':
        return `<div class="table-wrap"${dp}>${rewrite(b.html)}</div>`;
      case 'math':
        return `<div class="math-display"${dp} role="math" aria-label="${esc(b.alt || '')}">${b.html}</div>`;
      case 'toc':
        return `<ul class="toc-list">\n${b.entries.map((e) => `  <li class="toc-l${e.level || 1}">${e.href ? `<a href="${esc(e.href)}">${esc(e.text)}</a>` : esc(e.text)}</li>`).join('\n')}\n</ul>`;
      case 'footnotes':
        return `<div class="footnotes">\n${b.items
          .map((f) => `  <p id="${esc(f.id)}"><sup>${esc(f.n)}</sup> ${rewrite(f.html)}${f.referenced ? ` <a class="footnote-back" href="#ref-${esc(f.id)}" aria-label="Back to text">↩</a>` : ''}</p>`)
          .join('\n')}\n</div>`;
      default:
        return '';
    }
  });
  if (inNote) out.push('</aside>');
  return { html: out.filter(Boolean).join('\n'), toc };
}

/**
 * Link the entries of a printed table of contents to the chapter pages and section headings
 * they name. `chapters` are the IR chapters, `entries` their {file} in the same order (files are
 * "chapters/NN-x.html", so links between chapter pages are sibling links). Heading ids are made
 * exactly as renderBlocks makes them. Mutates the toc blocks (entry.href).
 */
export function resolveTocLinks(chapters, entries) {
  const norm = (s) => String(s).toLowerCase().replace(/&/g, 'and').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const NUM = /^\s*(?:chapter\s+|appendix\s+)?(\d+(?:\.\d+)*|[A-Z](?:\.\d+)+)(?=[\s.:])\.?\s*/i;
  const num = (s) => (String(s).match(NUM) || [])[1] || null;
  const rest = (s) => norm(String(s).replace(NUM, ''));
  const byNum = new Map();
  const byTitle = new Map();
  const add = (map, key, target) => key && !map.has(key) && map.set(key, target);
  chapters.forEach((c, i) => {
    const file = entries[i].file.split('/').pop();
    const target = { chapter: i, file, id: null, title: rest(c.title) };
    add(byTitle, rest(c.title), target);
    add(byNum, num(c.title), target);
    const ids = new Set();
    for (const b of c.blocks) {
      if (b.type !== 'heading') continue;
      const t = { chapter: i, file, id: uniqueId(slugify(b.text, 'section'), ids), title: rest(b.text) };
      add(byNum, num(b.text), t);
      add(byTitle, rest(b.text), t);
    }
  });
  chapters.forEach((c, i) => {
    for (const b of c.blocks) {
      if (b.type !== 'toc') continue;
      for (const e of b.entries) {
        const n = num(e.text);
        const r = rest(e.text);
        const byN = n ? byNum.get(n) : null;
        // (appendices are lettered in the contents, "A License", but not in their own title)
        const t = (byN && byN.title === r ? byN : null) || byTitle.get(r) || byN || byTitle.get(rest(e.text.replace(/^\s*[A-Z]\s+(?=\p{Lu})/u, '')));
        if (!t) continue;
        e.href = (t.chapter === i ? '' : t.file) + (t.id ? '#' + t.id : t.chapter === i ? '#top' : '');
      }
    }
  });
}

function renderToc(toc) {
  if (!toc.length) return '';
  let html = '<ul>\n';
  let open = false;
  toc.forEach((t, i) => {
    if (t.level === 2) {
      if (open) html += '</ul></li>\n';
      open = false;
      const next = toc[i + 1];
      html += `<li><a href="#${t.id}">${esc(t.text)}</a>`;
      if (next && next.level === 3) {
        html += '\n<ul>\n';
        open = true;
      } else html += '</li>\n';
    } else {
      html += `  <li><a href="#${t.id}">${esc(t.text)}</a></li>\n`;
    }
  });
  if (open) html += '</ul></li>\n';
  return html + '</ul>';
}

export function chapterPage(book, chapter, entry, prev, next) {
  const root = '../../../';
  const { html, toc } = renderBlocks(chapter.blocks);
  const num = entry.num;
  const bookTitle = plain(book.title);

  const pagerLink = (target, role) => {
    const label = role === 'prev' ? 'pager.prev' : 'pager.next';
    if (target) {
      return `<a href="${esc(target.file.replace(/^chapters\//, ''))}"${role === 'next' ? ' class="pager-next"' : ''}>
          <span class="pager-label" ${t(label)}</span>
          <span>${esc(plain(target.title))}</span>
        </a>`;
    }
    return `<a href="../index.html"${role === 'next' ? ' class="pager-next"' : ''}>
          <span class="pager-label" ${t('pager.contents')}</span>
          <span>${esc(bookTitle)}</span>
        </a>`;
  };

  const body = `<div class="page">
  <aside class="sidebar">
    <a class="toc-book-label" href="../index.html">${esc(bookTitle)}</a>
    <a class="toc-chapter-label" href="#top">${esc(num)} · ${esc(plain(chapter.title))}</a>
    ${toc.length ? `<h2 ${t('nav.toc')}</h2>\n    <nav>\n      ${renderToc(toc)}\n    </nav>` : ''}
  </aside>

  <main>
    <article id="top">
      <p class="chapter-kicker"><a href="../index.html" style="text-decoration:none">${esc(bookTitle)}</a> · ${(entry.part || []).map((p) => `${inline(p)} · `).join('')}${esc(num)}</p>
      <h1>${esc(plain(chapter.title))}</h1>

      <div lang="${esc(book.lang || 'en')}">
${html}
      </div>

      <nav class="chapter-pager">
        ${pagerLink(prev, 'prev')}
        ${pagerLink(next, 'next')}
      </nav>
    </article>
  </main>
</div>`;

  return pageShell({
    root,
    title: `${plain(chapter.title)} — ${bookTitle}`,
    description: `${plain(chapter.title)} — ${bookTitle}${book.author ? ', ' + plain(book.author) : ''}`,
    body,
    menu: true,
    footer: bookFooter(book),
  });
}
