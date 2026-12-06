// Render the chapter pages of an engine-internals book in Edge/Chrome (playwright-core)
// and check them in every language; screenshot every diagram for visual review.
//
// usage: node tools/engine-book/check-pages.mjs <slug> [stem ...] [--out DIR] [--shots en,vi] [--figs 3,5]
//   default out: .layout-check/<slug>/   (git-ignored)
//   default shots: en,vi (+ ja when the page has Japanese)
//
// Per page and language it reports:
//   shown      visible language blocks per language (only the selected one may be > 0;
//              in JA mode a page without Japanese shows EN through ja-fallback)
//   overflow   <pre>/<table> wider than the text column
//   svgOut     SVG text sticking out of the viewBox
//   svgClash   two visible SVG labels whose boxes overlap
//   leak       elements of another language visible
// Exit code 1 when any of these is non-empty.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const require = createRequire(path.join(repo, 'package.json'));
const { chromium } = require('playwright-core');

const args = process.argv.slice(2);
const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args.splice(i, 2)[1] : undefined; };
const outOpt = opt('--out'), shotsOpt = opt('--shots'), figsOpt = opt('--figs');
const [slug, ...stems] = args;
if (!slug) { console.error('usage: node tools/engine-book/check-pages.mjs <slug> [stem ...] [--out DIR] [--shots en,vi] [--figs 1,2]'); process.exit(1); }
const bookDir = path.join(repo, 'books', slug);
const book = JSON.parse(fs.readFileSync(path.join(bookDir, 'book.json'), 'utf8'));
const out = path.resolve(outOpt || path.join(repo, '.layout-check', slug));
fs.mkdirSync(out, { recursive: true });
const figs = figsOpt ? figsOpt.split(',').map(Number) : [];

const files = book.chapters.map((c) => c.file).filter((f) => !stems.length || stems.includes(path.basename(f, '.html')))
  .filter((f) => fs.existsSync(path.join(bookDir, f)));

const browser = await chromium.launch({ channel: 'msedge' }).catch(() => chromium.launch({ channel: 'chrome' }));
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
let failures = 0;

for (const file of files) {
  await page.goto(pathToFileURL(path.join(bookDir, file)).href);
  await page.evaluate(() => document.documentElement.removeAttribute('data-theme'));
  const hasJa = await page.evaluate(() => !!document.querySelector('article [data-lang="ja"]:not(.chapter-kicker *):not(h1 *)') &&
    !document.querySelector('article .ja-fallback'));
  console.log(`\n${file}  (${hasJa ? 'EN+JA+VI' : 'EN+VI, JA falls back to EN'})`);
  for (const lang of ['en', 'ja', 'vi']) {
    await page.click(`.lang-switch button[data-set-lang="${lang}"]`);
    const r = await page.evaluate(({ lang, hasJa }) => {
      const vis = (el) => getComputedStyle(el).display !== 'none' && el.getClientRects().length > 0;
      const art = document.querySelector('article');
      const shown = { en: 0, ja: 0, vi: 0 };
      for (const el of art.querySelectorAll('div[data-lang]')) if (vis(el)) shown[el.dataset.lang]++;
      // allowed: the selected language, or EN blocks marked ja-fallback while in JA mode
      const ok = (el) => el.dataset.lang === lang || (lang === 'ja' && el.classList.contains('ja-fallback'));
      const leak = [];
      for (const el of document.querySelectorAll('article [data-lang], aside [data-lang]')) {
        if (!ok(el) && vis(el)) leak.push(el.dataset.lang + ': ' + el.textContent.trim().slice(0, 40));
      }
      const overflow = [];
      for (const el of art.querySelectorAll('pre, table')) {
        if (vis(el) && el.scrollWidth > el.clientWidth + 2) overflow.push(el.tagName + ': ' + el.textContent.slice(0, 50).replace(/\s+/g, ' '));
      }
      const svgOut = [], svgClash = [];
      [...art.querySelectorAll('figure.diagram svg')].forEach((svg, fi) => {
        const vb = svg.viewBox.baseVal;
        const boxes = [];
        for (const t of svg.querySelectorAll('text')) {
          if (!t.getClientRects().length) continue;
          const b = t.getBBox();
          if (b.x < vb.x - 1 || b.x + b.width > vb.x + vb.width + 1 || b.y < vb.y - 1 || b.y + b.height > vb.y + vb.height + 1)
            svgOut.push(`fig${fi + 1}: "${t.textContent.slice(0, 30)}" [${Math.round(b.x)}..${Math.round(b.x + b.width)} / ${vb.width}]`);
          boxes.push({ b, s: t.textContent.slice(0, 24) });
        }
        for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) {
          const a = boxes[i].b, c = boxes[j].b;
          const ox = Math.min(a.x + a.width, c.x + c.width) - Math.max(a.x, c.x);
          const oy = Math.min(a.y + a.height, c.y + c.height) - Math.max(a.y, c.y);
          if (ox > 2 && oy > 3) svgClash.push(`fig${fi + 1}: "${boxes[i].s}" × "${boxes[j].s}"`);
        }
      });
      return { shown, leak: leak.slice(0, 5), overflow, svgOut, svgClash, docOverflow: document.documentElement.scrollWidth > window.innerWidth };
    }, { lang, hasJa });
    const bad = r.leak.length + r.overflow.length + r.svgOut.length + r.svgClash.length + (r.docOverflow ? 1 : 0);
    failures += bad;
    const detail = ['leak', 'overflow', 'svgOut', 'svgClash'].filter((k) => r[k].length).map((k) => `\n    ${k}: ${r[k].join('\n      ')}`).join('');
    console.log(`  ${lang}: shown ${JSON.stringify(r.shown)}${r.docOverflow ? ' PAGE WIDER THAN VIEWPORT' : ''}${bad ? detail : ' OK'}`);
  }
  const shotLangs = shotsOpt ? shotsOpt.split(',') : hasJa ? ['en', 'ja', 'vi'] : ['en', 'vi'];
  const stem = path.basename(file, '.html');
  let n = 0;
  for (const lang of shotLangs) {
    await page.click(`.lang-switch button[data-set-lang="${lang}"]`);
    const loc = page.locator('figure.diagram');
    n = await loc.count();
    for (let i = 0; i < n; i++) {
      if (figs.length && !figs.includes(i + 1)) continue;
      await loc.nth(i).screenshot({ path: path.join(out, `${stem}-${lang}-fig${i + 1}.png`) });
    }
  }
  if (n) {
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
    await page.click('.lang-switch button[data-set-lang="en"]');
    await page.locator('figure.diagram').first().screenshot({ path: path.join(out, `${stem}-dark-fig1.png`) });
  }
  console.log(`  ${n} diagram(s) × [${shotLangs}] → ${out}`);
}
await browser.close();
console.log(failures ? `\n${failures} problem(s)` : '\nall pages OK');
process.exitCode = failures ? 1 : 0;
