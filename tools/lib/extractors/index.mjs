/**
 * Extractor registry.
 *
 * An extractor turns one source file into the common intermediate
 * representation (IR) that the renderer understands:
 *
 *   {
 *     title:    string,
 *     author:   string,
 *     lang:     'en' | 'ja' | 'vi' | ...,
 *     chapters: [{ title, blocks: Block[] }],
 *     assets:   [{ name, data: Buffer }],   // images, written to <book>/images/
 *     warnings: string[]
 *   }
 *
 *   Block = { type: 'heading',   level: 2|3|4, text }
 *         | { type: 'paragraph', html }          // inline HTML: <strong> <em> <code> <a> <sup> <sub>
 *         | { type: 'list',      ordered, items: [html] }
 *         | { type: 'code',      text }
 *         | { type: 'image',     file, width, height, alt }   // file ∈ assets[].name
 *         | { type: 'html',      html }          // pre-sanitised block HTML (tables, quotes…)
 *         | { type: 'toc',       entries: [{ text, level }] }       // a printed table of contents (page numbers dropped)
 *         | { type: 'footnotes', items: [{ id, n, html, referenced }] } // rendered at the end of the chapter
 *
 * To support a new format: add a module here that exports
 *   `extensions` (array like ['.epub']) and `async extract(file, opts)`,
 * then list it in EXTRACTORS below. Nothing else needs to change.
 */
import path from 'node:path';
import * as pdf from './pdf.mjs';
import * as docx from './docx.mjs';

export const EXTRACTORS = [pdf, docx];

export const SUPPORTED_EXTENSIONS = EXTRACTORS.flatMap((e) => e.extensions);

export function extractorFor(file) {
  const ext = path.extname(file).toLowerCase();
  return EXTRACTORS.find((e) => e.extensions.includes(ext)) || null;
}

// ---------------------------------------------------------------------------
// Post-processing shared by every format
// ---------------------------------------------------------------------------

// "Figure 1.2: …", "Fig. 3 – …", "Listing 4.1 …", "Hình 2: …", "図1.1 …", "表 2：…"
const CAPTION_RE =
  /^\s*(?:figure|fig\.?|listing|diagram|chart|illustration|table|hình(?:\s+ảnh)?|bảng|sơ\s+đồ|biểu\s+đồ|図|表|图|圖)\s*[0-9IVX]+(?:[.\-–][0-9A-Za-z]+)*(?:\s*[:：.\-–—)]\s*|\s*$|[\s　])/i;

const textOf = (html) =>
  html
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();

const isCaption = (b) => b?.type === 'paragraph' && CAPTION_RE.test(textOf(b.html)) && textOf(b.html).length <= 300;

/**
 * Move "Figure N: …" / "Table N: …" paragraphs that sit right after (else right
 * before) an image into that image's `caption`, and use it as alt text.
 * Mutates and returns `blocks`.
 */
export function attachCaptions(blocks) {
  const drop = new Set();
  // sub-figure labels printed under each picture of a set ("(a)", "(b)"), or in one row under
  // pictures set side by side ("(a)   (b)"): each picture gets its own label
  blocks.forEach((b, i) => {
    if (b.type !== 'paragraph') return;
    const labels = textOf(b.html).trim().match(/\(([a-h]|[ivx]{1,4})\)/g);
    if (!labels || textOf(b.html).replace(/\(([a-h]|[ivx]{1,4})\)/g, '').trim()) return;
    const pics = blocks.slice(Math.max(0, i - labels.length), i);
    if (pics.length !== labels.length || pics.some((p) => p.type !== 'image' || p.label)) return;
    pics.forEach((p, k) => (p.label = labels[k]));
    drop.add(b);
  });
  blocks = blocks.filter((b) => !drop.has(b));
  drop.clear();
  blocks.forEach((b, i) => {
    if (b.type !== 'image' || b.caption) return;
    const next = blocks[i + 1];
    const prev = blocks[i - 1];
    const cap = isCaption(next) && !drop.has(next) ? next : isCaption(prev) && !drop.has(prev) && blocks[i - 2]?.type !== 'image' ? prev : null;
    if (!cap) return;
    b.caption = cap.html;
    if (!b.alt) b.alt = textOf(cap.html);
    drop.add(cap);
  });
  return blocks.filter((b) => !drop.has(b));
}
