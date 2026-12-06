// Assemble the hand-written chapter pages of an original engine-internals book
// (e.g. books/cocos-engine-internals/) from body fragments, then run static checks.
//
// usage: node tools/engine-book/assemble.mjs <slug> [stem ...]
//
// Inputs, all inside books/<slug>/:
//   book.json            title, footer, chapters[] {file, num, title, summary, part?, meta?}
//   src/<stem>/NN.html   body fragments of chapter "chapters/<stem>.html", joined in name order
//   book.css             per-book stylesheet (copy it from books/cocos-engine-internals/)
// Output: chapters/<stem>.html for every chapter that has fragments (or only the stems given).
//
// Kicker ("Chapter 1 · Appendix A") is derived from num; the meta description is
// chapter.meta (string) if present, else chapter.summary.en.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cols } from './lib.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const [slug, ...want] = process.argv.slice(2);
if (!slug) { console.error('usage: node tools/engine-book/assemble.mjs <slug> [stem ...]'); process.exit(1); }
const bookDir = path.join(repo, 'books', slug);
const book = JSON.parse(fs.readFileSync(path.join(bookDir, 'book.json'), 'utf8'));
const LANGS = ['en', 'ja', 'vi'];
const tri = (v) => (typeof v === 'string' ? { en: v, ja: v, vi: v } : v);
const esc = (s) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

const span = (o, tag = 'span') => LANGS.map((l, i) =>
  `<${tag} data-lang="${l}"${i === 0 ? ' class="lang-active"' : ''}>${tri(o)[l]}</${tag}>`).join('');

function kicker(num) {
  const [ch, app] = String(num).split('.');
  if (!app) return { en: `Chapter ${ch}`, ja: `第${ch}章`, vi: `Chương ${ch}` };
  if (/^[A-Z]$/.test(app)) return { en: `Chapter ${ch} · Appendix ${app}`, ja: `第${ch}章 · 付録 ${app}`, vi: `Chương ${ch} · Phụ lục ${app}` };
  return { en: `Chapter ${num}`, ja: `第${num}章`, vi: `Chương ${num}` };
}

function toc(body) {
  // <hN id="x"><span class="sec-num">1.3</span>...</hN>, N = 2..4, nested by level
  const re = /<h([234]) id="([^"]+)"><span class="sec-num">([^<]+)<\/span>(.*?)<\/h\1>/gs;
  const items = [...body.matchAll(re)].map((m) => ({ lvl: +m[1], id: m[2], num: m[3], inner: m[4].trim() }));
  const pad = (d) => '  '.repeat(4 + d * 2);
  let html = '<ul>\n';
  let depth = 0;
  items.forEach((it, i) => {
    const d = it.lvl - 2;
    while (depth > d) { html += pad(depth) + '</ul></li>\n'; depth--; }
    const link = `<a href="#${it.id}"><span class="toc-num">${it.num}</span>${it.inner}</a>`;
    const next = items[i + 1];
    if (next && next.lvl > it.lvl) { html += pad(d) + `<li>${link}\n` + pad(d + 1) + '<ul>\n'; depth = d + 1; }
    else html += pad(d) + `<li>${link}</li>\n`;
  });
  while (depth > 0) { html += pad(depth) + '</ul></li>\n'; depth--; }
  return html + '      </ul>';
}

const home = { en: 'Book home', ja: '本の目次', vi: 'Trang chủ sách' };
function pagerLink(c, kind) {
  const cls = kind === 'next' ? ' class="pager-next"' : '';
  if (!c) return `        <a href="../index.html"${cls}>
          <span class="pager-label" data-i18n="pager.contents">Contents</span>
          ${span(home)}
        </a>`;
  const t = tri(c.title);
  return `        <a href="${path.basename(c.file)}"${cls}>
          <span class="pager-label" data-i18n="pager.${kind}">${kind === 'next' ? 'Next' : 'Previous'}</span>
          ${span({ en: `${c.num} · ${t.en}`, ja: `${c.num} · ${t.ja}`, vi: `${c.num} · ${t.vi}` })}
        </a>`;
}

function footer() {
  const f = book.footer || {};
  const notice = f.notice ? LANGS.map((l, i) => `    <p data-lang="${l}"${i === 0 ? ' class="lang-active"' : ''}>${tri(f.notice)[l]}</p>`).join('\n') + '\n' : '';
  const links = (f.links || []).map((k) => `      <a href="${k.href}" target="_blank" rel="noopener">${span(k.label)}</a>\n      &nbsp;·&nbsp;\n`).join('');
  return `${notice}    <p>
${links}      <a href="../../../index.html" data-i18n="footer.library">Back to the library</a>
    </p>`;
}

function page(c, prev, next, body) {
  const title = tri(c.title);
  const desc = c.meta || tri(c.summary || c.title).en;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${c.num} ${title.en} — ${tri(book.title).en}</title>
<meta name="description" content="${esc(desc.replace(/<[^>]+>/g, ''))}">
<link rel="icon" href="../../../assets/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="../../../assets/css/style.css">
<link rel="stylesheet" href="../book.css">
</head>
<body>

<header class="site-header">
  <a class="site-header__brand" href="../../../index.html">
    <svg width="26" height="26" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <rect x="2" y="4" width="7" height="7" rx="1.2" fill="currentColor" opacity="0.85"/>
      <rect x="15" y="4" width="7" height="7" rx="1.2" fill="currentColor" opacity="0.55"/>
      <rect x="2" y="15" width="7" height="7" rx="1.2" fill="currentColor" opacity="0.55"/>
      <rect x="15" y="15" width="7" height="7" rx="1.2" fill="currentColor" opacity="0.85"/>
    </svg>
    <span class="site-header__title" data-i18n="site.title">Library</span>
  </a>
  <button class="menu-toggle" aria-label="Toggle menu" aria-expanded="false">
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <path d="M3 6h18M3 12h18M3 18h18" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
    </svg>
  </button>
  <div class="lang-switch" role="group" aria-label="Language">
    <button type="button" data-set-lang="en" aria-pressed="true">EN</button>
    <button type="button" data-set-lang="ja" aria-pressed="false">日本語</button>
    <button type="button" data-set-lang="vi" aria-pressed="false">Tiếng Việt</button>
  </div>
</header>

<div class="page">
  <aside class="sidebar">
    <a class="toc-book-label" href="../index.html">${span(book.title)}</a>
    <a class="toc-chapter-label" href="#top">${c.num} · ${span(title)}</a>
    <h2 data-i18n="nav.toc">On this page</h2>
    <nav>
      ${toc(body)}
    </nav>
  </aside>

  <main>
    <article id="top">
      <p class="chapter-kicker"><a href="../index.html" style="text-decoration:none">${span(kicker(c.num))}</a></p>
      <h1><span class="sec-num">${c.num}</span>${span(title)}</h1>

${body.trim()}

      <nav class="chapter-pager">
${pagerLink(prev, 'prev')}
${pagerLink(next, 'next')}
      </nav>
    </article>
  </main>
</div>

<footer class="site-footer">
  <div class="footer-inner">
${footer()}
  </div>
</footer>

<script src="../../../assets/js/i18n.js"></script>
<script src="../../../assets/js/nav.js"></script>
</body>
</html>
`;
}

// ---- static checks on the body ----

function check(name, body, html) {
  const problems = [];
  for (const t of ['div', 'section', 'figure', 'figcaption', 'pre', 'code', 'ul', 'ol', 'li', 'p', 'table', 'tr', 'svg', 'g', 'dl', 'dt', 'dd', 'span', 'aside', 'nav', 'a', 'h2', 'h3', 'h4', 'strong', 'em', 'b', 'blockquote']) {
    const o = (html.match(new RegExp('<' + t + '(?=[\\s>])[^>]*>', 'g')) || []).length;
    const cl = (html.match(new RegExp('</' + t + '>', 'g')) || []).length;
    if (o !== cl) problems.push(`<${t}> open ${o} close ${cl}`);
  }
  for (const m of body.matchAll(/<pre[^>]*>([\s\S]*?)<\/pre>/g)) {
    const inner = m[1].replace(/^<code[^>]*>/, '').replace(/<\/code>$/, '');
    if (/<(?!\/?(code|span|b|em|strong)\b)/.test(inner)) problems.push('unescaped < in pre: ' + inner.slice(0, 60).replace(/\s+/g, ' '));
    for (const line of inner.split('\n')) {
      const txt = line.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
      if (cols(txt) > 72) problems.push(`pre line ${cols(txt)} cols > 72: ${txt.trim().slice(0, 50)}`);
    }
  }
  const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
  const dup = ids.filter((x, i) => ids.indexOf(x) !== i);
  if (dup.length) problems.push('duplicate ids: ' + [...new Set(dup)].join(', '));
  for (const m of html.matchAll(/href="#([^"]+)"/g)) if (!ids.includes(m[1])) problems.push('dangling #' + m[1]);
  for (const m of body.matchAll(/href="([^"#:]+\.html)(#[^"]*)?"/g)) {
    if (!fs.existsSync(path.join(bookDir, 'chapters', m[1]))) problems.push('link to missing page ' + m[1]);
  }
  // language parity: every EN element needs a VI one, and a JA one unless it falls back
  const n = (re) => (body.match(re) || []).length;
  const en = n(/data-lang="en"/g), vi = n(/data-lang="vi"/g), ja = n(/data-lang="ja"/g), fb = n(/ja-fallback/g);
  if (en !== vi) problems.push(`data-lang count: en ${en} vs vi ${vi}`);
  if (ja && ja !== en) problems.push(`data-lang count: en ${en} vs ja ${ja}`);
  if (!ja && fb !== en) problems.push(`no Japanese, but only ${fb} of ${en} EN elements have ja-fallback`);
  if (ja && fb) problems.push(`page has Japanese but ${fb} elements still have ja-fallback`);
  const tags = [...body.matchAll(/<[a-z]+\b[^>]*data-lang="[^"]*"[^>]*>/g)].map((m) => m[0]);
  const activeOther = tags.filter((t) => /data-lang="(ja|vi)"/.test(t) && /\blang-active\b/.test(t)).length;
  const enInactive = tags.filter((t) => /data-lang="en"/.test(t) && !/\blang-active\b/.test(t)).length;
  if (activeOther) problems.push(`${activeOther} JA/VI elements carry lang-active (only EN should)`);
  if (enInactive) problems.push(`${enInactive} EN elements lack lang-active`);
  const langs = ja ? 'EN+JA+VI' : 'EN+VI (JA falls back to EN)';
  console.log(`${name} [${langs}]: ${problems.length ? '\n  ' + problems.join('\n  ') : 'OK'}`);
  return problems.length;
}

const chapters = book.chapters || [];
let bad = 0, done = 0;
chapters.forEach((c, i) => {
  const stem = path.basename(c.file, '.html');
  if (want.length && !want.includes(stem)) return;
  const dir = path.join(bookDir, 'src', stem);
  if (!fs.existsSync(dir)) { if (want.length) console.log(`${stem}: no fragments in src/${stem}/`); return; }
  const parts = fs.readdirSync(dir).filter((f) => f.endsWith('.html')).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  const body = parts.map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n');
  const html = page(c, chapters[i - 1], chapters[i + 1], body);
  fs.mkdirSync(path.join(bookDir, 'chapters'), { recursive: true });
  fs.writeFileSync(path.join(bookDir, c.file), html);
  bad += check(c.file, body, html);
  done++;
});
if (!fs.existsSync(path.join(bookDir, 'book.css'))) console.log('warning: books/' + slug + '/book.css is missing (copy it from books/cocos-engine-internals/)');
console.log(`${done} page(s) written` + (bad ? `, ${bad} problem(s)` : ''));
process.exitCode = bad ? 1 : 0;
