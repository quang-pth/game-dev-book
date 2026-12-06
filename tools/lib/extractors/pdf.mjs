/**
 * PDF extractor — turns a PDF into the common intermediate representation
 * (see extractors/index.mjs) without any native dependency.
 *
 * Pipeline
 *   1. pdf.js text content  -> fragments with position / size / font style
 *   2. fragments            -> lines (column-aware), images extracted as PNG
 *   3. running headers, footers and page numbers are removed
 *   4. chapters are found from: PDF outline -> "Chapter N" headings
 *      -> largest-heading size -> fixed page chunks
 *   5. lines              -> blocks: headings, paragraphs, lists, code, images
 *
 * It is heuristic by nature (PDF has no semantic structure). Known limits:
 * tables come out as plain text lines, vector diagrams are not captured (only
 * embedded bitmaps), footnotes stay inline, text on scanned pages (no text
 * layer) is not recognised.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { encodePng } from '../png.mjs';
import { normalizeCallouts } from './callouts.mjs';
import { detectLang, foldLigatures, sha256, titleFromFilename } from '../util.mjs';

export const extensions = ['.pdf'];

const require = createRequire(import.meta.url);
const PDFJS_DIR = path.dirname(require.resolve('pdfjs-dist/package.json'));
const dirUrl = (name) => pathToFileURL(path.join(PDFJS_DIR, name)).href + '/';

const MONO_RE = /mono|courier|consolas|menlo|inconsolata|lucida\s*console|source\s*code|fira\s*code|cascadia|andale|typewriter|letter\s*gothic/i;
const BOLD_RE = /bold|black|heavy|semibold|demi/i;
const ITALIC_RE = /italic|oblique/i;
const CHAPTER_RE = /^(chapter|chương|part|appendix|phụ lục|phần)\s+([0-9]+|[ivxlc]+)\b|^第\s*[0-9一二三四五六七八九十百]+\s*[章部編]/i;
const BULLET_RE = /^([•◦▪▫●○■□▸▹‣⁃∙·∗‗])\s*(.*)$/;
const DASH_BULLET_RE = /^([-–—*])\s+(\S.*)$/;
const ORDERED_RE = /^(\(?\d{1,3}[.)]|\(?[a-z][.)])\s+(\S.*)$/;
const SENTENCE_END_RE = /[.!?:;。！？”"')\]]\s*$/;

const round = (n, step = 0.5) => Math.round(n / step) * step;
const median = (a) => {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y);
  return s[Math.floor(s.length / 2)];
};
const percentile = (a, p) => {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.floor(s.length * p))];
};
function mode(values) {
  const counts = new Map();
  for (const v of values) counts.set(v, (counts.get(v) || 0) + 1);
  let best = null;
  let bestN = 0;
  for (const [v, n] of counts) if (n > bestN) [best, bestN] = [v, n];
  return best;
}
const norm = (s) => foldLigatures(s).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
// spaces removed too, so letter-spaced display type ("C h a p t e r") still matches its title
const cnorm = (s) => norm(s).replace(/ /g, '');

// ---------------------------------------------------------------------------
// 1 + 2. page reading
// ---------------------------------------------------------------------------

function matMul(m, n) {
  return [
    m[0] * n[0] + m[1] * n[2],
    m[0] * n[1] + m[1] * n[3],
    m[2] * n[0] + m[3] * n[2],
    m[2] * n[1] + m[3] * n[3],
    m[4] * n[0] + m[5] * n[2] + n[4],
    m[4] * n[1] + m[5] * n[3] + n[5],
  ];
}

function fontInfoFor(page, fontName, style) {
  let name = '';
  let bold = false;
  let italic = false;
  let fallback = '';
  let bbox = null;
  let ascent = null;
  try {
    const fo = page.commonObjs.get(fontName);
    name = String(fo?.name || '');
    bold = !!fo?.bold;
    italic = !!fo?.italic;
    fallback = String(fo?.fallbackName || '');
    bbox = fo?.bbox || null;
    ascent = typeof fo?.ascent === "number" ? fo.ascent : null;
  } catch {
    /* font not loaded: fall back on the generic family below */
  }
  const math = MATH_FONT_RE.test(name);
  return {
    script: /(^|\+)(EUSM|EUSB|RSFS)/.test(name),
    icon: /FontAwesome|Font-?Awesome|MaterialIcons|Material-?Symbols|Glyphicons|Octicons|IcoMoon|Ionicons/i.test(name),
    mono: !math && (MONO_RE.test(name) || style?.fontFamily === 'monospace' || fallback === 'monospace'),
    bold: bold || BOLD_RE.test(name),
    italic: italic || ITALIC_RE.test(name) || MATH_ITALIC_RE.test(name),
    math,
    // TeX-style extension fonts (CMEX, MTEX): big operators/delimiters hang below the baseline
    hang: math && !!bbox && bbox[1] < -1000 && (bbox[3] < 150 || (ascent != null && ascent < 0.2) || /(EX|exs?|exa)$/.test(name)),
  };
}
// Script capitals (Euler Script, RSFS) are coded as plain A–Z: 𝒜 … 𝒵
const SCRIPT_HOLES = { B: 'ℬ', E: 'ℰ', F: 'ℱ', H: 'ℋ', I: 'ℐ', L: 'ℒ', M: 'ℳ', R: 'ℛ' };
const toScript = (s) => s.replace(/[A-Z]/g, (c) => SCRIPT_HOLES[c] || String.fromCodePoint(0x1d49c + c.charCodeAt(0) - 65));
// TeX / MathTime / other math fonts (subset prefix "ABCDEF+" allowed)
const MATH_FONT_RE = /(^|\+)(MT(MI|SY|EX)|CM(MI|SY|EX|BSY)|MSAM|MSBM|EUFM|EUSM|LMMath|LatinModernMath|STIX\w*Math|CambriaMath|Cambria-Math|EuclidMath|Mathematical\w*Pi|RMTMI|TeXGyre\w*Math|(px|tx|zx|nx)(sys?|mia?X?|exs?|exa)\b|NewP?TXMI|NewPXMI|lmmi|lmsy|lmex|esint)/i;
const MATH_ITALIC_RE = /(^|\+)(MTMI|CMMI|RMTMI|EuclidMathOne|(px|tx|zx|nx)mia?X?\b|NewP?TXMI|NewPXMI|lmmi)/i;

/**
 * Exact spacing for monospaced text from the content stream. Listings are often set with
 * letter-spacing done by TJ kerning (each glyph nudged ~0.1em); pdf.js turns the slightly
 * larger nudges into spaces ("dbgHelpLock ;", "( cmd , & info )"). From the glyph runs, a
 * space is real only if it is a space glyph or a jump well beyond the run's own tracking.
 * The text items of each monospaced font are then aligned with that truth and their extra
 * spaces dropped. Returns the set of fonts that were corrected.
 */
function fixMonoFromOps(page, ops, items, isMono) {
  if (!ops) return new Set();
  const O = pdfjs.OPS;
  const truth = new Map(); // fontName -> string ('\u0000' between runs)
  let font = null;
  let fontSize = 1;
  let charSpacing = 0;
  for (let i = 0; i < ops.fnArray.length; i++) {
    const fn = ops.fnArray[i];
    const a = ops.argsArray[i];
    if (fn === O.setFont) [font, fontSize] = [a[0], a[1] || 1];
    else if (fn === O.setCharSpacing) charSpacing = a[0];
    else if ((fn === O.showText || fn === O.showSpacedText) && font && isMono(font)) {
      const glyphs = a[0];
      const extras = [];
      let pending = 0;
      let seen = false;
      for (const g of glyphs) {
        if (typeof g === 'number') pending += -g;
        else if (g) {
          if (seen) extras.push(pending);
          pending = 0;
          seen = true;
        }
      }
      const base = extras.length ? median(extras.filter((e) => e < 300)) || 0 : 0;
      let out = '';
      pending = 0;
      seen = false;
      // a space made by widening the glyph before it with character spacing (Tc of about half
      // an em on that one glyph: "for (int r = d - 1;" set as "for"+Tc "(int"+Tc "r"+Tc …)
      const tcSpace = (charSpacing / fontSize) * 1000 >= 300;
      for (const g of glyphs) {
        if (typeof g === 'number') pending += -g;
        else if (g) {
          const u = g.unicode || '';
          if (u === ' ' || g.isSpace) out += ' ';
          else {
            if (seen && pending >= base + 350) out += ' ';
            out += u;
            if (tcSpace) out += ' ';
          }
          pending = 0;
          seen = true;
        }
      }
      truth.set(font, (truth.get(font) || '') + out + '\u0000');
    }
  }
  const fixed = new Set();
  for (const [fontName, t] of truth) {
    const its = items.filter((it) => it.fontName === fontName && it.str && it.str.trim());
    let p = 0;
    let ok = true;
    const next = [];
    for (const it of its) {
      let s = '';
      for (const c of it.str) {
        if (c === ' ') {
          if (t[p] === ' ' || t[p] === '\u0000') {
            s += c;
            p++;
          }
          continue;
        }
        let k = p;
        while (k < t.length && k - p < 4 && t[k] !== c && (t[k] === ' ' || t[k] === '\u0000')) k++;
        if (t[k] !== c) {
          ok = false;
          break;
        }
        p = k + 1;
        s += c;
      }
      if (!ok) break;
      next.push(s);
    }
    if (!ok) continue;
    its.forEach((it, k) => (it.str = next[k]));
    fixed.add(fontName);
  }
  return fixed;
}

/**
 * pdf.js keeps glyphs of one font in one text item even when the text matrix shrinks and lowers
 * them: a subscript set in the same italic font as its base ("t" + "ᵢ", "t < t" + "ᵢ") arrives
 * as "ti" at the base size, and the script is lost. From the content stream, each glyph's size
 * and baseline are known: such items are split into runs of one size and baseline, which the
 * line builder then reads as super/subscripts like any other small raised/lowered fragment.
 * Offsets are taken relative to the item's first glyph (scaled by the item's own size), so a
 * page transform does not matter.
 */
function splitScriptRuns(ops, items) {
  if (!ops) return items;
  const O = pdfjs.OPS;
  const glyphs = new Map(); // fontName -> [{c, x, y, size, adv}]
  let font = null;
  let fontSize = 1;
  let tm = [1, 0, 0, 1, 0, 0];
  let tlm = [1, 0, 0, 1, 0, 0];
  let leading = 0;
  let rise = 0;
  let charSpacing = 0;
  let wordSpacing = 0;
  let hScale = 1;
  const move = (tx, ty) => {
    tlm = [tlm[0], tlm[1], tlm[2], tlm[3], tlm[4] + tx * tlm[0] + ty * tlm[2], tlm[5] + tx * tlm[1] + ty * tlm[3]];
    tm = tlm.slice();
  };
  for (let i = 0; i < ops.fnArray.length; i++) {
    const fn = ops.fnArray[i];
    const a = ops.argsArray[i];
    if (fn === O.beginText) tm = tlm = [1, 0, 0, 1, 0, 0];
    else if (fn === O.setFont) [font, fontSize] = [a[0], a[1]];
    else if (fn === O.setTextMatrix) {
      const m = a.length === 6 ? a : a[0];
      tlm = [m[0], m[1], m[2], m[3], m[4], m[5]];
      tm = tlm.slice();
    } else if (fn === O.moveText) move(a[0], a[1]);
    else if (fn === O.setLeadingMoveText) {
      leading = -a[1];
      move(a[0], a[1]);
    } else if (fn === O.setLeading) leading = a[0];
    else if (fn === O.nextLine) move(0, -leading);
    else if (fn === O.setTextRise) rise = a[0];
    else if (fn === O.setCharSpacing) charSpacing = a[0];
    else if (fn === O.setWordSpacing) wordSpacing = a[0];
    else if (fn === O.setHScale) hScale = a[0] / 100;
    else if ((fn === O.showText || fn === O.showSpacedText) && font) {
      const scale = Math.hypot(tm[2], tm[3]) || 1;
      const list = glyphs.get(font) || [];
      for (const g of a[0]) {
        if (typeof g === 'number') {
          const tx = (-g / 1000) * fontSize * hScale;
          tm = [tm[0], tm[1], tm[2], tm[3], tm[4] + tx * tm[0], tm[5] + tx * tm[1]];
          continue;
        }
        if (!g) continue;
        const adv = ((g.width || 0) / 1000) * fontSize + charSpacing + (g.isSpace ? wordSpacing : 0);
        const x = tm[4];
        const y = tm[5] + rise * tm[3];
        // (a ligature glyph "ff" stands for several letters: spread them over its width, so they
        // do not look like copies printed on top of each other)
        const us = [...(g.unicode || '')];
        us.forEach((c, k) => list.push({ c, x: x + ((adv * hScale * (tm[0] || 1)) / us.length) * k, y, size: fontSize * scale }));
        const tx = adv * hScale;
        tm = [tm[0], tm[1], tm[2], tm[3], tm[4] + tx * tm[0], tm[5] + tx * tm[1]];
      }
      glyphs.set(font, list);
    }
  }

  const out = [];
  const ptr = new Map();
  for (const it of items) {
    const list = it.str && it.str.trim() && it.transform ? glyphs.get(it.fontName) : null;
    if (!list) {
      out.push(it);
      continue;
    }
    // align the item's characters with the font's glyphs (spaces may be pdf.js's own)
    const chars = [...it.str];
    let p = ptr.get(it.fontName) || 0;
    const find = (from) => {
      const hit = [];
      let k = from;
      for (const c of chars) {
        if (c === ' ') {
          hit.push(null);
          if (list[k]?.c === ' ') k++;
          continue;
        }
        while (k < list.length && list[k].c === ' ') k++;
        if (list[k]?.c !== c) return null;
        hit.push(list[k++]);
      }
      return { hit, next: k };
    };
    let m = find(p);
    for (let s = 1; !m && s <= 40 && p + s < list.length; s++) m = find(p + s);
    if (!m) {
      out.push(it);
      continue;
    }
    ptr.set(it.fontName, m.next);
    const real = m.hit.filter(Boolean);
    const big = Math.max(...real.map((g) => g.size));
    // a bold symbol faked by printing the glyph two or three times a hair apart ("θθθ" for a
    // bold θ): keep one copy, in bold
    const drop = new Set();
    const bold = new Set();
    let prevK = -1;
    chars.forEach((c, k) => {
      const g = m.hit[k];
      if (!g) return;
      const pg = prevK >= 0 ? m.hit[prevK] : null;
      if (pg && pg.c === g.c && Math.abs(g.x - pg.x) < 0.08 * g.size && Math.abs(g.y - pg.y) < 0.08 * g.size) {
        drop.add(k);
        bold.add(prevK);
        return;
      }
      prevK = k;
    });
    if (!drop.size && !real.some((g) => g.size < big * 0.9)) {
      out.push(it);
      continue;
    }
    // runs of one size, baseline and weight
    const runs = [];
    chars.forEach((c, k) => {
      if (drop.has(k)) return;
      const g = m.hit[k];
      const b = bold.has(k);
      const last = runs[runs.length - 1];
      if (last && (!g || (Math.abs(g.size - last.g.size) < 0.05 * big && Math.abs(g.y - last.g.y) < 0.05 * big && last.bold === b))) last.str += c;
      else if (g) runs.push({ str: c, g, bold: b });
      else if (last) last.str += c;
      else runs.push({ str: c, g: real[0], bold: false });
    });
    const t = it.transform;
    const itemSize = Math.hypot(t[2], t[3]) || 1;
    const f = itemSize / (m.hit.find(Boolean).size || 1); // text space -> item units
    const g0 = real[0];
    runs.forEach((r, k) => {
      const s = r.g.size * f;
      const x = t[4] + (r.g.x - g0.x) * f;
      const nx = k + 1 < runs.length ? t[4] + (runs[k + 1].g.x - g0.x) * f : t[4] + it.width;
      out.push({ ...it, str: r.str, transform: [s, 0, 0, s, x, t[5] + (r.g.y - g0.y) * f], width: Math.max(0, nx - x), height: s, ...(r.bold ? { overprinted: true } : {}) });
    });
  }
  return out;
}

/**
 * pdf.js inserts spaces into monospaced runs whose glyphs are positioned individually
 * ("G e t P r o f i l e r", "dbgHelpLock ;"). A monospaced run's width tells how many
 * characters it really has: drop the surplus spaces, the least word-like ones first
 * (between single characters / next to punctuation before between two identifiers).
 */
function fixMonoSpacing(frags) {
  const samples = frags.filter((f) => f.mono && f.w > 0 && !/\s/.test(f.str) && [...f.str].length >= 3).map((f) => ({ f, r: f.w / [...f.str].length / f.size }));
  for (const f of frags) {
    if (!f.mono || !/\S \S/.test(f.str)) continue;
    // the same font can be set with different letter-spacing (listing box vs inline code):
    // measure on nearby runs of that font first, then the font on the page, then any mono
    const close = (s) => Math.abs(s.f.y - f.y) <= 6 * f.size;
    const near = samples.filter((s) => s.f.fontName === f.fontName && close(s)).map((s) => s.r);
    const block = samples.filter(close).map((s) => s.r);
    const font = samples.filter((s) => s.f.fontName === f.fontName).map((s) => s.r);
    const r = near.length ? near : block.length ? block : font.length >= 3 ? font : samples.map((s) => s.r);
    if (!r.length) continue;
    const chars = [...f.str];
    const surplus = chars.length - Math.round(f.w / (median(r) * f.size));
    if (surplus <= 0) continue;
    const cands = [];
    chars.forEach((c, i) => {
      if (c !== ' ' || i === 0 || chars[i - 1] === ' ' || chars[i + 1] === ' ' || i === chars.length - 1) return;
      const left = f.str.slice(0, i).split(' ').pop();
      const right = f.str.slice(i + 1).split(' ')[0];
      // (a space between two real words is likelier genuine than one splitting "ta rg et")
      const score = (/^\w{3,}$/.test(left) ? 1 : 0) + (/^\w{3,}$/.test(right) ? 1 : 0);
      cands.push({ i, score });
    });
    cands.sort((a, b) => a.score - b.score || a.i - b.i);
    const drop = new Set(cands.slice(0, surplus).map((c) => c.i));
    f.str = chars.filter((_, i) => !drop.has(i)).join('');
  }
}

// TeX sets "é" as a spacing accent before the letter ("B´ezier", and "B ´ezier" once a line
// break put a space in): put the letter and its accent back together.
const SPACING_ACCENT = { '´': '́', '`': '̀', '¨': '̈' };
function composeAccents(s) {
  return String(s)
    .replace(/(\p{L}) ([´`¨])(?=\p{L})/gu, '$1$2')
    .replace(/([´`¨])(\p{L})/gu, (m, acc, l) => (l + SPACING_ACCENT[acc]).normalize('NFC'));
}

/**
 * Large initial letter ("drop cap") that sits left of the first lines of a paragraph:
 * glue it back onto the front of the first line next to it.
 */
function mergeDropCaps(frags) {
  if (frags.length < 5) return frags;
  const med = median(frags.map((f) => f.size)) || 10;
  const gone = new Set();
  for (const cap of frags) {
    if (cap.str.trim().length !== 1 || !/\p{L}/u.test(cap.str) || cap.size < med * 2.2) continue;
    const target = frags
      .filter(
        (f) =>
          f !== cap &&
          !gone.has(f) &&
          f.size < cap.size * 0.6 &&
          f.x >= cap.x + cap.w - 4 &&
          f.x <= cap.x + cap.w + cap.size * 0.8 &&
          f.y > cap.y + 1 &&
          f.y <= cap.y + cap.size * 0.95,
      )
      .sort((a, b) => b.y - a.y)[0];
    if (!target) continue;
    // a one-letter word ("I use…") is set apart from the rest of the line
    const gap = target.x - (cap.x + cap.w);
    target.str = cap.str + (gap > cap.size * 0.05 && !/^\s/.test(target.str) ? ' ' : '') + target.str;
    target.w += target.x - cap.x;
    target.x = cap.x;
    gone.add(cap);
  }
  return gone.size ? frags.filter((f) => !gone.has(f)) : frags;
}

// MathTime fonts (MTMI*, MTSY*) keep some symbols in control-code slots; read off the rendered
// pages: Δ ℓ ϵ Θ in the italic font, floor/ceiling brackets and ≪ in the symbol font.
const MT_CODES = {
  mi: { 0x05: 'Δ', 0x06: 'ℓ', 0x0c: 'ϵ', 0x11: 'Θ' },
  sy: { 0x0d: '⌊', 0x0e: '⌋', 0x0f: '⌈', 0x10: '⌉', 0x11: '≪' },
};
const NEGATED = { '=': '≠', '<': '≮', '>': '≯', '≡': '≢', '∈': '∉', '≤': '≰', '≥': '≱' };

/**
 * Give MathTime's control-code glyphs their symbols. pdf.js takes two of them (⌊ = "\r",
 * ϵ = "\f") for whitespace and drops them from the text: they are recovered by walking the
 * font's glyph runs alongside its text items and filling the blank left where they were.
 * Code 3 of the symbol font is the slash laid over the next relation: "=" -> "≠".
 */
function fixMathTimeCodes(page, ops, items) {
  const tables = new Map();
  const tab = (f) => {
    if (!tables.has(f)) {
      let name = '';
      try {
        name = page.commonObjs.get(f)?.name || '';
      } catch {
        /* font not loaded */
      }
      tables.set(f, /MTMI/.test(name) ? MT_CODES.mi : /MTSY/.test(name) ? { ...MT_CODES.sy, neg: true } : null);
    }
    return tables.get(f);
  };
  if (ops) {
    const O = pdfjs.OPS;
    // every visible glyph in content order (all fonts: a dropped glyph may leave no blank of its
    // own font behind), the dropped MathTime ones as { d: symbol, font }
    const seq = [];
    let dropped = 0;
    let font = null;
    for (let i = 0; i < ops.fnArray.length; i++) {
      const fn = ops.fnArray[i];
      const a = ops.argsArray[i];
      if (fn === O.setFont) font = a[0];
      else if ((fn === O.showText || fn === O.showSpacedText) && font) {
        const t = tab(font);
        for (const g of a[0]) {
          if (!g || typeof g === 'number') continue;
          const u = g.unicode || '';
          if (/^[\t\n\r\f\v]$/.test(u)) {
            if (t && t[u.charCodeAt(0)]) {
              seq.push({ d: t[u.charCodeAt(0)], font });
              dropped++;
            }
          } else for (const c of u) if (c.trim()) seq.push(c);
        }
      }
    }
    if (dropped) {
      let p = 0;
      let prev = null;
      let blank = null;
      const inserts = [];
      for (const it of items) {
        if (!it.str || !it.transform) continue;
        if (!it.str.trim()) {
          blank = it;
          continue;
        }
        const size = it.height || Math.hypot(it.transform[2], it.transform[3]) || 10;
        const sameLine = (o) => o && Math.abs(o.transform[5] - it.transform[5]) < 0.5 * size;
        const out = [];
        for (const c of it.str) {
          if (c.trim()) {
            while (p < seq.length && typeof seq[p] === 'object') {
              const { d, font: df } = seq[p++];
              if (out.length) out.push(d);
              else if (blank && sameLine(blank) && blank.transform[4] <= it.transform[4] + 1) {
                // the blank pdf.js left where the glyph was
                blank.str = d;
                blank.fontName = df;
                blank.width = Math.max(blank.width || 0, it.transform[4] - blank.transform[4] - 0.3);
                blank = null;
              } else {
                const x = prev && sameLine(prev) && prev.transform[4] + prev.width <= it.transform[4] + 0.5 ? prev.transform[4] + prev.width + 0.3 : it.transform[4] - 0.5 * size;
                const tr = [...it.transform];
                tr[4] = x;
                inserts.push([it, { ...it, str: d, fontName: df, transform: tr, width: 0.45 * size }]);
              }
            }
            // (resynchronise over a few glyphs where the text and the runs disagree)
            let k = p;
            while (k < seq.length && k - p < 4 && seq[k] !== c) k++;
            if (seq[k] === c) p = k + 1;
          }
          out.push(c);
        }
        it.str = out.join('');
        prev = it;
        blank = null;
      }
      for (const [before, item] of inserts) items.splice(items.indexOf(before), 0, item);
    }
  }
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (!it.str || !/[\x00-\x1f]/.test(it.str)) continue;
    const t = tab(it.fontName);
    if (!t) continue;
    if (t.neg && it.str.trim() === '\u0003') {
      const next = items.slice(i + 1, i + 4).find((n) => n.str && n.str.trim());
      if (next && NEGATED[next.str.trim()[0]]) {
        next.str = next.str.replace(next.str.trim()[0], NEGATED[next.str.trim()[0]]);
        it.str = '';
        continue;
      }
    }
    it.str = it.str.replace(/[\x00-\x1f]/g, (c) => t[c.charCodeAt(0)] ?? c);
  }
}

/** "≐" (approximately equal) is set as "=" with a "." placed above it: one glyph. */
function mergeDotEquals(frags) {
  const drop = new Set();
  for (const d of frags) {
    if (d.str.trim() !== '.') continue;
    const eq = frags.find((f) => /^\s*=\s*$/.test(f.str) && d.x + d.w / 2 > f.x && d.x + d.w / 2 < f.x + f.w && d.y - f.y > 0.3 * f.size && d.y - f.y < 0.8 * f.size);
    if (!eq) continue;
    eq.str = eq.str.replace('=', '≐');
    drop.add(d);
  }
  return drop.size ? frags.filter((f) => !drop.has(f)) : frags;
}

/**
 * The dot product "D · E" is set as a text-font "." raised to the middle of the line: a
 * full-size "." whose baseline sits 0.12–0.35 em above the letters on both sides of it.
 */
function raisedDots(frags) {
  for (const d of frags) {
    if (d.str.trim() !== '.' || d.mono) continue;
    const near = (f) => f !== d && f.str.trim() && !f.mono && Math.abs(f.size - d.size) < 0.15 * d.size && d.y - f.y > 0.12 * d.size && d.y - f.y < 0.35 * d.size;
    const left = frags.find((f) => near(f) && f.x + f.w <= d.x + 0.5 && d.x - (f.x + f.w) < 1.2 * d.size);
    const right = frags.find((f) => near(f) && f.x >= d.x + d.w - 0.5 && f.x - (d.x + d.w) < 1.2 * d.size);
    if (!left || !right || Math.abs(left.y - right.y) > 0.05 * d.size) continue;
    d.str = d.str.replace('.', '·');
    d.y = left.y;
  }
  return frags;
}

/** Text overprinted a hair apart to fake bold (a bold Δ or τ set three times): one bold copy. */
function mergeOverprints(frags) {
  const out = [];
  // (by x: the copies are offset in y too, so a y-sort would part them by a whole line)
  const sorted = [...frags].sort((a, b) => a.x - b.x || b.y - a.y);
  for (const f of sorted) {
    // (twins sort next to each other: look back only a few fragments)
    const twin = out.slice(-12).find((g) => g.str === f.str && g.fontName === f.fontName && Math.abs(g.y - f.y) < 0.15 * f.size && Math.abs(g.x - f.x) < 0.2 * f.size && f.str.trim());
    if (twin) twin.bold = true;
    else out.push(f);
  }
  return mergePartialOverprints(out.length === frags.length ? frags : frags.filter((f) => out.includes(f)));
}

/**
 * Math accents set as glyphs of their own above a letter (TeX's \hat Q, \bar s, \dot x): the
 * spacing "ˆ" lands after the letter in reading order ("Qˆ", "E(Q)ˆ", "s <ˆ 0"). Put each on the
 * letter it sits over, as a combining mark: Q̂, s̄, ẋ.
 */
const TEXT_ACCENTS = { 'ˆ': '̂', '¯': '̄', '˙': '̇', '˜': '̃', 'ˇ': '̌' };
function attachAccents(frags) {
  const gone = new Set();
  for (const a of frags) {
    const ch = a.str.trim();
    if (!TEXT_ACCENTS[ch] || a.mono) continue;
    const cx = a.x + a.w / 2;
    // the letter under it: same line (the accent's baseline at or a little above the letter's)
    const t = frags.find((f) => f !== a && !gone.has(f) && !f.mono && f.str.trim() && cx >= f.x - 0.5 && cx <= f.x + f.w + 0.5 && a.y - f.y > -0.15 * f.size && a.y - f.y < 0.8 * f.size && !TEXT_ACCENTS[f.str.trim()]);
    if (!t) continue;
    const chars = [...t.str];
    let k = Math.min(chars.length - 1, Math.max(0, Math.floor(((cx - t.x) / (t.w || 1)) * chars.length)));
    // (onto the nearest letter or digit, not a space or bracket)
    const ok = (i) => i >= 0 && i < chars.length && /[\p{L}\p{N}]/u.test(chars[i]);
    for (let d = 0; !ok(k) && d < chars.length; d++) {
      if (ok(k - d)) k -= d;
      else if (ok(k + d)) k += d;
    }
    if (!ok(k)) continue;
    chars[k] += TEXT_ACCENTS[ch];
    t.str = chars.join('');
    gone.add(a);
  }
  return gone.size ? frags.filter((f) => !gone.has(f)) : frags;
}

/**
 * The same fake bold where the copies were set as parts of different runs: "(θ" + "θ" + "θ)"
 * a hair apart reads "(θθθ)". A run that starts with the letter the run before it ends with,
 * on top of it, loses that letter, and the letter left becomes bold.
 */
function mergePartialOverprints(frags) {
  const sorted = [...frags].sort((a, b) => a.x - b.x);
  const recent = [];
  const removed = new Set();
  const replaced = new Map(); // original frag -> [head, bold letter]
  for (const f of sorted) {
    for (const g of recent.slice(-6).reverse()) {
      if (g.fontName !== f.fontName || Math.abs(g.y - f.y) >= 0.15 * f.size) continue;
      const gs = [...g.str.trimEnd()];
      const c = gs[gs.length - 1];
      if (!c || !/\p{L}/u.test(c) || f.str[0] !== c) continue;
      const cw = g.w / gs.length;
      // (right on top of that letter: a kerned "f" + "f" only overlaps the end of the first f)
      if (Math.abs(f.x - (g.x + g.w - cw)) > 0.3 * cw) continue;
      const fw = f.w / [...f.str].length;
      f.str = f.str.slice(c.length);
      f.x += fw;
      f.w -= fw;
      if (gs.length > 1 && !g.bold) {
        const head = { ...g, str: gs.slice(0, -1).join(''), w: g.w - cw };
        const letter = { ...g, str: c, x: g.x + g.w - cw, w: cw, bold: true };
        replaced.set(g, [head, letter]);
        recent.splice(recent.indexOf(g), 1, head, letter);
      } else g.bold = true;
      break;
    }
    if (f.str.trim()) recent.push(f);
    else removed.add(f);
  }
  if (!removed.size && !replaced.size) return frags;
  return frags.flatMap((f) => (removed.has(f) ? [] : replaced.get(f) || [f]));
}

/**
 * Inline square roots in running text ("calculated as √#branch instructions ∗ #branch misses"
 * under a rule): the radical sign is set raised, its top level with the rule over the radicand,
 * so it would land on the line above. Seat it on the radicand's baseline, and since the rule
 * itself is lost in HTML, close the radicand in parentheses where the rule ends.
 */
function fixInlineRadicals(frags, boxes) {
  // the left edge of the running text: a line starting there is a line of a paragraph, however
  // full of symbols ("x₁ = 1, y₁ = (√3 − 1)/√3, x₂ = …"); display formulas are set in from it
  const textX = frags.filter((f) => !f.mono && f.str.length >= 15 && /[a-z]{4,}/.test(f.str)).map((f) => f.x);
  const leftEdge = textX.length ? Math.min(...textX) : null;
  for (const r of frags) {
    if (r.str.trim() !== '√') continue;
    const end = r.x + r.w;
    const next = frags
      .filter((f) => f !== r && f.str.trim() && f.x >= end - 1.5 && f.x - end < 0.4 * r.size && r.y - f.y > 0.3 * r.size && r.y - f.y < 1.2 * r.size)
      .sort((a, b) => a.x - b.x)[0];
    if (!next) continue;
    // only in running text: display formulas rebuild their radicals themselves
    const rowFrags = frags.filter((f) => f !== r && Math.abs(f.y - next.y) < 0.2 * next.size);
    const row = rowFrags.map((f) => f.str).join(' ');
    // ("so r = √NᵀM⁻¹N. The pseudocode is": short words count when a long one is there too)
    const words2 = (row.match(/\b[a-z]{2,}\b/g) || []).filter((w) => !/^(if|and|or|for|all|when|else|otherwise|only|sin|cos|tan|log|exp|det|max|min|lim)$/.test(w));
    const atMargin = leftEdge != null && Math.abs(Math.min(...rowFrags.map((f) => f.x)) - leftEdge) < 2 && row.length >= 25 && /\b[a-z]{3,}\b/.test(row.replace(/\b(sin|cos|tan|log|exp|det|max|min|lim)\b/g, ''));
    const prose = atMargin || (row.length >= 40 && (row.match(/\b[a-z]{3,}\b/g) || []).length >= 4) || (row.length >= 25 && words2.length >= 3 && words2.some((w) => w.length >= 5));
    if (!prose) continue;
    r.y = next.y;
    const rule = boxes.find((b) => b.y1 - b.y0 < 1.5 && b.x1 - b.x0 > 2 && Math.abs(b.x0 - end) < 2 && b.y0 > next.y + 0.4 * next.size && b.y0 - next.y < 1.6 * next.size);
    if (!rule) continue;
    // (scripts under the rule count too: "√(1 − cos²θ₁)" closes after the ₁)
    const under = frags.filter((f) => f !== r && Math.abs(f.y - next.y) < (f.size < 0.85 * next.size ? 0.5 : 0.2) * next.size && f.x < rule.x1 - 1 && f.x + f.w > rule.x0 + 1).sort((a, b) => a.x - b.x);
    if (!under.length) continue;
    const last = under[under.length - 1];
    let cut = [...last.str].length;
    if (last.x + last.w > rule.x1 + 1.5) {
      // the rule ends inside this run: close at the word boundary nearest the rule's end
      const chars = [...last.str];
      const est = ((rule.x1 - last.x) / last.w) * chars.length;
      let best = -1;
      for (let k = 1; k < chars.length; k++) if (/[\s.,;:)]/.test(chars[k]) && /[^\s.,;:]/.test(chars[k - 1]) && (best < 0 || Math.abs(k - est) < Math.abs(best - est))) best = k;
      if (best < 0) continue;
      cut = best;
    }
    const chars = [...last.str];
    const inside = under.slice(0, -1).map((f) => f.str).join(' ') + ' ' + chars.slice(0, cut).join('');
    // a single token (√2, √n) needs no brackets
    if (under.length === 1 && !/[\s+\-−∗*×/·]/.test(inside.trim())) continue;
    if (last.size < 0.85 * next.size && cut === chars.length) {
      // closing after a script: the bracket itself sits on the baseline, not in the script
      frags.push({ ...next, str: ')', x: last.x + last.w - 0.2, w: 0.2 });
    } else last.str = chars.slice(0, cut).join('') + ')' + chars.slice(cut).join('');
    under[0].str = '(' + under[0].str;
  }
}

/** Group fragments into lines by baseline, then order them left-to-right. */
function buildLines(frags, pageIndex, col) {
  // An extension-font ∑ ∏ ∫ hangs from a baseline set about ¾ em above the line it sits in
  // ("where p₀(z) = ∑²ᵢ₌₀ p₀ᵢzⁱ and …"): group it by the baseline it really sits on.
  const ey = (f) => (f.hang && /^[∑∏∫∮]$/.test(f.str.trim()) ? f.y - 0.75 * f.size : f.y);
  const sorted = [...frags].sort((a, b) => ey(b) - ey(a) || a.x - b.x);
  const groups = [];
  for (const f of sorted) {
    const g = groups[groups.length - 1];
    const fy = ey(f);
    // (compare with the lowest glyph so far too: an inline stacked fraction straddles the baseline)
    if (g && (Math.abs(g.y - fy) <= 0.4 * Math.max(g.size, f.size) || (f.size <= 0.85 * g.size && g.minY - fy <= 0.4 * g.size && Math.abs(g.y - fy) <= 0.8 * g.size))) {
      g.minY = Math.min(g.minY, fy);
      g.frags.push(f);
      // anchor the group on its biggest glyphs' baseline: a raised x² seen first must not
      // shift the reference so far that the subscripts below the baseline fall out
      if (f.size > g.size && !f.hang) g.y = f.y;
      g.size = Math.max(g.size, f.size);
    } else {
      groups.push({ y: fy, minY: fy, size: f.size, frags: [f] });
    }
  }
  // A group of only script-size glyphs sitting within half an em of a neighbouring line's
  // baseline is that line's subscripts/superscripts (x₀², w₂ under a macron), not a line.
  for (let i = 0; i < groups.length; i++) {
    const g = groups[i];
    for (const j of [i - 1, i + 1]) {
      const n = groups[j];
      if (!n) continue;
      const mains = n.frags.filter((f) => !f.hang && f.size >= n.size * 0.9);
      // (the dot of a "≐" set over its "=" may ride along with the scripts: "u_i^(j) ≐")
      const dot = (f) => /^[.·˙]$/.test(f.str.trim());
      if (!mains.length || !g.frags.every((f) => f.size <= n.size * 0.85 || dot(f)) || g.frags.every(dot)) continue;
      const base = median(mains.map((f) => f.y));
      if (Math.abs(g.frags.find((f) => !dot(f)).y - base) > 0.55 * n.size) continue;
      n.frags.push(...g.frags);
      groups.splice(i, 1);
      i--;
      break;
    }
  }
  const lines = [];
  for (const g of groups) {
    g.frags.sort((a, b) => a.x - b.x);

    // Dominant size/baseline = the one carrying most characters (a "1.1" in 24pt must not
    // outvote the 17pt title next to it). Smaller, raised/lowered fragments are super/subscripts.
    const sizeChars = new Map();
    for (const f of g.frags) {
      const k = round(f.size);
      sizeChars.set(k, (sizeChars.get(k) || 0) + f.str.trim().length);
    }
    let dominant = g.frags[0].size;
    let best = -1;
    for (const [k, n] of sizeChars) if (n > best) [dominant, best] = [k, n];
    // ...but subscripts can outnumber their base ("M_ambi ◦ L_ambi"): prefer the largest size
    // that still carries a good share (30%) of the line
    const totalChars = [...sizeChars.values()].reduce((a, b) => a + b, 0);
    // (a table cell "C_{N−1}": one base letter, three script glyphs)
    const share = totalChars <= 6 ? 0.25 : 0.3;
    for (const [k, n] of sizeChars) if (k > dominant && n >= share * totalChars) dominant = k;
    const baseY = median(g.frags.filter((f) => round(f.size) === dominant).map((f) => f.y));
    for (const f of g.frags) {
      const small = f.size <= dominant * 0.82;
      f.sup = small && f.y - baseY > 0.12 * dominant;
      f.sub = small && baseY - f.y > 0.12 * dominant;
    }
    // inline stacked fraction ("1 over 1000" in running text): a raised and a lowered run
    // centred on each other but not sharing a left edge (that would be x₀² scripts) -> "1/1000"
    for (const a of [...g.frags]) {
      if (!a.sup || !g.frags.includes(a)) continue;
      const b = g.frags.find((f) => f.sub && Math.min(a.x + a.w, f.x + f.w) - Math.max(a.x, f.x) > 0.5 * Math.min(a.w, f.w));
      if (!b || Math.abs(a.x + a.w / 2 - (b.x + b.w / 2)) > 0.2 * dominant || Math.abs(a.x - b.x) < 0.25 * dominant) continue;
      // (scripts glued to a letter are that letter's sub/superscript: "H" + "world" + "−1")
      if (g.frags.some((f) => !f.sup && !f.sub && Math.min(a.x, b.x) - (f.x + f.w) > -0.5 && Math.min(a.x, b.x) - (f.x + f.w) < 0.15 * dominant && /[A-Za-z]$/.test(f.str))) continue;
      const x = Math.min(a.x, b.x);
      Object.assign(a, { str: a.str.trim() + '/' + b.str.trim(), x, w: Math.max(a.x + a.w, b.x + b.w) - x, sup: false, sub: false, y: baseY });
      g.frags.splice(g.frags.indexOf(b), 1);
      g.frags.sort((p, q) => p.x - q.x);
    }
    // a subscript and a superscript stacked on one base ("∑" with "i=0" below, "2" above) come
    // out interleaved by x ("∑ i 2 =0"): write the lowered run first, then the raised one
    for (let i = 0; i < g.frags.length; i++) {
      if (!g.frags[i].sub && !g.frags[i].sup) continue;
      let j = i;
      while (j < g.frags.length && (g.frags[j].sub || g.frags[j].sup)) j++;
      const run = g.frags.slice(i, j);
      const subs = run.filter((f) => f.sub);
      const sups = run.filter((f) => f.sup);
      // (only when the two runs overlap: "x₀ y²" glued without a base between is not a stack)
      if (subs.length && sups.length && Math.min(...sups.map((f) => f.x)) < Math.max(...subs.map((f) => f.x + f.w)) && Math.min(...subs.map((f) => f.x)) < Math.max(...sups.map((f) => f.x + f.w))) g.frags.splice(i, run.length, ...subs, ...sups);
      i = j;
    }

    // Monospaced code set glyph by glyph on a fixed grid (LaTeX listings): spaces come from
    // the grid pitch, not from the gap after each glyph's (narrower) ink advance.
    let pitch = 0;
    {
      const steps = [];
      for (let k = 1; k < g.frags.length; k++) {
        const a = g.frags[k - 1];
        const b = g.frags[k];
        if (a.mono && b.mono && a.str.length === 1 && b.x > a.x) steps.push(b.x - a.x);
      }
      if (steps.length >= 4) {
        const p = percentile(steps, 0.25);
        if (steps.filter((s) => Math.abs(s - p) < 0.08 * p).length >= steps.length * 0.4) pitch = p;
      }
    }
    // letter-spaced monospaced code split into arbitrary runs ("FetchConte" "nt_" "Make"):
    // the advance per character of the runs themselves gives the grid
    let monoPitch = 0;
    {
      const adv = g.frags.filter((f) => f.mono && [...f.str].length >= 2 && !/\s/.test(f.str) && f.w > 0).map((f) => f.w / [...f.str].length);
      if (adv.length >= 2) monoPitch = median(adv);
    }
    const segs = [];
    let prev = null;
    for (const f of g.frags) {
      let text = f.str;
      if (prev && pitch && f.mono && prev.mono) {
        const cells = Math.round((f.x - prev.x) / pitch) - [...prev.str].length;
        if (cells > 0 && !/\s$/.test(prev.str) && !/^\s/.test(text)) text = ' '.repeat(cells) + text;
      } else if (prev && monoPitch && f.mono && prev.mono) {
        const cells = Math.round((f.x - (prev.x + prev.w)) / monoPitch);
        if (cells > 0 && !/\s$/.test(prev.str) && !/^\s/.test(text)) text = ' '.repeat(cells) + text;
      } else if (prev) {
        const gap = f.x - (prev.x + prev.w);
        const styleChange = f.italic !== prev.italic || f.bold !== prev.bold || f.mono !== prev.mono;
        // (italic correction after a math variable is not a word space: "x ," -> "x,")
        const tightPunct = /^[,.;:)\]]/.test(text) && gap < 0.35 * Math.min(f.size, prev.size);
        // (inside one subscript, "N" italic then "−1" roman, the italic correction is no space)
        const sameScript = (f.sub && prev.sub) || (f.sup && prev.sup);
        const needSpace = !tightPunct && gap > (styleChange && !sameScript ? 0.06 : 0.18) * Math.min(f.size, prev.size) && !/\s$/.test(prev.str) && !/^\s/.test(text);
        if (needSpace) text = ' ' + text;
      }
      const last = segs[segs.length - 1];
      if (last && last.mono === f.mono && last.bold === f.bold && last.italic === f.italic && last.sup === f.sup && last.sub === f.sub && !!last.math === !!f.math) last.text += text;
      else segs.push({ text, mono: f.mono, bold: f.bold, italic: f.italic, sup: f.sup, sub: f.sub, math: !!f.math });
      prev = f;
    }
    const text = segs.map((s) => s.text).join('');
    if (!text.trim()) continue;
    const chars = (pred) => segs.filter(pred).reduce((n, s) => n + s.text.trim().length, 0);
    const total = chars(() => true) || 1;
    lines.push({
      kind: 'line',
      page: pageIndex,
      col,
      y: baseY,
      top: baseY,
      x0: g.frags[0].x,
      x1: Math.max(...g.frags.map((f) => f.x + f.w)),
      size: dominant,
      frags: g.frags,
      segs,
      text,
      mono: chars((s) => s.mono) / total >= 0.8,
      bold: chars((s) => s.bold) / total >= 0.8,
    });
  }
  return lines;
}

/** Detect a two-column gutter; returns its x or null. */
function findGutter(frags, width) {
  if (frags.length < 30) return null;
  const lo = width * 0.3;
  const hi = width * 0.7;
  // (code is ignored: a listing with aligned "// comments" has a gutter-like gap of its own)
  const bodyFrags = frags.filter((f) => f.w > 0 && !f.mono);
  // Rough rows by baseline: a gutter is judged per printed line, not per fragment — math
  // set glyph by glyph yields hundreds of tiny fragments that would make any x look empty.
  const rows = [];
  for (const f of [...bodyFrags].sort((a, b) => b.y - a.y)) {
    const r = rows[rows.length - 1];
    if (r && Math.abs(r.y - f.y) <= 0.4 * Math.max(r.size, f.size)) {
      r.frags.push(f);
      r.size = Math.max(r.size, f.size);
    } else rows.push({ y: f.y, size: f.size, frags: [f] });
  }
  // Sweep candidate positions; a row "blocks" x when a fragment crosses it or the text on
  // both sides is only a word gap apart (a real gutter is wider than a word space).
  let best = null;
  const step = Math.max(2, width / 300);
  for (let x = lo; x <= hi; x += step) {
    let blocked = 0;
    let open = 0;
    const reach = []; // how far short of x the left text stops, per open row
    let crossing = 0;
    let left = 0;
    let right = 0;
    let leftWide = 0;
    let rightWide = 0;
    const wide = width * 0.12;
    for (const f of bodyFrags) {
      if (f.x < x - 1 && f.x + f.w > x + 1) crossing++;
      else if (f.x + f.w <= x + 1) {
        left++;
        if (f.w >= wide) leftWide++;
      } else {
        right++;
        if (f.w >= wide) rightWide++;
      }
    }
    if (left < 8 || right < 8 || leftWide < 5 || rightWide < 5) continue; // a column of page numbers is not a column
    for (const r of rows) {
      let lEnd = -Infinity;
      let rStart = Infinity;
      let cross = false;
      for (const f of r.frags) {
        if (f.x < x - 1 && f.x + f.w > x + 1) cross = true;
        else if (f.x + f.w <= x + 1) lEnd = Math.max(lEnd, f.x + f.w);
        else rStart = Math.min(rStart, f.x);
      }
      if (cross || (lEnd > -Infinity && rStart < Infinity && rStart - lEnd < 0.8 * r.size)) blocked++;
      else if (lEnd > -Infinity && rStart < Infinity) {
        open++;
        reach.push((rStart - lEnd) / r.size);
      }
    }
    if (open < 5 || blocked > 0.3 * (blocked + open)) continue;
    // a real left column is (justified) text that runs up to the gutter; a two-column table has
    // short left cells ("TRACY_ENABLE | Enable profiling…") far from where the right one starts
    if (median(reach) > 4) continue;
    if (!best || blocked < best.blocked || (blocked === best.blocked && crossing < best.crossing)) best = { x, blocked, crossing };
    else if (blocked === best.blocked && crossing === best.crossing) best.x2 = x;
  }
  if (!best) return null;
  return best.x2 ? (best.x + best.x2) / 2 : best.x;
}

async function readPage(page, pageIndex, ctx) {
  const view = page.view; // [x0, y0, x1, y1]
  const width = view[2] - view[0];
  const height = view[3] - view[1];
  const tc = await page.getTextContent();
  const ops = await page.getOperatorList().catch(() => null);

  const fontCache = new Map();
  const fontOf = (name) => {
    if (!fontCache.has(name)) fontCache.set(name, fontInfoFor(page, name, tc.styles[name]));
    return fontCache.get(name);
  };
  // exact code spacing from the glyph runs (before pdf.js's guessed spaces are used)
  const monoFixed = fixMonoFromOps(page, ops, tc.items, (name) => fontOf(name).mono);
  fixMathTimeCodes(page, ops, tc.items);
  // subscripts set in the base letter's own font ("t" + "i" read as "ti")
  tc.items = splitScriptRuns(ops, tc.items);
  let frags = [];
  const rotated = []; // boxes of rotated text (axis titles of plots): kept out of the flow
  for (let ii = 0; ii < tc.items.length; ii++) {
    let it = tc.items[ii];
    if (it.str === ' ' && it.transform) {
      // A "space" twice as wide as a space between two runs of the same (non-code) font is a
      // symbol with no text value — the ▸ of a menu path "C/C++ ▸ General ▸ …": keep a "›".
      const size0 = Math.hypot(it.transform[2], it.transform[3]) || 1;
      const p = tc.items[ii - 1];
      const n = tc.items[ii + 1];
      // (the text after the symbol may switch font: "• [icon] Find" with Find in italics)
      const sameFont = p?.fontName === it.fontName && n && p.str.trim() && n.str.trim();
      // (not after a section number "4.1  Command line" or between ToC dot leaders)
      const numberish = (s) => /^[\dA-Z]{1,3}(\.\d+)*\.?$/.test(s.trim()) || /\.{3,}|\d$/.test(s.trim()) || /^[.\d]/.test(s.trim());
      // the symbol is drawn, not typed (a menu arrow, a mouse button): it is cut out of the page
      // as an inline icon like the icon-font glyphs below
      if (sameFont && it.width > 1.2 * size0 && it.width < 2.4 * size0 && !fontCache.get(it.fontName)?.mono && !numberish(p.str) && !numberish(n.str)) it = { ...it, str: '⁣', drawnIcon: true };
    }
    if (!it.str || !it.str.trim()) continue;
    const t = it.transform;
    const size = Math.hypot(t[2], t[3]) || it.height || 1;
    if (Math.abs(t[1]) > 0.2 * size) {
      // rotated text: watermarks, margin stamps, the vertical title of a plot axis
      const len = Math.hypot(t[0], t[1]) || 1;
      const [dx, dy, ux, uy] = [(t[0] / len) * it.width, (t[1] / len) * it.width, (t[2] / size) * size, (t[3] / size) * size];
      const xs = [0, dx, ux, dx + ux].map((v) => t[4] - view[0] + v);
      const ys = [0, dy, uy, dy + uy].map((v) => t[5] - view[1] + v);
      rotated.push({ x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...ys), y1: Math.max(...ys) });
      continue;
    }
    if (!fontCache.has(it.fontName)) fontCache.set(it.fontName, fontInfoFor(page, it.fontName, tc.styles[it.fontName]));
    const info = fontCache.get(it.fontName);
    frags.push({
      str: (info.script ? toScript : (x) => x)(foldLigatures(it.str)).replace(/ /g, ' ').replace(/[\uFE00-\uFE0F]/g, ''),
      x: t[4] - view[0],
      y: t[5] - view[1],
      w: it.width,
      size,
      fontName: it.fontName,
      ...info,
      ...(it.overprinted ? { bold: true } : {}),
      ...(it.drawnIcon ? { icon: true, padded: true } : {}),
    });
  }

  fixMonoSpacing(frags.filter((f) => !monoFixed.has(f.fontName)));
  frags = mergeDropCaps(frags);
  frags = mergeOverprints(frags);
  frags = attachAccents(frags);
  frags = mergeDotEquals(frags);
  frags = raisedDots(frags);
  if (ops) fixInlineRadicals(frags, collectPathBoxes(ops, view));

  // Columns
  const gutter = findGutter(frags, width);
  let lines;
  if (gutter == null) {
    lines = buildLines(frags, pageIndex, 0);
  } else {
    const full = frags.filter((f) => f.x < gutter - 1 && f.x + f.w > gutter + 1);
    const left = frags.filter((f) => f.x + f.w <= gutter + 1);
    const right = frags.filter((f) => f.x >= gutter - 1 && !full.includes(f));
    const fullLines = buildLines(full, pageIndex, 0);
    const leftLines = buildLines(left, pageIndex, 1);
    const rightLines = buildLines(right, pageIndex, 2);
    lines = reorderBands(fullLines, leftLines, rightLines);
  }

  let prose = lines.filter((l) => !l.mono && l.text.trim().length >= 50);
  if (gutter == null && prose.length >= 5) {
    // body margin = the most common line start (labels hanging in the margin must not drag it)
    const starts = new Map();
    // (a line headed by a margin label starts where the text after the label's wide gap starts)
    const textStart = (l) => {
      const [a, b] = l.frags;
      return b && b.x - (a.x + a.w) > 1.5 * l.size ? b.x : l.x0;
    };
    for (const l of prose) starts.set(Math.round(textStart(l)), (starts.get(Math.round(textStart(l))) || 0) + 1);
    const bodyLeft = [...starts.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0][0];
    // labels hang left of the text block: if prose itself starts further left, the "margin"
    // found is a table column, not the body margin
    if (!prose.some((l) => textStart(l) < bodyLeft - 2 * l.size)) lines = liftMarginLabels(lines, bodyLeft - 1, pageIndex);
    prose = lines.filter((l) => !l.mono && l.text.trim().length >= 50);
  }
  // (captions hung in the outer margin, "Table 16.1  Signs of …", are not the text block)
  const body = prose.filter((l) => !CAPTION_START_RE.test(l.text.trim()));
  const margins = body.length ? { left: percentile(body.map((l) => l.x0), 0.1), right: percentile(body.map((l) => l.x1), 0.9) } : { left: 0, right: width };

  let images = ops ? await extractImages(page, ops, pageIndex, view, ctx) : [];

  // Diagrams / charts / ruled tables drawn with vector operators: render them to PNG and
  // drop the text lines and bitmaps they already contain.
  // Display math (glyphs positioned one by one, primes, fraction bars) has no usable text
  // order either: render those lines as pictures too, keeping the text as alt.
  const maths = [];
  let tables = [];
  if (ops) {
    const boxes = collectPathBoxes(ops, view);
    const figRegions = ctx.vectorEnabled ? findFigureRegions(boxes, width, height, lines, rotated) : [];
    const pictures = figRegions.filter((r) => !r.math && !r.tableCandidate);
    const tableCands = figRegions.filter((r) => r.tableCandidate);
    const inPicture = (l) => [...pictures, ...tableCands].some((r) => (l.x0 + l.x1) / 2 >= r.x0 && (l.x0 + l.x1) / 2 <= r.x1 && l.y >= r.y0 && l.y <= r.y1);

    // Display formulas become real HTML (fractions, matrices, radicals, sub/superscripts)
    // A captioned table ruled across ("Table 5.3" over rows of "w₀₀, Θ₀₀  ∅ …") is left to
    // findTables, however math-like its cells look: the band between its outer rules.
    const tableBands = [];
    {
      const rules = boxes.filter((b) => b.y1 - b.y0 < 2 && b.x1 - b.x0 > 120).sort((a, b) => b.y0 - a.y0);
      for (const cap of lines.filter((l) => /^\s*(table|bảng|表)\s*\d/i.test(l.text))) {
        const below = rules.filter((r) => r.y0 < cap.y && cap.y - r.y0 < 300 && r.x0 < cap.x1 && r.x1 > cap.x0);
        if (below.length < 2 || cap.y - below[0].y0 > 40) continue;
        // the rules of this table: consecutive, without a long gap of prose between them
        const own = [below[0]];
        const prose = (l) => l.text.trim().length > 50 && (l.text.match(/\b[a-z]{3,}\b/g) || []).length >= 5;
        for (const r of below.slice(1)) {
          const top = own[own.length - 1].y0;
          if (lines.some((l) => l.y < top && l.y > r.y0 && l.x0 >= r.x0 - 5 && prose(l))) break;
          own.push(r);
        }
        if (own.length >= 2) tableBands.push({ y0: own[own.length - 1].y0 - 1, y1: own[0].y1 + 1, x0: Math.min(...own.map((r) => r.x0)), x1: Math.max(...own.map((r) => r.x1)) });
      }
      // a table whose cells are stacked fractions (many short bars inside it) cannot be rebuilt
      // cell by cell as text: it is shown as a picture, its caption kept as text
      for (const t of tableBands) {
        const fracBars = boxes.filter((b) => b.y1 - b.y0 < 2 && b.x1 - b.x0 > 3 && b.x1 - b.x0 < 40 && b.y0 > t.y0 && b.y1 < t.y1 && b.x0 >= t.x0 - 2 && b.x1 <= t.x1 + 2).length;
        if (fracBars >= 6) pictures.push({ x0: t.x0 - 2, y0: t.y0 - 2, x1: t.x1 + 2, y1: t.y1 + 2 });
      }
    }
    const inTableBand = (l) => tableBands.some((t) => l.y > t.y0 && l.y < t.y1 && l.x0 >= t.x0 - 5 && l.x1 <= t.x1 + 5);
    const mathRegions = mergeRegions([...figRegions.filter((r) => r.math), ...findMathRegions(lines.filter((l) => !inPicture(l) && !inTableBand(l)), width, margins)]);
    for (const r of mathRegions) {
      const html = mathToHtml(r, lines, boxes);
      if (!html) continue;
      // a rebuild that lost track of its parentheses is worse than a picture of the formula
      const plain = html.replace(/<[^>]+>/g, '');
      // (raw bracket pieces left over, or brackets out of balance — one more "(" than ")" is fine
      // only when a "]" makes up for it: a half-open interval "[0, 1)")
      const count = (re) => (plain.match(re) || []).length;
      let dP = count(/\(/g) - count(/\)/g);
      const dB = count(/\[/g) - count(/\]/g);
      // (and a bracket closed before it was opened, or an empty "( )" whose content went to
      // another row, means the rows were cut apart in the wrong places)
      let depth = 0;
      let early = false;
      for (const ch of plain) {
        if (ch === '(' || ch === '[') depth++;
        else if (ch === ')' || ch === ']') early ||= --depth < 0;
      }
      if (/\(\s*\)/.test(plain)) early = true;
      // (a bracket the book itself left out — "(X − P)ᵀ(UUᵀ + VVᵀ(X − P)" — is no sign of a bad
      // rebuild: the printed glyphs are out of balance by just as much, with no bracket pieces)
      {
        const src = lines.flatMap((l) => l.frags).filter((f) => f.x + f.w / 2 >= r.x0 - 1 && f.x + f.w / 2 <= r.x1 + 1 && f.y + f.size * 0.3 >= r.y0 - 1 && f.y + f.size * 0.3 <= r.y1 + 1).map((f) => f.str).join('');
        const sc = (re) => (src.match(re) || []).length;
        if (!/[⎛-⎯]/.test(src) && dP !== 0 && Math.abs(dP) === 1 && sc(/\(/g) - sc(/\)/g) === dP && sc(/\[/g) - sc(/\]/g) === dB) dP = 0;
      }
      if (lastMathStray || early || /[⎛-⎯]/.test(plain) || Math.abs(dP) >= 2 || (dP !== 0 && dP + dB !== 0)) {
        // (inside a captioned ruled table, the whole table goes into the picture: its cells are
        // formulas too, and half a table as text above a picture of the rest reads as nonsense)
        const band = tableBands.find((t) => r.y0 < t.y1 && r.y1 > t.y0 && r.x0 < t.x1 && r.x1 > t.x0);
        pictures.push(band ? { x0: Math.min(r.x0, band.x0) - 2, y0: Math.min(r.y0, band.y0) - 2, x1: Math.max(r.x1, band.x1) + 2, y1: Math.max(r.y1, band.y1) + 2 } : { ...r });
        continue;
      }
      const inR = (f) => f.x + f.w / 2 >= r.x0 - 1 && f.x + f.w / 2 <= r.x1 + 1 && f.y + f.size * 0.3 >= r.y0 - 1 && f.y + f.size * 0.3 <= r.y1 + 1;
      const lineAlt = (l) => {
        const fs = l.frags.filter(inR);
        if (fs.length === l.frags.length) return l.text.trim();
        return fs.map((f, i) => (i && f.x - (fs[i - 1].x + fs[i - 1].w) > 0.15 * f.size ? ' ' : '') + f.str).join('').trim();
      };
      const alt = lines.map(lineAlt).filter(Boolean).join(' ').replace(/\s+/g, ' ');
      // reading order from the glyphs' own tops, not the padded region (whose top can reach past
      // the baseline of the sentence introducing the formula)
      const inside = lines.flatMap((l) => l.frags.filter(inR));
      const topY = inside.length ? Math.min(r.y1, Math.max(...inside.map((f) => (f.hang ? f.y : f.y + 0.6 * f.size)))) : r.y1;
      maths.push({ kind: 'math', page: pageIndex, y: topY, top: topY, x0: r.x0, html, alt: alt || r.alt || '', region: r });
    }

    if (pictures.length) {
      const figures = await renderRegions(page, view, pictures, pageIndex, ctx);
      images = images.filter((im) => !figures.some((f) => im.x0 + 4 >= f.region.x0 && im.x0 + 4 <= f.region.x1 && im.y - 4 >= f.region.y0 && im.y - 4 <= f.region.y1));
      images.push(...figures);
      ctx.vectorFigures += figures.length;
    }
    const taken = images.filter((i) => i.region).map((i) => i.region);
    lines = lines.filter((l) => !taken.some((r) => (l.x0 + l.x1) / 2 >= r.x0 && (l.x0 + l.x1) / 2 <= r.x1 && l.y >= r.y0 && l.y <= r.y1));
    // (a line running across two pictures side by side loses the pieces inside them)
    const inPic = (fr) => taken.some((r) => fr.x + fr.w / 2 >= r.x0 && fr.x + fr.w / 2 <= r.x1 && fr.y >= r.y0 && fr.y <= r.y1);
    lines = lines.flatMap((l) => {
      const kept = l.frags.filter((fr) => !inPic(fr));
      if (kept.length === l.frags.length) return [l];
      if (kept.map((fr) => fr.str).join('').replace(/\s/g, '').length < 2) return [];
      return buildLines(kept, pageIndex, l.col);
    });
    // formulas: drop exactly the glyphs the formula consumed (same test as mathToHtml), so a
    // line half inside a formula block neither loses its prose nor repeats the formula's text
    const mathRegs = maths.map((m) => m.region);
    const inMath = (f) => mathRegs.some((r) => f.x + f.w / 2 >= r.x0 - 1 && f.x + f.w / 2 <= r.x1 + 1 && f.y + f.size * 0.3 >= r.y0 - 1 && f.y + f.size * 0.3 <= r.y1 + 1);
    lines = lines.flatMap((l) => {
      const kept = l.frags.filter((f) => !inMath(f));
      if (kept.length === l.frags.length) return [l];
      if (kept.map((f) => f.str).join('').replace(/\s/g, '').length < 2) return [];
      return buildLines(kept, pageIndex, l.col);
    });
    ctx.mathFigures = (ctx.mathFigures || 0) + maths.length;

    // Icon-font glyphs with no real text value (FontAwesome letters standing for a clock, a
    // cross…): cut them out of the rendered page as small inline images, keyed by a token
    const iconFrags = lines.flatMap((l) => l.frags.filter((f) => f.icon && ![...f.str.trim()].every((c) => c.codePointAt(0) >= 0x2190 && !(c.codePointAt(0) >= 0xe000 && c.codePointAt(0) <= 0xf8ff))));
    // (a wide gap crossed by a fraction bar is part of a stacked fraction, not a symbol)
    const barred = (f) => boxes.some((b) => b.y1 - b.y0 < 1.5 && b.x1 - b.x0 > 4 && b.x0 < f.x + f.w && b.x1 > f.x && b.y0 > f.y - 0.5 * f.size && b.y0 < f.y + f.size);
    for (const f of iconFrags) if (f.padded && barred(f)) f.skip = true;
    if (iconFrags.length && ctx.vectorEnabled) {
      // (a drawn symbol sits inside its wide space: keep clear of the neighbouring letters)
      const regs = iconFrags.map((f) => (f.padded ? { x0: f.x + 0.12 * f.size, x1: f.x + f.w - 0.12 * f.size } : { x0: f.x - 0.5, x1: f.x + f.w + 0.5 })).map((r, k) => ({ ...r, y0: iconFrags[k].y - 0.25 * iconFrags[k].size, y1: iconFrags[k].y + 0.9 * iconFrags[k].size, frag: iconFrags[k] }));
      const imgs = await renderRegions(page, view, regs, pageIndex, ctx, { knockout: true });
      ctx.icons = ctx.icons || [];
      const blank = new Set(iconFrags.filter((f) => f.padded));
      for (const im of imgs) {
        const f = im.region.frag;
        // a wide "space" with nothing drawn in it is just a gap (table cells): drop it
        if (f.skip || (f.padded && (im.inked < 30 || im.inkW < 6))) continue; // (or only a table rule)
        blank.delete(f);
        const pad = f.padded ? ' ' : '';
        f.str = pad + '' + (ctx.icons.push(im) - 1) + '' + pad;
      }
      const touched = new Set(iconFrags);
      lines = lines.map((l) => (l.frags.some((f) => touched.has(f)) ? buildLines(l.frags.filter((f) => !blank.has(f)), pageIndex, l.col)[0] || l : l));
    }
    tables = findTables(lines, boxes, pageIndex, images.map((i) => i.region || i.box).filter(Boolean));
    if (tables.length) {
      const used = new Set(tables.flatMap((t) => t.lines));
      lines = lines.filter((l) => !used.has(l));
      ctx.tables = (ctx.tables || 0) + tables.length;
    }
    // ruled tables that could not be rebuilt: keep them as pictures, as before
    const missed = tableCands.filter((r) => !tables.some((t) => t.lines.some((l) => l.y >= r.y0 && l.y <= r.y1)));
    if (missed.length) {
      const figs = await renderRegions(page, view, missed, pageIndex, ctx);
      images.push(...figs);
      ctx.vectorFigures += figs.length;
      lines = lines.filter((l) => !missed.some((r) => (l.x0 + l.x1) / 2 >= r.x0 && (l.x0 + l.x1) / 2 <= r.x1 && l.y >= r.y0 && l.y <= r.y1));
    }
  }
  lines = splitSideBySideCaptions(lines, images, pageIndex);
  const callouts = ops ? findCallouts(collectPathBoxes(ops, view), lines, width, height, images, tables) : [];
  return { index: pageIndex, width, height, lines, images, maths, tables, callouts };
}

/**
 * Labels set in the left margin beside the text block ("EXAMPLE / 2.1", "Exercise / 2.3"):
 * they share baselines with body lines, so they would be glued into the sentence. Lift them
 * out, join the stacked pieces, and put the label in bold at the start of the line it heads.
 * Heading numbers ("2.2  Transformations") are not labels: their text continues left of the
 * body margin.
 */
function liftMarginLabels(lines, left, pageIndex) {
  const found = [];
  for (const l of lines) {
    const fr = l.frags;
    let k = 0;
    while (k < fr.length && fr[k].x + fr[k].w < left - 0.8 * Math.min(fr[k].size, l.size)) k++;
    if (k === 0) continue;
    const rest = fr.slice(k);
    if (rest.length && rest[0].x < left - 1.5) continue;
    const text = fr
      .slice(0, k)
      .map((f) => f.str.trim())
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!text || text.length > 30) continue;
    found.push({ line: l, k, text, rest, y: l.y, size: fr[0].size });
  }
  if (!found.length) return lines;
  // stack pieces that sit right under each other into one label
  const groups = [];
  for (const f of found) {
    const g = groups[groups.length - 1];
    if (g && g.last.y - f.y <= 1.8 * Math.max(f.size, g.last.size)) {
      g.parts.push(f);
      g.last = f;
    } else groups.push({ parts: [f], last: f });
  }
  const replace = new Map(); // old line -> new line | null
  for (const g of groups) {
    const label = g.parts.map((p) => p.text).join(' ');
    if (!/\p{L}/u.test(label)) continue; // bare numbers in the margin: line numbers, not labels
    for (const p of g.parts) replace.set(p.line, p.rest.length ? buildLines(p.rest, pageIndex, p.line.col)[0] || null : null);
    // attach to the first body line at or just below the label's top piece
    const top = g.parts[0];
    let target = replace.get(top.line);
    if (!target) {
      target = lines
        .filter((l) => !replace.has(l) && l.y < top.y && top.y - l.y <= 2 * top.size && l.x0 >= left - 1.5)
        .sort((a, b) => b.y - a.y)[0];
      if (!target) continue;
    }
    target.segs.unshift({ text: label + ' ', bold: true, italic: false, mono: false, sup: false, sub: false });
    target.text = label + ' ' + target.text;
    target.marginLabel = label;
  }
  return lines.map((l) => (replace.has(l) ? replace.get(l) : l)).filter(Boolean);
}

/**
 * Tables ruled with horizontal lines only (LaTeX booktabs: top / mid / bottom rule). Two or
 * more rules of the same width frame the table; columns come from the header cells (or from
 * cell starts that line up); a line with nothing in the first column continues the cells of
 * the row above (wrapped descriptions); a lone bold first cell is a group row.
 */
/**
 * A table of numbers or formulas (short cells, at least one holding a number or math) is set
 * like the book's: class "math-table"; columns of plain numbers are marked "num" (right-aligned).
 */
function bookTable(html) {
  const cells = (row) => [...row.matchAll(/<t([dh])([^>]*)>([\s\S]*?)<\/t\1>/g)];
  const text = (s) => s.replace(/<[^>]+>/g, '').replace(/&[a-z]+;/g, '&').trim();
  const body = [...(html.match(/<tbody>([\s\S]*)<\/tbody>/)?.[1] || '').matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map((m) => cells(m[1]));
  const all = body.flat();
  if (!all.length || all.some((c) => text(c[3]).length > 40)) return html;
  const isNum = (s) => /^[−-]?\d[\d.,]*%?$/.test(text(s));
  // (a number, a formula, a bold vector "D × U = R" or an equation number "(2.7)")
  if (!all.some((c) => isNum(c[3]) || /<su[bp]>|<em>|<b>|<strong>/.test(c[3]) || /^\(\d+(?:\.\d+)*\)$/.test(text(c[3])))) return html;
  const n = Math.max(...body.map((r) => r.length));
  const num = Array.from({ length: n }, (_, k) => body.every((r) => !r[k] || !text(r[k][3]) || isNum(r[k][3])) && body.some((r) => r[k] && isNum(r[k][3])));
  const mark = (row) => {
    let k = 0;
    return row.replace(/<t([dh])>/g, (m, t) => (num[k++] ? `<t${t} class="num">` : m));
  };
  return html.replace('<table class="data-table">', '<table class="data-table math-table">').replace(/<tr>[\s\S]*?<\/tr>/g, mark);
}

/** A caption line plus the lines that continue it (same size, one line step apart). */
function captionLines(cap, lines) {
  if (!cap) return [];
  const out = [cap];
  // (a label hung in the margin, "Table 2.4   Selected color…": the following lines align
  // with the text after the label's wide gap)
  const gapAt = cap.frags.findIndex((f, k) => k && f.x - (cap.frags[k - 1].x + cap.frags[k - 1].w) > 0.9 * cap.size);
  const textX = gapAt > 0 ? cap.frags[gapAt].x : cap.x0;
  for (;;) {
    const last = out[out.length - 1];
    const next = lines.find((l) => !out.includes(l) && last.y - l.y > 0.5 * last.size && last.y - l.y < 1.6 * last.size && Math.abs(l.size - cap.size) < 0.5 && (Math.abs(l.x0 - cap.x0) < 40 || Math.abs(l.x0 - textX) < 4) && !/^\s*(table|figure|bảng|hình|表|図)\s*\d/i.test(l.text));
    if (!next) return out;
    out.push(next);
  }
}

function findTables(lines, boxes, pageIndex, occupied) {
  const rules = boxes.filter((b) => b.y1 - b.y0 < 1.5 && b.x1 - b.x0 >= 100).sort((a, b) => b.y0 - a.y0);
  const groups = [];
  for (const r of rules) {
    const g = groups.find((x) => Math.abs(x.x0 - r.x0) < 4 && Math.abs(x.x1 - r.x1) < 4);
    if (g) {
      if (!g.ys.some((y) => Math.abs(y - r.y0) < 1.5)) g.ys.push(r.y0);
    } else groups.push({ x0: r.x0, x1: r.x1, ys: [r.y0] });
  }
  // Rules of the same width can belong to different things (a code box above, the table
  // below): split the run wherever the space between two rules holds a full-width prose line.
  const runs = [];
  for (const g of groups) {
    const ys = g.ys.sort((a, b) => b - a);
    let cur = [ys[0]];
    for (let i = 1; i < ys.length; i++) {
      const between = lines.filter((l) => l.y < ys[i - 1] && l.y > ys[i] && (l.x0 + l.x1) / 2 > g.x0 && (l.x0 + l.x1) / 2 < g.x1);
      const prose = between.some((l) => {
        const gaps = l.frags.slice(1).some((f, k) => f.x - (l.frags[k].x + l.frags[k].w) >= 0.9 * l.size);
        return !gaps && l.x1 - l.x0 > 0.75 * (g.x1 - g.x0);
      });
      if (prose) {
        runs.push({ ...g, ys: cur });
        cur = [ys[i]];
      } else cur.push(ys[i]);
    }
    runs.push({ ...g, ys: cur });
  }
  const tables = [];
  for (const g of runs) {
    if (g.ys.length < 2) continue;
    const top = g.ys[0];
    const bottom = g.ys[g.ys.length - 1];
    if (top - bottom < 12) continue;
    // (rules drawn one segment per row: chain the segments of each column first)
    const spans = [];
    for (const b of boxes.filter((b) => b.x1 - b.x0 < 1.5 && b.y1 - b.y0 >= 6 && b.x0 > g.x0 + 2 && b.x1 < g.x1 - 2).sort((p, q) => q.y1 - p.y1)) {
      const sp = spans.find((x) => Math.abs(x.x - b.x0) < 2 && b.y1 >= x.y0 - 3);
      if (sp) sp.y0 = Math.min(sp.y0, b.y0);
      else spans.push({ x: b.x0, y0: b.y0, y1: b.y1 });
    }
    if (spans.some((sp) => sp.y1 > bottom && sp.y0 < top && (sp.y1 > top + 6 || sp.y0 < bottom - 6))) continue;
    if (occupied.some((r) => r.x0 < g.x1 && r.x1 > g.x0 && r.y0 < top && r.y1 > bottom)) continue; // rules framing a figure
    const inside = lines.filter((l) => l.y < top && l.y > bottom && (l.x0 + l.x1) / 2 > g.x0 && (l.x0 + l.x1) / 2 < g.x1).sort((a, b) => b.y - a.y);
    if (inside.length < 2 || inside.some((l) => l.text.trim().length > 200)) continue;
    // cells within a line are separated by gaps wider than a word space
    const cellsOf = (l) => {
      const out = [];
      for (const f of l.frags) {
        const last = out[out.length - 1];
        const prev = last?.frags[last.frags.length - 1];
        if (last && f.x - (prev.x + prev.w) < 0.9 * l.size) last.frags.push(f);
        else out.push({ frags: [f] });
      }
      for (const c of out) {
        c.x0 = c.frags[0].x;
        c.x1 = Math.max(...c.frags.map((f) => f.x + f.w));
      }
      return out;
    };
    const midY = g.ys.length >= 3 ? g.ys[1] : null;
    const headLines = midY == null ? [] : inside.filter((l) => l.y > midY);
    const bodyLines = inside.filter((l) => !headLines.includes(l));
    // column left edges: header cells, else cell starts shared by several lines
    let edges;
    // (a header set on two lines, "Mirrored / Repeat", is one column: stacked cells that
    // overlap horizontally merge)
    const headCells = [];
    for (const c of headLines.flatMap(cellsOf).sort((a, b) => a.x0 - b.x0)) {
      const last = headCells[headCells.length - 1];
      if (last && c.x0 < last.x1 - 1) last.x1 = Math.max(last.x1, c.x1);
      else headCells.push({ x0: c.x0, x1: c.x1 });
    }
    if (headCells.length >= 2) {
      // a column of row labels with no header ("V₀ … V₅" across the top, "V₀ … V₅" down the side)
      const side = bodyLines.flatMap(cellsOf).filter((c) => c.x1 < headCells[0].x0 - 2);
      if (side.length >= 2) headCells.unshift({ x0: Math.min(...side.map((c) => c.x0)), x1: Math.max(...side.map((c) => c.x1)) });
      edges = headCells.map((c) => c.x0);
    } else {
      const starts = bodyLines.flatMap(cellsOf).map((c) => c.x0).sort((a, b) => a - b);
      const clusters = [];
      for (const x of starts) {
        const c = clusters[clusters.length - 1];
        if (c && x - c[c.length - 1] < 4) c.push(x);
        else clusters.push([x]);
      }
      edges = clusters.filter((c) => c.length >= 2).map((c) => c[0]);
    }
    if (edges.length < 2) continue;
    // boundary before column i: halfway from the header before; but a header centred over its
    // column ("Coefficients" over "a₀ = …  a₁ = …  a₂ = …") starts right of its first cells —
    // those start past the end of the header before it, and belong to it
    // (cells that end before the header starts are right-aligned under the header before:
    // "  4" under "n" stays in the "n" column)
    const bodyCells = bodyLines.flatMap(cellsOf);
    const bodyStarts = bodyCells.map((c) => c.x0);
    const bound = edges.map((x, i) => {
      if (i === 0) return -Infinity;
      if (headCells.length < 2) return x - 4;
      const prev = headCells[i - 1];
      const aligned = bodyStarts.some((s) => Math.abs(s - x) < 4);
      const early = bodyCells.filter((c) => c.x0 > prev.x1 + 2 && c.x0 < x - 4 && c.x1 > x).map((c) => c.x0);
      return !aligned && early.length >= 2 ? Math.min(...early) - 2 : (prev.x1 + x) / 2;
    });
    const colOf = (c) => {
      let k = 0;
      for (let i = 1; i < edges.length; i++) if (c.x0 >= bound[i]) k = i;
      return k;
    };
    const cellLines = (frags) => buildLines(frags, pageIndex, 0);
    const rows = [];
    for (const l of bodyLines) {
      const cells = cellsOf(l);
      const byCol = new Map();
      for (const c of cells) {
        const k = colOf(c);
        byCol.set(k, [...(byCol.get(k) || []), ...c.frags]);
      }
      if (byCol.has(0) || !rows.length) rows.push({ cols: new Map(), lines: [] });
      const row = rows[rows.length - 1];
      for (const [k, frags] of byCol) row.cols.set(k, [...(row.cols.get(k) || []), frags]);
      row.lines.push(l);
    }
    if (rows.length < 2 && !headLines.length) continue;
    const n = edges.length;
    // all the lines of a cell go through inlineHtml together: "connec-" + "tions" re-join
    const cellOut = (parts) => (parts && parts.length ? inlineHtml(parts.flatMap(cellLines), null, { keepBold: true }) : '');
    let html = '<table class="data-table">';
    // caption printed just above the top rule ("Table 2: …")
    // (a caption of several lines above the table: its last line is the one near the rule)
    const cap = lines.find((l) => /^\s*(table|bảng|表)\s*\d/i.test(l.text) && ((l.y > top && (l.y - top < 30 || (l.y - top < 80 && captionLines(l, lines).at(-1).y - top < 30))) || (l.y < bottom && bottom - l.y < 40)));
    // (a contents page framed by rules: "5.1  Keyframe Animation  317" rows, no "Table N" — not a table)
    const tocRow = (l) => /^\d+(?:\.\d+)*\s+\S.*\s(?:\d{1,4}|[ivxlcdm]{1,7})$/i.test(l.text.trim());
    if (!cap && bodyLines.length >= 3 && bodyLines.filter(tocRow).length >= 0.5 * bodyLines.length) continue;
    const capLines = captionLines(cap, lines);
    if (cap) html += '<caption>' + inlineHtml(capLines) + '</caption>';
    if (headLines.length) {
      const hc = new Map();
      for (const l of headLines) for (const c of cellsOf(l)) hc.set(colOf(c), [...(hc.get(colOf(c)) || []), c.frags]);
      html += '<thead><tr>' + Array.from({ length: n }, (_, k) => '<th>' + cellOut(hc.get(k)) + '</th>').join('') + '</tr></thead>';
    }
    html += '<tbody>';
    for (const r of rows) {
      const only0 = r.cols.size === 1 && r.cols.has(0) && r.lines.every((l) => l.bold);
      if (only0) html += `<tr class="group"><th colspan="${n}">${cellOut(r.cols.get(0))}</th></tr>`;
      else html += '<tr>' + Array.from({ length: n }, (_, k) => '<td>' + cellOut(r.cols.get(k)) + '</td>').join('') + '</tr>';
    }
    html += '</tbody></table>';
    tables.push({ kind: 'table', page: pageIndex, y: top, top, x0: g.x0, html: bookTable(html), lines: [...inside, ...capLines] });
  }

  // Tables ruled between their columns (vertical rules, a rule under the header): the rules
  // are the column boundaries, every printed line is a row.
  const vrules = boxes.filter((b) => b.x1 - b.x0 < 1.5 && b.y1 - b.y0 >= 6).sort((a, b) => b.y1 - a.y1);
  const vgroups = [];
  for (const r of vrules) {
    const mx = (r.x0 + r.x1) / 2;
    const g = vgroups.find((x) => (r.y1 >= x.y0 - 3 && r.y0 <= x.y1 + 3) || (x.xs.some((v) => Math.abs(v - mx) < 2) && r.y1 >= x.y0 - 15 && r.y0 <= x.y1 + 15));
    if (g) {
      g.y0 = Math.min(g.y0, r.y0);
      g.y1 = Math.max(g.y1, r.y1);
      if (!g.xs.some((x) => Math.abs(x - (r.x0 + r.x1) / 2) < 2)) g.xs.push((r.x0 + r.x1) / 2);
    } else vgroups.push({ y0: r.y0, y1: r.y1, xs: [(r.x0 + r.x1) / 2] });
  }
  for (const g of vgroups) {
    if (g.xs.length < 1 || g.y1 - g.y0 < 15) continue;
    const xs = g.xs.sort((a, b) => a - b);
    if (occupied.some((r) => r.x0 < xs[xs.length - 1] && r.x1 > xs[0] && r.y0 < g.y1 && r.y1 > g.y0)) continue;
    if (tables.some((t) => t.y >= g.y0 - 5 && t.y <= g.y1 + 5)) continue;
    const rowLines = lines
      .filter((l) => l.y > g.y0 - 3 && l.y < g.y1 + 3 && new Set(l.frags.map((f) => xs.filter((x) => f.x + f.w / 2 > x).length)).size >= 2)
      .sort((a, b) => b.y - a.y);
    if (rowLines.length < 2) continue;
    // columns that hold text somewhere (the strips outside the outer borders are dropped)
    const rawCol = (f) => xs.filter((x) => f.x + f.w / 2 > x).length;
    const used = [...new Set(rowLines.flatMap((l) => l.frags.map(rawCol)))].sort((a, b) => a - b);
    const n = used.length;
    const colOf = (f) => Math.max(0, used.indexOf(rawCol(f)));
    const left = Math.min(...rowLines.map((l) => l.x0));
    const right = Math.max(...rowLines.map((l) => l.x1));
    // header pieces may sit on one side only ("4  8  16  32" beside a diagonal "Streams/Mode")
    const inside = lines.filter((l) => rowLines.includes(l) || (l.y > g.y0 - 3 && l.y < g.y1 + 3 && l.x0 >= left - 30 && l.x1 <= right + 5 && l.text.trim().length < 40)).sort((a, b) => b.y - a.y);
    const headRule = boxes.filter((b) => b.y1 - b.y0 < 1.5 && b.x1 - b.x0 > 0.5 * (right - left) && b.y0 > g.y0 && b.y0 < g.y1 - 2).sort((a, b) => b.y0 - a.y0)[0];
    const cellsHtml = (ls) => {
      const by = Array.from({ length: n }, () => []);
      for (const l of ls) for (const f of l.frags) by[colOf(f)].push(f);
      return by.map((fr) => (fr.length ? inlineHtml(buildLines(fr, pageIndex, 0), null, { keepBold: true }) : ''));
    };
    let html = '<table class="data-table">';
    // caption: the nearest "Table N" line, below the table preferred (that is where LaTeX puts it)
    const capCands = lines
      .filter((l) => /^\s*(table|bảng|表)\s*\d/i.test(l.text) && ((l.y > g.y1 && l.y - g.y1 < 30) || (l.y < g.y0 && g.y0 - l.y < 70)))
      .map((l) => ({ l, d: l.y < g.y0 ? g.y0 - l.y : (l.y - g.y1) * 2 }))
      .sort((a, b) => a.d - b.d);
    const cap = capCands[0]?.l;
    const capLines = captionLines(cap, lines);
    if (cap) html += '<caption>' + inlineHtml(capLines) + '</caption>';
    const head = headRule ? inside.filter((l) => l.y > headRule.y0) : inside.slice(0, 1);
    if (head.length) html += '<thead><tr>' + cellsHtml(head).map((c) => `<th>${c}</th>`).join('') + '</tr></thead>';
    html += '<tbody>' + inside.filter((l) => !head.includes(l)).map((l) => '<tr>' + cellsHtml([l]).map((c) => `<td>${c}</td>`).join('') + '</tr>').join('') + '</tbody></table>';
    tables.push({ kind: 'table', page: pageIndex, y: g.y1, top: g.y1, x0: left, html: bookTable(html), lines: [...inside, ...capLines] });
  }
  return tables;
}

/**
 * Two pictures side by side with their captions side by side underneath: the caption lines
 * run across both. Split them at the gap between the pictures and order the flow as
 * picture 1, caption 1, picture 2, caption 2 (so each caption lands on its own figure).
 */
function splitSideBySideCaptions(lines, images, pageIndex) {
  // (drawings carry their region, embedded bitmaps their placement box)
  const at0 = (i) => i.region || i.box;
  const pics = images.filter(at0).sort((a, b) => at0(a).x0 - at0(b).x0);
  for (let i = 0; i < pics.length; i++) {
    for (let j = i + 1; j < pics.length; j++) {
      const a = at0(pics[i]);
      const b = at0(pics[j]);
      if (Math.abs(a.y0 - b.y0) > 15 || a.x1 > b.x0) continue;
      const split = (a.x1 + b.x0) / 2;
      const below = Math.min(a.y0, b.y0);
      const across = lines.filter((l) => l.y < below && below - l.y < 45 && l.frags.some((f) => f.x + f.w / 2 < split) && l.frags.some((f) => f.x + f.w / 2 > split));
      if (!across.length || !CAPTION_START_RE.test(across[0].text)) continue;
      const left = across.flatMap((l) => buildLines(l.frags.filter((f) => f.x + f.w / 2 < split), pageIndex, l.col));
      const right = across.flatMap((l) => buildLines(l.frags.filter((f) => f.x + f.w / 2 >= split), pageIndex, l.col));
      // (one caption centred under both pictures is not two: the right half must name its figure too)
      if (!right.length || !CAPTION_START_RE.test(right[0].text)) continue;
      const lowY = Math.min(...left.map((l) => l.y));
      right.forEach((l, k) => (l.y = l.top = lowY - 2 - 0.01 * k));
      pics[j].y = pics[j].top = lowY - 0.5; // after caption 1, before caption 2 (flow tolerance is 1pt)
      const at = lines.indexOf(across[0]);
      lines = lines.filter((l) => !across.includes(l));
      lines.splice(at, 0, ...left, ...right);
    }
  }
  return lines;
}

/** Full-width lines split the page into bands; inside a band: left column, then right. */
function reorderBands(fullLines, leftLines, rightLines) {
  const dividers = [...fullLines].sort((a, b) => b.y - a.y);
  const result = [];
  let upper = Infinity;
  const take = (arr, hi, lo) => arr.filter((l) => l.y < hi && l.y >= lo);
  for (const d of dividers) {
    result.push(...take(leftLines, upper, d.y + 0.01), ...take(rightLines, upper, d.y + 0.01), d);
    upper = d.y;
  }
  result.push(...take(leftLines, upper, -Infinity), ...take(rightLines, upper, -Infinity));
  return result;
}

// ---------------------------------------------------------------------------
// vector figures (diagrams, charts, ruled tables): detected from path operators,
// rendered to PNG with @napi-rs/canvas
// ---------------------------------------------------------------------------

let canvasModule; // undefined = not tried, null = unavailable
async function loadCanvas() {
  if (canvasModule === undefined) {
    try {
      canvasModule = await import('@napi-rs/canvas');
    } catch {
      canvasModule = null;
    }
  }
  return canvasModule;
}

const paintOps = () => {
  const O = pdfjs.OPS;
  return new Set([O.stroke, O.closeStroke, O.fill, O.eoFill, O.fillStroke, O.eoFillStroke, O.closeFillStroke, O.closeEOFillStroke]);
};

/** Bounding boxes (page coordinates, origin bottom-left) of everything painted with path operators. */
function collectPathBoxes(ops, view) {
  const OPS = pdfjs.OPS;
  const paint = paintOps();
  const boxes = [];
  let ctm = [1, 0, 0, 1, 0, 0];
  const stack = [];
  for (let i = 0; i < ops.fnArray.length; i++) {
    const fn = ops.fnArray[i];
    const args = ops.argsArray[i];
    if (fn === OPS.save) stack.push(ctm);
    else if (fn === OPS.restore) ctm = stack.pop() || ctm;
    else if (fn === OPS.transform) ctm = matMul(args, ctm);
    else if (fn === OPS.paintFormXObjectBegin) {
      stack.push(ctm);
      if (Array.isArray(args?.[0])) ctm = matMul(args[0], ctm);
    } else if (fn === OPS.paintFormXObjectEnd) ctm = stack.pop() || ctm;
    else if (fn === OPS.constructPath && paint.has(args[0]) && args[2]) {
      const [minX, minY, maxX, maxY] = args[2];
      if (![minX, minY, maxX, maxY].every(Number.isFinite)) continue;
      const xs = [];
      const ys = [];
      for (const [x, y] of [[minX, minY], [maxX, minY], [minX, maxY], [maxX, maxY]]) {
        xs.push(ctm[0] * x + ctm[2] * y + ctm[4] - view[0]);
        ys.push(ctm[1] * x + ctm[3] * y + ctm[5] - view[1]);
      }
      boxes.push({ x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) });
    }
  }
  return boxes;
}

// Characters that only appear in typeset formulas (plus primes and Greek).
const MATH_CHARS = /[=+−×÷±∂∑∏∫√≤≥≠≈∞∈∇·∘◦⊗⊕′″'’\u0391-\u03c9⌈⌉⌊⌋⎡⎢⎣⎤⎥⎦⎛⎜⎝⎞⎟⎠⎧⎨⎩⎫⎬⎭|]/g;
// lowercase words that are really math operators, not prose
const MATH_WORDS = new Set(['sin', 'cos', 'tan', 'log', 'exp', 'det', 'max', 'min', 'lim', 'mod', 'arg', 'sup', 'inf', 'atan', 'acos', 'asin', 'sqrt']);

function isMathLine(l, maxWordRatio = 0.3) {
  if (l.mono) return false;
  const t = l.text.trim();
  if (!t || CAPTION_START_RE.test(t)) return false;
  // "C++", "C++14" and unit prefixes (μs) are not formulas
  const m = t.replace(/[A-Za-z]\+\+/g, 'Cpp').replace(/[µμ](?=s\b|m\b)/g, 'u');
  const tokens = m.split(/\s+/);
  // running prose is full of lowercase words ("is", "the", "vector"); formulas are not
  // (3+ letters: "dx", "ey" in "dx + ey + f" are variables, not words)
  // text set in a math font ("cixi" in math italic) or in sub/superscripts ("M_diff") is never a word
  const isWord = (w) => /^[a-z]{3,}[,.;:)]?$/.test(w) && !MATH_WORDS.has(w.replace(/[,.;:)]$/, ''));
  const words = l.segs.some((s) => s.math || s.sub || s.sup)
    ? l.segs.filter((s) => !s.math && !s.sub && !s.sup).flatMap((s) => s.text.split(/\s+/)).filter(isWord).length
    : tokens.filter(isWord).length;
  const wordRatio = words / tokens.length;
  const mathCount = (m.match(MATH_CHARS) || []).length;
  const primes = (m.match(/['′’]/g) || []).length;
  const fragsPerChar = l.frags.length / t.length;
  if (primes >= 3 && wordRatio < 0.4) return true;
  // an equation number set far right of the expression: "C = M        (2.86)"
  const lastF = l.frags[l.frags.length - 1];
  const prevF = l.frags[l.frags.length - 2];
  if (mathCount >= 1 && prevF && /^\(\s*\d+(\.\d+)+[a-z]?\s*\)$/.test(lastF.str.trim()) && lastF.x - (prevF.x + prevF.w) > 4 * l.size && wordRatio < maxWordRatio) return true;
  const mathFontChars = l.segs.filter((s) => s.math).reduce((n, s) => n + s.text.replace(/\s/g, '').length, 0);
  if (mathFontChars >= 0.6 * t.replace(/\s/g, '').length && words <= 1 && wordRatio < maxWordRatio) return true;
  if (mathCount >= 2 && wordRatio < maxWordRatio) return true;
  if (mathCount >= 1 && l.frags.length >= 4 && fragsPerChar > 0.3 && wordRatio < Math.min(0.25, maxWordRatio)) return true;
  return false;
}

// the lowest ink of a line: its baseline, or below it the lowered glyphs it carries (the
// denominator subscripts of a small fraction set on the same line: "d_max − d_min")
// ...and its highest: an extension-font ∑ grouped by the baseline it sits on still reaches up
// from its own (higher) one
const lineTop = (l) => Math.max(l.y + 1.05 * l.size, ...l.frags.map((f) => f.y + 0.45 * f.size));
const lineBottom = (l) => Math.min(l.y - 0.45 * l.size, ...l.frags.map((f) => f.y - 0.35 * f.size));

// The words of a line outside its math runs and scripts. A run glued to the letter before it
// is an unmarked subscript ("d" + "max", "H" + "proj, ogl"); a run that starts with punctuation
// ("X" + ", for some matrix") is ordinary text.
const wordText = (l) =>
  l.segs
    ? l.segs
        .map((s, i) => {
          if (s.sub || s.sup || s.math) return '';
          if (i > 0 && /^[A-Za-z0-9]/.test(s.text) && /[A-Za-z]$/.test(l.segs[i - 1].text)) return '';
          return s.text;
        })
        .join(' ')
    : l.text;

// a line of running text: three or more real words outside its math runs and scripts
// ("0 ≤ i < n, then the final sphere has center"); the words of a cases row do not count
const prosey = (l) => {
  const plain = wordText(l);
  // (a function's argument is no prose word: "Cost_Lua(depth) + Cost_native(depth) when depth ≤ 13")
  const args = new Set([...l.text.matchAll(/[A-Za-z0-9]\(([a-z]{3,})\)/g)].map((m) => m[1]));
  const words = (plain.match(/\b[a-z]{3,}\b/g) || []).filter((w) => !args.has(w) && !/^(otherwise|elsewhere|else|if|when|for|all|and|sin|cos|tan|log|exp|det|max|min)$/.test(w));
  // capitalised words count too once there is some lowercase prose ("(a) Exchange b₄ and ē₅, L = {…}.
  // This exchange causes"), but not function names in a formula ("Length(t)", "Speed(t)")
  const caps = words.length >= 2 ? (plain.match(/\b[A-Z][a-z]{2,}\b(?!\s*\()/g) || []).length : 0;
  return words.length + caps >= 3;
};

/** Consecutive formula-looking lines -> regions to render as pictures. */
function findMathRegions(lines, pageW, margins = { left: 0, right: pageW }) {
  // a display formula is set off from the text block (indented / centred) and has (almost) no words
  // (the last line of a paragraph is short too, but it starts at the left margin)
  // (a wide formula starts barely right of the margin, or left of it: a line without a single
  // word is set off by any indent at all — prose lines start on the margin itself)
  // (only a wide line, with bracket pieces or without column gaps: not a list item's continuation
  // "Q(x + 1, y − 1) ≥ 0." nor a row of a table of terms)
  const noWord = (l) => !/[a-z]{3,}/.test(wordText(l).replace(/\b(det|sin|cos|tan|log|exp|max|min|lim)\b/g, ''));
  const wideMath = (l) =>
    l.x0 > margins.left + 0.3 * l.size &&
    l.x1 - l.x0 > 0.6 * (margins.right - margins.left) &&
    noWord(l) &&
    (/[⎡-⎯]/.test(l.text) || !l.frags.slice(1).some((f, k) => f.x - (l.frags[k].x + l.frags[k].w) > 1.2 * l.size));
  // (a "line" of nothing but radical signs is the raised "√" of inline roots in the prose under
  // it: "y₁ = (√3 − 1)/√3", not a formula of its own)
  const isDisplay = (l) => !/^[√\s]+$/.test(l.text) && isMathLine(l, 0.2) && (l.x0 > margins.left + 1.5 * l.size || l.x0 < margins.left - 0.8 * l.size || wideMath(l)) && !prosey(l);
  const regions = [];
  let cur = null;
  const close = () => {
    if (!cur) return;
    const chars = cur.lines.reduce((n, l) => n + l.text.trim().length, 0);
    if (chars >= 3) {
      const x0 = Math.min(...cur.lines.map((l) => l.x0));
      const x1 = Math.max(...cur.lines.map((l) => l.x1));
      const y0 = Math.min(...cur.lines.map(lineBottom));
      const y1 = Math.max(...cur.lines.map(lineTop));
      regions.push({
        x0: Math.max(0, x0 - 3),
        x1: Math.min(pageW, x1 + 3),
        y0: y0 - 2,
        y1: y1 + 2,
        math: true,
        alt: cur.lines.map((l) => l.text.trim()).join(' ').replace(/\s+/g, ' '),
      });
    }
    cur = null;
  };
  for (const l of lines) {
    if (!isDisplay(l)) {
      close();
      continue;
    }
    const last = cur?.lines[cur.lines.length - 1];
    if (last && last.col === l.col && last.y - l.y <= 2.6 * Math.max(last.size, l.size)) cur.lines.push(l);
    else {
      close();
      cur = { lines: [l] };
    }
  }
  close();

  // A big extension-font delimiter ("{" of a cases block) is display math by itself: the
  // lines whose entries start right of it, under its top, are its rows (even when they say
  // "when depth ≤ 13"), and the line that carries it ("Cost(depth) = {") belongs too.
  for (const l of lines) {
    for (const f of l.frags) {
      if (!f.hang || !/^[{([|]$/.test(f.str.trim())) continue;
      const rows = [l];
      const start = f.x + f.w;
      for (const m of lines) {
        if (m === l || m.y >= f.y + 0.3 * f.size || f.y - m.y > 3.5 * f.size) continue;
        const first = m.frags.find((g) => g.x >= start - 1);
        if (first && !prosey(m) && Math.abs(first.x - start) < 2 * f.size && m.frags.every((g) => g.x >= start - 1 || m.y > f.y - 2.2 * f.size)) rows.push(m);
      }
      if (rows.length < 2) continue;
      // the carrying line may sit at the middle of the brace: take lines left of it in the band
      for (const m of lines) if (!rows.includes(m) && m.x1 <= f.x + 1 && m.x1 > f.x - 20 * f.size && m.y < f.y && f.y - m.y < 3 * f.size && m.text.trim().length < 60 && !prosey(m)) rows.push(m);
      const x0 = Math.min(...rows.map((m) => m.x0));
      const x1 = Math.max(...rows.map((m) => m.x1));
      const y0 = Math.min(...rows.map(lineBottom));
      const y1 = Math.max(f.y + 0.3 * f.size, ...rows.map(lineTop));
      regions.push({ x0: Math.max(0, x0 - 3), x1: Math.min(pageW, x1 + 3), y0: y0 - 2, y1: y1 + 2, math: true, alt: rows.map((m) => m.text.trim()).join(' ') });
    }
  }

  // Matrix rows like "1 1 1 1", bracket pieces and limits have no operators: absorb any
  // prose-free line that overlaps a formula region (or sits right against it).
  // (short "0, otherwise" / "x, if x > 0" rows of a cases block count as formula too)
  const proseFree = (l) => {
    if (l.mono) return false;
    // (sub/superscripts and math-font runs are never prose: "d_max d_min" reads "ddmaxmax" as text)
    const plain = wordText(l);
    let t = plain.replace(/\b(sin|cos|tan|log|exp|det|max|min)\b/g, '');
    if (t.trim().split(/\s+/).length <= 6) t = t.replace(/\b(otherwise|elsewhere|else|if|when|for|all)\b/g, '');
    return !/[a-z]{3,}/.test(t);
  };
  for (const r of regions) {
    for (let pass = 0; pass < 3; pass++) {
      let grew = false;
      for (const l of lines) {
        if (!proseFree(l)) continue;
        // (a page number in bold under the formula is not one of its rows)
        if (/^\d{2,4}$/.test(l.text.trim()) && l.frags.every((f) => f.bold)) continue;
        const ly0 = lineBottom(l);
        const ly1 = lineTop(l);
        // (a row lying within the formula's width may sit a little further off: the last matrix
        // row of small stacked fractions has its baseline between numerator and denominator)
        const within = l.x0 >= r.x0 - 4 && l.x1 <= r.x1 + 4;
        // ...but not across a line of words between them ("and radius" between two formulas)
        // (a line running through the formula with a note beside it, "det(M) = −det [u₀ u₁ u₂]
        // Cofactor expansion is by last column.", is not between: only its part over the formula counts)
        const ry = (r.y0 + r.y1) / 2;
        const wordsOver = (m) => /[a-z]{3,}/.test(m.frags.filter((f) => !f.sub && !f.sup && f.x + f.w > r.x0 && f.x < r.x1).map((f) => f.str).join(' ').replace(/\b(det|sin|cos|tan|log|exp|max|min|lim)\b/g, ''));
        const across = within && lines.some((m) => m !== l && !proseFree(m) && m.y > Math.min(l.y, ry) && m.y < Math.max(l.y, ry) && (m.x1 < r.x0 || m.x0 > r.x1 ? /[a-z]{3,}/.test(m.text) : wordsOver(m)));
        const reach = within && !across ? 1.6 * Math.max(l.size, 7) : 0.6 * l.size;
        // (an equation number set far right, level with the middle of a tall formula)
        const eqno = /^\(\s*[\dA-Z]+(\.\d+)*[a-z]?\s*\)$/.test(l.text.trim()) && l.y > r.y0 && l.y < r.y1 && l.x0 > r.x1 && l.x0 - r.x1 < 0.4 * pageW;
        const near = eqno || (l.x1 >= r.x0 - 4 && l.x0 <= r.x1 + 4 && ly1 >= r.y0 - reach && ly0 <= r.y1 + reach);
        if (!near) continue;
        const nb = { x0: Math.min(r.x0, l.x0 - 3), x1: Math.max(r.x1, l.x1 + 3), y0: Math.min(r.y0, ly0 - 2), y1: Math.max(r.y1, ly1 + 2) };
        if (nb.x0 !== r.x0 || nb.x1 !== r.x1 || nb.y0 !== r.y0 || nb.y1 !== r.y1) {
          Object.assign(r, nb);
          if (!r.alt.includes(l.text.trim())) r.alt += ' ' + l.text.trim();
          grew = true;
        }
      }
      if (!grew) break;
    }
  }
  // The left-hand side of a line that runs through a formula ("det(M)" before "= −det [ … ]",
  // a note on the right): glyphs just left of the region, without words, belong to it.
  for (const r of regions) {
    for (const m of lines) {
      if (m.y < r.y0 || m.y > r.y1 || m.x1 <= r.x0 || m.x0 >= r.x0) continue;
      const left = m.frags.filter((f) => f.x + f.w <= r.x0 + 1).sort((a, b) => b.x - a.x);
      let edge = r.x0;
      const took = [];
      for (const f of left) {
        if (edge - (f.x + f.w) > 1.5 * m.size) break;
        took.push(f);
        edge = f.x;
      }
      if (!took.length || took.length < left.length) continue; // (only a whole line start, not the end of a sentence)
      const t = took.map((f) => f.str).join(' ').replace(/\b(det|sin|cos|tan|log|exp|max|min|lim|tr)\b/g, '');
      if (/[a-z]{3,}/.test(t) || !t.trim()) continue;
      r.x0 = edge - 3;
    }
  }
  // merge formula pieces that touch (fraction bars, multi-row matrices)
  for (let i = 0; i < regions.length; i++) {
    for (let j = i + 1; j < regions.length; j++) {
      const a = regions[i];
      const b = regions[j];
      if (a.x0 <= b.x1 && b.x0 <= a.x1 && a.y0 <= b.y1 + 4 && b.y0 <= a.y1 + 4) {
        Object.assign(a, { x0: Math.min(a.x0, b.x0), x1: Math.max(a.x1, b.x1), y0: Math.min(a.y0, b.y0), y1: Math.max(a.y1, b.y1), alt: a.alt.includes(b.alt) ? a.alt : a.alt + ' ' + b.alt });
        regions.splice(j, 1);
        j = i;
      }
    }
  }
  for (const r of regions) r.x1 = Math.min(pageW, r.x1);
  return regions;
}

function mergeRegions(regions) {
  const out = regions.map((r) => ({ ...r }));
  for (let i = 0; i < out.length; i++) {
    for (let j = i + 1; j < out.length; j++) {
      const a = out[i];
      const b = out[j];
      if (a.x0 <= b.x1 && b.x0 <= a.x1 && a.y0 <= b.y1 + 2 && b.y0 <= a.y1 + 2) {
        out[i] = { ...a, x0: Math.min(a.x0, b.x0), x1: Math.max(a.x1, b.x1), y0: Math.min(a.y0, b.y0), y1: Math.max(a.y1, b.y1), alt: (a.alt || '').includes(b.alt || '') ? a.alt : [a.alt, b.alt].filter(Boolean).join(' ') };
        out.splice(j, 1);
        j = i;
      }
    }
  }
  return out;
}

const ACCENTS = { 'ˆ': '̂', '^': '̂', '˜': '̃', '¨': '̈', '˙': '̇', '¯': '̄', '→': '⃗', '´': '́', '˘': '̆', 'ˇ': '̌' };
const LEFT_PIECES = /^[⎡⎢⎣⎛⎜⎝⎧⎨⎩⎪]+$/;
const RIGHT_PIECES = /^[⎤⎥⎦⎞⎟⎠⎫⎬⎭⎪]+$/;
const BIG_OPS = /^[∑∏∐⋃⋂∫∮∬]$/;
const escMath = (t) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function unitOf(f) {
  let html = escMath(f.str);
  if (f.italic && /[A-Za-z]/.test(f.str)) html = '<i>' + html + '</i>';
  if (f.bold) html = '<b>' + html + '</b>';
  // extension-font glyphs (bracket pieces, display ∑) hang from their baseline
  if (f.hang) return { x0: f.x, x1: f.x + f.w, y: f.y, top: f.y + f.size * 0.05, bottom: f.y - f.size * 0.95, size: f.size, text: f.str, html, hang: true };
  return { x0: f.x, x1: f.x + f.w, y: f.y, top: f.y + f.size * 0.72, bottom: f.y - f.size * 0.22, size: f.size, text: f.str, html };
}

/** Lay units out as rows; small raised/lowered units become <sup>/<sub> of their row. */
function rowsHtml(units, med) {
  if (!units.length) return [];
  const main = units.filter((u) => u.size >= med * 0.85 || u.compound);
  const rows = [];
  for (const u of [...main].sort((a, b) => b.y - a.y)) {
    const r = rows.find((row) => Math.abs(row.y - u.y) <= 0.45 * med);
    if (r) r.items.push({ u, role: '' });
    else rows.push({ y: u.y, items: [{ u, role: '' }] });
  }
  const DELIM = /^[()[\]{}|‖⟨⟩]+$/;
  const EQNO = /^\(\s*[\dA-Z]+(\.\d+)*[a-z]?\s*\)$/;
  const SIGN = /^[=≤≥≈≡≠<>+−\-×·,]+$/;
  const orphan = (r) => r.items.every((it) => DELIM.test(it.u.text.trim()) || SIGN.test(it.u.text.trim())) || (r.items.length === 1 && EQNO.test(r.items[0].u.text.trim()));
  // a row whose vertical span contains y: a lone "=" beside a tall matrix belongs to that row
  const spans = (o, y) => o.items.some((it) => it.u.compound && it.u.top - it.u.bottom > 1.5 * med && y > it.u.bottom && y < it.u.top);
  // "ī =" / "σ =" printed at the middle of a tall matrix or cases block beside it: same row
  for (const r of [...rows]) {
    if (!rows.includes(r)) continue;
    // (a row with a tall block of its own joins only beside a block of about the same height:
    // "V = { … } = { … }", the two braces' rows a little apart)
    const ownTall = r.items.filter((it) => it.u.compound && it.u.top - it.u.bottom > 1.5 * med);
    const target = rows.find((o) => {
      if (o === r) return false;
      const tall = o.items.find((it) => it.u.compound && it.u.top - it.u.bottom > 1.5 * med && r.y + 0.25 * med > it.u.bottom + 0.2 * med && r.y + 0.25 * med < it.u.top - 0.2 * med);
      if (!tall) return false;
      const overlap = (a) => Math.min(a.top, tall.u.top) - Math.max(a.bottom, tall.u.bottom) >= 0.6 * Math.min(a.top - a.bottom, tall.u.top - tall.u.bottom);
      if (ownTall.some((it) => !overlap(it.u))) return false;
      return r.items.every((it) => it.u.x1 <= tall.u.x0 + 1 || it.u.x0 >= tall.u.x1 - 1);
    });
    if (!target) continue;
    target.items.push(...r.items);
    rows.splice(rows.indexOf(r), 1);
  }
  for (const r of [...rows]) {
    if (!orphan(r)) continue;
    const isNo = r.items.length === 1 && EQNO.test(r.items[0].u.text.trim());
    const cands = rows.filter((o) => o !== r && !orphan(o));
    const target = cands.find((o) => spans(o, r.y + 0.25 * med)) || cands.sort((a, b) => Math.abs(a.y - r.y) - Math.abs(b.y - r.y))[0];
    if (!target || (!spans(target, r.y + 0.25 * med) && Math.abs(target.y - r.y) > (isNo ? 4 : 2.5) * med)) continue;
    // (an equation number on a line of its own under a formula as wide as the page stays the
    // number, not an item sorted in by x: "… + Fᵢ" over "(9.4)")
    if (isNo && !target.eqnoU) target.eqnoU = r.items[0].u;
    else target.items.push(...r.items);
    rows.splice(rows.indexOf(r), 1);
  }
  // (left to right, so a script run can carry on from its own previous glyph)
  for (const u of units.filter((v) => !main.includes(v)).sort((a, b) => a.x0 - b.x0)) {
    let best = null;
    for (const r of rows) if (!best || Math.abs(r.y - u.y) < Math.abs(best.y - u.y)) best = r;
    if (!best || Math.abs(best.y - u.y) > 1.3 * med) {
      // the exponent of a tall delimiter ("|∑ … − P_k|²") sits up by its top corner
      const tall = rows.flatMap((r) => r.items.map((it) => ({ r, it }))).find(({ it }) => it.u.top != null && it.u.top - it.u.bottom > 1.5 * med && Math.abs(u.x0 - it.u.x1) < 0.6 * med && u.y > it.u.y && u.y < it.u.top + 0.5 * med);
      if (tall && u.text.trim().length <= 3) {
        tall.r.items.push({ u, role: 'sup' });
        continue;
      }
      rows.push({ y: u.y, items: [{ u, role: '' }] });
      continue;
    }
    // raised/lowered relative to the letter the script is attached to (the row's reference may be
    // a taller neighbour: a fraction or bracket centred on the axis), else to the row
    const base = best.items.filter((it) => !it.role && !it.u.compound && it.u.x1 <= u.x0 + 0.3 * med && u.x0 - it.u.x1 < 1.5 * med).sort((a, b) => b.u.x1 - a.u.x1)[0];
    // (a long script runs on past the reach of its letter: "2^{L/2−1}" — the "1" goes on from the
    // "−" right before it, at the same height)
    const run = best.items.filter((it) => it.role && Math.abs(it.u.y - u.y) < 0.15 * med && u.x0 - it.u.x1 > -0.3 * med && u.x0 - it.u.x1 < 0.3 * med).sort((a, b) => b.u.x1 - a.u.x1)[0];
    if (run && (!base || run.u.x1 > base.u.x1)) {
      best.items.push({ u, role: run.role });
      continue;
    }
    const refY = base ? base.u.y : best.y;
    const role = u.y > refY + 0.18 * med ? 'sup' : u.y < refY - 0.12 * med ? 'sub' : '';
    best.items.push({ u, role });
  }
  rows.sort((a, b) => b.y - a.y);
  const itemsHtml = (items) => {
    let html = '';
    let prev = null;
    for (const it of items) {
      // (wide gaps are columns: "R   U   D | 0" over "−RᵀE  −UᵀE  −DᵀE | 1")
      if (prev && it.u.x0 - prev.u.x1 > 1.2 * med && !it.role) html += ' <span class="mgap"></span> ';
      // (the gap around an operator is narrower: "y₀z₁ − z₀y₁", "1 + b₀")
      else if (prev && it.u.x0 - prev.u.x1 > (/^[−+=×<>≤≥]/.test(it.u.text.trim()) || /[−+=×<>≤≥]$/.test(prev.u.text.trim()) ? 0.08 : 0.2) * med && !it.role) html += ' ';
      const h = it.role ? '<' + it.role + '>' + it.u.html.trim() + '</' + it.role + '>' : it.u.html;
      // merge consecutive scripts of the same kind
      if (it.role && prev?.role === it.role && it.u.x0 - prev.u.x1 < 0.3 * med) html = html.replace(new RegExp('</' + it.role + '>$'), '') + it.u.html.trim() + '</' + it.role + '>';
      else html += h;
      prev = it;
    }
    // (a binary operator spaced after but not before it: "Bst+ Ct²", "z<sub>1</sub>− z")
    return fixPrimes(html.replace(/\s+/g, ' ').replace(/([^\s([{])([+−=×]) /g, '$1 $2 ').trim());
  };
  return rows.map((r) => {
    const items = r.items.sort((a, b) => a.u.x0 - b.u.x0);
    // stacked limits/scripts on one base ("∑" with "i=1" below and "m" above) interleave by x:
    // the lowered run first, then the raised one
    for (let i = 0; i < items.length; i++) {
      if (!items[i].role) continue;
      let j = i;
      while (j < items.length && items[j].role) j++;
      const run = items.slice(i, j);
      const subs = run.filter((it) => it.role === 'sub');
      const sups = run.filter((it) => it.role === 'sup');
      if (subs.length && sups.length && Math.min(...sups.map((it) => it.u.x0)) < Math.max(...subs.map((it) => it.u.x1)) && Math.min(...subs.map((it) => it.u.x0)) < Math.max(...sups.map((it) => it.u.x1))) items.splice(i, run.length, ...subs, ...sups);
      i = j;
    }
    let eqno = r.eqnoU ? escMath(r.eqnoU.text.trim()) : '';
    const last = items[items.length - 1];
    if (!eqno && items.length > 1 && EQNO.test(last.u.text.trim()) && last.u.x0 - items[items.length - 2].u.x1 > (/^\(\d+\.\d+[a-z]?\)$/.test(last.u.text.trim()) ? 1.2 : 2) * med) {
      eqno = escMath(last.u.text.trim());
      items.pop();
    }
    // first relation sign on the row: multi-line derivations are aligned on it
    const k = items.findIndex((it) => !it.role && REL.test(it.u.text.trim()));
    return {
      html: itemsHtml(items),
      eqno,
      x0: items[0]?.u.x0 ?? 0,
      relX: k >= 0 ? items[k].u.x0 : null,
      lhs: k > 0 ? itemsHtml(items.slice(0, k)) : '',
      rhs: k >= 0 ? itemsHtml(items.slice(k)) : itemsHtml(items),
    };
  });
}
const REL = /^(=|≤|≥|≈|≡|≠|<|>|∼|≃|⇒|⇔|→)(\s|$)/;

let lastMathStray = false;
const rowsInline = (units, med) => rowsHtml(units, med).map((r) => r.html + (r.eqno ? ' ' + r.eqno : '')).join(' ');

/**
 * Rebuild a display formula from glyph positions: fraction bars and radical overbars come
 * from the page's path boxes, matrices from stacked bracket pieces, limits from small glyphs
 * above/below a big operator, accents from marks sitting over a letter.
 */
function mathToHtml(region, lines, boxes) {
  lastMathStray = false;
  const inR = (x, y) => x >= region.x0 - 1 && x <= region.x1 + 1 && y >= region.y0 - 1 && y <= region.y1 + 1;
  let frags = lines.flatMap((l) => l.frags).filter((f) => f.str.trim() && inR(f.x + f.w / 2, f.y + f.size * 0.3)).map((f) => ({ ...f }));
  if (!frags.length) return null;
  // extension-font runs like "{ (" are separate big glyphs: split them (positions estimated)
  frags = frags.flatMap((f) => {
    const chars = [...f.str].filter((c) => c.trim());
    if (!f.hang || chars.length < 2) return [f];
    const n = [...f.str].length;
    return [...f.str].map((c, i) => ({ ...f, str: c, x: f.x + (i * f.w) / n, w: f.w / n })).filter((p) => p.str.trim());
  });
  // an accent set in the same run as the sign before it ("− ˆ" then "U"): split it off, raised
  // a little like the accents set on their own, so it lands on the letter after
  const SPLIT_ACCENT = (c) => !!ACCENTS[c] && c !== '→' && c !== '^';
  frags = frags.flatMap((f) => {
    const chars = [...f.str];
    if (chars.length < 2 || !chars.some(SPLIT_ACCENT) || chars.every((c) => SPLIT_ACCENT(c) || !c.trim())) return [f];
    const n = chars.length;
    const out = [];
    let run = null;
    chars.forEach((c, i) => {
      const x = f.x + (i * f.w) / n;
      if (SPLIT_ACCENT(c)) {
        run = null;
        out.push({ ...f, str: c, x, w: f.w / n, y: f.y + 0.2 * f.size });
      } else if (run) {
        run.str += c;
        run.w += f.w / n;
      } else out.push((run = { ...f, str: c, x, w: f.w / n }));
    });
    return out.filter((p) => p.str.trim());
  });
  // the formula's body size: the largest size common enough to be the base line (subscripts can
  // outnumber the letters they hang from: "X_{i₀,i₁,i₂}"); delimiters and big operators aside
  const med = (() => {
    const body = frags.filter((f) => !f.hang && !BIG_OPS.test(f.str.trim()) && !/^[()[\]{}|]$/.test(f.str.trim()));
    if (!body.length) return percentile(frags.map((f) => f.size), 0.75) || 10;
    const count = new Map();
    for (const f of body) count.set(round(f.size), (count.get(round(f.size)) || 0) + 1);
    const common = [...count.entries()].filter(([, n]) => n >= 0.15 * body.length).map(([s]) => s);
    return common.length ? Math.max(...common) : percentile(body.map((f) => f.size), 0.75);
  })();

  // accents over letters -> combining marks
  for (const a of frags) {
    const ch = a.str.trim();
    if (ch.length !== 1 || !ACCENTS[ch]) continue;
    const cx = a.x + a.w / 2;
    // (a hat over a bold or slanted capital can start a little left of the letter's box)
    // (a spacing accent can sit on the letter's own baseline, raised by its glyph: "˙" + "q(t)")
    const level = /[˙¨ˆ˜¯´`ˇ˘]/.test(ch);
    const target = frags.filter((f) => f !== a && !f.used && f.x - 0.3 * med <= cx && f.x + f.w + 1 >= cx && (f.y < a.y || (level && Math.abs(f.y - a.y) < 0.05 * med)) && a.y - f.y < med * 1.1).sort((p, q) => q.y - p.y)[0];
    if (!target || !target.str.length) continue;
    // letters of the run, each with the marks already put on it ("V̂V" + a second hat → "V̂V̂")
    const letters = target.str.match(/\P{M}\p{M}*/gu) || [target.str];
    const n = letters.length;
    const i = Math.min(n - 1, Math.max(0, Math.floor((cx - target.x) / (target.w / n || 1))));
    letters[i] += ACCENTS[ch];
    target.str = letters.join('');
    a.used = true;
  }
  let units = frags.filter((f) => !f.used).map(unitOf);
  // Display-size operators from math extension fonts (∑ ∏ …) hang from a baseline set well
  // above the row they belong to: re-seat them on the baseline of their operand and give them
  // their real (taller) extent, so limits above/below can be found and no phantom row appears.
  for (const op of units) {
    if (!BIG_OPS.test(op.text.trim())) continue;
    // (a text-size "∑" carries its limits as scripts right of it: its operand comes after them)
    let reach = op.x1;
    for (let grew = true; grew; ) {
      grew = false;
      for (const s of units) {
        if (s === op || s.size >= 0.85 * med || s.x0 < op.x1 - 1 || s.x0 > reach + 0.3 * med || s.x1 <= reach || s.y > op.y + 1.2 * med || s.y < op.y - 2.5 * med) continue;
        reach = s.x1;
        grew = true;
      }
    }
    let right = units
      .filter((u) => u !== op && !BIG_OPS.test(u.text.trim()) && u.size >= med * 0.85 && u.x0 >= op.x1 - 1 && u.x0 - reach < 1.5 * med && op.y - u.y > 0.3 * med && op.y - u.y < 2 * med)
      .sort((a, b) => a.x0 - b.x0)[0];
    // (an operand that is a fraction: the row runs through its bar, not its denominator —
    // "∑ (a − xᵢ)/Lᵢ")
    const bar = boxes
      .filter((b) => b.y1 - b.y0 < 2 && b.x1 - b.x0 > 3 && inR((b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2) && b.x0 >= op.x1 - 1 && b.x0 - reach < 1.5 * med && op.y - (b.y0 + b.y1) / 2 > 0 && op.y - (b.y0 + b.y1) / 2 < 1.5 * med)
      .sort((a, b) => a.x0 - b.x0)[0];
    if (bar && (!right || bar.x0 <= right.x0 + 1)) right = { y: (bar.y0 + bar.y1) / 2 - 0.28 * med };
    if (!right) continue;
    const axis = right.y + 0.25 * med;
    op.oy = op.y;
    op.top = op.y + 0.1 * op.size;
    op.bottom = 2 * axis - op.top;
    op.y = right.y;
  }
  // (a double sum "∑∑ B P": the first operator's neighbour is the second one — it sits on the
  // same row)
  for (let grew = true; grew; ) {
    grew = false;
    for (const op of units) {
      if (!BIG_OPS.test(op.text.trim()) || op.oy != null) continue;
      const next = units.find((u) => u !== op && u.oy != null && BIG_OPS.test(u.text.trim()) && Math.abs(u.oy - op.y) < 0.5 && u.x0 >= op.x1 - 1 && u.x0 - op.x1 < 2.5 * med);
      if (!next) continue;
      Object.assign(op, { oy: op.y, top: next.top, bottom: next.bottom, y: next.y });
      grew = true;
    }
  }
  const take = (list) => {
    units = units.filter((u) => !list.includes(u));
  };

  const BAR_PIECE = /^[∣⎪|‖]$/;
  for (const a of [...units]) {
    if (!units.includes(a) || !BAR_PIECE.test(a.text.trim())) continue;
    const stack = [a];
    let grew = true;
    while (grew) {
      grew = false;
      for (const u of units) {
        if (stack.includes(u) || !BAR_PIECE.test(u.text.trim()) || Math.abs(u.x0 - a.x0) > 2) continue;
        if (stack.some((v) => Math.abs(v.y - u.y) <= 1.2 * med)) {
          stack.push(u);
          grew = true;
        }
      }
    }
    if (stack.length < 2) continue;
    const top = Math.max(...stack.map((u) => u.top));
    const bottom = Math.min(...stack.map((u) => u.bottom));
    take(stack);
    units.push({ x0: a.x0, x1: Math.max(...stack.map((u) => u.x1)), y: (top + bottom) / 2 - 0.25 * med, top, bottom, size: med, text: a.text.trim() === '‖' ? '‖' : '|', html: a.text.trim() === '‖' ? '‖' : '|', compound: true });
  }
  // the baseline of the next hanging bracket under this one, beside it: what this one encloses
  // lies above it ("= 0.5 ( … )" line after line, each line its own pair; "(2ᴸᐟ² + 1)(2ᴸᐟ²⁻¹ + 1)"
  // over "(2⁽ᴸ⁻¹⁾ᐟ² + 1)²")
  // (a brace is left alone: its rows each have their own brackets; a pair nested inside this
  // one's pair, "( ∑ [ … ] )", is part of what it encloses; and a smaller bracket beside it on the
  // same line, "((1 − u″)/2) ((1 − p_b)H)", hangs only a little lower — a line is over 1.2 em)
  // Pairs first: an opening and a closing extension-font bracket on one baseline, same size.
  const PAIR = { '(': ')', '[': ']', '{': '}', '⌈': '⌉', '⌊': '⌋' };
  {
    const hung = units.filter((u) => u.hang && /^[()[\]{}⌈⌉⌊⌋]$/.test(u.text.trim()));
    const used = new Set();
    for (const o of hung.filter((u) => PAIR[u.text.trim()]).sort((a, b) => b.x0 - a.x0)) {
      const c = hung.filter((u) => !used.has(u) && u.text.trim() === PAIR[o.text.trim()] && u.x0 > o.x1 && Math.abs(u.y - o.y) < 0.5 && Math.abs(u.size - o.size) < 0.5).sort((a, b) => a.x0 - b.x0)[0];
      if (!c) continue;
      used.add(c);
      o.mate = c;
      c.mate = o;
    }
  }
  const span = (u) => (u.mate ? [Math.min(u.x0, u.mate.x0), Math.max(u.x1, u.mate.x1)] : null);
  const floorOf = (d) => {
    if (!/^[()[\]]$/.test(d.text.trim())) return -Infinity;
    const own = span(d);
    const nested = (v) => own && v.mate && Math.min(v.x0, v.mate.x0) > own[0] + 1 && Math.max(v.x1, v.mate.x1) < own[1] - 1;
    return Math.max(-Infinity, ...units.filter((v) => v !== d && v.hang && /^[()[\]]$/.test(v.text.trim()) && (v.x0 + v.x1) / 2 > d.x0 - 2.5 * med && (v.x0 + v.x1) / 2 < d.x1 + 2.5 * med && (v.gy ?? v.y) < (d.gy ?? d.y) - 1.2 * med && !nested(v)).map((v) => v.gy ?? v.y));
  };
  for (const d of units) {
    if (!/^[()[\]{}|⌈⌉⌊⌋]$/.test(d.text.trim()) || d.compound) continue;
    d.gy = d.y;
    // (a bracket smaller than the body size — inside a small fraction — is never a big one)
    if (!d.hang && d.size < 0.85 * med) continue;
    // something else sits on the delimiter's own baseline -> it is an ordinary-size delimiter
    // (never for extension-font glyphs: those always hang below their baseline)
    if (!d.hang && units.some((u) => u !== d && u.size >= med * 0.85 && Math.abs(u.y - d.y) < 0.3 * med && Math.abs((u.x0 + u.x1) / 2 - (d.x0 + d.x1) / 2) < 3 * med && !/^[()[\]{}|]+$/.test(u.text.trim()))) continue;
    let axis = null;
    // a (slightly enlarged) bracket lying inside a fraction's width, above or below its bar,
    // belongs to the numerator/denominator ("(EDᵀ + d I)(X − E)" over "Dᵀ(X − E)"): seat it on
    // its neighbours' baseline instead of stretching it over the whole fraction
    if (d.hang) {
      const bar = boxes.find((b) => b.y1 - b.y0 < 2 && b.x1 - b.x0 > 3 && inR((b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2) && d.x0 >= b.x0 - 1 && d.x1 <= b.x1 + 1 && Math.abs(d.y - (b.y0 + b.y1) / 2) < 2 * med);
      // (its partner must lie inside the bar too: a bar running right up to the closing bracket
      // of "[ … | … ]" does not make that bracket part of the numerator)
      const OPP = { '(': ')', ')': '(', '[': ']', ']': '[', '{': '}', '}': '{', '|': '|' };
      const ch = d.text.trim();
      const closing = /[)\]}]/.test(ch);
      const partner = bar && units.filter((u) => u !== d && u.hang && u.text.trim() === OPP[ch] && Math.abs(u.y - d.y) < 0.5 * med && (closing ? u.x1 <= d.x0 : u.x0 >= d.x1)).sort((a, b) => Math.abs(a.x0 - d.x0) - Math.abs(b.x0 - d.x0))[0];
      if (bar && (!partner || (partner.x0 >= bar.x0 - 1 && partner.x1 <= bar.x1 + 1))) {
        const by = (bar.y0 + bar.y1) / 2;
        const above = d.y > by;
        const nb = units
          .filter((u) => u !== d && !u.hang && u.x0 >= bar.x0 - 1 && u.x1 <= bar.x1 + 1 && (above ? u.y > by : u.y < by) && Math.abs(u.y - by) < 1.5 * med)
          .sort((a, b) => Math.min(Math.abs(a.x0 - d.x1), Math.abs(d.x0 - a.x1)) - Math.min(Math.abs(b.x0 - d.x1), Math.abs(d.x0 - b.x1)))[0];
        if (nb) {
          Object.assign(d, { y: nb.y, top: nb.y + 0.72 * med, bottom: nb.y - 0.22 * med, hang: false });
          continue;
        }
      }
    }
    if (d.hang) {
      // a hanging glyph is centred on what it encloses: the first column of entries right of
      // it (any size — a fraction's numerator/denominator count), averaged over their rows
      // (a closing bracket looks at the last column, left of it)
      const closing = /[)\]}⌉⌋]/.test(d.text.trim());
      const adjacent = (u) => (closing ? u.x1 <= d.x0 + 1 && d.x0 - u.x1 < 2.5 * med : u.x0 >= d.x1 - 1 && u.x0 - d.x1 < 2.5 * med);
      // (a radical sign sits high on its own baseline: it says nothing about the axis)
      const floor = floorOf(d);
      const first = units.filter((u) => u !== d && !/^[()[\]{}|⌈⌉⌊⌋⎛-⎯]+$/.test(u.text.trim()) && !BIG_OPS.test(u.text.trim()) && u.text.trim() !== "√" && adjacent(u) && d.y - u.y > -0.5 * med && d.y - u.y < 3.5 * med && u.y > floor);
      const rowsY = [];
      for (const y of first.map((u) => u.y).sort((a, b) => b - a)) {
        const r = rowsY[rowsY.length - 1];
        if (r && r[r.length - 1] - y <= 0.5 * med) r.push(y);
        else rowsY.push([y]);
      }
      if (rowsY.length) axis = rowsY.reduce((s, r) => s + median(r), 0) / rowsY.length + 0.25 * med;
    }
    if (axis == null) {
      const anchors = units.filter((u) => u !== d && !/^[()[\]{}|]+$/.test(u.text.trim()) && u.size >= med * 0.85 && d.y - u.y > 0.6 * med && d.y - u.y < 3 * med && Math.abs(u.x0 - d.x0) < 8 * med);
      if (!anchors.length) continue;
      axis = median(anchors.map((u) => u.y)) + 0.25 * med;
    }
    d.top = d.y + 0.25 * med;
    d.bottom = 2 * axis - d.top;
    d.y = axis - 0.25 * med;
    d.compound = true;
  }
  // an opening and a closing extension-font bracket set on the same baseline are the same
  // glyph size: centre both on the columns next to them, together (each one alone can be pulled
  // off by a radical sign, a script or the next line, and come out a different size)
  {
    const hung = units.filter((u) => u.hang && u.gy != null && /^[()[\]{}⌈⌉⌊⌋]$/.test(u.text.trim()));
    for (const o of hung.filter((u) => PAIR[u.text.trim()] && u.mate && u.mate.gy != null)) {
      const c = o.mate;
      // (when their own estimates agree, they stand)
      if (o.compound && c.compound && Math.abs(o.top - o.bottom - (c.top - c.bottom)) < 0.3 * med) continue;
      const inside = units.filter((u) => u !== o && u !== c && !/^[()[\]{}|⌈⌉⌊⌋⎛-⎯√]+$/.test(u.text.trim()) && !BIG_OPS.test(u.text.trim()) && u.x0 >= o.x1 - 1 && u.x1 <= c.x0 + 1 && (u.x0 - o.x1 < 2.5 * med || c.x0 - u.x1 < 2.5 * med) && o.gy - u.y > -0.5 * med && o.gy - u.y < 2.4 * med && u.y > Math.max(floorOf(o), floorOf(c)));
      const rowsY = [];
      for (const y of inside.map((u) => u.y).sort((a, b) => b - a)) {
        const r = rowsY[rowsY.length - 1];
        if (r && r[r.length - 1] - y <= 0.5 * med) r.push(y);
        else rowsY.push([y]);
      }
      if (!rowsY.length) continue;
      const axis = rowsY.reduce((s, r) => s + median(r), 0) / rowsY.length + 0.25 * med;
      const top = o.gy + 0.25 * med;
      for (const d of [o, c]) Object.assign(d, { top, bottom: 2 * axis - top, y: axis - 0.25 * med, compound: true });
    }
    // a "(" or "[" with no partner on its baseline opens a sum broken over lines (its ")" ends the
    // next line): it encloses the one row next to it, not that row and the next one averaged
    const OPEN = { ')': '(', ']': '[' };
    for (const d of hung) {
      if (d.mate || !/^[()[\]]$/.test(d.text.trim())) continue;
      const closing = /[)\]]/.test(d.text.trim());
      // (only when its partner really is on another line, a line lower / higher)
      const other = hung.find((v) => !v.mate && (closing ? v.text.trim() === OPEN[d.text.trim()] && v.x0 < d.x0 && v.gy > d.gy + med : v.text.trim() === PAIR[d.text.trim()] && v.x0 > d.x0 && v.gy < d.gy - med));
      if (!other) continue;
      const floor = floorOf(d);
      const near = units.filter((u) => u !== d && (u.size >= 0.85 * med || u.compound) && !/^[()[\]{}|⌈⌉⌊⌋⎛-⎯√]+$/.test(u.text.trim()) && !BIG_OPS.test(u.text.trim()) && (closing ? u.x1 <= d.x0 + 1 && d.x0 - u.x1 < 2.5 * med : u.x0 >= d.x1 - 1 && u.x0 - d.x1 < 2.5 * med) && d.gy - u.y > -0.5 * med && d.gy - u.y < 2.4 * med && u.y > floor);
      if (!near.length) continue;
      const hi = Math.max(...near.map((u) => u.y));
      // (next to a fraction it is centred on the bar: "(r₂/w₂ − r₀/w₀))", not on the numerators)
      const fbar = boxes.find((b) => b.y1 - b.y0 < 2 && b.x1 - b.x0 > 3 && inR((b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2) && (closing ? d.x0 - b.x1 > -1 && d.x0 - b.x1 < 2.5 * med : b.x0 - d.x1 > -1 && b.x0 - d.x1 < 2.5 * med) && d.gy - (b.y0 + b.y1) / 2 > 0 && d.gy - (b.y0 + b.y1) / 2 < 2.4 * med);
      const axis = fbar ? (fbar.y0 + fbar.y1) / 2 : median(near.filter((u) => hi - u.y <= 0.5 * med).map((u) => u.y)) + 0.25 * med;
      const top = d.gy + 0.25 * med;
      Object.assign(d, { top, bottom: 2 * axis - top, y: axis - 0.25 * med, compound: true });
    }
  }

  // short vertical rules between the columns of a block matrix "[M | B]": one per row, they
  // become a "|" on the row they cross (taller rules are drawn delimiters, left alone)
  for (const b of boxes) {
    if (b.x1 - b.x0 >= 2 || b.y1 - b.y0 < 0.8 * med || b.y1 - b.y0 > 2.2 * med || !inR((b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2)) continue;
    const row0 = units.filter((u) => u.size >= 0.85 * med && !u.compound && u.y > b.y0 - 0.2 * med && u.y < b.y1 && Math.abs((u.x0 + u.x1) / 2 - b.x0) < 6 * med);
    // (the glyphs standing within the rule's own height, when there are: not the "(cos θ)"
    // outside the brackets, centred between two matrix rows)
    const inner = row0.filter((u) => u.y + 0.6 * med <= b.y1 + 0.2 * med);
    const row = inner.length ? inner : row0;
    if (!row.length) continue;
    // a horizontal rule running through it is the other partition ("[ −S² | 0 ] / [ 0ᵀ | 0 ]"):
    // the rule stands on both rows, a "|" on each
    // (or two halves of it, meeting at the rule)
    const hz = boxes.filter((h) => h.y1 - h.y0 < 2 && h.x1 - h.x0 > 3 && (h.y0 + h.y1) / 2 > b.y0 + 2 && (h.y0 + h.y1) / 2 < b.y1 - 2);
    const cross =
      hz.find((h) => h.x0 < b.x0 - 2 && h.x1 > b.x1 + 2) ||
      hz.find((l) => l.x0 < b.x0 - 2 && Math.abs(l.x1 - b.x0) < 2 && hz.some((r) => r.x1 > b.x1 + 2 && Math.abs(r.x0 - b.x1) < 2 && Math.abs(r.y0 - l.y0) < 1));
    if (cross) {
      const ys = [];
      for (const y of row.map((u) => u.y).sort((p, q) => q - p)) if (!ys.some((v) => Math.abs(v - y) < 0.5 * med)) ys.push(y);
      for (const y of ys) units.push({ x0: b.x0 - 0.5, x1: b.x1 + 0.5, y, top: y + 0.75 * med, bottom: y - 0.25 * med, size: med, text: '|', html: '<span class="vrule">|</span>' });
      continue;
    }
    // (on a row of fractions the rule stands at their axis, the bar crossing its middle)
    const fbar = boxes.find((h) => h.y1 - h.y0 < 2 && h.x1 - h.x0 > 3 && (h.y0 + h.y1) / 2 > b.y0 + 2 && (h.y0 + h.y1) / 2 < b.y1 - 2 && Math.min(Math.abs(h.x0 - b.x0), Math.abs(h.x1 - b.x0)) < 4 * med);
    const y = fbar ? (fbar.y0 + fbar.y1) / 2 - 0.28 * med : median(row.map((u) => u.y));
    units.push({ x0: b.x0 - 0.5, x1: b.x1 + 0.5, y, top: y + 0.75 * med, bottom: y - 0.25 * med, size: med, text: '|', html: '<span class="vrule">|</span>' });
  }
  // fractions and radicals (narrowest bar first, so nested fractions resolve inside out)
  const bars = boxes
    .filter((b) => b.y1 - b.y0 < 2 && b.x1 - b.x0 > 3 && inR((b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2))
    .sort((a, b) => a.x1 - a.x0 - (b.x1 - b.x0));
  // column rules, their per-row segments joined into one ("|" drawn row by row down a matrix)
  const colRules = [];
  for (const b of boxes.filter((v) => v.x1 - v.x0 < 2 && v.y1 - v.y0 > 2 && inR((v.x0 + v.x1) / 2, (v.y0 + v.y1) / 2)).sort((p, q) => q.y1 - p.y1)) {
    const c = colRules.find((r) => Math.abs(r.x0 - b.x0) < 1 && r.y0 - b.y1 < 2.5);
    if (c) c.y0 = Math.min(c.y0, b.y0);
    else colRules.push({ ...b });
  }
  for (const bar of bars) {
    const by = (bar.y0 + bar.y1) / 2;
    // a rule crossed by a long column rule is the partition of a block matrix, not a fraction
    // bar ("[ 2d/(r−r)  0  … | 0 ] / [ 0 0 1 | 0 ]")
    if (colRules.some((v) => v.x1 - v.x0 < 2 && v.y1 - v.y0 > 2.2 * med && v.x0 > bar.x0 + 1 && v.x0 < bar.x1 - 1 && v.y0 < by + 1.5 && v.y1 > by - 1.5)) continue;
    // (or met by one, end on: the "┬ ┴" of "[ −S² | 0 ] / [ 0ᵀ | 0 ]", its halves drawn apart)
    if (boxes.some((v) => v.x1 - v.x0 < 2 && v.y1 - v.y0 > 0.6 * med && v.x0 > bar.x0 + 2 && v.x0 < bar.x1 - 2 && (Math.abs(v.y0 - by) < 2 || Math.abs(v.y1 - by) < 2 || (v.y0 < by - 2 && v.y1 > by + 2)))) continue;
    // (or half of one, the other half on the far side of a column rule through both rows)
    if (boxes.some((v) => v.x1 - v.x0 < 2 && v.y0 < by - 2 && v.y1 > by + 2 && boxes.some((o) => o !== bar && o.y1 - o.y0 < 2 && Math.abs((o.y0 + o.y1) / 2 - by) < 1 && ((Math.abs(bar.x1 - v.x0) < 2 && Math.abs(o.x0 - v.x1) < 2) || (Math.abs(bar.x0 - v.x1) < 2 && Math.abs(o.x1 - v.x0) < 2))))) continue;
    const within = (u) => (u.x0 + u.x1) / 2 >= bar.x0 - 1 && (u.x0 + u.x1) / 2 <= bar.x1 + 1;
    const num0 = units.filter((u) => within(u) && u.bottom >= by - 1.5 && u.bottom - by < 0.9 * Math.min(u.size, med));
    // (the raised script of a numerator entry, "M⁻¹" over a bar, sits higher but still belongs)
    // (chained: "−" attached to M, then "1" attached to the "−")
    const raised = [];
    for (let grew = true; grew; ) {
      grew = false;
      for (const u of units) {
        if (num0.includes(u) || raised.includes(u) || !within(u) || u.size >= 0.85 * med || u.bottom < by - 1.5 || u.bottom - by >= 1.2 * med) continue;
        const base = [...num0.filter((v) => v.size >= 0.85 * med && u.y > v.y), ...raised.filter((v) => Math.abs(v.y - u.y) < 0.2 * med)];
        // (glyph boxes of a script run overlap a little: the ")" of "(j+1)" starts inside the "1")
        if (base.some((v) => u.x0 - v.x1 > -0.15 * med && u.x0 - v.x1 < 0.3 * med)) {
          raised.push(u);
          grew = true;
        }
      }
    }
    const num = [...num0, ...raised];
    const den = units.filter((u) => within(u) && u.top <= by + 1.5 && by - u.top < 0.9 * Math.min(u.size, med) && !num.includes(u));
    // (the overbar can sit a little under the baseline of a tall extension-font radical sign)
    const rad = units.find((u) => u.text.trim().endsWith('√') && Math.abs(u.x1 - bar.x0) < med * 0.6 && by >= u.y - Math.max(1, 0.25 * med));
    const under = rad ? units.filter((u) => u !== rad && within(u) && (u.top + u.bottom) / 2 < by && by - u.bottom < 4 * med) : [];
    if (rad && under.length) {
      den.length = 0;
      den.push(...under);
      take([rad, ...den]);
      const core = den.filter((u) => !/^[()[\]{}|‖⟨⟩]+$/.test(u.text.trim()) && (u.size >= med * 0.85 || u.compound));
      units.push({ x0: rad.x0, x1: bar.x1, y: median((core.length ? core : den).map((u) => u.y)), top: by, bottom: Math.min(...den.map((u) => u.bottom)), size: med, text: rad.text + rowsInline(den, med), compound: true, html: escMath(rad.text) + '<span class="radicand">' + rowsInline(den, med) + '</span>' });
      continue;
    }
    if (num.length && den.length) {
      // scripts hanging below a denominator entry (and their own scripts: "X_{i₀,i₁,i₂}") are
      // part of the denominator, not rows of their own
      for (let grew = true; grew; ) {
        grew = false;
        const lo = Math.min(...den.map((u) => u.bottom));
        for (const u of units) {
          if (den.includes(u) || num.includes(u) || u.compound || u.size >= 0.85 * med || !within(u)) continue;
          const cy = (u.top + u.bottom) / 2;
          if (cy >= by || cy < lo - 0.25 * med) continue;
          if (!den.some((v) => u.x0 < v.x1 + 0.3 * med && u.x1 > v.x0 - 0.3 * med)) continue;
          den.push(u);
          grew = true;
        }
      }
      take([...num, ...den]);
      units.push({ x0: bar.x0, x1: bar.x1, y: by - 0.28 * med, top: Math.max(...num.map((u) => u.top)), bottom: Math.min(...den.map((u) => u.bottom)), size: median([...num, ...den].map((u) => u.size)), text: '(' + rowsInline(num, med) + ')/(' + rowsInline(den, med) + ')', compound: true, html: '<span class="frac"><span class="num">' + rowsInline(num, med) + '</span><span class="den">' + rowsInline(den, med) + '</span></span>' });
    }
  }

  // big operators with limits
  for (const op of units.filter((u) => BIG_OPS.test(u.text.trim()))) {
    // limits are script-size glyphs centred over/under the operator (never another operator)
    // ...and not the subscript of a neighbouring letter ("M_emis" on the line above)
    const scriptOf = (u) => units.some((v) => v !== op && v.size >= med * 0.85 && !BIG_OPS.test(v.text.trim()) && !v.hang && Math.abs(v.y - u.y) < 0.6 * med && Math.max(u.x0 - v.x1, v.x0 - u.x1) < 0.3 * med);
    // (integral limits sit slanted to the right of the sign)
    const reach = /[∫∮∬]/.test(op.text) ? 0.8 * med : 3;
    const near = (u) => u !== op && units.includes(u) && u.size < med * 0.9 && !u.compound && !BIG_OPS.test(u.text.trim()) && (u.x0 + u.x1) / 2 >= op.x0 - 3 && (u.x0 + u.x1) / 2 <= op.x1 + reach && !scriptOf(u);
    let low = units.filter((u) => near(u) && u.top <= op.bottom + 0.4 * med && op.bottom - u.top < 1.6 * med);
    let high = units.filter((u) => near(u) && u.bottom >= op.top - 0.4 * med && u.bottom - op.top < 1.6 * med);
    // (one line of limits, the one next to the sign: not the upper limit "n₀" of the "∑" under it)
    if (low.length) {
      const t = Math.max(...low.map((u) => u.top));
      low = low.filter((u) => t - u.top < 0.6 * med);
    }
    if (high.length) {
      const b = Math.min(...high.map((u) => u.bottom));
      high = high.filter((u) => u.bottom - b < 0.6 * med);
    }
    // (a limit wider than the sign runs on past it at both ends: "|I| = n + 1")
    for (const list of [low, high]) {
      for (let grew = list.length > 0; grew; ) {
        grew = false;
        for (const u of units) {
          if (list.includes(u) || u === op || !units.includes(u) || u.size >= med * 0.9 || u.compound || BIG_OPS.test(u.text.trim())) continue;
          // (never into the limits of the next sign: "∑∑" with "i₀=0" and "i₁=0" nearly touching)
          if (units.some((o) => o !== op && BIG_OPS.test(o.text.trim()) && (u.x0 + u.x1) / 2 >= o.x0 - 3 && (u.x0 + u.x1) / 2 <= o.x1 + 3)) continue;
          if (!list.some((v) => Math.abs(v.y - u.y) < 0.15 * med && Math.max(u.x0 - v.x1, v.x0 - u.x1) < 0.3 * med)) continue;
          list.push(u);
          grew = true;
        }
      }
    }
    if (!low.length && !high.length) continue;
    // (a text-size ∑ carries its limits as scripts set right of it, "∑ᵢ₌₁ᵐ", not centred over and
    // under it: those stay sub/superscripts)
    if (!/[∫∮∬]/.test(op.text) && [...low, ...high].every((u) => u.x0 >= op.x1 - 1)) continue;
    take([op, ...low, ...high]);
    const lim = (cls, list) => '<span class="' + cls + '">' + (list.length ? rowsInline(list, med) : '&#8203;') + '</span>';
    units.push({
      ...op,
      x0: Math.min(op.x0, ...low.map((u) => u.x0), ...high.map((u) => u.x0)),
      x1: Math.max(op.x1, ...low.map((u) => u.x1), ...high.map((u) => u.x1)),
      top: Math.max(op.top, ...high.map((u) => u.top)),
      bottom: Math.min(op.bottom, ...low.map((u) => u.bottom)),
      compound: true,
      html: '<span class="bigop">' + lim('lim-hi', high) + '<span class="op">' + op.html + '</span>' + lim('lim-lo', low) + '</span>',
    });
  }

  // matrices / cases from stacked bracket pieces
  const pieceGroups = (re) => {
    const groups = [];
    const tall = re === LEFT_PIECES ? /^[[(|{⌈⌊]$/ : /^[\])|}⌉⌋]$/;
    // same column AND touching vertically: two tall "(" on consecutive lines are two delimiters
    // (hanging extension-font pieces tile downwards from their baselines, up to ~2em apart)
    for (const u of units.filter((x) => re.test(x.text.trim()) || (tall.test(x.text.trim()) && x.top - x.bottom > 1.5 * med)).sort((a, b) => b.top - a.top)) {
      const g = groups.find((gr) => {
        if (Math.abs(gr.x0 - u.x0) >= 3) return false;
        const last = gr.items[gr.items.length - 1];
        // (each with its own closing bracket on its own line: "0.5 (X(s₀) + X(s₁))" row under row)
        if (u.mate && last.mate) return false;
        return u.hang && last.hang ? last.y - u.y <= 2.2 * med : u.top >= gr.lo - 0.6 * med;
      });
      if (g) {
        g.items.push(u);
        g.lo = Math.min(g.lo, u.bottom);
      } else groups.push({ x0: u.x0, items: [u], lo: u.bottom });
    }
    return groups.map((g) => {
      let lo = Math.min(...g.items.map((u) => u.bottom));
      if (g.items.every((u) => u.hang && re.test(u.text.trim()))) {
        const ys = g.items.map((u) => u.y);
        const steps = ys.slice(1).map((y, i) => ys[i] - y);
        lo = Math.min(...ys) - (steps.length ? median(steps) : 1.8 * med);
      }
      return { ...g, x1: Math.max(...g.items.map((u) => u.x1)), lo, hi: Math.max(...g.items.map((u) => u.top)), ch: g.items[0].text.trim()[0] };
    });
  };
  const lefts = pieceGroups(LEFT_PIECES).filter((g) => g.hi - g.lo > 1.5 * med);
  const rights = pieceGroups(RIGHT_PIECES).filter((g) => g.hi - g.lo > 1.5 * med);
  // (two whole extension-font brackets, not stacked pieces, frame one matrix only from the same
  // baseline: the "(" opening a sum broken over two lines and its ")" on the next line do not)
  const whole = (g) => g.items.length === 1 && g.items[0].hang && g.items[0].gy != null && !/[⎛-⎯]/.test(g.items[0].text);
  const sameLevel = (L, r) => !(whole(L) && whole(r)) || Math.abs(L.items[0].gy - r.items[0].gy) < 0.5;
  // the x-extent between each bracket pair (a row may run on through the matrices beside it)
  const pairSpans = lefts
    .map((L) => {
      const R = rights.filter((r) => r.x0 > L.x1 && r.lo < L.hi && r.hi > L.lo && sameLevel(L, r)).sort((a, b) => a.x0 - b.x0)[0];
      return R ? { L, a: L.x1, b: R.x0 } : null;
    })
    .filter(Boolean);
  for (const L of lefts.sort((a, b) => b.x0 - a.x0)) {
    // only a closing bracket of the same family: "{" never closes with the ")" of a fraction
    const family = (g, side) => {
      const c = g.items.map((u) => u.text.trim()[0]).find((ch) => ch !== '⎪') || '⎪';
      if (/[⎡⎢⎣[⎤⎥⎦\]]/.test(c)) return 'b';
      if (/[⎛⎜⎝(⎞⎟⎠)]/.test(c)) return 'p';
      if (/[⎧⎨⎩{⎫⎬⎭}]/.test(c)) return 'c';
      if (/[⌈⌉]/.test(c)) return 'ceil';
      if (/[⌊⌋]/.test(c)) return 'floor';
      return side === 'L' && c === '⎪' ? 'c' : 'v';
    };
    const fam = family(L, 'L');
    const R = rights.filter((r) => r.x0 > L.x1 && r.lo < L.hi && r.hi > L.lo && !r.used && family(r, 'R') === fam && sameLevel(L, r)).sort((a, b) => a.x0 - b.x0)[0];
    // (an open "(" or "[" with no closing one beside it is no matrix: only a "cases" brace is open)
    if (!R && (fam === 'p' || fam === 'b') && whole(L)) continue;
    let xEnd = R ? R.x0 : Infinity;
    // (an open "cases" brace ends at a relation sign set at its middle, with nothing before it on
    // that line inside the brace: "V = { … , L even / … , L odd  = { …": the second "=")
    if (!R) {
      const ax = (L.lo + L.hi) / 2 - 0.25 * med;
      const rel = units
        .filter((u) => u.x0 > L.x1 && u.size >= 0.85 * med && /^[=<>≤≥≈≠]$/.test(u.text.trim()) && Math.abs(u.y - ax) < 0.5 * med && !units.some((v) => v !== u && !v.compound && Math.abs(v.y - u.y) < 0.3 * med && v.x0 > L.x1 && v.x1 < u.x0))
        .sort((a, b) => a.x0 - b.x0)[0];
      if (rel) xEnd = rel.x0 - 1;
    }
    // bracket pieces are measured from their font size, which undershoots the drawn glyph:
    // grow the span to the entries that sit between the brackets just above/below it
    // (an open-ended "cases" brace has no right side: the equation number is not one of its entries)
    const between = (u) => !L.items.includes(u) && !(R && R.items.includes(u)) && u.x0 >= L.x1 - 1 && u.x1 <= xEnd + 1 && !(!R && /^\(\s*[\dA-Z]+(\.\d+)*[a-z]?\s*\)$/.test(u.text.trim()));
    // one pass only (no chaining), and never onto a line that also has text outside the
    // brackets — that is the line above/below the matrix ("R = I + …" over "= [ … ]")
    // (entries of the matrices beside this one, on the same row, are not "outside" text)
    const inOtherPair = (v) => pairSpans.some((p) => p.L !== L && v.x0 >= p.a - 1 && v.x1 <= p.b + 1 && v.y >= p.L.lo - 2 * med && v.y <= p.L.hi);
    const outsideOnRow = (u) => units.some((v) => Math.abs(v.y - u.y) < 0.3 * med && !inOtherPair(v) && (v.x1 < L.x0 - 0.5 || (R && v.x0 > R.x1 + 0.5 && !/^\(\s*[\dA-Z]+(\.\d+)*[a-z]?\s*\)$/.test(v.text.trim()))));
    {
      let lo = L.lo;
      let hi = L.hi;
      for (const u of units) {
        // (a lone script — the ᵀ of "[R U D]ᵀ" on the line below — is no matrix entry)
        if (!between(u) || (u.size < 0.85 * med && !u.compound)) continue;
        const cy = (u.y + u.top) / 2;
        if (cy < L.lo && cy >= L.lo - 1.2 * med && !outsideOnRow(u)) lo = Math.min(lo, u.bottom);
        if (cy > L.hi && cy <= L.hi + 1.2 * med && !outsideOnRow(u)) hi = Math.max(hi, u.top);
      }
      L.lo = lo;
      L.hi = hi;
    }
    const cells = units.filter((u) => between(u) && (u.y + u.top) / 2 >= L.lo - 0.5 && (u.y + u.top) / 2 <= L.hi + 0.5);
    if (!cells.length) continue;
    {
      const ys = [];
      for (const c of cells.filter((x) => x.size >= med * 0.85 || x.compound)) if (!ys.some((y) => Math.abs(y - c.y) <= 0.5 * med)) ys.push(c.y);
      const mains = cells.filter((x) => x.size >= med * 0.85 || x.compound).sort((a, b) => a.x0 - b.x0);
      const wideGaps = mains.slice(1).filter((c, i) => c.x0 - mains[i].x1 >= 0.9 * med).length;
      // one row inside ( ) or { } is a parenthesised expression, not a 1-row matrix
      if (ys.length < 2 && (wideGaps === 0 || fam === 'p' || fam === 'c')) continue;
    }
    if (R) R.used = true;
    const rowsU = [];
    const big = cells.filter((c) => c.size >= med * 0.85 || c.compound);
    for (const c of [...(big.length ? big : cells)].sort((a, b) => b.y - a.y)) {
      const r = rowsU.find((row) => Math.abs(row.y - c.y) <= 0.5 * med);
      if (r) r.items.push(c);
      else rowsU.push({ y: c.y, items: [c] });
    }
    for (const c of cells) {
      if (rowsU.some((r) => r.items.includes(c))) continue;
      const r = [...rowsU].sort((a, b) => Math.abs(a.y - c.y) - Math.abs(b.y - c.y))[0];
      if (r) r.items.push(c);
    }
    const trs = rowsU.map((r) => {
      const its = r.items.sort((a, b) => a.x0 - b.x0);
      const cols = [];
      for (const it of its) {
        const last = cols[cols.length - 1];
        const small = it.size < med * 0.85 && !it.compound;
        if (last && (small || it.x0 - Math.max(...last.map((u) => u.x1)) < 0.9 * med)) last.push(it);
        else cols.push([it]);
      }
      return '<tr>' + cols.map((c) => '<td>' + rowsInline(c, med) + '</td>').join('') + '</tr>';
    });
    const kind = /[⎛⎜⎝(]/.test(L.ch) ? 'paren' : /[⎧⎨⎩{]/.test(L.ch) ? (R ? 'brace' : 'cases') : /[|⎪]/.test(L.ch) ? 'vbar' : 'bracket';
    take([...L.items, ...(R ? R.items : []), ...cells]);
    units.push({ x0: L.x0, x1: R ? R.x1 : Math.max(...cells.map((c) => c.x1)), y: (L.lo + L.hi) / 2 - 0.28 * med, top: L.hi, bottom: L.lo, size: med, text: '[matrix]', compound: true, html: '<span class="matrix ' + kind + '"><table>' + trs.join('') + '</table></span>' });
  }

  // Bracket pieces that did not frame a matrix ("max{ … }", "⌈ … ⌉" around one row): one
  // enlarged delimiter each, instead of the raw ⎧ ⎨ ⎩ pieces stacked on separate rows.
  const PIECE_CHAR = { '⎡': '[', '⎢': '[', '⎣': '[', '⎛': '(', '⎜': '(', '⎝': '(', '⎧': '{', '⎨': '{', '⎩': '{', '⎤': ']', '⎥': ']', '⎦': ']', '⎞': ')', '⎟': ')', '⎠': ')', '⎫': '}', '⎬': '}', '⎭': '}' };
  for (const g of [...pieceGroups(LEFT_PIECES), ...pieceGroups(RIGHT_PIECES)]) {
    const items = g.items.filter((u) => units.includes(u) && /^[⎛-⎯]+$/.test(u.text.trim()));
    if (!items.length) continue;
    const sym = PIECE_CHAR[items.map((u) => u.text.trim()[0]).find((c) => c !== '⎪')] || '|';
    const k = Math.min(2.4, Math.max(1, ((g.hi - g.lo) / med) * 0.8));
    take(items);
    units.push({ x0: g.x0, x1: g.x1, y: (g.lo + g.hi) / 2 - 0.28 * med, top: g.hi, bottom: g.lo, size: med, text: sym, compound: true, html: '<span class="delim" style="font-size:' + k.toFixed(2) + 'em">' + escMath(sym) + '</span>' });
  }

  for (const u of units) {
    if (!u.compound || !/^[()[\]{}|]$/.test((u.text || '').trim()) || /class=/.test(u.html || '')) continue;
    const k = Math.min(2.4, ((u.top - u.bottom) / med) * 0.8);
    if (k > 1.15) u.html = '<span class="delim" style="font-size:' + k.toFixed(2) + 'em">' + escMath(u.text.trim()) + '</span>';
  }
  const rows = rowsHtml(units, med).filter((r) => r.html || r.eqno);
  // (for the caller: rows that are only a stray operator, radical sign or bracket mean the
  // rebuild came apart)
  lastMathStray = rows.some((r) => { const t = r.html.replace(/<[^>]+>/g, '').replace(/\s+/g, ''); return (t.length <= 6 && /[∑∏∫√]/.test(t)) || /^[()]+$/.test(t) || (rows.length >= 2 && t.length >= 1 && t.length <= 3 && !/^[=<>≤≥≈][−-]?\d$/.test(t)); });
  if (!rows.length) return null;

  // Multi-line derivation ("L(cU+V) = …" / "= …" / "= …"): keep the relation signs in one
  // column, continuation lines indented as printed, instead of centring every row.
  const anchor = rows.find((r) => r.relX != null)?.relX;
  const onAnchor = (r) => r.relX != null && Math.abs(r.relX - anchor) < 1.2 * med;
  if (rows.length >= 2 && anchor != null && rows.filter(onAnchor).length >= 2 && rows.every((r) => onAnchor(r) || r.x0 > anchor - 0.5 * med)) {
    const cell = (cls, html, style = '') => '<span class="' + cls + '"' + (style ? ' style="' + style + '"' : '') + '>' + html + '</span>';
    return (
      '<span class="math-align">' +
      rows
        .map((r) => {
          const n = r.eqno ? '<span class="eqno">' + r.eqno + '</span>' : '';
          if (onAnchor(r)) return cell('ma-p', '') + cell('ma-l', r.lhs) + cell('ma-r', r.rhs) + cell('ma-n', n);
          const indent = Math.max(0, (r.x0 - anchor) / med);
          return cell('ma-p', '') + cell('ma-l', '') + cell('ma-r', r.html, indent > 0.3 ? 'padding-left:' + indent.toFixed(1) + 'em' : '') + cell('ma-n', n);
        })
        .join('') +
      '</span>'
    );
  }
  return rows
    .map((r) => '<span class="math-row"><span class="mr-l"></span><span class="mr-c">' + r.html + '</span><span class="mr-r">' + (r.eqno ? '<span class="eqno">' + r.eqno + '</span>' : '') + '</span></span>')
    .join('');
}

const CAPTION_START_RE = /^\s*(figure|fig\.?|table|listing|hình|bảng|図|表)\b/i;

/**
 * A figure or table floated to the top/bottom of a page lands between the two halves of a code
 * listing that runs across that page break ("for (j = 1; …) {" / Table 11.2 / "c0 = …; }"): join
 * the listing again and put the float after it. Only when the first half leaves braces open that
 * the second half closes, and only for a captioned float (a formula or an uncaptioned drawing is
 * part of the text). A sentence cut the same way is joined too. Mutates `blocks`.
 */
function rejoinCodeAroundFloats(blocks) {
  const opens = (s) => (s.match(/[{(]/g) || []).length - (s.match(/[})]/g) || []).length;
  const textOf = (b) => (b.html || '').replace(/<[^>]+>/g, '').trim();
  const isFloat = (b) => (b.type === 'image' && !b.math) || (b.type === 'html' && /<table/.test(b.html) && !/class="math/.test(b.html)) || (b.type === 'paragraph' && CAPTION_START_RE.test(textOf(b)) && textOf(b).length < 300);
  for (let i = 0; i < blocks.length; i++) {
    const a = blocks[i];
    if (a.type !== 'code' || opens(a.text) <= 0) continue;
    let j = i + 1;
    while (j < blocks.length && j - i <= 4 && isFloat(blocks[j])) j++;
    const b = blocks[j];
    if (j === i + 1 || b?.type !== 'code' || !(blocks.slice(i + 1, j).some((x) => x.type !== 'paragraph') && blocks.slice(i + 1, j).some((x) => x.type === 'paragraph')) || opens(b.text) >= 0) continue;
    const floats = blocks.slice(i + 1, j);
    a.text = a.text + '\n' + b.text;
    blocks.splice(i + 1, j - i, ...floats);
    i--;
  }
  // (and a sentence cut by one: "… only those knots need to be" / Table 11.1 / "searched. …")
  for (let i = 0; i < blocks.length; i++) {
    const a = blocks[i];
    if (a.type !== 'paragraph' || isFloat(a) || SENTENCE_END_RE.test(textOf(a)) || /[:]\s*$/.test(textOf(a))) continue;
    let j = i + 1;
    while (j < blocks.length && j - i <= 4 && isFloat(blocks[j])) j++;
    const b = blocks[j];
    if (j === i + 1 || b?.type !== 'paragraph' || isFloat(b) || !(blocks.slice(i + 1, j).some((x) => x.type !== 'paragraph') && blocks.slice(i + 1, j).some((x) => x.type === 'paragraph')) || !/^\p{Ll}/u.test(textOf(b))) continue;
    const floats = blocks.slice(i + 1, j);
    a.html = a.html + ' ' + b.html;
    blocks.splice(i + 1, j - i, ...floats);
    // (the sentence now ends "… and the right plane:" introducing a formula: the float goes after
    // the formula, not between them)
    const after = blocks[i + 1 + floats.length];
    if (/:\s*$/.test(textOf(a)) && (after?.type === 'math' || (after?.type === 'image' && after.math))) {
      blocks.splice(i + 1, floats.length);
      blocks.splice(i + 2, 0, ...floats);
    }
  }
}

/** Short, number-ish text lines (tick labels, legends, node names) adjacent to a drawing. */
function growToLabels(start, lines) {
  const GAP = 20; // how close a label must sit
  const MAX_GROW = 60; // never swallow more than this beyond the drawn shapes
  let box = { ...start };
  for (let pass = 0; pass < 4; pass++) {
    let grew = false;
    const piece = (whole, part) => ({ ...whole, frags: part, x0: part[0].x, x1: Math.max(...part.map((fr) => fr.x + fr.w)), text: part.map((fr) => fr.str).join(' ') });
    const candidates = [];
    for (const whole of lines) {
      if (whole.x1 - whole.x0 > box.x1 - box.x0 + 2 * GAP) {
        const part = whole.frags.filter((fr) => fr.x + fr.w / 2 >= box.x0 - GAP && fr.x + fr.w / 2 <= box.x1 + GAP);
        if (part.length && part.length < whole.frags.length) candidates.push([whole, piece(whole, part)]);
        // (a label on the same baseline as glyphs inside the drawing, just past its edge:
        // "(✓)(✎)(🗑) Text description")
        if (part.length && whole.y >= box.y0 && whole.y <= box.y1) {
          const right = whole.frags.filter((fr) => fr.x + fr.w / 2 > box.x1 + GAP);
          const left = whole.frags.filter((fr) => fr.x + fr.w / 2 < box.x0 - GAP);
          if (right.length && right[0].x - box.x1 < GAP) candidates.push([whole, { ...piece(whole, right), rowLabel: true }]);
          if (left.length && box.x0 - Math.max(...left.map((fr) => fr.x + fr.w)) < GAP) candidates.push([whole, { ...piece(whole, left), rowLabel: true }]);
        }
      } else if (whole.y >= box.y0 && whole.y <= box.y1 && (whole.x0 < box.x0 - 2 || whole.x1 > box.x1 + 2) && whole.x0 < box.x1 && whole.x1 > box.x0) {
        // a row label printed left/right of the drawing on the same baseline as text inside it
        const left = whole.frags.filter((fr) => fr.x + fr.w / 2 < box.x0);
        const right = whole.frags.filter((fr) => fr.x + fr.w / 2 > box.x1);
        if (left.length) candidates.push([whole, piece(whole, left)]);
        if (right.length) candidates.push([whole, piece(whole, right)]);
        if (!left.length && !right.length) candidates.push([whole, whole]);
      } else candidates.push([whole, whole]);
    }
    for (const [whole, l] of candidates) {
      const t = l.text.trim();
      const digits = (t.match(/[0-9%µ.,+\-−×/]/g) || []).length;
      // (a row of tick labels like "s 1/N 2/N 3/N …" is many tiny tokens)
      const tokens = t.split(/\s+/);
      const tickRow = t.length <= 60 && tokens.length >= 3 && tokens.every((w) => w.length <= 4);
      // (an axis title "Call stack depth": a few words centred under/over the drawing)
      const axisTitle = t.length <= 32 && tokens.length <= 4 && !/[.:;]$/.test(t) && l.x0 >= box.x0 - 4 && l.x1 <= box.x1 + 4 && (l.y < box.y0 || l.y > box.y1);
      const labelLike = l.rowLabel
        ? t.length <= 24 && tokens.length <= 3 && !/[=+−×/<>≤≥(⎛-⎯]/.test(t)
        : l !== whole ? (t.length <= 14 && !/[=+−×/<>≤≥(⎛-⎯]/.test(t)) || (tokens.length >= 3 && tokens.every((w) => /^[\d.,%−-]+[a-zA-Zµ%]{0,2}$/.test(w))) : t.length <= 14 || tickRow || axisTitle || (t.length <= 45 && digits / t.length >= 0.25) || (t.length <= 45 && isMathLine(l));
      if (!labelLike || CAPTION_START_RE.test(t)) continue;
      const lb = { x0: l.x0, x1: l.x1, y0: l.y - 0.3 * l.size, y1: l.y + 0.95 * l.size };
      const near = lb.x0 <= box.x1 + GAP && lb.x1 >= box.x0 - GAP && lb.y0 <= box.y1 + GAP && lb.y1 >= box.y0 - GAP;
      if (!near) continue;
      const nb = { x0: Math.min(box.x0, lb.x0), y0: Math.min(box.y0, lb.y0), x1: Math.max(box.x1, lb.x1), y1: Math.max(box.y1, lb.y1) };
      // (a row label beside the drawing may be longer: it only widens the box on its own row)
      const growX = l.rowLabel ? 2 * MAX_GROW : MAX_GROW;
      // (stacked bracket pieces "⎡ ⎢ ⎣" are one tall delimiter of the drawing's formula: follow them)
      const growY = /[⎡-⎦⎛-⎭]/.test(t) ? 2 * MAX_GROW : MAX_GROW;
      if (nb.x0 < start.x0 - growX || nb.y0 < start.y0 - growY || nb.x1 > start.x1 + growX || nb.y1 > start.y1 + growY) continue;
      if (nb.x0 !== box.x0 || nb.y0 !== box.y0 || nb.x1 !== box.x1 || nb.y1 !== box.y1) {
        box = nb;
        grew = true;
      }
    }
    if (!grew) break;
  }
  return box;
}

/** Cluster nearby path boxes; keep the clusters that look like a figure. */
function findFigureRegions(boxes, pageW, pageH, lines, rotated = []) {
  if (boxes.length < 3 || boxes.length > 4000) return [];
  const GAP = 6;
  const usable = boxes.filter((b) => {
    const w = b.x1 - b.x0;
    const h = b.y1 - b.y0;
    if (w >= pageW * 0.85 && h >= pageH * 0.85) return false; // page background
    return w > 0.2 || h > 0.2;
  });

  const parent = usable.map((_, i) => i);
  const find = (i) => {
    while (parent[i] !== i) i = parent[i] = parent[parent[i]];
    return i;
  };
  for (let i = 0; i < usable.length; i++) {
    for (let j = i + 1; j < usable.length; j++) {
      const a = usable[i];
      const b = usable[j];
      if (a.x0 - GAP <= b.x1 && b.x0 - GAP <= a.x1 && a.y0 - GAP <= b.y1 && b.y0 - GAP <= a.y1) parent[find(i)] = find(j);
    }
  }
  const groups = new Map();
  usable.forEach((b, i) => {
    const r = find(i);
    if (!groups.has(r)) groups.set(r, []);
    groups.get(r).push(b);
  });

  // Parts of one diagram drawn a little apart (a strip of texels over a strip of pixels): join
  // clusters of several shapes that sit within ~20pt of each other. Lone rules stay apart.
  const clusters = [...groups.values()].map((items) => ({ items, x0: Math.min(...items.map((b) => b.x0)), y0: Math.min(...items.map((b) => b.y0)), x1: Math.max(...items.map((b) => b.x1)), y1: Math.max(...items.map((b) => b.y1)) }));
  for (let changed = true; changed; ) {
    changed = false;
    for (let i = 0; i < clusters.length && !changed; i++) {
      for (let j = i + 1; j < clusters.length; j++) {
        const a = clusters[i];
        const b = clusters[j];
        // two drawings of 3+ shapes, or a small piece (a box, a hatched bar) next to a drawing
        const big = a.items.length >= b.items.length ? a : b;
        const small = big === a ? b : a;
        if (big.items.length < 3 || (small.items.length < 3 && small.x1 - small.x0 > big.x1 - big.x0 + 10)) continue;
        // (or pieces of one strip in the same band, the gap between them filled by a label:
        // "|— Frame 312 —|~~~|— Frame 347 —|")
        const sameBand = Math.abs(a.y0 - b.y0) < 4 && Math.abs(a.y1 - b.y1) < 4;
        const [l, r] = a.x1 < b.x0 ? [a, b] : [b, a];
        const bridged = sameBand && r.x0 > l.x1 && lines.some((ln) => ln.y >= l.y0 - 2 && ln.y <= l.y1 + 2 && ln.x0 - l.x1 < 14 && r.x0 - ln.x1 < 14 && ln.x1 - ln.x0 > 0.4 * (r.x0 - l.x1));
        // (or a panel drawn as a single stroke, "(a)" the curve beside "(b)" the surface swept
        // from it: in the drawing's band, not far off, no text in between)
        const ov = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
        const panel =
          small.items.length < 3 &&
          small.items.every((it) => it.x1 - it.x0 >= 15 && it.y1 - it.y0 >= 15) &&
          ov >= 0.6 * (small.y1 - small.y0) &&
          r.x0 > l.x1 &&
          r.x0 - l.x1 < 120 &&
          !lines.some((ln) => ln.y > Math.max(a.y0, b.y0) && ln.y < Math.min(a.y1, b.y1) && ln.x1 > l.x1 + 2 && ln.x0 < r.x0 - 2);
        if (bridged || panel || (a.x0 - 20 <= b.x1 && b.x0 - 20 <= a.x1 && a.y0 - 20 <= b.y1 && b.y0 - 20 <= a.y1)) {
          clusters[i] = { items: [...a.items, ...b.items], x0: Math.min(a.x0, b.x0), y0: Math.min(a.y0, b.y0), x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1) };
          clusters.splice(j, 1);
          changed = true;
          break;
        }
      }
    }
  }
  const regions = [];
  for (const { items } of clusters) {
    const x0 = Math.min(...items.map((b) => b.x0));
    const y0 = Math.min(...items.map((b) => b.y0));
    const x1 = Math.max(...items.map((b) => b.x1));
    const y1 = Math.max(...items.map((b) => b.y1));
    const w = x1 - x0;
    const h = y1 - y0;
    // (a ruler of dense tick marks is wide and flat: allow it below the usual height)
    // (two boxes holding labels, e.g. two overlapping section bars, are a figure too)
    const thinB = (b) => b.x1 - b.x0 < 2 || b.y1 - b.y0 < 2;
    const boxPair =
      items.length === 2 &&
      items.every((b) => !thinB(b) && b.x1 - b.x0 >= 40 && b.y1 - b.y0 >= 8 && b.y1 - b.y0 < 40) &&
      lines.some((l) => l.x0 >= x0 - 2 && l.x1 <= x1 + 2 && l.y >= y0 - 2 && l.y <= y1 + 2) &&
      !lines.some((l) => l.mono && l.x0 >= x0 - 2 && l.x1 <= x1 + 2 && l.y >= y0 - 2 && l.y <= y1 + 2);
    // (a flat strip of shapes is a figure when a "Figure N:" caption sits right under it: a row
    // of round icon buttons "(✓)(✎)(⏏)(🗑) Text description")
    const captioned =
      items.length >= 3 &&
      h >= 8 &&
      items.some((b) => !thinB(b)) &&
      // (or a little further up, a second strip above the first, with no prose in between)
      lines.some(
        (c) =>
          CAPTION_START_RE.test(c.text.trim()) &&
          c.y < y0 &&
          y0 - (c.y + c.size) < 90 &&
          c.x1 > x0 - 40 &&
          c.x0 < x1 + 40 &&
          !lines.some((l) => l !== c && l.y > c.y && l.y < y0 && l.text.trim().length > 40 && (l.text.match(/\b[a-z]{3,}\b/g) || []).length >= 4),
      );
    // (a whole diagram drawn as one path — the edges of a tree — with short labels over it)
    const labelsIn = lines.filter((l) => (l.x0 + l.x1) / 2 >= x0 && (l.x0 + l.x1) / 2 <= x1 && l.y >= y0 && l.y <= y1);
    const onePath = items.length <= 2 && w >= 80 && h >= 50 && items.some((b) => b.x1 - b.x0 >= 80 && b.y1 - b.y0 >= 50) && labelsIn.length >= 4 && labelsIn.every((l) => !l.mono && (l.text.match(/\b[a-z]{3,}\b/g) || []).length < 4);
    if ((items.length < 3 && !boxPair && !onePath) || w < 40 || (h < 25 && !(items.length >= 20 && h >= 6 && w >= 100) && !boxPair && !captioned)) continue;
    if (y0 > pageH * 0.9 || y1 < pageH * 0.1) continue; // running header / footer decoration
    // running text flows straight through inline symbols (key caps, mouse icons): not a figure
    // (prose: a row of node labels "T₂ Out <P₄, P₅> Out T₀ Out" across two diagrams is not)
    if (lines.some((l) => l.y > y0 && l.y < y1 && l.x0 < x0 - 5 && l.x1 > x1 + 5 && l.text.trim().length > 40 && (l.text.match(/\b[a-z]{3,}\b/g) || []).length >= 4)) continue;
    if (w >= pageW * 0.85 && h >= pageH * 0.7) continue;
    const thin = (b) => b.x1 - b.x0 < 2 || b.y1 - b.y0 < 2;
    const hasSolid = items.some((b) => !thin(b));
    const horizontal = items.some((b) => thin(b) && b.x1 - b.x0 >= b.y1 - b.y0);
    const vertical = items.some((b) => thin(b) && b.y1 - b.y0 > b.x1 - b.x0);
    if (!hasSolid && !(horizontal && vertical) && items.length < 8) continue; // a stack of underlines / rules
    // A box/callout/sidebar around running text or code is not a figure: its text should stay text.
    // Diagram labels are short; real tables are the exception (they have a ruled grid).
    const inside = lines.filter((l) => l.x0 >= x0 - 2 && l.x1 <= x1 + 2 && l.y >= y0 - 2 && l.y <= y1 + 2);
    // Rules inside a display formula: separator bars of block vectors/matrices, short partition
    // lines "[M | B]" between their columns. Every row across them is math: a formula, rebuilt
    // over the whole width of its rows (equation number included), never cut off as a picture.
    {
      const ruleOnly = items.every((b) => b.y1 - b.y0 < 2 || (b.x1 - b.x0 < 2 && b.y1 - b.y0 < 30));
      const across = lines.filter((l) => l.y >= y0 - 0.6 * l.size && l.y <= y1 + 0.3 * l.size && l.x1 > x0 && l.x0 < x1);
      // (entry rows "Xworld M B Xmodel" or "1 0 1 1" hold no operators, but no prose words either)
      // (a run glued to the letter before it is that letter's subscript: "X" + "world")
      const noWords = (l) => !/\b[a-z]{3,}\b/.test(wordText(l).replace(/\b(min|max|sin|cos|tan|det|log|exp)\b/g, ''));
      // (only short blocks — a two-row block vector or matrix; a tall partitioned matrix of
      // fractions is beyond the rebuild and stays a picture)
      // (taller: only a run of 2×2 block matrices "[M | B] / [0ᵀ | 1]", each column rule meeting a
      // row rule end on — a tall matrix with a lone partition stays a picture)
      const vRules = items.filter((b) => b.x1 - b.x0 < 2);
      const hRules = items.filter((b) => b.y1 - b.y0 < 2);
      const blocky = vRules.length >= 2 && vRules.every((v) => hRules.some((r) => v.x0 > r.x0 + 2 && v.x0 < r.x1 - 2 && (Math.abs(v.y0 - r.y0) < 2 || Math.abs(v.y1 - r.y0) < 2)));
      if (ruleOnly && (h < 45 || (blocky && h < 130)) && vRules.length && items.length <= (h < 45 ? 12 : 30) && across.some((l) => isMathLine(l)) && across.every((l) => isMathLine(l) || noWords(l))) {
        const fx0 = Math.min(x0, ...across.map((l) => l.x0));
        const fx1 = Math.max(x1, ...across.map((l) => l.x1));
        const fy0 = Math.min(y0, ...across.map((l) => l.y - 0.3 * l.size));
        const fy1 = Math.max(y1, ...across.map((l) => l.y + 0.8 * l.size));
        regions.push({ x0: fx0 - 2, y0: fy0 - 2, x1: fx1 + 2, y1: fy1 + 2, math: true, alt: across.map((l) => l.text.trim()).join(' ') });
        continue;
      }
    }
    const thinH = items.filter((b) => thin(b) && b.x1 - b.x0 >= b.y1 - b.y0).length;
    const thinV = items.filter((b) => thin(b) && b.y1 - b.y0 > b.x1 - b.x0).length;
    // ruled grid (tables ruled only between their columns are rebuilt as HTML by findTables)
    const gridLike = thinH >= 3 && thinV >= 2;
    // column rules = parallel full-height verticals with text rows on both sides of them
    // (a rule may be drawn as one segment per row: merge segments at the same x first)
    const verts = [];
    for (const b of items.filter((b) => thin(b) && b.y1 - b.y0 > b.x1 - b.x0)) {
      const v = verts.find((u) => Math.abs(u.x0 - b.x0) < 2);
      if (v) Object.assign(v, { y0: Math.min(v.y0, b.y0), y1: Math.max(v.y1, b.y1) });
      else verts.push({ ...b });
    }
    const columnRuled =
      !hasSolid &&
      verts.length >= 1 &&
      verts.every((v) => Math.abs(v.y0 - verts[0].y0) < 3 && Math.abs(v.y1 - verts[0].y1) < 3) &&
      inside.filter((l) => verts.some((v) => l.frags.some((f) => f.x + f.w < v.x0) && l.frags.some((f) => f.x > v.x1))).length >= 2 &&
      // a table has words in it; a partitioned matrix has signs and symbols
      /[A-Za-z][a-z]{3,}/.test(inside.map((l) => l.text).join(' ').replace(/b(min|max|sin|cos|det)b/g, '')) &&
      inside.filter((l) => /[−+=√∑∫·×]/.test(l.text) && !/[A-Za-z][a-z]{3,}/.test(l.text.replace(/min|max|sin|cos|det/g, ''))).length <= 0.2 * inside.length;
    if (columnRuled) {
      // left for findTables to rebuild as HTML; rendered as a picture only if that fails
      regions.push({ x0: Math.max(0, x0 - 6), y0: Math.max(0, y0 - 6), x1: Math.min(pageW, x1 + 6), y1: Math.min(pageH, y1 + 6), tableCandidate: true });
      continue;
    }
    const chars = inside.reduce((n, l) => n + l.text.trim().length, 0);
    // running prose = long line without wide gaps (table rows have big gaps between cells)
    const widestGap = (l) => l.frags.reduce((m, f, i) => (i ? Math.max(m, f.x - (l.frags[i - 1].x + l.frags[i - 1].w)) : m), 0);
    // (a long label across part of a plot is not prose: prose fills the width of its box)
    const longLines = inside.filter((l) => l.text.trim().length > 45 && widestGap(l) < 2 * l.size && l.x1 - l.x0 > 0.7 * w).length;
    const codeLines = inside.filter((l) => l.mono).length;
    if (longLines >= 1 || codeLines >= 2 || (!gridLike && chars > 220)) continue;
    if (gridLike && inside.filter((l) => l.text.length > 60).length >= 5 && thinH + thinV < 8) continue;

    // Axis ticks, legends and node labels sit just outside the drawn shapes: pull them in.
    const box = growToLabels({ x0, y0, x1, y1 }, lines);
    // never cut through a word: a label straddling the edge (or touching it on the same row)
    // widens the picture to take it whole ("S (013:2) (023:1)" beside a tree node)
    for (let pass = 0; pass < 3; pass++) {
      for (const l of lines) {
        if (l.y < box.y0 || l.y > box.y1 || (l.text.match(/\b[a-z]{3,}\b/g) || []).length >= 4) continue;
        for (const f of l.frags) {
          if (f.x < box.x1 + 3 && f.x + f.w > box.x0 - 3 && (f.x < box.x0 || f.x + f.w > box.x1) && f.str.trim()) {
            box.x0 = Math.max(0, Math.min(box.x0, f.x));
            box.x1 = Math.min(pageW, Math.max(box.x1, f.x + f.w));
          }
        }
      }
    }
    // ...nor through a row of labels at its top or bottom edge (padding included): a label
    // row "(a) Clamp mode   (b) Repeat mode" half inside the picture is taken whole
    // (a label row: short and within the picture's width; never a line of the text around it)
    for (const l of lines) {
      if (l.x0 < box.x0 - 10 || l.x1 > box.x1 + 10 || l.text.trim().length > 60 || (l.text.match(/\b[a-z]{3,}\b/g) || []).length >= 4 || /[⎛-⎯√∑∏∫]/.test(l.text)) continue;
      // (the stray subscripts "max  min  max" of a sentence just above or below are no label row)
      if (lines.some((m) => m !== l && Math.abs(m.y - l.y) < 1.2 * Math.max(m.size, l.size) && (m.text.match(/\b[a-z]{3,}\b/g) || []).length >= 4)) continue;
      const lo = l.y - 0.3 * l.size;
      const hi = l.y + 0.8 * l.size;
      if (lo < box.y0 - 6 && hi > box.y0 - 6) box.y0 = lo;
      if (lo < box.y1 + 6 && hi > box.y1 + 6) box.y1 = hi;
    }
    // the vertical title of an axis ("Size (MB)") stands just left of the tick labels
    for (const r of rotated) {
      if (r.y1 < box.y0 || r.y0 > box.y1 || r.x1 < box.x0 - 25 || r.x0 > box.x1 + 25) continue;
      box.x0 = Math.max(0, Math.min(box.x0, r.x0));
      box.x1 = Math.min(pageW, Math.max(box.x1, r.x1));
      box.y0 = Math.min(box.y0, r.y0);
      box.y1 = Math.max(box.y1, r.y1);
    }
    const pad = 6;
    // only horizontal bars (fraction lines, overbars) + formula text = a formula, not a diagram
    const bars = items.every((b) => b.y1 - b.y0 < 2);
    const isFormula = bars && items.length <= 6 && inside.some(isMathLine) && inside.every((l) => isMathLine(l) || !/[a-z]{3,}/.test(l.text));
    regions.push({ x0: Math.max(0, box.x0 - pad), y0: Math.max(0, box.y0 - pad), x1: Math.min(pageW, box.x1 + pad), y1: Math.min(pageH, box.y1 + pad), ...(isFormula ? { math: true, alt: inside.map((l) => l.text.trim()).join(' ') } : {}) });
  }
  // A figure framed by two long rules with its "Figure N" caption under the frame: when what
  // is inside was not taken whole as a drawing (several small ruled grids of terms: some would
  // pass for tables, some for formulas), the whole frame is the picture.
  const frameRules = boxes.filter((b) => b.y1 - b.y0 < 1.5 && b.x1 - b.x0 > 0.5 * pageW).sort((a, b) => b.y0 - a.y0);
  for (let i = 0; i + 1 < frameRules.length; i++) {
    const top = frameRules[i];
    const bot = frameRules[i + 1];
    if (Math.abs(top.x0 - bot.x0) > 3 || Math.abs(top.x1 - bot.x1) > 3 || top.y0 - bot.y0 < 25 || top.y0 - bot.y0 > 0.8 * pageH) continue;
    if (!lines.some((c) => /^\s*fig/i.test(c.text) && CAPTION_START_RE.test(c.text.trim()) && c.y < bot.y0 && bot.y0 - c.y < 30)) continue;
    // (rules of a table captioned above them, whose cells may read "Figure 8.43 (a)", are not a frame)
    if (lines.some((c) => /^\s*(table|bảng|表)\s*\d/i.test(c.text) && c.y > top.y0 && c.y - top.y0 < 60)) continue;
    const inner = lines.filter((l) => l.y < top.y0 && l.y > bot.y0 && l.x0 >= top.x0 - 5 && l.x1 <= top.x1 + 5);
    if (inner.some((l) => l.text.trim().length > 40 && (l.text.match(/\b[a-z]{3,}\b/g) || []).length >= 4)) continue;
    const covered = (l) => regions.some((r) => !r.math && (l.x0 + l.x1) / 2 >= r.x0 && (l.x0 + l.x1) / 2 <= r.x1 && l.y >= r.y0 && l.y <= r.y1);
    // (a line drawing of one or two paths and no labels — a wireframe tetrahedron — is too
    // small a cluster to pass for a figure by itself: the frame and caption say it is one)
    const drawn = boxes.filter((b) => b !== top && b !== bot && b.y0 > bot.y0 + 1 && b.y1 < top.y0 - 1 && b.x0 >= top.x0 - 5 && b.x1 <= top.x1 + 5 && (b.x1 - b.x0 > 10 || b.y1 - b.y0 > 10));
    const drawnFree = drawn.length && !regions.some((r) => drawn.some((b) => b.x0 < r.x1 && b.x1 > r.x0 && b.y0 < r.y1 && b.y1 > r.y0));
    // (also with a label or two under it: "L = 0   L = 1" under two subdivided squares)
    if (drawnFree && inner.length <= 3) {
      const pad = 6;
      regions.push({
        x0: Math.min(...drawn.map((b) => b.x0), ...inner.map((l) => l.x0)) - pad,
        y0: Math.min(...drawn.map((b) => b.y0), ...inner.map((l) => l.y - 0.3 * l.size)) - pad,
        x1: Math.max(...drawn.map((b) => b.x1), ...inner.map((l) => l.x1)) + pad,
        y1: Math.max(...drawn.map((b) => b.y1), ...inner.map((l) => l.y + l.size)) + pad,
      });
      continue;
    }
    if (inner.filter((l) => !covered(l)).length < 2) continue;
    regions.push({ x0: top.x0, y0: bot.y0 + 1, x1: top.x1, y1: top.y0 - 1 });
  }
  // merge regions that overlap after padding
  let merged = true;
  while (merged) {
    merged = false;
    outer: for (let i = 0; i < regions.length; i++) {
      for (let j = i + 1; j < regions.length; j++) {
        const a = regions[i];
        const b = regions[j];
        if (a.x0 <= b.x1 && b.x0 <= a.x1 && a.y0 <= b.y1 && b.y0 <= a.y1) {
          regions[i] = { x0: Math.min(a.x0, b.x0), y0: Math.min(a.y0, b.y0), x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1), ...(a.tableCandidate && b.tableCandidate ? { tableCandidate: true } : {}) };
          regions.splice(j, 1);
          merged = true;
          break outer;
        }
      }
    }
  }
  // Two figures set side by side whose drawings ran together into one region: the captions
  // under it ("Figure 11: …      Figure 12: …") say where one ends and the next begins.
  const out = [];
  for (const r of regions) {
    if (r.math || r.tableCandidate) {
      out.push(r);
      continue;
    }
    const band = lines.filter((l) => l.y < r.y0 && r.y0 - l.y < 45 && l.x1 > r.x0 && l.x0 < r.x1);
    const starts = band
      .flatMap((l) => l.frags.filter((f, k) => /^\s*(figure|fig\.?)\s*\d/i.test(f.str) && (k === 0 || f.x - (l.frags[k - 1].x + l.frags[k - 1].w) > 1.5 * l.size)).map((f) => f.x))
      .sort((a, b) => a - b);
    const cols = starts.filter((x, i) => i === 0 || x - starts[i - 1] > 0.25 * (r.x1 - r.x0));
    if (cols.length < 2) {
      out.push(r);
      continue;
    }
    const frags = band.flatMap((l) => l.frags);
    let x0 = r.x0;
    for (const x of cols.slice(1)) {
      const ends = frags.filter((f) => f.x + f.w <= x - 1).map((f) => f.x + f.w);
      const cut = (Math.max(x0, ends.length ? Math.max(...ends) : x - 10) + x) / 2;
      out.push({ ...r, x0, x1: cut });
      x0 = cut;
    }
    out.push({ ...r, x0, x1: r.x1 });
  }
  return splitAtPanelLabels(out, boxes, lines);
}

/**
 * Panels of one figure drawn close together ran into one region: a row of sub-figure labels
 * "(a)  (b)  (c)" under it, one at the left of each panel, says where to cut — in the widest
 * gap of the drawing between one label and the next (never through a shape).
 */
function splitAtPanelLabels(regions, boxes, lines) {
  const out = [];
  for (const r of regions) {
    if (r.math || r.tableCandidate) {
      out.push(r);
      continue;
    }
    const band = lines.filter((l) => l.y < r.y0 + 25 && r.y0 - l.y < 30 && l.x1 > r.x0 - 5 && l.x0 < r.x1 + 5);
    const starts = band
      .flatMap((l) => l.frags.filter((f, k) => /^\s*\([a-h]\)/.test(f.str) && (k === 0 || f.x - (l.frags[k - 1].x + l.frags[k - 1].w) > 1.5 * l.size)).map((f) => f.x))
      // (labels of panels that are pictures of their own, beside this one, are not this one's)
      .filter((x) => x >= r.x0 - 5 && x < r.x1 - 20)
      .sort((a, b) => a - b)
      .filter((x, i, a) => i === 0 || x - a[i - 1] > 0.15 * (r.x1 - r.x0));
    if (starts.length < 2) {
      out.push(r);
      continue;
    }
    // x-extents of the drawing inside the region
    const spans = boxes
      // (rules framing the whole figure cross every gap: left out)
      .filter((b) => b.x1 > r.x0 && b.x0 < r.x1 && b.y1 > r.y0 && b.y0 < r.y1 && b.x1 - b.x0 < 0.6 * (r.x1 - r.x0))
      .map((b) => [Math.max(r.x0, b.x0), Math.min(r.x1, b.x1)])
      // (nor through a label of the drawing: "X = E + dD + uU + rR" running up to the gap)
      .concat(lines.filter((l) => l.y > r.y0 && l.y < r.y1).flatMap((l) => l.frags.filter((f) => f.x + f.w > r.x0 && f.x < r.x1).map((f) => [f.x - 1, f.x + f.w + 1])))
      .sort((a, b) => a[0] - b[0]);
    const cuts = [];
    for (let k = 1; k < starts.length; k++) {
      const lo = starts[k - 1] + 10;
      const hi = starts[k] + 2;
      // the free gap of the drawing inside [lo, hi] nearest the label: right before its panel
      let x = lo;
      let best = null;
      for (const [a, b] of spans) {
        if (b <= x) continue;
        if (a >= hi) break;
        if (a - x >= 4) best = [x, a];
        x = Math.max(x, b);
      }
      if (hi - x >= 4) best = [x, hi];
      if (best && (best[0] + best[1]) / 2 < r.x1 - 10) cuts.push((best[0] + best[1]) / 2);
    }
    if (!cuts.length) {
      out.push(r);
      continue;
    }
    let x0 = r.x0;
    for (const c of cuts) {
      out.push({ ...r, x0, x1: c });
      x0 = c;
    }
    out.push({ ...r, x0, x1: r.x1 });
  }
  return out;
}

// CSS px per PDF point for rendered figures/formulas, so their text matches the body text size
const DISPLAY_ZOOM = 1.5;

async function renderRegions(page, view, regions, pageIndex, ctx, opts = {}) {
  const cv = await loadCanvas();
  if (!cv) {
    ctx.vectorSkipped += regions.length;
    return [];
  }
  const pageW = view[2] - view[0];
  const scale = Math.min(3, 3600 / Math.max(pageW, view[3] - view[1]));
  const viewport = page.getViewport({ scale });
  // Use pdf.js's own canvas factory so Path2D/DOMMatrix come from the same module instance.
  const make = (w, h) => (ctx.canvasFactory ? ctx.canvasFactory.create(w, h) : (() => { const c = cv.createCanvas(w, h); return { canvas: c, context: c.getContext('2d') }; })());
  const { canvas, context: g } = make(Math.ceil(viewport.width), Math.ceil(viewport.height));
  g.fillStyle = '#ffffff';
  g.fillRect(0, 0, canvas.width, canvas.height);
  try {
    await page.render({ canvasContext: g, canvas, viewport }).promise;
  } catch (e) {
    if (process.env.DEBUG_PDF) console.error(e);
    ctx.vectorFailed++;
    return [];
  }
  const out = [];
  for (const r of regions) {
    const [ax, ay, bx, by] = viewport.convertToViewportRectangle([r.x0 + view[0], r.y0 + view[1], r.x1 + view[0], r.y1 + view[1]]);
    const sx = Math.max(0, Math.floor(Math.min(ax, bx)));
    const sy = Math.max(0, Math.floor(Math.min(ay, by)));
    const sw = Math.min(canvas.width - sx, Math.ceil(Math.abs(bx - ax)));
    const sh = Math.min(canvas.height - sy, Math.ceil(Math.abs(by - ay)));
    if (sw < 8 || sh < 8) continue;
    const { canvas: piece, context: pg } = make(sw, sh);
    pg.drawImage(canvas, sx, sy, sw, sh, 0, 0, sw, sh);
    let inked = 0;
    let inkX0 = Infinity;
    let inkX1 = -1;
    if (opts.knockout) {
      // inline icons: dark ink on transparent, so CSS can recolour them for the dark theme
      const d = pg.getImageData(0, 0, sw, sh);
      for (let p = 0; p < d.data.length; p += 4) {
        const ink = 255 - (d.data[p] + d.data[p + 1] + d.data[p + 2]) / 3;
        d.data[p] = d.data[p + 1] = d.data[p + 2] = 0;
        d.data[p + 3] = ink;
        if (ink > 80) {
          inked++;
          const px = (p / 4) % sw;
          inkX0 = Math.min(inkX0, px);
          inkX1 = Math.max(inkX1, px);
        }
      }
      pg.putImageData(d, 0, 0);
    }
    const png = piece.toBuffer('image/png');
    out.push({ kind: 'image', page: pageIndex, y: r.y1, top: r.y1, x0: r.x0, png, hash: sha256(png), width: Math.round((sw / scale) * DISPLAY_ZOOM), height: Math.round((sh / scale) * DISPLAY_ZOOM), vector: true, math: !!r.math, alt: r.alt || '', region: r, inked, inkW: inkX1 - inkX0 + 1 });
  }
  return out;
}

async function extractImages(page, ops, pageIndex, view, ctx) {
  const OPS = pdfjs.OPS;
  const found = [];
  let ctm = [1, 0, 0, 1, 0, 0];
  const stack = [];
  for (let i = 0; i < ops.fnArray.length; i++) {
    const fn = ops.fnArray[i];
    const args = ops.argsArray[i];
    if (fn === OPS.save) stack.push(ctm);
    else if (fn === OPS.restore) ctm = stack.pop() || ctm;
    else if (fn === OPS.transform) ctm = matMul(args, ctm);
    else if (fn === OPS.paintFormXObjectBegin) {
      stack.push(ctm);
      if (Array.isArray(args?.[0])) ctm = matMul(args[0], ctm);
    } else if (fn === OPS.paintFormXObjectEnd) ctm = stack.pop() || ctm;
    else if (fn === OPS.paintImageXObject || fn === OPS.paintInlineImageXObject) {
      found.push({ ref: args[0], inline: fn === OPS.paintInlineImageXObject, ctm });
    }
  }

  const out = [];
  for (const f of found) {
    const dispW = Math.hypot(f.ctm[0], f.ctm[1]);
    const dispH = Math.hypot(f.ctm[2], f.ctm[3]);
    if (dispW < 28 || dispH < 28) continue; // bullets, rules, icons
    const aspect = dispW / dispH;
    if (aspect > 30 || aspect < 1 / 30) continue;
    let obj = f.inline ? f.ref : await getImageObject(page, f.ref);
    if (!obj || !obj.data || !obj.width || !obj.height) {
      ctx.skippedImages++;
      continue;
    }
    if (obj.width < 32 || obj.height < 32) continue;
    let png;
    try {
      png = toPng(obj);
    } catch {
      ctx.skippedImages++;
      continue;
    }
    if (!png) continue;
    out.push({
      kind: 'image',
      page: pageIndex,
      y: f.ctm[5] - view[1] + Math.max(0, f.ctm[3]),
      top: f.ctm[5] - view[1] + Math.max(0, f.ctm[3]),
      x0: f.ctm[4] - view[0],
      png,
      hash: sha256(png),
      width: obj.width,
      height: obj.height,
      box: { x0: f.ctm[4] - view[0], x1: f.ctm[4] - view[0] + Math.abs(f.ctm[0]), y0: f.ctm[5] - view[1] + Math.min(0, f.ctm[3]), y1: f.ctm[5] - view[1] + Math.max(0, f.ctm[3]) },
    });
  }
  return out;
}

function getImageObject(page, id) {
  const store = String(id).startsWith('g_') ? page.commonObjs : page.objs;
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), 5000);
    try {
      store.get(id, (obj) => {
        clearTimeout(timer);
        resolve(obj);
      });
    } catch {
      clearTimeout(timer);
      resolve(null);
    }
  });
}

function toPng(obj) {
  const { width: w, height: h, data, kind } = obj;
  if (kind === 1) {
    // 1 bit per pixel, rows padded to a byte
    const rowBytes = Math.ceil(w / 8);
    const gray = new Uint8Array(w * h);
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) gray[y * w + x] = data[y * rowBytes + (x >> 3)] & (0x80 >> (x & 7)) ? 255 : 0;
    return encodePng(w, h, 1, gray);
  }
  if (kind === 2 && data.length >= w * h * 3) return encodePng(w, h, 3, data);
  if (kind === 3 && data.length >= w * h * 4) return encodePng(w, h, 4, data);
  return null;
}

// ---------------------------------------------------------------------------
// 3. furniture (running headers / footers / page numbers)
// ---------------------------------------------------------------------------

const PAGE_NUMBER_RE = /^[-–—\s]*(page\s+)?(\d{1,4}|[ivxlcdm]{1,7})(\s*(\/|of)\s*\d{1,4})?[-–—\s]*$/i;
// "2 Chapter 1 Introduction", "4.7 Scene Graph Compilers 309": a running title with the page number at one end
const RUNNING_HEAD_RE = /^(?:(?:\d{1,4}|[ivxlcdm]{1,7})\s+\S.{2,90}|\S.{2,90}\s+(?:\d{1,4}|[ivxlcdm]{1,7}))$/i;

function stripFurniture(pages) {
  const inBand = (p, l) => l.y > p.height * 0.88 || l.y < p.height * 0.12;
  const key = (l) => norm(l.text).replace(/\d+/g, '#');
  const counts = new Map();
  for (const p of pages) {
    const seen = new Set();
    for (const l of p.lines) if (inBand(p, l)) seen.add(key(l));
    for (const k of seen) counts.set(k, (counts.get(k) || 0) + 1);
  }
  const threshold = Math.max(3, Math.ceil(pages.length * 0.02));
  let removed = 0;
  for (const p of pages) p.lines = p.lines.filter((l) => !/^this page (is )?intentionally left blank\.?$/i.test(l.text.trim()));
  for (const p of pages) {
    // outermost line of each band: the only place a running head/foot number can be
    const bandLines = p.lines.filter((l) => inBand(p, l));
    const outer = new Set();
    if (bandLines.length) {
      const top = bandLines.filter((l) => l.y > p.height * 0.5);
      const bottom = bandLines.filter((l) => l.y <= p.height * 0.5);
      if (top.length) outer.add(top.reduce((a, b) => (a.y > b.y ? a : b)));
      if (bottom.length) outer.add(bottom.reduce((a, b) => (a.y < b.y ? a : b)));
    }
    p.lines = p.lines.filter((l) => {
      if (!inBand(p, l)) return true;
      const t = l.text.trim();
      const furniture =
        PAGE_NUMBER_RE.test(t) ||
        (key(l) && counts.get(key(l)) >= threshold) ||
        (outer.has(l) && t.length <= 100 && !SENTENCE_END_RE.test(t) && RUNNING_HEAD_RE.test(t));
      if (furniture) removed++;
      return !furniture;
    });
  }
  return removed;
}

// ---------------------------------------------------------------------------
// 4. chapters
// ---------------------------------------------------------------------------

/**
 * Boxed notes: a drawn box (filled panel or frame) around running prose — "Important",
 * "Caveat emptor" panels — as opposed to figures, tables and code listings.
 */
function findCallouts(boxes, lines, pageW, pageH, images, tables) {
  const found = [];
  const prosey = (l) => !l.mono && l.text.trim().length > 40 && (l.text.match(/\b[a-z]{3,}\b/g) || []).length >= 4;
  const big = boxes.filter((b) => b.x1 - b.x0 >= pageW * 0.4 && b.y1 - b.y0 >= 18 && !(b.x1 - b.x0 >= pageW * 0.85 && b.y1 - b.y0 >= pageH * 0.7)).sort((a, b) => (b.x1 - b.x0) * (b.y1 - b.y0) - (a.x1 - a.x0) * (a.y1 - a.y0));
  const within = (l, b) => l.x0 >= b.x0 - 2 && (l.mono ? (l.x0 + l.x1) / 2 : l.x1) <= b.x1 + 2 && l.y >= b.y0 - 2 && l.y <= b.y1 + 2;
  const overlaps = (a, b) => a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0;
  for (const b of big) {
    if (found.some((f) => overlaps(f, b))) continue;
    const inside = lines.filter((l) => within(l, b));
    // (mostly code inside: the rest of a note that began on the page before — kept only then;
    // a code listing on a shaded panel of its own is no note)
    const codeOnly = inside.length > 0 && inside.filter((l) => l.mono).length * 2 > inside.length;
    if (!codeOnly && !inside.some(prosey)) continue;
    // a ruled table (rules across it inside the box) or a picture is no note
    const rules = boxes.filter((r) => r !== b && r.y1 - r.y0 < 2 && r.x1 - r.x0 > 0.5 * (b.x1 - b.x0) && r.y0 > b.y0 + 3 && r.y1 < b.y1 - 3 && r.x0 >= b.x0 - 2 && r.x1 <= b.x1 + 2);
    if (rules.length >= 2) continue;
    if ([...images.map((i) => i.region || i.box).filter(Boolean), ...tables.map((t) => t.box || t.region).filter(Boolean)].some((r) => overlaps(r, b))) continue;
    // (prose running past the box edges means the box is behind something else)
    if (lines.some((l) => !within(l, b) && l.y > b.y0 && l.y < b.y1 && l.x0 < b.x1 && l.x1 > b.x0)) continue;
    found.push(codeOnly ? { ...b, codeOnly } : b);
  }
  return found;
}

function flattenFlow(pages) {
  const flow = [];
  for (const p of pages) {
    const items = [...p.lines];
    // insert images before the first line that sits below them (reading order within the page)
    // (pictures set side by side, one a little higher than the other, read left to right: they
    // go in as one row, at the place of the highest)
    const placed = [...p.images, ...(p.maths || []), ...(p.tables || [])];
    const boxOf = (i) => i.region || i.box || null;
    const sameRow = (a, b) => {
      const ra = boxOf(a);
      const rb = boxOf(b);
      if (!ra || !rb || a.kind !== 'image' || b.kind !== 'image') return false;
      const ov = Math.min(ra.y1, rb.y1) - Math.max(ra.y0, rb.y0);
      return ov > 0.5 * Math.min(ra.y1 - ra.y0, rb.y1 - rb.y0) && (ra.x1 <= rb.x0 + 2 || rb.x1 <= ra.x0 + 2);
    };
    for (let i = 0; i < placed.length; i++) {
      for (let j = i + 1; j < placed.length; j++) {
        if (!sameRow(placed[i], placed[j])) continue;
        const [l, r] = boxOf(placed[i]).x0 <= boxOf(placed[j]).x0 ? [placed[i], placed[j]] : [placed[j], placed[i]];
        const top = Math.max(l.top, r.top);
        l.top = r.top = top;
        if (placed.indexOf(l) > placed.indexOf(r)) {
          placed.splice(placed.indexOf(l), 1);
          placed.splice(placed.indexOf(r), 0, l);
        }
      }
    }
    for (const img of placed) {
      // (also before an already placed picture lower down: two figures above one caption line
      // keep their top-to-bottom order)
      const at = items.findIndex((l) => (l.kind === 'line' ? l.y < img.top - 1 : l.top != null && l.top < img.top - 1));
      if (at === -1) items.push(img);
      else items.splice(at, 0, img);
    }
    // a boxed note ("Important", "Warning"): mark where its lines start and end
    const prevNote = pages[pages.indexOf(p) - 1]?.callouts?.some((c) => !c.dropped && c.y0 < p.height * 0.2);
    for (const c of p.callouts || []) {
      if (c.codeOnly && !(prevNote && c.y1 > p.height * 0.75)) {
        c.dropped = true;
        continue;
      }
      const inBox = (it) => it.kind === 'line' && it.y >= c.y0 - 2 && it.y <= c.y1 + 2 && it.x0 >= c.x0 - 2 && (it.x0 + it.x1) / 2 <= c.x1 + 2;
      const first = items.findIndex(inBox);
      if (first === -1) continue;
      let last = first;
      for (let i = first; i < items.length; i++) if (inBox(items[i])) last = i;
      items.splice(last + 1, 0, { kind: 'callout', edge: 'end', page: p.index, y: c.y0 });
      items.splice(first, 0, { kind: 'callout', edge: 'start', page: p.index, y: c.y1 });
    }
    for (const n of p.footnotes || []) items.push({ kind: 'footnote', page: p.index, n: n.n, lines: n.lines, y: -1e9 });
    for (const it of items) flow.push(it);
  }
  return flow;
}

async function resolveOutline(doc, nodes, depth = 0) {
  const out = [];
  for (const n of nodes || []) {
    let dest = n.dest;
    try {
      if (typeof dest === 'string') dest = await doc.getDestination(dest);
    } catch {
      dest = null;
    }
    let pageIndex = null;
    let top = null;
    if (Array.isArray(dest) && dest.length) {
      try {
        pageIndex = typeof dest[0] === 'object' && dest[0] !== null ? await doc.getPageIndex(dest[0]) : dest[0];
      } catch {
        pageIndex = null;
      }
      const mode = dest[1]?.name;
      if (mode === 'XYZ') top = typeof dest[3] === 'number' ? dest[3] : null;
      else if (mode === 'FitH' || mode === 'FitBH') top = typeof dest[2] === 'number' ? dest[2] : null;
    }
    const title = String(n.title || '').replace(/[\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim();
    out.push({
      title,
      pageIndex,
      top,
      depth,
      items: await resolveOutline(doc, n.items, depth + 1),
    });
  }
  return out;
}

/** Pick the outline level that represents chapters. */
function chooseChapterLevel(outline) {
  let level = outline.filter((n) => n.title && n.pageIndex != null);
  // A single wrapper node (the book itself) -> use its children.
  while (level.length === 1 && level[0].items.length > 1) {
    level = level[0].items.filter((n) => n.title && n.pageIndex != null);
  }
  return level;
}

function startIndexFor(flow, pageStarts, entry) {
  const pageFirst = pageStarts.get(entry.pageIndex);
  if (pageFirst == null) return null;
  // (section numbers are left out on both sides: outline "First steps" vs heading "2 First steps")
  const unnumber = (k) => k.replace(/^(chapter|part|appendix)?\d+/, '') || k;
  const fullKey = cnorm(entry.title);
  const titleKey = unnumber(fullKey);
  // (the anchor can sit at the foot of the page before the heading: look one page further)
  const end = pageStarts.get(entry.pageIndex + 2) ?? pageStarts.get(entry.pageIndex + 1) ?? flow.length;
  let idx = null;
  // 1) a line on that page whose text matches the outline title
  if (titleKey.length >= 3) {
    for (let i = pageFirst; i < end; i++) {
      if (flow[i].kind !== 'line') continue;
      const k = unnumber(cnorm(flow[i].text));
      // (a prose line that merely begins with the title words - "Physics itself is..." - is not the heading)
      const headish = k.length <= titleKey.length * 1.3 + 4;
      if (k && headish && (titleKey.startsWith(k) || k.startsWith(titleKey) || titleKey.endsWith(k)) && k.length >= Math.min(3, titleKey.length)) {
        idx = i;
        break;
      }
    }
  }
  // 2) the destination's y coordinate
  if (idx == null) {
    idx = pageFirst;
    if (entry.top != null) {
      const found = flow.slice(pageFirst, end).findIndex((it) => it.kind !== 'footnote' && it.y <= entry.top + 3);
      if (found >= 0) idx = pageFirst + found;
    }
  }
  // chapter-opener artwork sits above the title on the same page: it belongs to this chapter
  while (idx > pageFirst) {
    const prev = flow[idx - 1];
    const k = prev.kind === 'line' ? cnorm(prev.text) : '';
    if (prev.kind === 'image' || (k && (fullKey.includes(k) || titleKey.includes(k) || /^(chapter|part|appendix)?\d+$/.test(k)) && prev.size >= flow[idx].size * 0.6)) idx--;
    else break;
  }
  return idx;
}

function headingLinesBySize(flow, body) {
  return flow.filter((it, i) => it.kind === 'line' && !it.mono && it.size >= body.size * 1.25);
}

/** Chapter boundaries without an outline. Returns [{title, start}] or null. */
function heuristicChapters(flow, body) {
  const heads = headingLinesBySize(flow, body);
  const idxOf = new Map(flow.map((it, i) => [it, i]));

  // (a) lines that literally say "Chapter N" / "Part N" / 第N章
  const labelled = heads.filter((l) => CHAPTER_RE.test(l.text.trim()));
  let starts = null;
  if (labelled.length >= 2) starts = labelled;

  // (b) the largest heading size that occurs more than once
  if (!starts) {
    const bySize = new Map();
    for (const l of heads) {
      const k = round(l.size);
      if (!bySize.has(k)) bySize.set(k, []);
      bySize.get(k).push(l);
    }
    const sizes = [...bySize.keys()].sort((a, b) => b - a);
    for (const s of sizes) {
      const lines = bySize.get(s);
      if (lines.length >= 2 && lines.length <= 120) {
        // collapse consecutive lines of the same class (a multi-line title)
        starts = lines.filter((l, i) => {
          const prev = lines[i - 1];
          return !(prev && idxOf.get(l) - idxOf.get(prev) === 1 && prev.page === l.page);
        });
        break;
      }
    }
  }
  if (!starts) return null;

  return starts.map((l) => {
    const i = idxOf.get(l);
    const parts = [l.text.trim()];
    let j = i + 1;
    // join the following heading lines: "Chapter 3" + "Sorting" -> "Chapter 3: Sorting"
    const labelOnly = /^(chapter|chương|part|phần|appendix|phụ lục)\s+\w+\.?$/i.test(parts[0]) || /^第\s*\S+\s*[章部編]$/.test(parts[0]);
    while (j < flow.length && parts.length < 3 && flow[j].kind === 'line' && flow[j].page === l.page && flow[j].size >= body.size * 1.2 && !CHAPTER_RE.test(flow[j].text.trim()) && (labelOnly || Math.abs(flow[j].size - l.size) < 0.6)) {
      if (Math.abs(flow[j - 1].y - flow[j].y) > l.size * 2.4) break;
      parts.push(flow[j].text.trim());
      j++;
    }
    const title = labelOnly && parts.length > 1
      ? `${parts[0].replace(/\.$/, '')}: ${parts.slice(1).join(' ')}`
      : parts.join(' ');
    return { title, start: i };
  });
}

// ---------------------------------------------------------------------------
// 5. lines -> blocks
// ---------------------------------------------------------------------------

function computeStats(flow) {
  const lines = flow.filter((it) => it.kind === 'line');
  const sizeChars = new Map();
  for (const l of lines) {
    if (l.mono) continue;
    const k = round(l.size);
    sizeChars.set(k, (sizeChars.get(k) || 0) + l.text.length);
  }
  let bodySize = 11;
  let best = 0;
  for (const [s, n] of sizeChars) if (n > best) [bodySize, best] = [s, n];

  const bodyLines = lines.filter((l) => !l.mono && Math.abs(l.size - bodySize) <= 0.75);
  const steps = [];
  for (let i = 1; i < bodyLines.length; i++) {
    const a = bodyLines[i - 1];
    const b = bodyLines[i];
    if (a.page === b.page && a.col === b.col) {
      const d = a.y - b.y;
      if (d > 0 && d < bodySize * 2.2) steps.push(round(d, 0.25));
    }
  }
  const step = mode(steps) || bodySize * 1.3;

  const margins = new Map();
  const grouped = new Map();
  for (const l of bodyLines) {
    const k = `${l.page}:${l.col}`;
    if (!grouped.has(k)) grouped.set(k, []);
    grouped.get(k).push(l);
  }
  for (const [k, ls] of grouped) {
    margins.set(k, { left: mode(ls.map((l) => round(l.x0, 2))) ?? 0, right: percentile(ls.map((l) => l.x1), 0.9) });
  }
  const allLeft = mode(bodyLines.map((l) => round(l.x0, 2))) ?? 0;
  const allRight = percentile(bodyLines.map((l) => l.x1), 0.9);
  // left margin of all the odd / all the even pages (books alternate them): a page that is
  // nearly all listing has too little prose to find its own margin
  const parity = new Map();
  for (const l of bodyLines) {
    const k = `${l.page % 2}:${l.col}`;
    if (!parity.has(k)) parity.set(k, []);
    parity.get(k).push(round(l.x0, 2));
  }
  for (const [k, xs] of parity) parity.set(k, mode(xs) ?? allLeft);
  return {
    size: bodySize,
    step,
    marginOf: (l) => margins.get(`${l.page}:${l.col}`) || { left: allLeft, right: allRight },
    sideLeftOf: (l) => parity.get(`${l.page % 2}:${l.col}`) ?? allLeft,
  };
}

function classify(line, body) {
  // a bullet list of identifiers ("• TracyCZone(ctx, active)") is a list, not a listing
  if (line.mono) return BULLET_RE.test(line.text.trim()) ? 'bullet' : 'code';
  const t = line.text.trim();
  if (line.size >= body.size * 1.12 && t.length < 200) return 'heading';
  if (line.bold && t.length <= 90 && line.size >= body.size * 0.97 && !/[.,;]$/.test(t) && !BULLET_RE.test(t)) return 'maybe-heading';
  if (BULLET_RE.test(t) || DASH_BULLET_RE.test(t)) return 'bullet';
  // (sub-figure labels "(a)   (b)" under pictures side by side are not a list item)
  if (ORDERED_RE.test(t) && t.length > 4 && !/^(\(([a-h]|[ivx]{1,4})\)\s*)+$/.test(t)) return 'ordered';
  return 'text';
}

const escapeHtml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * Join the segments of several lines into inline HTML (bold / italic / code / sup / sub kept).
 * `fn` = { keys: Set("page:n"), used: Set } links footnote markers to their notes.
 */
function inlineHtml(lines, fn = null, opts = {}) {
  const segs = [];
  const same = (a, b) => a.mono === b.mono && a.bold === b.bold && a.italic === b.italic && !!a.sup === !!b.sup && !!a.sub === !!b.sub && (!a.sup || a.page === b.page);
  const push = (text, style) => {
    if (!text) return;
    const last = segs[segs.length - 1];
    if (last && same(last, style)) last.text += text;
    else segs.push({ text, mono: style.mono, bold: style.bold, italic: style.italic, sup: style.sup, sub: style.sub, page: style.page });
  };
  lines.forEach((line, li) => {
    const lineSegs = line.segs.map((s) => ({ ...s, page: line.page }));
    if (li > 0) {
      const prevText = segs.map((s) => s.text).join('');
      const first = lineSegs[0];
      first.text = first.text.replace(/^\s+/, '');
      const lastSeg = segs[segs.length - 1];
      if (/[A-Za-zÀ-ɏ]-$/.test(prevText) && /^[a-zà-ɏ]/.test(first.text) && !lastSeg.sup && !(lastSeg.mono && first.mono)) {
        segs[segs.length - 1].text = segs[segs.length - 1].text.replace(/-$/, '');
      } else if (lastSeg?.mono && first?.mono && /(?:^|\s)(?=[\w:]*[A-Z_])[A-Za-z_][\w:]*-$/.test(lastSeg.text) && /^[A-Za-z]/.test(first.text)) {
        // a CamelCase / snake_case identifier hyphenated at the line end ("Tex-" + "ture.cg",
        // "Soft-" + "Sampler1"): C-like names hold no "-" (all-lowercase "tracy-capture" keeps it)
        segs[segs.length - 1].text = segs[segs.length - 1].text.replace(/-$/, '');
      } else if (lastSeg?.mono && first?.mono && (/[/._\-:]$/.test(prevText) || /^(?:[,;:)\]]|\.(?!\.))/.test(first.text))) {
        // a path / URL / identifier broken at the line end ("wolfpld/" + "tracy/releases"): no space
      } else if (!/\s$/.test(prevText)) {
        push(' ', { mono: false, bold: false, italic: false });
      }
    }
    for (const s of lineSegs) push(s.text, s);
  });
  // (an all-bold paragraph or heading drops the <strong>; a table cell keeps it: a lone "B" is a vector)
  const allBold = !opts.keepBold && segs.every((s) => s.bold || !s.text.trim());
  return segs
    .map((s) => {
      let h = escapeHtml(s.text).replace(/\s{2,}/g, ' ');
      if (!h.trim()) return h;
      const lead = h.match(/^\s*/)[0];
      const trail = h.match(/\s*$/)[0];
      h = h.trim();
      if (s.mono) h = `<code>${h}</code>`;
      if (s.italic) h = `<em>${h}</em>`;
      if (s.bold && !allBold) h = `<strong>${h}</strong>`;
      if (s.sup) {
        const key = `${s.page}:${s.text.trim()}`;
        if (fn && fn.keys.has(key)) {
          fn.used.add(key);
          const id = footnoteId(s.page, s.text.trim());
          h = `<sup><a class="footnote-ref" id="ref-${id}" href="#${id}">${h}</a></sup>`;
        } else h = `<sup>${h}</sup>`;
      } else if (s.sub) h = `<sub>${h}</sub>`;
      return lead + h + trail;
    })
    .join('')
    // (an italic letter's correction reads as a space before the hyphen: "y -axis", "t -values")
    .replace(/(<\/(?:em|strong|sub)>) -(?=\p{Ll}{2,})/gu, '$1-')
    .trim()
    .replace(/[\s\S]*/, fixPrimes);
}

/**
 * Primes are glyphs set raised already: "F <sup>′′</sup>(s)", "r ′" → "F″(s)", "r′" (a raised prime
 * floats over the letter; two primes in a row overlap in most math fonts).
 */
function fixPrimes(html) {
  return stackScripts(
    html
      .replace(/\s*<sup>(′{1,3})<\/sup>/g, '$1')
      .replace(/(<\/(?:em|i|strong|b)>|\p{L}) (′+)/gu, '$1$2')
      .replace(/′′′/g, '‴')
      .replace(/′′/g, '″'),
  );
}

/**
 * A subscript and a superscript on one letter are set one over the other ("Tᵢ⁰", "a₀²",
 * "J_body⁻¹"), not one after the other: <span class="ss"><sup>…</sup><sub>…</sub></span>.
 */
function stackScripts(html) {
  const SUB = '<sub>((?:(?!</?sub>).)*)</sub>';
  const SUP = '<sup>((?:(?!</?sup>).)*)</sup>';
  return html
    .replace(new RegExp(SUB + SUP, 'g'), '<span class="ss"><sup>$2</sup><sub>$1</sub></span>')
    .replace(new RegExp('(?<!<span class="ss">)' + SUP + SUB, 'g'), '<span class="ss"><sup>$1</sup><sub>$2</sub></span>');
}

const footnoteId = (page, n) => `fn-${page + 1}-${String(n).replace(/[^0-9A-Za-z]/g, 'x')}`;

function plainText(lines) {
  const html = inlineHtml(lines).replace(/<sup>.*?<\/sup>/g, '');
  return html.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

function codeText(lines, body) {
  const monoFrags = lines.flatMap((l) => l.frags.filter((f) => f.mono && f.str.length > 1));
  const charW = median(monoFrags.map((f) => f.w / f.str.length)) || body.size * 0.6;
  // a listing that runs onto the next page: odd and even pages have different left margins,
  // so indentation is measured from the margin of that side's pages
  const shift = (l) => (body.sideLeftOf ? body.sideLeftOf(l) : 0);
  const x0 = Math.min(...lines.map((l) => l.x0 - shift(l)));
  const out = [];
  let prev = null;
  for (const l of lines) {
    if (prev && prev.page === l.page && prev.col === l.col) {
      const blank = Math.round((prev.y - l.y) / (body.step * 0.95)) - 1;
      for (let i = 0; i < Math.min(2, Math.max(0, blank)); i++) out.push('');
    }
    let s = ' '.repeat(Math.max(0, Math.round((l.x0 - shift(l) - x0) / charW)));
    let end = l.x0;
    for (const f of l.frags) {
      const gap = f.x - end;
      if (gap >= 0.6 * charW && s.trim()) s += ' '.repeat(Math.max(1, Math.round(gap / charW)));
      s += f.str;
      end = f.x + f.w;
    }
    out.push(s.replace(/\s+$/, ''));
    prev = l;
  }
  return out.join('\n');
}

/**
 * Footnotes: small-type lines at the bottom of a page that start with a raised number.
 * They are lifted out of the body flow (so they cannot split a paragraph that runs onto the
 * next page) and re-attached at the end of the chapter, linked from their markers.
 * Returns the set of "page:marker" keys that exist.
 */
function extractFootnotes(pages, body) {
  const keys = new Set();
  const isSmall = (l) => l.size <= body.size * 0.92;
  for (const p of pages) {
    const lines = p.lines;
    const startsNote = (l) => isSmall(l) && l.y < p.height * 0.55 && l.segs[0]?.sup && /^(\d{1,3}|[*†‡§]{1,3})$/.test(l.segs[0].text.trim());
    const first = lines.findIndex(startsNote);
    if (first < 0) continue;
    const notes = [];
    let cur = null;
    let i = first;
    for (; i < lines.length && isSmall(lines[i]); i++) {
      const l = lines[i];
      if (startsNote(l)) {
        const rest = l.segs.slice(1).map((sg, k) => (k === 0 ? { ...sg, text: sg.text.replace(/^\s+/, '') } : sg));
        if (!rest.length) continue;
        cur = { n: l.segs[0].text.trim(), lines: [{ ...l, segs: rest, text: rest.map((sg) => sg.text).join('') }] };
        notes.push(cur);
      } else if (cur) cur.lines.push(l);
      else break;
    }
    if (!notes.length) continue;
    p.lines = lines.slice(0, first).concat(lines.slice(i));
    p.footnotes = notes;
    for (const n of notes) keys.add(`${p.index}:${n.n}`);
  }
  return keys;
}

/** "Contents" pages: lines that end in a page number after dot leaders or a wide gap. */
function tocParts(l) {
  const t = l.text.trim();
  const lead = t.match(/^(.*?\S)\s*(?:\.\s*){4,}\s*(\d{1,4}|[ivxlcdm]{1,7})$/i);
  if (lead && /\p{L}/u.test(lead[1])) return { text: lead[1].trim(), page: lead[2] };
  const f = l.frags;
  if (f.length >= 2) {
    const last = f[f.length - 1];
    const prev = f[f.length - 2];
    const token = last.str.trim();
    if (/^(\d{1,4}|[ivxlcdm]{1,7})$/i.test(token) && last.x - (prev.x + prev.w) > 2.5 * l.size) {
      const text = t.slice(0, t.length - token.length).replace(/[\s.·]+$/, '');
      if (/\p{L}/u.test(text)) return { text, page: token };
    }
  }
  return null;
}

const TOC_LOOSE_RE = /^\d+(?:\.\d+)*\s+\S.*\s(\d{1,4}|[ivxlcdm]{1,7})$/i;

function markToc(items) {
  const lines = items.filter((it) => it.kind === 'line' && !it.mono);
  const parts = new Map();
  for (const l of lines) {
    const t = tocParts(l);
    if (t) parts.set(l, t);
  }
  // keep only runs of 3+ consecutive entries
  const all = items.filter((it) => it.kind === 'line');
  let i = 0;
  const keep = new Set();
  while (i < all.length) {
    if (!parts.has(all[i])) {
      i++;
      continue;
    }
    let j = i;
    while (j < all.length && parts.has(all[j])) j++;
    if (j - i >= 3) for (let k = i; k < j; k++) keep.add(all[k]);
    i = j;
  }
  // chapter rows without leaders ("1 A quick look 9") sitting inside/next to a run
  all.forEach((l, k) => {
    if (keep.has(l) || l.mono) return;
    const t = l.text.trim();
    const m = t.match(TOC_LOOSE_RE);
    if (m && (keep.has(all[k - 1]) || keep.has(all[k + 1]))) {
      parts.set(l, { text: t.slice(0, t.length - m[1].length).replace(/[\s.·]+$/, ''), page: m[1] });
      keep.add(l);
    }
  });
  for (const l of keep) l.toc = parts.get(l);
  // a bare "Chapter" / "Part" label line printed above a contents row is redundant with that row
  all.forEach((l, k) => {
    if (/^(chapter|part|appendix|chương|phần)$/i.test(l.text.trim()) && keep.has(all[k + 1])) l.drop = true;
  });
}

function tocLevel(text) {
  const m = text.match(/^(\d+(?:\.\d+)*)\b/);
  return m ? Math.min(4, m[1].split('.').length) : 1;
}

function buildBlocks(items, body, ctx) {
  const blocks = [];
  const footnotes = []; // {page, n, lines}
  let toc = null; // {entries:[{text, level}]}
  markToc(items);
  let para = null; // {lines}
  let list = null; // {ordered, items:[{lines}]}
  let code = null; // {lines}
  let heading = null; // {lines, size}
  const headingSizes = [];

  const flushPara = () => {
    if (para) blocks.push({ type: 'paragraph', html: inlineHtml(para.lines, ctx.fn), page: para.lines[0].page + 1 });
    para = null;
  };
  const flushList = () => {
    if (list) {
      // nested lists: deeper bullets (indented further) become a sub-list of the item above
      const xs = [];
      for (const it of list.items) if (!xs.some((x) => Math.abs(x - it.x0) < 4)) xs.push(it.x0);
      xs.sort((a, b) => a - b);
      const level = (it) => xs.findIndex((x) => Math.abs(x - it.x0) < 4);
      const build = (items, from, lvl) => {
        const out = [];
        let i = from;
        while (i < items.length && level(items[i]) >= lvl) {
          if (level(items[i]) > lvl && out.length) {
            const [kids, next] = build(items, i, level(items[i]));
            out[out.length - 1] += '<ul>' + kids.map((k) => '<li>' + k + '</li>').join('') + '</ul>';
            i = next;
            continue;
          }
          out.push(inlineHtml(items[i].lines, ctx.fn));
          i++;
        }
        return [out, i];
      };
      const [items] = build(list.items, 0, level(list.items[0]));
      blocks.push({ type: 'list', ordered: list.ordered, items });
    }
    list = null;
  };
  const flushCode = () => {
    if (code) blocks.push({ type: 'code', text: codeText(code.lines, body), page: code.lines[0].page + 1 });
    code = null;
  };
  const flushHeading = () => {
    if (heading) {
      const text = plainText(heading.lines).replace(/\s+/g, ' ').trim();
      if (text) {
        blocks.push({ type: 'heading', size: heading.size, text, weak: heading.weak, page: heading.lines[0].page + 1 });
        headingSizes.push(round(heading.size));
      }
    }
    heading = null;
  };
  const flushToc = () => {
    if (toc) blocks.push({ type: 'toc', entries: toc.entries });
    toc = null;
  };
  const flushAll = () => {
    flushToc();
    flushPara();
    flushList();
    flushCode();
    flushHeading();
  };

  let prev = null; // previous line item
  for (const it of items) {
    if (it.kind === 'footnote') {
      footnotes.push(it); // does not interrupt the running paragraph
      continue;
    }
    if (it.drop) continue;
    if (it.toc) {
      flushPara();
      flushList();
      flushCode();
      flushHeading();
      toc = toc || { entries: [] };
      toc.entries.push({ text: it.toc.text, level: tocLevel(it.toc.text) });
      prev = it;
      continue;
    }
    flushToc();
    if (it.kind === 'callout') {
      flushAll();
      blocks.push({ type: it.edge === 'start' ? 'callout-start' : 'callout-end' });
      prev = null;
      continue;
    }
    if (it.kind === 'math') {
      flushAll();
      blocks.push({ type: 'math', html: it.html, alt: it.alt, page: it.page + 1, ...(it.region ? { pos: { page: it.page, y0: it.region.y0, y1: it.region.y1 } } : {}) });
      prev = null;
      continue;
    }
    if (it.kind === 'table') {
      flushAll();
      // (where it sat on the page, from its lines' baselines: for comparing with the original)
      const ys = (it.lines || []).filter((l) => l.page == null || l.page === it.page).map((l) => l.y);
      const pos = ys.length ? { page: it.page, y0: Math.min(...ys) - body.size * 0.5, y1: Math.max(it.top ?? -Infinity, Math.max(...ys) + body.size * 1.2) } : null;
      blocks.push({ type: 'html', html: it.html, page: it.page + 1, ...(pos ? { pos } : {}) });
      prev = null;
      continue;
    }
    if (it.kind === 'image') {
      flushAll();
      const name = ctx.registerImage(it);
      // (where it sat on the page: panels of one figure side by side or stacked keep that layout)
      const at = it.region || it.box;
      if (name) blocks.push({ type: 'image', file: name, width: it.width, height: it.height, alt: it.alt || '', ...(it.math ? { math: true } : {}), ...(at ? { pos: { page: it.page, y0: at.y0, y1: at.y1 } } : {}) });
      prev = null;
      continue;
    }
    const m = ctx.marginOf(it);
    const gap = prev && prev.page === it.page && prev.col === it.col ? prev.y - it.y : null;
    const kind = classify(it, body);
    let h = kind;
    let weakHeading = false;
    // a mostly-`code` line that simply continues the running paragraph ("…by using the
    // TracySetProgramName(name) macro.") is still prose, not a code block
    if (h === 'code' && (para || list) && gap != null && gap <= body.step * 1.3) {
      const lines = para ? para.lines : list.items[list.items.length - 1].lines;
      const left = Math.min(...lines.map((l) => l.x0));
      const prose = it.segs.some((s) => !s.mono && /\w/.test(s.text));
      const aligned = Math.abs(it.x0 - left) < 3;
      // (a paragraph that so far is only its indented first line: the next line starts left of it)
      const backFromIndent = para && para.lines.length === 1 && it.x0 < left && left - it.x0 <= 2.5 * body.size;
      if (Math.abs(it.size - body.size) < 0.6 && (prose || aligned || (list && !para && it.x0 > left && it.x0 - left < 3 * it.size))) h = 'text';
      else if (aligned || backFromIndent) {
        // inline code set a size smaller than the text ("…restored (via" / "SetPlaneState).",
        // "…in the file Tex-" / "ture.cg."), or a URL / name that fills the line after an indented
        // first line: the line before runs to the margin mid-sentence and this one carries prose
        // words or ends the sentence the way prose does (no ";" or "{")
        const last = lines[lines.length - 1];
        const unfinished = last.x1 >= m.right - body.size * 3 && (/-$/.test(last.text.trim()) || !SENTENCE_END_RE.test(last.text.trim()));
        if (unfinished && (prose || /[\w)\]][.,]$/.test(it.text.trim()))) h = 'text';
      }
    }

    // a number that merely starts the next line of an unfinished sentence ("… already known to be" /
    // "0. If Nᵢ,₀(u) = 1, …") is no list item
    if (h === 'ordered' && para && (gap == null || gap <= body.step * 1.3)) {
      const last = para.lines[para.lines.length - 1];
      if (last.x1 >= m.right - body.size * 3 && !SENTENCE_END_RE.test(last.text.trim())) h = 'text';
    }

    if (h === 'maybe-heading') {
      const bigGapBefore = gap == null || gap > body.step * 1.3;
      h = bigGapBefore ? 'heading' : 'text';
      weakHeading = h === 'heading';
    }

    if (h === 'heading') {
      flushPara();
      flushList();
      flushCode();
      const sameHeading = heading && gap != null && gap < it.size * 1.8 && Math.abs(heading.size - it.size) < 0.6;
      if (sameHeading) heading.lines.push(it);
      else {
        flushHeading();
        heading = { lines: [it], size: it.size, weak: weakHeading };
      }
    } else if (h === 'code') {
      flushPara();
      flushList();
      flushHeading();
      if (code && (gap == null || gap < body.step * 3.2)) code.lines.push(it);
      else {
        flushCode();
        code = { lines: [it] };
      }
    } else if (h === 'bullet' || h === 'ordered') {
      flushPara();
      flushCode();
      flushHeading();
      const text = it.text.trim();
      const stripped = text.replace(BULLET_RE, '$2').replace(DASH_BULLET_RE, '$2').replace(ORDERED_RE, '$2');
      const itemLine = { ...it, segs: stripMarker(it.segs, text, stripped), text: stripped };
      const ordered = h === 'ordered';
      if (list && list.ordered === ordered && (gap == null || gap < body.step * 2.2)) list.items.push({ lines: [itemLine], x0: it.x0 });
      else {
        flushList();
        list = { ordered, items: [{ lines: [itemLine], x0: it.x0 }] };
      }
    } else {
      // plain text
      flushCode();
      flushHeading();
      const lastItem = list?.items[list.items.length - 1];
      const lastLine = lastItem?.lines[lastItem.lines.length - 1];
      const continuesList =
        lastItem &&
        (gap == null || gap < body.step * 1.6) &&
        (it.x0 > lastItem.x0 + body.size * 0.3 || (lastLine && lastLine.x1 >= m.right - body.size * 3 && !SENTENCE_END_RE.test(lastLine.text.trim())));
      if (continuesList) {
        lastItem.lines.push(it);
      } else {
        flushList();
        let startNew = !para;
        if (para && !startNew) {
          const last = para.lines[para.lines.length - 1];
          const lastText = last.text.trim();
          if (gap != null) {
            if (gap > body.step * 1.45) startNew = true;
            else if (it.x0 > m.left + body.size * 1.2 && SENTENCE_END_RE.test(lastText)) startNew = true;
            else if (last.x1 < m.right - body.size * 4 && SENTENCE_END_RE.test(lastText) && it.x0 <= m.left + body.size * 0.5 && last.x1 < m.right * 0.8) startNew = true;
          } else {
            // new page / column: continue only if the sentence is unfinished
            const full = last.x1 >= m.right - body.size * 3;
            startNew = SENTENCE_END_RE.test(lastText) && !full;
            // (a float's caption at the top of the page is no continuation: "… need to be" /
            // "Table 11.1 Recursive dependencies …" / table / "searched. The search …")
            if (/^\s*(figure|fig\.|table|listing)\s*\d+(\.\d+)*\s+\p{Lu}/iu.test(it.text)) startNew = true;
            // (nor is the next page's text the rest of a caption that closed the page: "Figure 2.6
            // Scaling … a vector Y." / "Some algebra will show that")
            if (/^\s*(figure|fig\.|table|listing)\s*\d+(\.\d+)*\s+\p{Lu}/iu.test(para.lines[0].text) && SENTENCE_END_RE.test(lastText)) startNew = true;
          }
        }
        if (startNew) {
          flushPara();
          para = { lines: [it] };
        } else para.lines.push(it);
      }
    }
    prev = it;
  }
  flushAll();
  if (footnotes.length) {
    blocks.push({
      type: 'footnotes',
      items: footnotes.map((f) => {
        const id = footnoteId(f.page, f.n);
        return { id, n: f.n, html: inlineHtml(f.lines), referenced: !!ctx.fn?.used.has(`${f.page}:${f.n}`) };
      }),
    });
  }
  return { blocks, headingSizes };
}

function stripMarker(segs, original, stripped) {
  // Remove the marker from the first segment(s) so styles survive.
  const cut = original.length - stripped.length;
  let remaining = cut + (segs[0].text.length - segs[0].text.trimStart().length);
  const out = [];
  for (const s of segs) {
    if (remaining <= 0) {
      out.push(s);
      continue;
    }
    const take = Math.min(remaining, s.text.length);
    remaining -= take;
    const rest = s.text.slice(take);
    if (rest.trim()) out.push({ ...s, text: rest.replace(/^\s+/, '') });
  }
  return out.length ? out : [{ text: stripped, mono: false, bold: false, italic: false }];
}

/** Assign h2/h3/h4 by font-size rank; chapter-level headings are rendered as the page title. */
function assignHeadingLevels(blocks, chapterSize) {
  const sizes = [...new Set(blocks.filter((b) => b.type === 'heading' && !b.weak).map((b) => round(b.size)))].sort((a, b) => b - a);
  const usable = chapterSize ? sizes.filter((s) => s < chapterSize - 0.4) : sizes;
  for (const b of blocks) {
    if (b.type !== 'heading') continue;
    const rank = usable.indexOf(round(b.size));
    b.level = b.weak ? 4 : rank <= 0 ? 2 : Math.min(4, rank + 2);
    delete b.size;
    delete b.weak;
  }
}

function dropTitleHeadings(blocks, title) {
  const titleKey = cnorm(title);
  let dropped = 0;
  let at = 0;
  while (blocks[at]?.type === 'image') at++; // chapter-opener artwork stays on top
  while (blocks[at]?.type === 'heading' && dropped < 4) {
    const k = cnorm(blocks[at].text);
    if (k && (titleKey.includes(k) || k.includes(titleKey))) {
      blocks.splice(at, 1);
      dropped++;
    } else break;
  }
}

// ---------------------------------------------------------------------------
// entry point
// ---------------------------------------------------------------------------

/** Open a PDF the way the extractor does (for tools that render its pages, e.g. compare.mjs). */
export function openDocument(file) {
  return pdfjs.getDocument({
    data: new Uint8Array(fs.readFileSync(file)),
    standardFontDataUrl: dirUrl('standard_fonts'),
    cMapUrl: dirUrl('cmaps'),
    cMapPacked: true,
    wasmUrl: dirUrl('wasm'),
    iccUrl: dirUrl('iccs'),
    isEvalSupported: false,
    useSystemFonts: false,
    verbosity: 0,
  }).promise;
}

export async function extract(file, opts = {}) {
  const log = opts.log || (() => {});
  const data = new Uint8Array(fs.readFileSync(file));
  const doc = await pdfjs.getDocument({
    data,
    standardFontDataUrl: dirUrl('standard_fonts'),
    cMapUrl: dirUrl('cmaps'),
    cMapPacked: true,
    wasmUrl: dirUrl('wasm'),
    iccUrl: dirUrl('iccs'),
    isEvalSupported: false,
    useSystemFonts: false,
    verbosity: 0,
  }).promise;

  const warnings = [];
  const ctx = { canvasFactory: doc.canvasFactory, skippedImages: 0, vectorSkipped: 0, vectorFailed: 0, vectorFigures: 0, vectorEnabled: opts.vectorFigures !== false };
  const pages = [];
  // opts.pages = [first, last] (1-based) limits parsing to a page range — for debugging the parser
  const [firstPage, lastPage] = opts.pages || [1, doc.numPages];
  for (let i = Math.max(0, firstPage - 1); i < Math.min(doc.numPages, lastPage); i++) {
    const page = await doc.getPage(i + 1);
    pages.push(await readPage(page, i, ctx));
    page.cleanup();
    if ((i + 1) % 25 === 0) log(`  read ${i + 1}/${doc.numPages} pages`);
  }
  if (ctx.skippedImages) warnings.push(`${ctx.skippedImages} image(s) could not be decoded and were skipped.`);
  if (ctx.vectorSkipped) warnings.push(`${ctx.vectorSkipped} vector figure(s) were not captured: @napi-rs/canvas is not installed (run npm install).`);
  if (ctx.vectorFailed) warnings.push(`${ctx.vectorFailed} page(s) could not be rendered to capture vector figures.`);
  if (ctx.vectorFigures) log(`  captured ${ctx.vectorFigures} vector figure(s)`);
  if (ctx.mathFigures) log(`  rebuilt ${ctx.mathFigures} display formula(s) as HTML`);
  if (ctx.tables) log(`  rebuilt ${ctx.tables} ruled table(s) as HTML`);

  const textChars = pages.reduce((n, p) => n + p.lines.reduce((m, l) => m + l.text.length, 0), 0);
  if (textChars < 200 * Math.max(1, Math.min(pages.length, 5))) {
    warnings.push('Very little text was found — the PDF may be scanned images (no text layer). OCR is not supported.');
  }

  const removed = stripFurniture(pages);
  log(`  removed ${removed} header/footer line(s)`);

  // logos / repeated decorations: same bitmap on many pages
  const imgPages = new Map();
  for (const p of pages) for (const h of new Set(p.images.map((i) => i.hash))) imgPages.set(h, (imgPages.get(h) || 0) + 1);
  for (const p of pages) p.images = p.images.filter((i) => imgPages.get(i.hash) < Math.max(4, pages.length * 0.4));

  const body = computeStats(flattenFlow(pages));
  const footnoteKeys = extractFootnotes(pages, body);
  if (footnoteKeys.size) log(`  lifted ${footnoteKeys.size} footnote(s)`);
  const flow = flattenFlow(pages);
  const pageStarts = new Map();
  flow.forEach((it, i) => {
    if (!pageStarts.has(it.page)) pageStarts.set(it.page, i);
  });

  // --- metadata
  const meta = await doc.getMetadata().catch(() => ({ info: {} }));
  const info = meta.info || {};
  const cleanMeta = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  let title = cleanMeta(info.Title);
  if (!title || /^(untitled|microsoft word|document\d*)/i.test(title) || /\.(docx?|indd|tex|pdf|qxd)$/i.test(title)) title = '';
  const author = cleanMeta(info.Author);

  // --- chapter boundaries
  let chapterStarts = null; // [{title, start}]
  let strategy = 'outline';
  try {
    const outline = await doc.getOutline();
    if (outline?.length) {
      const level = chooseChapterLevel(await resolveOutline(doc, outline));
      const starts = level
        .map((e) => ({ title: e.title, start: startIndexFor(flow, pageStarts, e) }))
        .filter((s) => s.start != null)
        .sort((a, b) => a.start - b.start)
        .filter((s, i, arr) => i === 0 || s.start > arr[i - 1].start);
      if (starts.length >= 2) chapterStarts = starts;
    }
  } catch (e) {
    warnings.push(`Could not read the PDF outline (${e.message}).`);
  }
  if (!chapterStarts) {
    strategy = 'headings';
    chapterStarts = heuristicChapters(flow, body);
  }
  if (!chapterStarts) {
    strategy = 'page-chunks';
    const per = opts.pagesPerChunk || 12;
    chapterStarts = [];
    for (let p = 0; p < doc.numPages; p += per) {
      const first = pageStarts.get(p) ?? [...pageStarts.entries()].find(([pi]) => pi >= p)?.[1];
      if (first == null) continue;
      chapterStarts.push({ title: `Pages ${p + 1}–${Math.min(doc.numPages, p + per)}`, start: first });
    }
    warnings.push('No outline or chapter headings found: the book was split into fixed page ranges.');
  }
  log(`  chapters detected via ${strategy}: ${chapterStarts.length}`);

  // --- images get stable per-book names
  const assets = new Map(); // hash -> {name, data}
  const registerImage = (img) => {
    if (!assets.has(img.hash)) {
      const name = `p${String(img.page + 1).padStart(3, '0')}-${assets.size + 1}.png`;
      assets.set(img.hash, { name, data: img.png });
    }
    return assets.get(img.hash).name;
  };

  const chapters = [];
  const bounds = [...chapterStarts];
  if (bounds[0].start > 0) {
    const frontItems = flow.slice(0, bounds[0].start);
    const frontChars = frontItems.reduce((n, it) => n + (it.text?.length || 0), 0);
    if (frontChars > 200 || frontItems.some((it) => it.kind === 'image')) bounds.unshift({ title: null, start: 0 });
  }
  const bookLangSample = flow.filter((it) => it.kind === 'line').slice(0, 800).map((it) => it.text).join(' ');
  const lang = opts.lang || detectLang(bookLangSample);
  const FRONT = { en: 'Front matter', vi: 'Phần mở đầu', ja: '前付' }[lang] || 'Front matter';

  bounds.forEach((b, i) => {
    const end = bounds[i + 1]?.start ?? flow.length;
    const items = flow.slice(b.start, end);
    const chapterTitle = b.title || FRONT;
    const ctxBlocks = { registerImage, marginOf: body.marginOf, fn: { keys: footnoteKeys, used: new Set() } };
    const { blocks } = buildBlocks(items, body, ctxBlocks);
    // (a boxed note's title is no section heading: lift it before heading levels are ranked)
    normalizeCallouts(blocks);
    rejoinCodeAroundFloats(blocks);
    // inline icon tokens -> <img>, registered like any other image (stripped from plain text)
    const TOKEN = /(\d+)/g;
    const icons = (s) =>
      String(s).replace(TOKEN, (_, n) => {
        const im = ctx.icons?.[+n];
        const name = im && registerImage(im);
        return name ? `<img class="inline-icon" src="asset:${name}" alt="">` : '';
      });
    for (const b of blocks) {
      if (b.html) b.html = b.type === 'math' ? icons(b.html) : composeAccents(icons(b.html));
      if (b.items && b.type === 'list') b.items = b.items.map((x) => composeAccents(icons(x)));
      if (b.items && b.type === 'footnotes') for (const f of b.items) f.html = composeAccents(icons(f.html));
      if (b.text && b.type === 'heading') b.text = composeAccents(b.text.replace(TOKEN, '').replace(/\s+/g, ' ').trim());
      if (b.text && b.type === 'code') b.text = b.text.replace(TOKEN, '');
      if (b.entries) for (const e of b.entries) e.text = composeAccents(e.text.replace(TOKEN, '').trim());
    }
    if (b.title) dropTitleHeadings(blocks, chapterTitle);
    const tk = cnorm(chapterTitle);
    const openers = items.slice(0, 12).filter((it) => it.kind === 'line' && cnorm(it.text).length >= 3 && tk.includes(cnorm(it.text)));
    const firstHeadingSize = openers.length ? Math.min(...openers.map((it) => it.size)) : undefined;
    assignHeadingLevels(blocks, b.title ? firstHeadingSize : null);
    if (blocks.length) chapters.push({ title: chapterTitle, blocks });
  });

  if (!title) {
    // first page's biggest line(s)
    const first = flow.filter((it) => it.kind === 'line' && it.page === flow[0]?.page);
    const biggest = Math.max(0, ...first.map((l) => l.size));
    const parts = first.filter((l) => l.size >= biggest - 0.5).map((l) => l.text.trim());
    title = parts.join(' ').slice(0, 120) || titleFromFilename(file);
    if (biggest < body.size * 1.2) title = titleFromFilename(file);
  }

  return {
    title,
    author,
    lang,
    strategy,
    pages: doc.numPages,
    chapters,
    assets: [...assets.values()],
    warnings,
  };
}
