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
 *         | { type: 'callout-start', kind? } | { type: 'callout-title', text } | { type: 'callout-end' }
 *                                                  // a boxed note around the blocks between (see callouts.mjs)
 *
 * To support a new format: add a module here that exports
 *   `extensions` (array like ['.epub']) and `async extract(file, opts)`,
 * then list it in EXTRACTORS below. Nothing else needs to change.
 */
import path from 'node:path';
import * as pdf from './pdf.mjs';
import * as docx from './docx.mjs';

export { normalizeCallouts } from './callouts.mjs';

export const EXTRACTORS = [pdf, docx];

export const SUPPORTED_EXTENSIONS = EXTRACTORS.flatMap((e) => e.extensions);

export function extractorFor(file) {
  const ext = path.extname(file).toLowerCase();
  return EXTRACTORS.find((e) => e.extensions.includes(ext)) || null;
}

// ---------------------------------------------------------------------------
// Post-processing shared by every format
// ---------------------------------------------------------------------------

// "Figure 1.2: …", "Fig. 3 – …", "Listing 4.1 …", "Hình 2: …", "図1.1 …", "表 2：…", appendix "Figure A.3 …"
const CAPTION_RE =
  /^\s*(?:figure|fig\.?|listing|diagram|chart|illustration|table|hình(?:\s+ảnh)?|bảng|sơ\s+đồ|biểu\s+đồ|図|表|图|圖)\s*(?:[0-9IVX]+|[A-Z](?=[.\-–]\d))(?:[.\-–][0-9A-Za-z]+)*(?:\s*[:：.\-–—)]\s*|\s*$|[\s　])/i;

const textOf = (html) =>
  html
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();

// A caption names the figure and goes on with a capitalised description ("Figure 3.7 A scene
// graph …", "Figure 8.5 (a) A tetrahedron. (b) …", "Figure 4: …"); running text that opens with
// a figure reference goes on with a verb ("Figure 2.1 is quite deceptive", "Figure 2.4 (b) is …").
const isCaption = (b) => {
  if (b?.type !== 'paragraph') return false;
  const t = textOf(b.html);
  const m = t.match(CAPTION_RE);
  if (!m || t.length > 1500) return false;
  const after = t.slice(m[0].length).replace(/^\((?:[a-h]|[ivx]{1,4})\)\s*/, '');
  if (/^\p{Ll}/u.test(after)) return false;
  return t.length <= 300 || /[:：]\s*$/.test(m[0]) || /^[\p{Lu}\d(“"]/u.test(after);
};

// the text of a short row of sub-figure labels printed between a picture and its caption
// ("(a) Object in model space   (b) Object in world space", "Directional light  Point light",
// "L = 0   L = 1"); not a sentence
const labelText = (b) => {
  if (!b) return null;
  let t = null;
  if (b.type === 'paragraph') t = textOf(b.html);
  else if (b.type === 'math') t = (b.alt || '').trim();
  else if (b.type === 'list' && b.items.length <= 6)
    // (the row "(c) Open, nonuniform, closed  (d) Open, …" was read as a list item: its own letter
    // is gone, but it is the one before the next label in the row)
    t = b.items
      .map((it, k) => {
        const s = textOf(it);
        const nextLabel = s.match(/\(([b-h])\)/);
        const letter = nextLabel ? String.fromCharCode(nextLabel[1].charCodeAt(0) - 1) : String.fromCharCode(97 + k);
        return (b.ordered ? `(${letter}) ` : '') + s;
      })
      .join('   ');
  if (!t || t.length > 160 || /\b[a-z]+\s+[a-z]+\s+[a-z]+\s+[a-z]+\s+[a-z]+\b/.test(t) || /[.!?]\s*$/.test(t)) return null;
  return t;
};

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
    // a row of sub-figure labels between the picture and its caption becomes the picture's label
    if (!b.label && !isCaption(next) && isCaption(blocks[i + 2]) && !drop.has(blocks[i + 2]) && labelText(next)) {
      b.label = labelText(next);
      drop.add(next);
      b.caption = blocks[i + 2].html;
      if (!b.alt) b.alt = textOf(b.caption);
      drop.add(blocks[i + 2]);
      b.captionBelow = true;
      return;
    }
    const cap = isCaption(next) && !drop.has(next) ? next : isCaption(prev) && !drop.has(prev) && blocks[i - 2]?.type !== 'image' ? prev : null;
    if (!cap) return;
    b.caption = cap.html;
    // (the caption's next part began a line with "(b)" and was read as a numbered list item:
    // "Figure 2.2 (a) … right-handed …" + "1. A geometric illustration of the left-handed …")
    const after = blocks[blocks.indexOf(cap) + 1];
    const letters = textOf(cap.html).match(/\(([a-g])\)/g);
    if (after?.type === 'list' && after.ordered && after.items.length <= 3 && letters?.length) {
      let c = letters[letters.length - 1].charCodeAt(1);
      // (an item may hold the next labels itself, in order: "… y-axis. (c) A … x-axis.")
      const inner = after.items.flatMap((it) => (textOf(it).match(/\(([a-h])\)/g) || []).map((m) => m.charCodeAt(1)));
      if (inner.every((x, k) => x === c + 1 + after.items.length + k)) {
        b.caption += after.items.map((it) => ` (${String.fromCharCode(++c)}) ${it}`).join('');
        drop.add(after);
      }
    }
    if (!b.alt) b.alt = textOf(b.caption);
    b.captionBelow = cap === next;
    drop.add(cap);
  });
  blocks = blocks.filter((b) => !drop.has(b));
  // Panels (a), (b), … of one figure are separate pictures with one caption under the last:
  // the uncaptioned pictures right before a captioned one join it, so the caption covers all.
  drop.clear();
  blocks.forEach((b, i) => {
    if (b.type !== 'image' || !b.caption || !b.captionBelow || b.math) return;
    const free = (p) => p?.type === 'image' && !p.caption && !p.math && !drop.has(p);
    const panels = [];
    for (let j = i - 1; j >= 0; j--) {
      if (free(blocks[j])) panels.unshift(blocks[j]);
      // (a row of labels printed under a panel, between it and the next: "(a) Clamp mode (b) Repeat mode")
      else if (labelText(blocks[j]) && free(blocks[j - 1]) && !blocks[j - 1].label) {
        blocks[j - 1].label = labelText(blocks[j]);
        drop.add(blocks[j]);
      } else break;
    }
    if (!panels.length) return;
    // a panel printed below the one before it (not beside it) starts a new row
    const all = [...panels, b];
    // one row of labels for all of them ("(a) Three supporting points (b) Two supporting
    // points" under the last): each panel gets its own part
    // (row by row: "(a) Open, uniform, closed (b) Open, uniform, not closed" under the second of
    // a pair goes half to the first)
    all.forEach((p, k) => {
      if (!p.label) return;
      const parts = p.label.split(/(?=\([a-h]\)\s*)/).map((s) => s.trim()).filter(Boolean);
      if (parts.length < 2 || k + 1 < parts.length || !parts.every((s) => /^\([a-h]\)/.test(s))) return;
      const group = all.slice(k + 1 - parts.length, k + 1);
      if (group.slice(0, -1).some((g) => g.label)) return;
      group.forEach((g, i) => (g.label = parts[i]));
    });
    // a lone "(a)" read under the last picture (whose own "(b)" is inside its image) belongs to
    // the panel with that letter
    const lone = /^\(([a-h])\)$/.exec(b.label || '');
    const at = lone ? lone[1].charCodeAt(0) - 97 : -1;
    if (at >= 0 && at < panels.length && panels.every((p) => !p.label)) {
      panels[at].label = b.label;
      delete b.label;
    }
    const newRow = (p, k) => k > 0 && !!p.pos && !!all[k - 1].pos && (p.pos.page !== all[k - 1].pos.page || p.pos.y1 < all[k - 1].pos.y0 || p.pos.y0 > all[k - 1].pos.y1);
    b.panels = panels.map((p, k) => ({ file: p.file, width: p.width, height: p.height, alt: p.alt || textOf(b.caption), label: p.label, ...(newRow(p, k) ? { newRow: true } : {}) }));
    if (newRow(b, all.length - 1)) b.newRow = true;
    // (the group covers its panels on the page of the first: kept for comparing with the original)
    const on = all.filter((p) => p.pos && p.pos.page === all[0].pos?.page).map((p) => p.pos);
    if (on.length) b.pos = { page: on[0].page, y0: Math.min(...on.map((p) => p.y0)), y1: Math.max(...on.map((p) => p.y1)) };
    panels.forEach((p) => drop.add(p));
  });
  for (const b of blocks) {
    delete b.captionBelow;
  }
  blocks = blocks.filter((b) => !drop.has(b));
  // a figure set in the middle of a sentence: "… using the" | figure | "formula for c leads to"
  // — the lowercase rest goes back to its paragraph
  for (let i = 0; i < blocks.length; i++) {
    const a = blocks[i];
    if (a.type !== 'paragraph' || /[.!?:;]["”’)]?$/.test(textOf(a.html).trim())) continue;
    let j = i + 1;
    while (blocks[j]?.type === 'image') j++;
    const b = blocks[j];
    if (j === i + 1 || b?.type !== 'paragraph' || !/^[a-z]/.test(textOf(b.html).trim())) continue;
    a.html += ' ' + b.html;
    blocks.splice(j, 1);
  }
  return blocks;
}
