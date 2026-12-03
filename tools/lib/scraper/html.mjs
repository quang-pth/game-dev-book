/**
 * Web page HTML -> IR blocks (the same Block types the PDF/DOCX extractors emit, see
 * ../extractors/index.mjs), so scraped chapters render through layout.mjs like any other.
 *
 * The walker is deliberately forgiving: real pages nest blocks inside <p> (`<p><ul>`,
 * `<p><div class="ad">`), wrap everything in anonymous <div>s and mix custom tags in. Inline
 * content accumulates into a paragraph until a block element shows up; containers are
 * recursed into; everything else is dropped.
 *
 * LaTeX written for MathJax/KaTeX (`\( … \)`, `\[ … \]`, `$$ … $$`, <script type="math/tex">,
 * pre-rendered .katex spans) is turned into MathML here, so pages need no math script at runtime.
 */
import temml from 'temml';
import { renderBlocks } from '../layout.mjs';
import { escapeHtml as esc } from '../util.mjs';

const BLOCK = new Set(
  'address article aside blockquote center dd details dialog div dl dt fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 header hgroup hr li main nav ol p pre section summary table tbody td tfoot th thead tr ul video audio iframe img picture canvas object embed noscript'.split(' '),
);
const DROP = new Set('script style noscript template button input select textarea form svg canvas object embed link meta iframe'.split(' '));
const INLINE_KEEP = { strong: 'strong', b: 'strong', em: 'em', i: 'em', cite: 'em', dfn: 'em', u: 'em', mark: 'mark', sup: 'sup', sub: 'sub', s: 's', del: 's', small: 'small' };
const INLINE_CODE = new Set(['code', 'kbd', 'samp', 'tt', 'var']);

const textOf = (html) => html.replace(/<[^>]+>/g, '').replace(/&nbsp;|&#160;/g, ' ').replace(/\s+/g, ' ').trim();

// ---------------------------------------------------------------------------
// math
// ---------------------------------------------------------------------------

function mathml(tex, display, ctx) {
  try {
    return temml.renderToString(tex.trim(), { displayMode: display, throwOnError: true, trust: false, strict: false });
  } catch (e) {
    ctx.warn(`math not converted (${e.message.split('\n')[0]}): ${tex.trim().slice(0, 80)}`);
    return display ? `<pre><code>${esc(tex.trim())}</code></pre>` : `<code>${esc(tex.trim())}</code>`;
  }
}

// \[ … \]  $$ … $$  (display)   \( … \)  (inline)
const MATH_RE = /\\\[([\s\S]+?)\\\]|\$\$([\s\S]+?)\$\$|\\\(([\s\S]+?)\\\)/g;

/** Split plain text into [{text}|{math, display}] pieces. */
function splitMath(text) {
  const out = [];
  let last = 0;
  for (const m of text.matchAll(MATH_RE)) {
    if (m.index > last) out.push({ text: text.slice(last, m.index) });
    out.push(m[3] != null ? { math: m[3], display: false } : { math: m[1] ?? m[2], display: true });
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push({ text: text.slice(last) });
  return out;
}

// ---------------------------------------------------------------------------
// helpers on node-html-parser elements
// ---------------------------------------------------------------------------

const tagOf = (n) => (n.nodeType === 1 ? (n.rawTagName || '').toLowerCase() : '');
const hasBlock = (el) => el.childNodes.some((c) => c.nodeType === 1 && (BLOCK.has(tagOf(c)) || hasBlock(c)));
const classOf = (el) => (el.getAttribute?.('class') || '').toLowerCase();

function imgSource(el) {
  const pick = (v) => (v && !/^data:image\/(gif|svg\+xml);base64,R0lGOD/i.test(v) ? v : null);
  // lazy-loading attributes first, then the biggest srcset candidate, then src
  for (const a of ['data-src', 'data-lazy-src', 'data-original', 'data-srcset']) {
    const v = pick(el.getAttribute(a));
    if (v) return v.split(/\s*,\s*/).pop().split(/\s+/)[0];
  }
  const srcset = el.getAttribute('srcset');
  if (srcset) {
    const best = srcset
      .split(/\s*,\s*(?=\S)/)
      .map((s) => s.trim().split(/\s+/))
      .map(([u, w]) => ({ u, w: parseFloat(w) || 1 }))
      .sort((a, b) => b.w - a.w)[0];
    if (best?.u) return best.u;
  }
  return pick(el.getAttribute('src'));
}

// ---------------------------------------------------------------------------
// converter
// ---------------------------------------------------------------------------

/**
 * @param {HTMLElement} root  article body (already cleaned of ads/navigation by the site profile)
 * @param {object} ctx
 *   link(href) -> string            rewritten link target (chapter file or absolute URL)
 *   asset(url, kind) -> string|null  registers a download, returns the images/-relative file
 *   warn(msg)
 *   profile: { inline?: {tag: 'code'|'strong'|'em'|'unwrap'}, callouts?: {tag: kind},
 *              block?(el, tag, api) -> Block[]|null }
 *   videos: boolean
 */
export function htmlToBlocks(root, ctx) {
  const profile = ctx.profile || {};
  const levels = root.querySelectorAll('h1,h2,h3,h4,h5,h6').map((h) => Number(tagOf(h)[1]));
  const minLevel = levels.length ? Math.min(...levels) : 2;

  // ---- inline ----
  const inlineText = (text, onDisplay) =>
    splitMath(text)
      .map((p) => {
        if (p.text != null) return esc(p.text);
        if (p.display && onDisplay) {
          onDisplay(p.math);
          return '';
        }
        return mathml(p.math, p.display, ctx);
      })
      .join('');

  function inline(node, onDisplay) {
    if (node.nodeType === 3) return inlineText(node.text, onDisplay);
    if (node.nodeType !== 1) return '';
    const tag = tagOf(node);
    if (DROP.has(tag)) {
      if (tag === 'script' && /math\/tex/.test(node.getAttribute('type') || ''))
        return mathml(node.text, /mode=display/.test(node.getAttribute('type')), ctx);
      return '';
    }
    const cls = classOf(node);
    if (/\bkatex\b/.test(cls) && !/katex-(html|mathml)/.test(cls)) {
      const tex = node.querySelector('annotation[encoding="application/x-tex"]');
      if (tex) return mathml(tex.text, /katex-display/.test(cls), ctx);
    }
    if (tag === 'math') {
      if (node.childNodes.some((c) => c.nodeType === 1)) return node.outerHTML; // real MathML
      // (a <math> tag wrapping TeX source: "<math>$$v = M v$$</math>")
      const tex = node.text;
      return /\\\[|\$\$|\\\(/.test(tex) ? inlineText(tex, onDisplay) : tex.trim() ? mathml(tex, node.getAttribute('display') === 'block', ctx) : '';
    }
    const inner = () => node.childNodes.map((c) => inline(c, onDisplay)).join('');
    const mapped = profile.inline?.[tag];
    if (mapped === 'unwrap') return inner();
    if (mapped === 'code' || (!mapped && INLINE_CODE.has(tag))) return `<code>${esc(node.text)}</code>`;
    if (mapped === 'strong' || mapped === 'em') return `<${mapped}>${inner()}</${mapped}>`;
    if (tag === 'br') return '<br>';
    if (tag === 'a') {
      const href = node.getAttribute('href');
      const body = inner();
      if (!href || href.startsWith('javascript:') || !textOf(body)) return body;
      return `<a href="${esc(ctx.link(href))}">${body}</a>`;
    }
    if (tag === 'img') {
      const file = ctx.asset(imgSource(node), 'image');
      return file ? `<img src="asset:${esc(file)}" alt="${esc(node.getAttribute('alt') || '')}" style="display:inline;vertical-align:middle;max-height:1.4em">` : '';
    }
    if (INLINE_KEEP[tag]) {
      const body = inner();
      return textOf(body) ? `<${INLINE_KEEP[tag]}>${body}</${INLINE_KEEP[tag]}>` : body;
    }
    return inner();
  }

  // inline content of a list item / table cell, keeping nested lists, code and paragraphs
  function rich(el) {
    let html = '';
    for (const c of el.childNodes) {
      const tag = tagOf(c);
      if (tag === 'ul' || tag === 'ol') html += `<${tag}>${c.querySelectorAll(':scope > li').map((li) => `<li>${rich(li)}</li>`).join('')}</${tag}>`;
      else if (tag === 'pre') html += `<pre><code>${esc(codeText(c))}</code></pre>`;
      else if (tag === 'p' || tag === 'div') html += (html && textOf(html) ? '<br>' : '') + rich(c);
      else if (tag === 'img' || tag === 'picture') {
        const img = tag === 'img' ? c : c.querySelector('img');
        const file = img && ctx.asset(imgSource(img), 'image');
        if (file) html += `<img src="asset:${esc(file)}" alt="${esc(img.getAttribute('alt') || '')}" style="max-width:100%;height:auto">`;
      } else html += inline(c);
    }
    return html.trim();
  }

  const codeText = (pre) => {
    // <br> inside <pre> is a line break; everything else contributes its text
    const walk = (n) => (n.nodeType === 3 ? n.text : tagOf(n) === 'br' ? '\n' : n.childNodes.map(walk).join(''));
    return walk(pre).replace(/^\s*\n/, '').replace(/\s+$/, '');
  };

  // ---- blocks ----
  const blocks = [];
  let buf = '';
  const flush = () => {
    const html = buf.replace(/^(\s|<br>)+|(\s|<br>)+$/g, '').trim();
    buf = '';
    if (textOf(html) || /<(img|math)\b/.test(html)) blocks.push({ type: 'paragraph', html });
  };
  const display = (tex) => {
    flush();
    blocks.push({ type: 'math', html: mathml(tex, true, ctx), alt: tex.trim() });
  };

  const imageBlock = (img, extra = {}) => {
    const src = imgSource(img);
    const w = Number(img.getAttribute('width')) || 0;
    const h = Number(img.getAttribute('height')) || 0;
    if (w && h && w <= 2 && h <= 2) return null; // tracking pixels
    const file = ctx.asset(src, 'image');
    if (!file) return null;
    return { type: 'image', file, alt: (img.getAttribute('alt') || '').trim(), ...extra };
  };

  const api = { blocks, flush, walk: (el) => walk(el), inline, rich, imageBlock, mathml: (t, d) => mathml(t, d, ctx) };

  function walk(node) {
    for (const child of node.childNodes) {
      if (child.nodeType === 3) {
        // (evaluate first: a display formula inside flushes `buf` while the piece is being built)
        const piece = inlineText(child.text, display);
        buf += piece;
        continue;
      }
      if (child.nodeType !== 1) continue;
      const tag = tagOf(child);

      const custom = profile.block?.(child, tag, api);
      if (custom) {
        flush();
        blocks.push(...custom);
        continue;
      }

      const kind = profile.callouts?.[tag] || (['div', 'aside', 'section', 'blockquote', 'p'].includes(tag) && /\b(admonition|callout|note|tip|warning|caution|important|info-?box)\b/.test(classOf(child)) && !/\bfootnote/.test(classOf(child)) ? (/\b(warning|caution|danger|important)\b/.test(classOf(child)) ? 'warning' : 'note') : null);
      if (kind && (hasBlock(child) || textOf(child.text))) {
        flush();
        blocks.push({ type: 'callout-start', kind });
        walk(child);
        flush();
        blocks.push({ type: 'callout-end' });
        continue;
      }

      if (DROP.has(tag) && tag !== 'iframe' && !(tag === 'script' && /math\/tex/.test(child.getAttribute('type') || ''))) continue;
      if (!BLOCK.has(tag) && !hasBlock(child)) {
        const piece = inline(child, display);
        buf += piece;
        continue;
      }
      flush();
      switch (tag) {
        case 'h1':
        case 'h2':
        case 'h3':
        case 'h4':
        case 'h5':
        case 'h6': {
          const text = child.text.replace(/\s+/g, ' ').replace(/[¶#§]\s*$/, '').trim();
          if (text) blocks.push({ type: 'heading', level: Math.min(4, Math.max(2, 2 + Number(tag[1]) - minLevel)), text });
          break;
        }
        case 'pre': {
          const text = codeText(child);
          if (text.trim()) blocks.push({ type: 'code', text });
          break;
        }
        case 'ul':
        case 'ol': {
          const items = child.querySelectorAll(':scope > li').map(rich).filter((h) => textOf(h) || /<img/.test(h));
          if (items.length) blocks.push({ type: 'list', ordered: tag === 'ol', items });
          break;
        }
        case 'dl': {
          const rows = child.childNodes.filter((c) => c.nodeType === 1).map((c) => (tagOf(c) === 'dt' ? `<dt><strong>${rich(c)}</strong></dt>` : `<dd>${rich(c)}</dd>`));
          if (rows.length) blocks.push({ type: 'html', html: `<dl>${rows.join('')}</dl>` });
          break;
        }
        case 'table': {
          const rows = child.querySelectorAll('tr').filter((tr) => tr.closest('table') === child);
          const body = rows
            .map((tr) => {
              const cells = tr.childNodes.filter((c) => ['td', 'th'].includes(tagOf(c)));
              return `<tr>${cells
                .map((c) => {
                  const t = tagOf(c);
                  const span = ['colspan', 'rowspan'].map((a) => (c.getAttribute(a) ? ` ${a}="${Number(c.getAttribute(a)) || 1}"` : '')).join('');
                  return `<${t}${span}>${rich(c)}</${t}>`;
                })
                .join('')}</tr>`;
            })
            .join('\n');
          if (body) blocks.push({ type: 'html', html: `<table>\n${body}\n</table>` });
          break;
        }
        case 'blockquote': {
          const inner = htmlToBlocks(child, ctx);
          if (inner.length) blocks.push({ type: 'html', html: `<blockquote>${renderBlocks(inner).html.replace(/(["'])\.\.\/images\//g, '$1asset:')}</blockquote>` });
          break;
        }
        case 'figure': {
          const imgs = child.querySelectorAll('img');
          const cap = child.querySelector('figcaption');
          if (!imgs.length || child.querySelector('pre, table')) {
            walk(child);
            flush();
            break;
          }
          const pics = imgs.map((i) => imageBlock(i)).filter(Boolean);
          if (!pics.length) break;
          const last = pics[pics.length - 1];
          if (cap && textOf(rich(cap))) {
            last.caption = rich(cap);
            if (!last.alt) last.alt = textOf(last.caption);
          }
          if (pics.length > 1) last.panels = pics.slice(0, -1);
          blocks.push(last);
          break;
        }
        case 'img': {
          const b = imageBlock(child);
          if (b) blocks.push(b);
          break;
        }
        case 'picture': {
          const img = child.querySelector('img');
          const b = img && imageBlock(img);
          if (b) blocks.push(b);
          break;
        }
        case 'video':
        case 'audio': {
          const src = child.getAttribute('src') || child.querySelector('source')?.getAttribute('src');
          const poster = child.getAttribute('poster') || (child.querySelector('img') && imgSource(child.querySelector('img')));
          const file = ctx.videos && src ? ctx.asset(src, 'video') : null;
          if (file) {
            const p = poster ? ctx.asset(poster, 'image') : null;
            const w = Number(child.getAttribute('width')) || 0;
            blocks.push({
              type: 'html',
              html: `<${tag} controls preload="metadata"${child.hasAttribute('loop') ? ' loop' : ''} src="asset:${esc(file)}"${p ? ` poster="asset:${esc(p)}"` : ''} style="display:block;margin:0 auto;max-width:100%;height:auto"${w ? ` width="${w}"` : ''}></${tag}>`,
            });
          } else {
            const fallback = child.querySelector('img');
            const b = fallback && imageBlock(fallback);
            if (b) blocks.push(b);
            if (src) blocks.push({ type: 'paragraph', html: `▶ <a href="${esc(ctx.link(src))}">${tag === 'audio' ? 'Audio' : 'Video'}</a>` });
          }
          break;
        }
        case 'iframe': {
          const src = child.getAttribute('src') || child.getAttribute('data-src');
          if (src && !/doubleclick|googlesyndication|ads?[./]/.test(src)) blocks.push({ type: 'paragraph', html: `▶ <a href="${esc(ctx.link(src))}">${esc(child.getAttribute('title') || 'Embedded content')}</a>` });
          break;
        }
        case 'hr':
          break;
        default:
          // containers: div, p, section, li-less wrappers, details, …
          walk(child);
          flush();
      }
    }
  }

  walk(root);
  flush();

  // drop callouts that ended up empty
  return blocks.filter((b, i) => !(b.type === 'callout-start' && blocks[i + 1]?.type === 'callout-end') && !(b.type === 'callout-end' && blocks[i - 1]?.type === 'callout-start'));
}
