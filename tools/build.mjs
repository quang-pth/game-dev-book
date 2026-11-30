#!/usr/bin/env node
/**
 * Build the site.
 *
 *   npm run build     ingest new/changed books from books/<slug>/source/, regenerate indexes
 *   npm run rebuild   same, but re-parse every source file even if unchanged
 *   npm run dev       build, then watch books/ and serve the site on http://localhost:8080
 *
 * Flags: --force  --only <slug>  --watch  --serve  --port <n>
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { BOOKS_DIR, ROOT, sync } from './lib/library.mjs';

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const portArg = args.indexOf('--port');
const port = portArg >= 0 ? Number(args[portArg + 1]) : 8080;

const onlyArg = args.indexOf('--only');
const only = onlyArg >= 0 ? args[onlyArg + 1] : null;

const log = (m) => console.log(m);

async function build(force) {
  const t0 = Date.now();
  const s = await sync({ force, only, log });
  const parts = [`${s.books} book(s) published`];
  if (s.ingested.length) parts.push(`ingested: ${s.ingested.join(', ')}`);
  if (s.failed.length) parts.push(`failed: ${s.failed.join(', ')}`);
  log(`done in ${((Date.now() - t0) / 1000).toFixed(1)}s — ${parts.join(' · ')}`);
  return s;
}

function serve() {
  const types = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css',
    '.js': 'text/javascript',
    '.json': 'application/json',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.pdf': 'application/pdf',
  };
  http
    .createServer((req, res) => {
      let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
      if (p.endsWith('/')) p += 'index.html';
      const file = path.join(ROOT, p);
      if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
        res.writeHead(404).end('Not found');
        return;
      }
      res.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
      fs.createReadStream(file).pipe(res);
    })
    .listen(port, () => log(`serving http://localhost:${port}/`));
}

function watch() {
  let timer = null;
  let running = false;
  let again = false;
  const run = async () => {
    if (running) {
      again = true;
      return;
    }
    running = true;
    try {
      await build(false);
    } catch (e) {
      log(`build error: ${e.stack || e}`);
    }
    running = false;
    if (again) {
      again = false;
      schedule();
    }
  };
  const schedule = () => {
    clearTimeout(timer);
    timer = setTimeout(run, 1500); // let large file copies finish
  };
  fs.mkdirSync(BOOKS_DIR, { recursive: true });
  fs.watch(BOOKS_DIR, { recursive: true }, (_event, filename) => {
    if (!filename) return;
    const f = filename.split(path.sep).join('/');
    // react to dropped sources and metadata edits only — not to our own generated output
    if (/(^|\/)source\//.test(f) || /^[^/]+\.[a-z0-9]+$/i.test(f) || /(^|\/)book\.json$/.test(f)) schedule();
  });
  log('watching books/ for new or changed source files (Ctrl+C to stop)');
}

try {
  await build(flag('force'));
} catch (e) {
  console.error(e.stack || e);
  process.exitCode = 1;
}
if (flag('serve')) serve();
if (flag('watch')) watch();
