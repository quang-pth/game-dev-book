/**
 * Hand fixes for auto-ingested books: `books/<slug>/fixes/*.json`.
 *
 * Parsing a PDF is heuristic; some formulas, tables and listings come out unreadable. Instead of
 * hand-editing generated chapter pages (wiped on every re-ingest), a fix file says which block
 * to replace and with what. Fixes are applied to the extracted blocks on every ingest, and a
 * change to any fix file triggers a re-ingest of that book.
 *
 *   {
 *     "fixes": [
 *       // which block — one of:
 *       //   "image": "p342-101.png"           an image block (or a panel of one) by file name
 *       //   "text":  "Table 5.1 Recursive"    the one block whose text contains this
 *       //   ("type": "html" narrows "text" to one block type; "nth": 2 picks among several matches)
 *       // what to put there — one of:
 *       //   "tex":   "Y(t) = …"               display formula (LaTeX → MathML via temml); "\\tag{5.17}" numbers it
 *       //   "html":  "<table>…</table>"        block HTML (tables …)
 *       //   "paragraph": "…"                   a paragraph (inline HTML)
 *       //   "code":  "…"                       a code listing
 *       //   "drop":  true                      remove the block
 *       //   "replace": [["from", "to"], …]     edit the block's own HTML/text in place
 *       //   "crop":  {"page": 478, "box": [x0, y0, x1, y1]}
 *       //                                      the figure (all its panels) becomes one picture
 *       //                                      re-cut from that PDF page; box = fractions of the
 *       //                                      page, from the top left (labels the parser left out)
 *       //   ("after": "…" adds a paragraph right after the new block)
 *       // In "html", "paragraph" and "replace" values, \( … \) becomes inline MathML.
 *       { "image": "p342-101.png", "tex": "\\mathbf{Y}(t) = …" }
 *     ]
 *   }
 */
import fs from 'node:fs';
import path from 'node:path';
import temml from 'temml';
import { sha256 } from './util.mjs';

const fixFiles = (bookDir) => {
  const dir = path.join(bookDir, 'fixes');
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => path.join(dir, f));
};

/** A fingerprint of the book's fix files ('' when it has none). */
export function fixesHash(bookDir) {
  const files = fixFiles(bookDir);
  if (!files.length) return '';
  return sha256(Buffer.concat(files.flatMap((f) => [Buffer.from(path.basename(f)), fs.readFileSync(f)])));
}

export function loadFixes(bookDir) {
  return fixFiles(bookDir).flatMap((f) => {
    const data = JSON.parse(fs.readFileSync(f, 'utf8'));
    return (Array.isArray(data) ? data : data.fixes || []).map((fix) => ({ ...fix, from: path.basename(f) }));
  });
}

export function texToMathml(tex, display) {
  return temml.renderToString(tex.trim(), { displayMode: display, throwOnError: true, trust: false, strict: false });
}

const inlineMath = (html) => html.replace(/\\\(([\s\S]+?)\\\)/g, (_, tex) => texToMathml(tex, false));

const textOf = (b) =>
  [b.text, b.html, b.alt, b.caption, ...(b.items || [])]
    .filter((x) => typeof x === 'string')
    .join(' ')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ');

const norm = (s) => s.replace(/\s+/g, ' ').trim();

function matches(b, fix) {
  if (fix.type && b.type !== fix.type) return false;
  if (fix.image) return b.type === 'image' && (b.file === fix.image || (b.panels || []).some((p) => p.file === fix.image));
  if (fix.text) return textOf(b).includes(norm(fix.text));
  return false;
}

function replacement(b, fix) {
  // (keep where it came from, so the review tool can still show the original next to it)
  const keep = { ...(b.page ? { page: b.page } : b.pos ? { page: b.pos.page + 1 } : {}), ...(b.pos ? { pos: b.pos } : {}) };
  if (fix.drop) return null;
  if (fix.crop) {
    if (!fix.crop.file) throw new Error('crop not rendered (source is not a PDF?)');
    const { file, width, height } = fix.crop;
    return { type: 'image', file, width, height, alt: b.alt || '', ...(b.caption ? { caption: b.caption } : {}), ...keep };
  }
  if (fix.tex != null) return { type: 'math', html: texToMathml(fix.tex, true), alt: fix.tex, ...keep };
  if (fix.html != null) return { type: 'html', html: inlineMath(fix.html), ...keep };
  if (fix.paragraph != null) return { type: 'paragraph', html: inlineMath(fix.paragraph), ...keep };
  if (fix.code != null) return { type: 'code', text: fix.code, ...keep };
  if (fix.replace) {
    const out = { ...b };
    for (const [from, to] of fix.replace) {
      const key = ['html', 'text', 'caption'].find((k) => typeof out[k] === 'string' && out[k].includes(from));
      if (!key) throw new Error(`"${from}" not found in the block`);
      out[key] = out[key].split(from).join(key === 'text' ? to : inlineMath(to));
    }
    return out;
  }
  throw new Error('nothing to put in its place (tex / html / paragraph / code / drop / replace / crop)');
}

/** "after": a paragraph to put right after the replacement (text that was lost with the block). */
const after = (b, fix) => (fix.after ? [{ type: 'paragraph', html: inlineMath(fix.after), ...(b.page ? { page: b.page } : {}) }] : []);

/**
 * Apply the fixes to the extracted chapters in place. Returns warnings for fixes that matched
 * nothing (or too much), so a parser change that moves a block is noticed.
 */
export function applyFixes(chapters, fixes) {
  const warnings = [];
  let applied = 0;
  for (const fix of fixes) {
    const what = fix.image || fix.text;
    const hits = [];
    chapters.forEach((c, ci) => c.blocks.forEach((b, bi) => matches(b, fix) && hits.push([ci, bi])));
    const pick = fix.nth ? hits[fix.nth - 1] : hits.length === 1 ? hits[0] : null;
    if (!pick) {
      warnings.push(`fix ${fix.from} "${String(what).slice(0, 60)}": ${hits.length ? `${hits.length} matching blocks (add "nth")` : 'no matching block'}`);
      continue;
    }
    const [ci, bi] = pick;
    try {
      const b = chapters[ci].blocks[bi];
      // a panel of a figure group (a formula picture that was taken for panel (a)): only that
      // panel is replaced; the new block goes before the rest of the figure
      if (fix.image && b.file !== fix.image && !fix.crop) {
        const panel = b.panels.find((p) => p.file === fix.image);
        const nb = replacement({ ...b, file: panel.file, panels: undefined, caption: undefined, alt: panel.alt }, fix);
        b.panels = b.panels.filter((p) => p !== panel);
        if (!b.panels.length) delete b.panels;
        chapters[ci].blocks.splice(bi, 0, ...(nb ? [nb] : []), ...after(nb || b, fix));
        applied++;
        continue;
      }
      const nb = replacement(b, fix);
      chapters[ci].blocks.splice(bi, 1, ...(nb ? [nb] : []), ...after(nb || b, fix));
      applied++;
    } catch (e) {
      warnings.push(`fix ${fix.from} "${String(what).slice(0, 60)}": ${e.message}`);
    }
  }
  return { applied, warnings };
}

/**
 * Render the "crop" fixes from the PDF: each gets `crop.file`, its display size, and an asset
 * ({name, data}) for the images folder.
 */
export async function renderCrops(sourceFile, fixes) {
  const crops = fixes.filter((f) => f.crop);
  if (!crops.length || !/\.pdf$/i.test(sourceFile)) return [];
  const { openDocument } = await import('./extractors/pdf.mjs');
  const doc = await openDocument(sourceFile);
  const assets = [];
  for (const fix of crops) {
    const { page: n, box } = fix.crop;
    const page = await doc.getPage(n);
    const base = page.getViewport({ scale: 1 });
    const scale = Math.min(3, 3600 / Math.max(base.width, base.height));
    const vp = page.getViewport({ scale });
    const [x0, y0, x1, y1] = box;
    const sx = Math.round(vp.width * x0), sy = Math.round(vp.height * y0);
    const sw = Math.round(vp.width * (x1 - x0)), sh = Math.round(vp.height * (y1 - y0));
    const { canvas, context } = doc.canvasFactory.create(sw, sh);
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, sw, sh);
    context.translate(-sx, -sy);
    await page.render({ canvasContext: context, canvas, viewport: vp }).promise;
    const name = `fix-p${n}-${box.map((v) => Math.round(v * 1000)).join('-')}.png`;
    Object.assign(fix.crop, { file: name, width: Math.round((sw / scale) * 1.5), height: Math.round((sh / scale) * 1.5) });
    assets.push({ name, data: await canvas.encode('png') });
  }
  return assets;
}
