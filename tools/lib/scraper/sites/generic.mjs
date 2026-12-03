/**
 * Fallback profile for any site. Everything can be pinned with CSS selectors (saved in
 * book.json → scrape.selectors, so a re-scrape needs no flags):
 *
 *   toc      element(s) whose links, in document order, are the chapters
 *   content  the article body on each chapter page
 *   title    the chapter title on each chapter page
 *   remove   extra elements to strip from the body (comma-separated)
 *
 * Without selectors it guesses: the TOC is the navigation-like block (nav, aside, *toc*,
 * *sidebar*, *menu*, lists) holding the most links into the start page's folder; the body is
 * the article/main/#content-like element with the most paragraph text.
 */
export const name = 'generic';

export const match = () => true;

export const defaults = {};

const sameSite = (a, b) => a.hostname.replace(/^www\./, '') === b.hostname.replace(/^www\./, '');

export function book(doc, url) {
  const meta = (n) => doc.querySelector(`meta[name="${n}"], meta[property="${n}"]`)?.getAttribute('content')?.trim();
  const siteTitle = meta('og:site_name') || (doc.querySelector('title')?.text || '').split(/\s+[|–—·»-]\s+/).pop().trim() || url.hostname;
  return {
    title: siteTitle,
    author: meta('author') || '',
    lang: (doc.querySelector('html')?.getAttribute('lang') || '').slice(0, 2).toLowerCase() || undefined,
    description: meta('description') || meta('og:description') || '',
    links: [{ label: { en: 'Original website', ja: '元のウェブサイト', vi: 'Trang web gốc' }, href: url.href }],
    footer: {
      notice: {
        en: `Unofficial offline reader copy of ${url.hostname}, scraped automatically. Formatting may differ from the original; all content belongs to its authors — refer to the original site for the authoritative version.`,
        ja: `${url.hostname} を自動取得した非公式のオフライン閲覧用コピーです。体裁は原文と異なる場合があります。内容の権利は著者に帰属します。正確な内容は元サイトをご参照ください。`,
        vi: `Bản đọc ngoại tuyến không chính thức của ${url.hostname}, được tải tự động. Định dạng có thể khác bản gốc; toàn bộ nội dung thuộc về tác giả — vui lòng xem trang gốc để có nội dung chính xác.`,
      },
    },
  };
}

function linksIn(els, url) {
  const seen = new Set();
  const out = [];
  for (const el of els)
    for (const a of el.querySelectorAll('a[href]')) {
      const raw = a.getAttribute('href');
      if (!raw || raw.startsWith('#') || /^(mailto|javascript|tel):/i.test(raw)) continue;
      let u;
      try {
        u = new URL(raw, url);
      } catch {
        continue;
      }
      u.hash = '';
      if (!/^https?:$/.test(u.protocol) || !sameSite(u, url)) continue;
      if (/\.(pdf|zip|png|jpe?g|gif|svg|mp4|tar|gz|7z|exe)$/i.test(u.pathname)) continue;
      if (seen.has(u.href)) continue;
      seen.add(u.href);
      const title = a.text.replace(/\s+/g, ' ').trim();
      if (title) out.push({ url: u.href, title, part: partOf(a, el) });
    }
  return out;
}

const tagName = (n) => (n?.nodeType === 1 ? (n.rawTagName || '').toLowerCase() : '');
const squash = (s) => s.replace(/\s+/g, ' ').trim();

/** Label of a list item that holds a sub-list: its own link, else its own text before the sub-list. */
function itemLabel(li) {
  let text = '';
  for (const c of li.childNodes) {
    const t = tagName(c);
    if (t === 'ul' || t === 'ol') break;
    if (t === 'a') return squash(c.text);
    text += c.text;
  }
  return squash(text);
}

/**
 * Where a TOC link sits in the TOC's tree, as a path of part names: the labels of the list items
 * it is nested in, led by the heading just before its outermost list (`<h3>Part I</h3><ul>…`).
 */
function partOf(a, root) {
  const lis = [];
  let outer = null;
  for (let n = a.parentNode; n && n !== root; n = n.parentNode) {
    const t = tagName(n);
    if (t === 'li') lis.push(n);
    if (t === 'ul' || t === 'ol') outer = n;
    if (!n.parentNode) return []; // not inside root
  }
  const path = lis.slice(1).reverse().map(itemLabel).filter(Boolean);
  // a heading right before the outermost list names the group
  if (!outer) return path;
  let prev = outer.previousElementSibling;
  while (prev && !/^h[1-6]$/.test(tagName(prev)) && !['ul', 'ol', 'a', 'li'].includes(tagName(prev)) && !prev.querySelector('a')) prev = prev.previousElementSibling;
  if (prev && /^h[1-6]$/.test(tagName(prev)) && squash(prev.text)) path.unshift(squash(prev.text));
  return path;
}

export function toc(doc, url, cfg = {}) {
  if (cfg.toc) return linksIn(doc.querySelectorAll(cfg.toc), url);
  const base = url.pathname.replace(/[^/]*$/, '');
  const inFolder = (l) => new URL(l.url).pathname.startsWith(base) && new URL(l.url).href !== url.href;
  const candidates = doc.querySelectorAll('nav, aside, [role="navigation"], [class*="toc"], [id*="toc"], [class*="sidebar"], [id*="sidebar"], [class*="menu"], [id*="menu"], [class*="contents"], ol, ul');
  let best = null;
  for (const el of candidates) {
    const links = linksIn([el], url).filter(inFolder);
    if (links.length >= 2 && (!best || links.length > best.links.length)) best = { el, links };
  }
  if (best) {
    // the busiest block is often a wrapper that also holds prev/next or site navigation: step down
    // to the tightest element inside it that still has nearly all of its chapter links
    let tight = best;
    for (const el of best.el.querySelectorAll('ol, ul, nav, div, section')) {
      const links = linksIn([el], url).filter(inFolder);
      if (links.length >= 0.8 * best.links.length && links.length < tight.links.length) tight = { el, links };
    }
    return tight.links;
  }
  return linksIn([content(doc, cfg) || doc], url).filter(inFolder);
}

export function content(doc, cfg = {}) {
  if (cfg.content) return doc.querySelector(cfg.content);
  const score = (el) => el.querySelectorAll('p').reduce((n, p) => n + p.text.trim().length, 0) + el.querySelectorAll('pre').length * 200;
  const candidates = doc.querySelectorAll('article, main, [role="main"], #content, .content, #main, .main, .post, .entry-content, .post-content, .article, .markdown-body, .document, .body');
  const best = candidates.map((el) => ({ el, s: score(el) })).sort((a, b) => b.s - a.s)[0];
  return best && best.s > 200 ? best.el : doc.querySelector('body');
}

export function title(doc, cfg = {}) {
  if (cfg.title) return doc.querySelector(cfg.title)?.text.replace(/\s+/g, ' ').trim();
  const h1 = content(doc, cfg)?.querySelector('h1') || doc.querySelector('h1');
  if (h1) return h1.text.replace(/\s+/g, ' ').trim();
  return (doc.querySelector('title')?.text || '').split(/\s+[|–—·»-]\s+/)[0].trim();
}

export const remove = [
  'nav',
  'footer',
  'form',
  '[role="navigation"]',
  '[class*="breadcrumb"]',
  '[class*="share"]',
  '[class*="comment"]',
  '[class*="advert"]',
  '[id*="advert"]',
  '.ads',
  '.ad',
  '[aria-hidden="true"]',
  '.headerlink',
  '.anchor',
];

export const inline = {};
export const callouts = {};
