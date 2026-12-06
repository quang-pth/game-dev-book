#!/usr/bin/env node
/**
 * Side-by-side review of an auto-ingested PDF book against its source.
 *
 *   npm run compare -- --book <slug> --chapter 12 [--chapter 13 …] [--height 1000]
 *
 * Renders each chapter in a real browser, cuts the article into slices from top to bottom
 * (never through a formula, table, figure or listing), and puts next to every formula, table
 * and figure in a slice the crop of the PDF page it came from, at the same height
 * (`data-page` / `data-pos` written by layout.mjs). Sheets go to
 * .layout-check/<book>/compare/<chapter>-NN.png, with the PDF pages of each slice in its header.
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { BOOKS_DIR, ROOT } from './lib/library.mjs';
import { readJson } from './lib/util.mjs';
import { openDocument } from './lib/extractors/pdf.mjs';

const args = process.argv.slice(2);
const opt = (name) => args.flatMap((a, i) => (a === `--${name}` ? [args[i + 1]] : []));
const slug = opt('book')[0];
const chapters = opt('chapter');
const SLICE = Number(opt('height')[0] || 1000);
const WIDTH = 760; // CSS px of the browser viewport (the article column)
const PDF_SCALE = 1.6; // 10pt text → 16px, about the size of the site's text
const RIGHT_MAX = 660;
if (!slug) {
  console.error('usage: npm run compare -- --book <slug> [--chapter NN …] [--height 1000]');
  process.exit(1);
}

const { chromium } = await import('playwright-core');
const { createCanvas, loadImage } = await import('@napi-rs/canvas');

const bookDir = path.join(BOOKS_DIR, slug);
const meta = readJson(path.join(bookDir, 'book.json'), {});
if (meta.source?.format !== 'pdf') {
  console.error(`books/${slug} is not a PDF book`);
  process.exit(1);
}
const doc = await openDocument(path.join(bookDir, meta.source.file));

// ---------------------------------------------------------------- static server
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml' };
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
      /* next */
    }
  }
  throw new Error('No browser found (Edge / Chrome).');
}

// ---------------------------------------------------------------- PDF crops
const pageCache = new Map();
async function renderPage(n) {
  if (pageCache.has(n)) return pageCache.get(n);
  const page = await doc.getPage(n);
  const viewport = page.getViewport({ scale: PDF_SCALE });
  const { canvas, context } = doc.canvasFactory.create(Math.ceil(viewport.width), Math.ceil(viewport.height));
  context.fillStyle = '#fff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: context, canvas, viewport }).promise;
  const out = { canvas, viewport };
  if (pageCache.size > 40) pageCache.delete(pageCache.keys().next().value);
  pageCache.set(n, out);
  return out;
}

/** The region y0..y1 (PDF user space) of page n, trimmed to its ink. */
async function crop(n, y0, y1) {
  const { canvas, viewport } = await renderPage(n);
  const [, top] = viewport.convertToViewportPoint(0, y1 + 3);
  const [, bottom] = viewport.convertToViewportPoint(0, y0 - 3);
  const sy = Math.max(0, Math.floor(top));
  const sh = Math.min(canvas.height - sy, Math.ceil(bottom - top));
  if (sh < 4) return null;
  const g = canvas.getContext('2d');
  const px = g.getImageData(0, sy, canvas.width, sh).data;
  let x0 = canvas.width;
  let x1 = 0;
  for (let y = 0; y < sh; y++)
    for (let x = 0; x < canvas.width; x++) {
      const i = (y * canvas.width + x) * 4;
      if (px[i] < 200 || px[i + 1] < 200 || px[i + 2] < 200) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
      }
    }
  if (x1 <= x0) return null;
  x0 = Math.max(0, x0 - 6);
  x1 = Math.min(canvas.width - 1, x1 + 6);
  const w = x1 - x0 + 1;
  // (copied pixel by pixel: drawing pdf.js's canvas, which comes from its own instance of the
  // canvas module, into one of ours crashes the process)
  const piece = createCanvas(w, sh);
  const pg = piece.getContext('2d');
  const img = pg.createImageData(w, sh);
  for (let y = 0; y < sh; y++) img.data.set(px.subarray((y * canvas.width + x0) * 4, (y * canvas.width + x0 + w) * 4), y * w * 4);
  pg.putImageData(img, 0, 0);
  return piece;
}

// ---------------------------------------------------------------- per chapter
const browser = await launch();
const ctx = await browser.newContext({ viewport: { width: WIDTH + 340, height: SLICE + 100 }, colorScheme: 'light', deviceScaleFactor: 1 });
const page = await ctx.newPage();
const outDir = path.join(ROOT, '.layout-check', slug, 'compare');
fs.mkdirSync(outDir, { recursive: true });

const list = (meta.chapters || []).filter((c) => !chapters.length || chapters.includes(c.num));

// --blocks: every formula, table and figure of the chapter next to its crop of the PDF, one row
// each, packed into sheets (.layout-check/<book>/compare/<chapter>-bNN.png) — the quick way to
// check them all one by one
if (args.includes('--blocks')) {
  for (const ch of list) {
    for (const f of fs.readdirSync(outDir)) if (f.startsWith(`${ch.num}-b`) && f.endsWith('.png')) fs.rmSync(path.join(outDir, f));
    await page.goto(`${base}/books/${slug}/${ch.file}`, { waitUntil: 'load' });
    await page.addStyleTag({ content: 'html { scroll-behavior: auto !important; } .site-header, .sidebar, .toc-sidebar, nav, footer, .pager { display: none !important; }' });
    await page.evaluate(async () => {
      for (const img of document.querySelectorAll('img')) {
        img.loading = 'eager';
        if (!img.complete) await new Promise((r) => ((img.onload = img.onerror = r), setTimeout(r, 3000)));
      }
    });
    const handles = await page.$$('article [data-pos]');
    const rows = [];
    let n = 0;
    for (const h of handles) {
      n++;
      const d = await h.evaluate((e) => ({ page: +e.dataset.page, pos: e.dataset.pos, kind: e.tagName.toLowerCase() + (e.className ? '.' + String(e.className).split(' ')[0] : ''), img: e.querySelector('img')?.getAttribute('src')?.split('/').pop() || '' }));
      let shot = null;
      try {
        shot = await loadImage(await h.screenshot());
      } catch {
        /* zero-size */
      }
      const [y0, y1] = d.pos.split(',').map(Number);
      const c = await crop(d.page, y0, y1);
      rows.push({ n, d, shot, c });
    }
    const W = WIDTH + 16 + RIGHT_MAX;
    const sheets = [];
    let cur = [];
    let curH = 0;
    for (const r of rows) {
      const lh = r.shot ? Math.min(r.shot.height, 900) : 20;
      const rh = r.c ? r.c.height * Math.min(1, RIGHT_MAX / r.c.width) : 20;
      r.h = 22 + Math.max(lh, rh) + 8;
      if (cur.length && curH + r.h > 1500) (sheets.push(cur), (cur = []), (curH = 0));
      cur.push(r);
      curH += r.h;
    }
    if (cur.length) sheets.push(cur);
    for (let s = 0; s < sheets.length; s++) {
      const H = sheets[s].reduce((a, r) => a + r.h, 0);
      const sheet = createCanvas(W, H);
      const g = sheet.getContext('2d');
      g.fillStyle = '#e8e8e8';
      g.fillRect(0, 0, W, H);
      let y = 0;
      for (const r of sheets[s]) {
        g.fillStyle = '#222';
        g.font = '14px sans-serif';
        g.fillText(`#${r.n}  p.${r.d.page}  ${r.d.kind}  ${r.d.img}`, 4, y + 16);
        if (r.shot) {
          const sh = Math.min(r.shot.height, 900);
          const sc = Math.min(1, WIDTH / r.shot.width);
          g.fillStyle = '#fff';
          g.fillRect(0, y + 22, r.shot.width * sc, sh * sc);
          g.drawImage(r.shot, 0, 0, r.shot.width, sh, 0, y + 22, r.shot.width * sc, sh * sc);
        }
        if (r.c) {
          const sc = Math.min(1, RIGHT_MAX / r.c.width);
          g.drawImage(r.c, WIDTH + 16, y + 22, r.c.width * sc, r.c.height * sc);
          g.strokeStyle = '#c33';
          g.strokeRect(WIDTH + 15.5, y + 21.5, r.c.width * sc + 1, r.c.height * sc + 1);
        }
        g.strokeStyle = '#999';
        g.beginPath();
        g.moveTo(0, y + r.h - 3.5);
        g.lineTo(W, y + r.h - 3.5);
        g.stroke();
        y += r.h;
      }
      fs.writeFileSync(path.join(outDir, `${ch.num}-b${String(s + 1).padStart(2, '0')}.png`), await sheet.encode('png'));
    }
    fs.writeFileSync(path.join(outDir, `${ch.num}-blocks.json`), JSON.stringify(sheets.flatMap((sh, k) => sh.map((r) => ({ n: r.n, page: r.d.page, kind: r.d.kind, img: r.d.img, sheet: k + 1 }))), null, 0));
    console.log(`${ch.num} ${ch.title}: ${rows.length} block(s) on ${sheets.length} sheet(s)`);
  }
  await browser.close();
  server.close();
  process.exit(0);
}

for (const ch of list) {
  for (const f of fs.readdirSync(outDir)) if (f.startsWith(`${ch.num}-`)) fs.rmSync(path.join(outDir, f));
  await page.goto(`${base}/books/${slug}/${ch.file}`, { waitUntil: 'load' });
  await page.addStyleTag({ content: 'html { scroll-behavior: auto !important; } .site-header, .sidebar, .toc-sidebar, nav, footer, .pager { display: none !important; } article img { content-visibility: visible; }' });
  await page.evaluate(async () => {
    for (const img of document.querySelectorAll('img')) {
      img.loading = 'eager';
      if (!img.complete) await new Promise((r) => ((img.onload = img.onerror = r), setTimeout(r, 3000)));
    }
  });
  const info = await page.evaluate(() => {
    const art = document.querySelector('article') || document.body;
    const a = art.getBoundingClientRect();
    const top = a.top + scrollY;
    // (the chapter body sits in a <div lang>; boxed notes are <aside>s inside it)
    const kids = [...art.querySelectorAll(':scope > *, :scope > div[lang] > *, :scope > div[lang] > aside > *')].map((e) => {
      const r = e.getBoundingClientRect();
      return { top: r.top + scrollY - top, bottom: r.bottom + scrollY - top, page: +e.dataset.page || 0, pos: e.dataset.pos || null, kind: e.tagName.toLowerCase() + (e.className ? '.' + String(e.className).split(' ')[0] : ''),
        // (plain prose: no formula, table, figure, listing, nor inline math in it)
        // (the <div lang> wrapper and boxed notes hold other blocks: they count by their content)
        plain: e.matches('div[lang], aside, .chapter-kicker, hr') || (/^(P|H[1-6])$/.test(e.tagName) &&!e.querySelector('sub, sup, i, math, img, code') && !(e.tagName === 'P' && e.querySelector('em') && /[=<>+−×∈≤≥∑]/.test(e.textContent))) };
    });
    return { x: a.left, top, width: a.width, height: a.height, kids };
  });

  // slices: cut at the last block boundary before the slice height (a taller block is cut anyway)
  const cuts = [0];
  while (cuts[cuts.length - 1] < info.height - 1) {
    const from = cuts[cuts.length - 1];
    const limit = from + SLICE;
    if (limit >= info.height) {
      cuts.push(info.height);
      break;
    }
    const ends = info.kids.map((k) => k.bottom).filter((b) => b > from + SLICE * 0.4 && b <= limit);
    cuts.push(ends.length ? Math.max(...ends) + 4 : limit);
  }

  let lastPage = 0;
  const manifest = [];
  for (let s = 0; s + 1 < cuts.length; s++) {
    const y = cuts[s];
    const h = Math.ceil(cuts[s + 1] - y);
    // (scroll there and clip inside the viewport: a full-page capture per slice is slow)
    const scrolled = await page.evaluate((to) => (window.scrollTo(0, to), window.scrollY), Math.max(0, info.top + y - 10));
    const shot = await loadImage(await page.screenshot({ clip: { x: info.x, y: info.top + y - scrolled, width: info.width, height: h } }));
    const inSlice = info.kids.filter((k) => k.bottom > y && k.top < y + h);
    const pages = inSlice.map((k) => k.page).filter(Boolean);
    const p0 = pages.length ? Math.min(...pages) : lastPage;
    const p1 = pages.length ? Math.max(...pages) : lastPage;
    if (pages.length) lastPage = p1;

    // crops of the original for the positioned blocks, at their height in the slice
    const pieces = [];
    let cursor = 0;
    for (const k of inSlice.filter((k) => k.pos && k.page)) {
      const [y0, y1] = k.pos.split(',').map(Number);
      const c = await crop(k.page, y0, y1);
      if (!c) continue;
      const scale = Math.min(1, RIGHT_MAX / c.width);
      const at = Math.max(cursor, k.top - y);
      pieces.push({ c, at, scale, label: `p.${k.page}` });
      cursor = at + c.height * scale + 6;
    }
    const head = 26;
    const W = Math.ceil(info.width) + 16 + (pieces.length ? RIGHT_MAX : 0);
    const H = head + Math.max(h, cursor);
    const sheet = createCanvas(W, H);
    const g = sheet.getContext('2d');
    g.fillStyle = '#e8e8e8';
    g.fillRect(0, 0, W, H);
    g.fillStyle = '#222';
    g.font = '15px sans-serif';
    g.fillText(`${ch.num} ${ch.title} — slice ${s + 1}/${cuts.length - 1} — PDF p.${p0}${p1 !== p0 ? '–' + p1 : ''}`, 6, 18);
    g.drawImage(shot, 0, head);
    for (const p of pieces) {
      const x = Math.ceil(info.width) + 16;
      g.drawImage(p.c, x, head + p.at, p.c.width * p.scale, p.c.height * p.scale);
      g.strokeStyle = '#c33';
      g.strokeRect(x - 0.5, head + p.at - 0.5, p.c.width * p.scale + 1, p.c.height * p.scale + 1);
    }
    const name = `${ch.num}-${String(s + 1).padStart(3, '0')}.png`;
    manifest.push({ name, pages: [p0, p1], plain: inSlice.every((k) => k.plain) });
    fs.writeFileSync(path.join(outDir, name), await sheet.encode('png'));
  }
  fs.writeFileSync(path.join(outDir, `${ch.num}.json`), JSON.stringify(manifest, null, 1));
  console.log(`${ch.num} ${ch.title}: ${cuts.length - 1} slice(s), ${manifest.filter((m) => !m.plain).length} with formulas/tables/figures/code/inline math`);
}

await browser.close();
server.close();
console.log(`→ ${path.relative(ROOT, outDir)}`);
