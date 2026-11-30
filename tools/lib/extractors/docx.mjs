/**
 * DOCX extractor (Word / Google Docs "Download as .docx").
 * Uses mammoth for Word -> semantic HTML, then splits that HTML into chapters
 * at the highest heading level that occurs at least twice (Heading 1, else 2…).
 */
import fs from 'node:fs';
import mammoth from 'mammoth';
import { parse } from 'node-html-parser';
import { detectLang, sha256, titleFromFilename } from '../util.mjs';

export const extensions = ['.docx'];

const MIME_EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/svg+xml': 'svg', 'image/webp': 'webp' };

export async function extract(file, opts = {}) {
  const buffer = fs.readFileSync(file);
  const assets = new Map(); // hash -> {name, data}
  const warnings = [];

  const result = await mammoth.convertToHtml(
    { buffer },
    {
      styleMap: ["p[style-name='Title'] => h1.doc-title:fresh", "p[style-name='Subtitle'] => p.doc-subtitle:fresh"],
      convertImage: mammoth.images.imgElement(async (image) => {
        const data = await image.read();
        const hash = sha256(data);
        if (!assets.has(hash)) {
          const ext = MIME_EXT[image.contentType] || 'bin';
          assets.set(hash, { name: `img-${String(assets.size + 1).padStart(3, '0')}.${ext}`, data });
        }
        // `asset:NAME` markers are rewritten to the book's images/ folder by the renderer
        return { src: `asset:${assets.get(hash).name}` };
      }),
    },
  );
  for (const m of result.messages) if (m.type === 'warning' && !/Unrecognised paragraph style/.test(m.message)) warnings.push(m.message);

  const root = parse(result.value);
  const nodes = root.childNodes.filter((n) => n.nodeType === 1 || (n.nodeType === 3 && n.text.trim()));

  let title = '';
  const top = [];
  for (const n of nodes) {
    if (n.nodeType === 3) {
      top.push({ tag: 'p', node: n, html: n.text });
      continue;
    }
    if (n.tagName === 'H1' && n.classNames?.includes('doc-title')) {
      title = n.text.trim();
      continue;
    }
    top.push({ tag: n.tagName.toLowerCase(), node: n, html: n.outerHTML });
  }

  // Chapter level = shallowest heading level present at least twice (fallback: once).
  const count = (lvl) => top.filter((t) => t.tag === `h${lvl}`).length;
  let chapterLevel = [1, 2, 3].find((l) => count(l) >= 2) || [1, 2, 3].find((l) => count(l) >= 1) || null;

  const chapters = [];
  let current = null;
  const startChapter = (t) => {
    current = { title: t, blocks: [] };
    chapters.push(current);
  };
  if (!chapterLevel || top[0]?.tag !== `h${chapterLevel}`) startChapter(null);

  for (const t of top) {
    if (chapterLevel && t.tag === `h${chapterLevel}`) {
      startChapter(t.node.text.trim());
      continue;
    }
    const block = toBlock(t, chapterLevel);
    if (block) current.blocks.push(block);
  }

  // Name the untitled lead-in chapter, drop empties.
  const lang = opts.lang || detectLang(root.text);
  const FRONT = { en: 'Front matter', vi: 'Phần mở đầu', ja: '前付' }[lang] || 'Front matter';
  const out = chapters
    .filter((c) => c.blocks.length)
    .map((c) => ({ title: c.title || FRONT, blocks: c.blocks }));

  if (!title) title = titleFromFilename(file);
  return { title, author: '', lang, strategy: chapterLevel ? `h${chapterLevel}` : 'single', chapters: out, assets: [...assets.values()], warnings };
}

function toBlock(t, chapterLevel) {
  const { tag, node } = t;
  if (/^h[1-6]$/.test(tag)) {
    const lvl = Number(tag[1]);
    const rel = chapterLevel ? lvl - chapterLevel + 2 : lvl + 1;
    return { type: 'heading', level: Math.min(4, Math.max(2, rel)), text: node.text.trim() };
  }
  if (tag === 'p') {
    const img = node.querySelector?.('img');
    const text = node.text.trim();
    if (img && !text) {
      const src = img.getAttribute('src') || '';
      if (src.startsWith('asset:')) return { type: 'image', file: src.slice(6), alt: img.getAttribute('alt') || '' };
    }
    if (!text && !img) return null;
    if (img) return { type: 'html', html: node.outerHTML };
    return { type: 'paragraph', html: node.innerHTML.trim() };
  }
  if (tag === 'ul' || tag === 'ol') {
    const items = node.querySelectorAll(':scope > li').map((li) => li.innerHTML.trim());
    return items.length ? { type: 'list', ordered: tag === 'ol', items } : null;
  }
  if (tag === 'table' || tag === 'blockquote') return { type: 'html', html: t.html };
  const text = node.text?.trim();
  return text ? { type: 'paragraph', html: node.innerHTML?.trim() || text } : null;
}
