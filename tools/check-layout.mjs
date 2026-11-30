#!/usr/bin/env node
/**
 * Visual layout check for auto-ingested books.
 *
 *   npm run check                       every "auto" book
 *   npm run check -- --book tracy       one book (repeatable)
 *   npm run check -- --overview         also save scaled-down page tiles of every chapter
 *   npm run check -- --review [--chapter 09]
 *                                       screenshot EVERY block (paragraph, heading, formula,
 *                                       figure, code, list) at full size, stacked into
 *                                       .layout-check/<book>/review/<chapter>-NN.png
 *
 * Opens each chapter in a real browser (Playwright driving the installed Edge/Chrome — no
 * browser download), runs DOM heuristics for typical extraction breakage (stray formula
 * fragments, unbalanced brackets, leftover bracket pieces, glued digit runs, number-only
 * headings, broken/oversized images, horizontal overflow), screenshots every suspect element
 * and writes .layout-check/<book>/report.md plus contact sheets (sheet-NN.png) of the shots.
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { BOOKS_DIR, ROOT } from './lib/library.mjs';
import { readJson } from './lib/util.mjs';

const args = process.argv.slice(2);
const books = args.flatMap((a, i) => (a === '--book' ? [args[i + 1]] : []));
const overview = args.includes('--overview');
const review = args.includes('--review');
const chapterFilter = args.flatMap((a, i) => (a === '--chapter' ? [args[i + 1]] : []));
const OUT = path.join(ROOT, '.layout-check');
const MAX_SHOTS_PER_CHAPTER = 60;

let chromium;
try {
  ({ chromium } = await import('playwright-core'));
} catch {
  console.error('playwright-core is missing: run `npm install`.');
  process.exit(1);
}
const { createCanvas, loadImage } = await import('@napi-rs/canvas');

// ---------------------------------------------------------------- static server
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.json': 'application/json' };
const server = http.createServer((req, res) => {
  let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (p.endsWith('/')) p += 'index.html';
  const file = path.join(ROOT, p);
  if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return res.writeHead(404).end();
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
});
await new Promise((r) => server.listen(0, r));
const base = `http://localhost:${server.address().port}`;

async function launch() {
  for (const channel of ['msedge', 'chrome', undefined]) {
    try {
      return await chromium.launch(channel ? { channel } : {});
    } catch {
      /* try the next one */
    }
  }
  console.error('No browser found: install Microsoft Edge or Chrome, or run `npx playwright install chromium`.');
  process.exit(1);
}

// ---------------------------------------------------------------- DOM heuristics (run in the page)
function inspect() {
  const PIECES = /[⎡⎢⎣⎤⎥⎦⎛⎜⎝⎞⎟⎠⎧⎨⎩⎫⎬⎭⎪]/;
  const issues = [];
  const article = document.querySelector('article') || document.body;
  const artRect = article.getBoundingClientRect();
  const add = (el, kind, detail) => {
    const id = 'lc-' + issues.length;
    el.setAttribute('data-lc', id);
    issues.push({ id, kind, detail, text: (el.innerText || el.getAttribute('alt') || '').replace(/\s+/g, ' ').trim().slice(0, 160) });
  };
  const balance = (t, o, c) => t.split(o).length - t.split(c).length;

  for (const m of article.querySelectorAll('.math-display')) {
    const t = m.innerText.replace(/\(\d+(\.\d+)*[a-z]?\)\s*$/gm, '');
    const rows = [...m.querySelectorAll('.math-row .mr-c, .math-align .ma-r')].map((r) => (r.parentElement.classList.contains('math-align') ? (r.previousElementSibling?.innerText || '') + r.innerText : r.innerText).replace(/\s+/g, ''));
    const reasons = [];
    if (rows.some((r) => r.length > 0 && r.length <= 3)) reasons.push('stray short row');
    if (balance(t, '(', ')') !== 0) reasons.push('unbalanced ()');
    if (balance(t, '[', ']') !== 0 && !m.querySelector('.matrix')) reasons.push('unbalanced []');
    if (PIECES.test(t)) reasons.push('raw bracket pieces');
    if (m.scrollWidth > m.clientWidth + 2) reasons.push('overflows');
    // words outside italic/bold/script markup (math variables like "cixi" are set in italics)
    const roman = m.cloneNode(true);
    roman.querySelectorAll('i, b, sub, sup, .eqno').forEach((e) => e.remove());
    const words = (roman.textContent.match(/\b[a-z]{3,}\b/g) || []).filter((w) => !/^(sin|cos|tan|log|exp|det|max|min|lim|arg|sup|inf|sgn|mod|for|and|if|otherwise)$/.test(w));
    if (t.length > 60 && words.length >= 6) reasons.push('prose inside formula');
    if ([...m.querySelectorAll('.frac > .num, .frac > .den')].some((e) => !e.innerText.trim())) reasons.push('empty fraction part');
    if (reasons.length) add(m, 'math', reasons.join(', '));
  }
  for (const p of article.querySelectorAll('p, li')) {
    if (p.closest('.footnotes, .toc-list, figure')) continue;
    const t = p.innerText.trim();
    const reasons = [];
    if (t.length <= 3 && !/^\w+$/.test(t)) reasons.push('stray fragment');
    if (/(?:^|\s)(?:\d\s+){3,}\d?(?:\s|$)/.test(t)) reasons.push('loose digit run');
    if (PIECES.test(t)) reasons.push('raw bracket pieces');
    if (/['`´]{3,}/.test(t)) reasons.push('quote garbage');
    if (/[-�]/.test(t)) reasons.push('icon/unknown glyphs');
    if (reasons.length) add(p, 'text', reasons.join(', '));
  }
  for (const h of article.querySelectorAll('h2, h3, h4')) {
    const t = h.innerText.trim();
    if (/^[\d.\s()]*$/.test(t) || t.replace(/\W/g, '').length <= 1) add(h, 'heading', 'number-only / too short heading');
  }
  for (const img of article.querySelectorAll('img')) {
    const r = img.getBoundingClientRect();
    if (!img.complete || img.naturalWidth === 0) add(img, 'image', 'broken image');
    // (inline icons are meant to be text-sized)
    else if ((r.height < 14 || r.width < 14) && !img.classList.contains('inline-icon')) add(img, 'image', 'tiny image ' + Math.round(r.width) + 'x' + Math.round(r.height));
    else if (r.height > 2200) add(img, 'image', 'oversized image');
  }
  for (const el of article.children) {
    const r = el.getBoundingClientRect();
    if (r.right > artRect.right + 4 && getComputedStyle(el).overflowX === 'visible') add(el, 'overflow', 'wider than the text column');
  }
  const pageOverflow = document.documentElement.scrollWidth > document.documentElement.clientWidth + 2;
  return { issues, pageOverflow, height: document.documentElement.scrollHeight };
}

// ---------------------------------------------------------------- contact sheets
async function contactSheets(shots, dir) {
  const W = 1100;
  const MAX_H = 3000;
  const sheets = [];
  let batch = [];
  let h = 0;
  const flush = async () => {
    if (!batch.length) return;
    const canvas = createCanvas(W, h);
    const g = canvas.getContext('2d');
    g.fillStyle = '#fff';
    g.fillRect(0, 0, W, h);
    let y = 0;
    for (const s of batch) {
      g.fillStyle = '#c00';
      g.font = 'bold 15px sans-serif';
      g.fillText(`#${s.n} ${s.chapter} — ${s.kind}: ${s.detail}`.slice(0, 140), 8, y + 17);
      g.drawImage(s.img, 8, y + 24, s.w, s.h);
      g.strokeStyle = '#ccc';
      g.strokeRect(0.5, y + 0.5, W - 1, s.h + 30);
      y += s.h + 34;
    }
    const file = path.join(dir, `sheet-${String(sheets.length + 1).padStart(2, '0')}.png`);
    fs.writeFileSync(file, canvas.toBuffer('image/png'));
    sheets.push(file);
    batch = [];
    h = 0;
  };
  for (const s of shots) {
    const img = await loadImage(fs.readFileSync(s.file));
    const scale = Math.min(1, (W - 16) / img.width, 900 / img.height);
    const item = { ...s, img, w: Math.round(img.width * scale), h: Math.round(img.height * scale) };
    if (h + item.h + 34 > MAX_H) await flush();
    batch.push(item);
    h += item.h + 34;
  }
  await flush();
  return sheets;
}

/** Block screenshots stacked at 1:1 (block number in the left gutter), ≤ 1900px per sheet. */
async function reviewSheets(items, dir, name) {
  const GUT = 44;
  const MAX_H = 1900;
  let count = 0;
  let batch = [];
  let h = 0;
  const flush = async () => {
    if (!batch.length) return;
    const w = GUT + Math.max(...batch.map((b) => b.img.width)) + 4;
    const canvas = createCanvas(w, h);
    const g = canvas.getContext('2d');
    g.fillStyle = '#fff';
    g.fillRect(0, 0, w, h);
    let y = 0;
    for (const b of batch) {
      g.fillStyle = '#c00';
      g.font = 'bold 13px sans-serif';
      g.fillText(b.label, 4, y + 15);
      g.drawImage(b.img, GUT, y);
      g.fillStyle = '#ccc';
      g.fillRect(0, y + b.img.height + 1, w, 1);
      y += b.img.height + 3;
    }
    count++;
    fs.writeFileSync(path.join(dir, `${name}-${String(count).padStart(2, '0')}.png`), canvas.toBuffer('image/png'));
    batch = [];
    h = 0;
  };
  for (const it of items) {
    const img = await loadImage(fs.readFileSync(it.file));
    if (h + img.height + 3 > MAX_H) await flush();
    batch.push({ ...it, img });
    h += img.height + 3;
  }
  await flush();
  return count;
}

/** Page slices side by side at reduced scale: 2 columns x 2 rows per sheet. */
async function overviewSheets(tiles, dir) {
  const COLS = 2;
  const ROWS = 2;
  const S = 0.72;
  const out = [];
  for (let i = 0; i < tiles.length; i += COLS * ROWS) {
    const batch = await Promise.all(tiles.slice(i, i + COLS * ROWS).map(async (t) => ({ ...t, img: await loadImage(fs.readFileSync(t.file)) })));
    const cw = Math.max(...batch.map((b) => b.img.width)) * S;
    const ch = 1100 * S + 22;
    const canvas = createCanvas(Math.ceil(cw * COLS + 10 * (COLS + 1)), Math.ceil(ch * Math.ceil(batch.length / COLS) + 10));
    const g = canvas.getContext('2d');
    g.fillStyle = '#ddd';
    g.fillRect(0, 0, canvas.width, canvas.height);
    batch.forEach((b, k) => {
      const x = 10 + (k % COLS) * (cw + 10);
      const y = 5 + Math.floor(k / COLS) * ch;
      g.fillStyle = '#c00';
      g.font = 'bold 14px sans-serif';
      g.fillText(b.label, x, y + 14);
      g.drawImage(b.img, x, y + 20, b.img.width * S, b.img.height * S);
    });
    const file = path.join(dir, `overview-${String(out.length + 1).padStart(2, '0')}.png`);
    fs.writeFileSync(file, canvas.toBuffer('image/png'));
    out.push(file);
  }
  return out;
}

// ---------------------------------------------------------------- main
const slugs = fs
  .readdirSync(BOOKS_DIR)
  .filter((s) => fs.existsSync(path.join(BOOKS_DIR, s, 'book.json')))
  .filter((s) => (books.length ? books.includes(s) : readJson(path.join(BOOKS_DIR, s, 'book.json'))?.mode === 'auto'));
if (!slugs.length) {
  console.log('No matching auto-ingested books.');
  process.exit(0);
}

const browser = await launch();
const context = await browser.newContext({ viewport: { width: 1200, height: 1000 }, colorScheme: 'light' });
const page = await context.newPage();
let total = 0;
for (const slug of slugs) {
  const meta = readJson(path.join(BOOKS_DIR, slug, 'book.json'));
  const dir = path.join(OUT, slug);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(path.join(dir, 'shots'), { recursive: true });
  const report = [`# Layout check — ${slug}`, ''];
  const shots = [];
  const tiles = [];
  for (const ch of meta.chapters || []) {
    if (chapterFilter.length && !chapterFilter.some((c) => ch.file.includes(c))) continue;
    const url = `${base}/books/${slug}/${ch.file}`;
    await page.goto(url, { waitUntil: 'load' });
    await page.evaluate(async () => {
      for (const img of document.images) img.loading = 'eager';
      await Promise.all([...document.images].map((i) => (i.complete ? null : new Promise((r) => ((i.onload = i.onerror = r), setTimeout(r, 5000))))));
    });
    const res = await page.evaluate(inspect);
    const name = path.basename(ch.file, '.html');
    const counts = {};
    for (const i of res.issues) counts[i.kind] = (counts[i.kind] || 0) + 1;
    report.push(`## ${ch.file}${res.pageOverflow ? ' — PAGE OVERFLOWS HORIZONTALLY' : ''}`, '', res.issues.length ? Object.entries(counts).map(([k, v]) => `${k}: ${v}`).join(' · ') : 'no issues', '');
    let taken = 0;
    for (const issue of res.issues) {
      let file = null;
      if (taken < MAX_SHOTS_PER_CHAPTER) {
        const el = page.locator(`[data-lc="${issue.id}"]`);
        file = path.join(dir, 'shots', `${name}-${issue.id}.png`);
        try {
          await el.scrollIntoViewIfNeeded({ timeout: 3000 });
          await el.screenshot({ path: file, timeout: 5000 });
          shots.push({ n: shots.length + 1, file, chapter: name.slice(0, 40), kind: issue.kind, detail: issue.detail });
          taken++;
        } catch {
          file = null;
        }
      }
      report.push(`- **${issue.kind}** (${issue.detail})${file ? ` — shot #${shots.length}` : ''}: \`${issue.text.replace(/`/g, "'")}\``);
    }
    if (res.issues.length) report.push('');
    if (overview) {
      // the text column only, in 1100px slices, for eyeballing the whole chapter
      const odir = path.join(dir, 'overview');
      fs.mkdirSync(odir, { recursive: true });
      const box = await page.evaluate(() => {
        const r = (document.querySelector('article') || document.body).getBoundingClientRect();
        return { x: Math.max(0, r.left + scrollX - 10), y: r.top + scrollY, w: r.width + 20, h: r.height };
      });
      for (let y = box.y, k = 1; y < box.y + box.h; y += 1100, k++) {
        const file = path.join(odir, `${name}-${String(k).padStart(3, '0')}.png`);
        await page.screenshot({ path: file, clip: { x: box.x, y, width: box.w, height: Math.min(1100, box.y + box.h - y) }, fullPage: true });
        tiles.push({ file, label: `${name.slice(0, 34)} #${k}` });
      }
    }
    if (review) {
      // every block of the chapter, one screenshot each, stacked at 1:1 into review sheets
      const rdir = path.join(dir, 'review');
      const tmp = path.join(rdir, 'tmp');
      fs.mkdirSync(tmp, { recursive: true });
      let rects = [];
      const { n, skipped } = await page.evaluate(() => {
        document.body.style.paddingBottom = '1200px'; // so the last blocks can scroll to the top too
        // a sticky/fixed site header would cover the top of every shot
        for (const e of document.querySelectorAll('body *')) {
          const p = getComputedStyle(e).position;
          if (p === 'sticky' || p === 'fixed') e.style.position = 'static';
        }
        const art = document.querySelector('article');
        const SEL = 'header, h1, h2, h3, h4, p, ul, ol, pre, figure, .math-display, .table-wrap, .footnotes, table';
        const all = [...art.querySelectorAll(SEL)].filter((e) => !e.parentElement.closest(SEL) && e.getBoundingClientRect().height > 0);
        // long plain prose straight from the text layer (no scripts, no math, no figure next to
        // it) practically never breaks: leave it out so the sheets show what can go wrong
        const plain = (e, i) => {
          if (!e.matches('p')) return false;
          const t = e.innerText;
          if (t.length < 250 || e.querySelector('sub, sup, i') || /[=+−×√∑∫≤≥⎡⎢⎣⎤⎥⎦⎛⎜⎝⎞⎟⎠⎧⎨⎩⎫⎬⎭]|(\d\s+){3,}/.test(t)) return false;
          const near = [all[i - 1], all[i + 1]].some((x) => x && x.matches('figure, .math-display, .table-wrap, pre'));
          return !near;
        };
        const blocks = all.filter((e, i) => !plain(e, i));
        // document coordinates (independent of the current scroll position)
        const rects = blocks.map((e) => {
          const r = e.getBoundingClientRect();
          return { x: r.left + scrollX, y: r.top + scrollY, w: r.width, h: r.height };
        });
        return { n: blocks.length, skipped: all.length - blocks.length, rects };
      }).then((v) => ((rects = v.rects), v));
      const items = [];
      const VIEW_H = 1000;
      for (let i = 0; i < n; i++) {
        const b = rects[i];
        // tall blocks in slices; scroll each slice into the viewport and clip there (fast)
        for (let y = 0, k = 0; y < b.h; y += VIEW_H - 40, k++) {
          const file = path.join(tmp, `${i}-${k}.png`);
          const h = Math.min(VIEW_H - 40, b.h - y);
          const top = b.y + y - 3;
          // (instant: the site's CSS asks for smooth scrolling)
          const scrolled = await page.evaluate((t) => (window.scrollTo({ top: Math.max(0, t - 10), behavior: 'instant' }), window.scrollY), top);
          try {
            await page.screenshot({ path: file, clip: { x: Math.max(0, b.x - 4), y: top - scrolled, width: b.w + 8, height: h + 6 } });
          } catch {
            continue;
          }
          items.push({ file, label: `${i}${k ? '.' + k : ''}` });
        }
      }
      const sheets = await reviewSheets(items, rdir, name);
      fs.rmSync(tmp, { recursive: true, force: true });
      console.log(`  review: ${n} blocks (${skipped} plain prose paragraphs skipped) → ${sheets} sheet(s)`);
    }
    total += res.issues.length;
    console.log(`${slug}/${ch.file}: ${res.issues.length} issue(s)${res.pageOverflow ? ', page overflows' : ''}`);
  }
  const sheets = await contactSheets(shots, dir);
  report.splice(2, 0, `Contact sheets: ${sheets.map((s) => path.basename(s)).join(', ') || 'none'}`, '');
  if (tiles.length) {
    const ov = await overviewSheets(tiles, dir);
    report.splice(3, 0, `Overview sheets: ${ov.map((s) => path.basename(s)).join(', ')}`, '');
  }
  fs.writeFileSync(path.join(dir, 'report.md'), report.join('\n') + '\n');
  console.log(`→ ${path.relative(ROOT, path.join(dir, 'report.md'))} (${shots.length} screenshot(s), ${sheets.length} sheet(s))`);
}
await browser.close();
server.close();
console.log(`${total} suspect element(s) in total`);
