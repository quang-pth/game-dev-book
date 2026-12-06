// Add Japanese to a finished EN+VI chapter of an engine-internals book, mechanically.
//
//   node tools/engine-book/ja-blocks.mjs extract <slug> <stem> <workdir>
//       For every fragment books/<slug>/src/<stem>/NN.html, write <workdir>/<stem>-NN.src.txt:
//       one numbered block per EN element that carries ja-fallback ("=== 12 div").
//       Translate each file into <workdir>/<stem>-NN.ja.txt, keeping the "=== N" lines and
//       every tag inside each block (only the text and code comments change).
//
//   node tools/engine-book/ja-blocks.mjs inject <slug> <stem> <workdir>
//       Insert a data-lang="ja" sibling after each EN block (same tag and attributes, minus
//       lang-active / ja-fallback), remove ja-fallback from the EN block, rewrite the fragment
//       in place. Refuses fragments that already contain Japanese. Reports missing blocks,
//       element-count mismatches (p, li, pre, tr, text, dt, dd) and <pre> lines over 72 columns
//       (CJK = 2 columns). Nothing is written if any check fails, unless --force.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cols } from './lib.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const args = process.argv.slice(2);
const force = args.includes('--force');
const [cmd, slug, stem, work] = args.filter((a) => a !== '--force');
if (!['extract', 'inject'].includes(cmd) || !work) {
  console.error('usage: node tools/engine-book/ja-blocks.mjs extract|inject <slug> <stem> <workdir> [--force]');
  process.exit(1);
}
const dir = path.join(repo, 'books', slug, 'src', stem);
const frags = fs.readdirSync(dir).filter((f) => f.endsWith('.html')).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
fs.mkdirSync(work, { recursive: true });

// EN elements with ja-fallback, with their balanced closing tag
function findEnBlocks(html) {
  const re = /<(div|span|g|p|li|td|th|figcaption)\b([^>]*\bdata-lang="en"[^>]*)>/g;
  const out = [];
  let m;
  while ((m = re.exec(html))) {
    if (!/ja-fallback/.test(m[2])) continue;
    const tag = m[1];
    const tokRe = new RegExp('<' + tag + '(?=[\\s>])[^>]*>|</' + tag + '>', 'g');
    tokRe.lastIndex = re.lastIndex;
    let depth = 1, t;
    while ((t = tokRe.exec(html))) { if (t[0][1] === '/') { if (--depth === 0) break; } else depth++; }
    if (!t) throw new Error(`unbalanced <${tag}> at offset ${m.index}`);
    out.push({ tag, attrs: m[2], start: m.index, end: tokRe.lastIndex, inner: html.slice(re.lastIndex, t.index) });
    re.lastIndex = tokRe.lastIndex; // nested EN blocks are part of this one
  }
  return out;
}
function parseBlocks(txt) {
  const map = new Map();
  const parts = txt.replace(/\r\n/g, '\n').split(/^=== (\d+)[^\n]*\n/m);
  for (let i = 1; i < parts.length; i += 2) map.set(+parts[i], parts[i + 1].replace(/\n$/, ''));
  return map;
}
const counts = (s) => Object.fromEntries(['p', 'li', 'pre', 'tr', 'text', 'dt', 'dd', 'code'].map((t) => [t, (s.match(new RegExp('<' + t + '(?=[\\s>])', 'g')) || []).length]));

let failed = 0;
for (const f of frags) {
  const key = `${stem}-${path.basename(f, '.html')}`;
  const file = path.join(dir, f);
  const html = fs.readFileSync(file, 'utf8');
  const bl = findEnBlocks(html);
  if (cmd === 'extract') {
    fs.writeFileSync(path.join(work, key + '.src.txt'), bl.map((b, i) => `=== ${i} ${b.tag}\n${b.inner}\n`).join(''));
    const text = bl.map((b) => b.inner.replace(/<pre[\s\S]*?<\/pre>/g, '').replace(/<[^>]+>/g, '')).join('').length;
    console.log(`${key}: ${bl.length} blocks, ~${text} chars of prose → ${key}.src.txt`);
    continue;
  }
  if (/data-lang="ja"/.test(html)) { console.log(`${key}: already has Japanese, skipped`); continue; }
  const jaFile = path.join(work, key + '.ja.txt');
  if (!fs.existsSync(jaFile)) { console.log(`${key}: missing ${jaFile}`); failed++; continue; }
  const ja = parseBlocks(fs.readFileSync(jaFile, 'utf8'));
  const probs = [];
  bl.forEach((b, i) => {
    if (!ja.has(i)) return probs.push(`block ${i}: missing`);
    const a = counts(b.inner), c = counts(ja.get(i));
    const diff = Object.keys(a).filter((k) => a[k] !== c[k]).map((k) => `${k} ${a[k]}→${c[k]}`);
    if (diff.length) probs.push(`block ${i}: element counts differ (${diff.join(', ')})`);
    for (const p of ja.get(i).matchAll(/<pre[^>]*>([\s\S]*?)<\/pre>/g)) for (const line of p[1].split('\n')) {
      const t = line.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
      if (cols(t) > 72) probs.push(`block ${i}: pre line ${cols(t)} cols: ${t.trim().slice(0, 40)}`);
    }
  });
  for (const k of ja.keys()) if (k >= bl.length) probs.push(`block ${k}: no such EN block`);
  if (probs.length) { console.log(`${key}:\n  ${probs.join('\n  ')}`); failed++; if (!force) continue; }
  let out = '', pos = 0;
  bl.forEach((b, i) => {
    const enAttrs = b.attrs.replace(/\s*\bja-fallback\b/, '').replace(/class="\s+/, 'class="');
    out += html.slice(pos, b.start) + `<${b.tag}${enAttrs}>${b.inner}</${b.tag}>`;
    if (ja.has(i)) {
      const a = b.attrs.replace('data-lang="en"', 'data-lang="ja"').replace(/\b(lang-active|ja-fallback)\b/g, '')
        .replace(/class="\s*"/, '').replace(/class="\s+/, 'class="').replace(/\s+"/g, '"').replace(/\s{2,}/g, ' ').replace(/\s+$/, '');
      out += `<${b.tag}${a}>${ja.get(i)}</${b.tag}>`;
    }
    pos = b.end;
  });
  fs.writeFileSync(file, out + html.slice(pos));
  console.log(`${key}: ${bl.length} blocks injected` + (probs.length ? ' (forced)' : ''));
}
process.exitCode = failed ? 1 : 0;
