/**
 * Web book scraper: crawls a site's table of contents and writes it as a book of this
 * reader — books/<slug>/{book.json, index.html, chapters/NN-kebab-title.html, images/chapterN/…},
 * the same layout as books/data-oriented-design.
 *
 * Flow: site profile (sites/*.mjs) finds the chapter list and the article body of each page ->
 * html.mjs turns the body into IR blocks -> images/videos are downloaded into images/chapterN/ ->
 * layout.mjs renders the chapters -> library sync regenerates the book index and library home.
 *
 * Downloads are cached in .scrape-cache/ (re-runs are offline and fast; --refresh refetches).
 * Pages are fetched one at a time with a pause between them, and robots.txt is respected.
 *
 * A scraped book has "mode": "scraped" in book.json. The scraper owns its chapters/ and
 * images/ (wiped and rewritten on every scrape); the build only regenerates its index.html.
 * User keys in book.json (title, description, footer, order…) beat what was detected.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'node-html-parser';
import { chapterPage } from '../layout.mjs';
import { BOOKS_DIR, ROOT, effective, sync } from '../library.mjs';
import { readJson, slugify, uniqueId, writeFile, writeJson } from '../util.mjs';
import { htmlToBlocks } from './html.mjs';
import { imageSize } from './image-size.mjs';
import * as generic from './sites/generic.mjs';
import * as learnopengl from './sites/learnopengl.mjs';

/** Site profiles, most specific first; `generic` matches everything. */
export const PROFILES = [learnopengl, generic];

const CACHE_DIR = path.join(ROOT, '.scrape-cache');
// a plain browser User-Agent: some hosts (mod_security) refuse anything that looks like a bot
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
const PARSE_OPTS = { comment: false, blockTextElements: { script: true, style: true, noscript: true } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Key that treats http/https, www., letter case, trailing slashes and #fragments as the same page
 * (sites link to their own pages inconsistently: learnopengl.com has both Getting-started and Getting-Started). */
export function pageKey(href) {
  const u = new URL(href);
  return `${u.hostname.replace(/^www\./, '').toLowerCase()}${(u.pathname.replace(/\/(index\.html?)?$/i, '') || '/').toLowerCase()}${u.search}`;
}

// ---------------------------------------------------------------------------
// fetching
// ---------------------------------------------------------------------------

class Fetcher {
  constructor({ refresh = false, delay = 800, log }) {
    this.refresh = refresh;
    this.delay = delay;
    this.log = log;
    this.lastPage = 0;
    this.robots = new Map(); // origin -> disallowed path prefixes
  }

  cacheFile(url) {
    const u = new URL(url);
    const ext = (path.extname(u.pathname).match(/^\.[a-z0-9]{1,5}$/i) || ['.html'])[0].toLowerCase();
    const hash = crypto.createHash('sha1').update(url).digest('hex').slice(0, 20);
    return path.join(CACHE_DIR, u.hostname, hash + ext);
  }

  async allowed(url) {
    const u = new URL(url);
    if (!this.robots.has(u.origin)) {
      let rules = [];
      try {
        const res = await fetch(u.origin + '/robots.txt', { headers: { 'User-Agent': UA } });
        if (res.ok) rules = parseRobots(await res.text());
      } catch {
        /* no robots.txt: everything allowed */
      }
      this.robots.set(u.origin, rules);
    }
    const p = u.pathname + u.search;
    return !this.robots.get(u.origin).some((rule) => rule.test(p));
  }

  /** GET with cache and retries. `page` requests are spaced out by `delay` ms. Returns Buffer. */
  async get(url, { page = false } = {}) {
    const file = this.cacheFile(url);
    if (!this.refresh && fs.existsSync(file)) return fs.readFileSync(file);
    if (!(await this.allowed(url))) throw new Error(`disallowed by robots.txt`);
    for (let attempt = 1; ; attempt++) {
      if (page) {
        const wait = this.lastPage + this.delay - Date.now();
        if (wait > 0) await sleep(wait);
        this.lastPage = Date.now();
      }
      let res;
      try {
        res = await fetch(url, {
          headers: { 'User-Agent': UA, Accept: page ? 'text/html,application/xhtml+xml,*/*;q=0.8' : '*/*', 'Accept-Language': 'en;q=0.9,*;q=0.5' },
          redirect: 'follow',
          signal: AbortSignal.timeout(60000),
        });
      } catch (e) {
        if (attempt >= 3) throw new Error(e.cause?.code || e.message);
        await sleep(1000 * 2 ** attempt);
        continue;
      }
      if (res.ok) {
        const buf = Buffer.from(await res.arrayBuffer());
        writeFile(file, buf);
        return buf;
      }
      if ((res.status === 429 || res.status >= 500) && attempt < 3) {
        await sleep((Number(res.headers.get('retry-after')) || 2 ** attempt) * 1000);
        continue;
      }
      throw new Error(`HTTP ${res.status}`);
    }
  }
}

function parseRobots(text) {
  const rules = [];
  let applies = false;
  let inAgents = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, '').trim();
    const m = line.match(/^([a-z-]+)\s*:\s*(.*)$/i);
    if (!m) continue;
    const [, key, value] = m;
    if (/^user-agent$/i.test(key)) {
      if (!inAgents) applies = false;
      inAgents = true;
      if (value.trim() === '*') applies = true;
      continue;
    }
    inAgents = false;
    if (applies && /^disallow$/i.test(key) && value.trim()) {
      const src = value.trim().replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\\\$$/, '$');
      rules.push(new RegExp('^' + src));
    }
  }
  return rules;
}

// ---------------------------------------------------------------------------
// scrape
// ---------------------------------------------------------------------------

/**
 * @param {object} opts
 *   url        start page (table of contents), optional when re-scraping an existing slug
 *   slug       books/<slug> folder
 *   site       profile name to force
 *   selectors  {toc, content, title, remove} for the generic profile
 *   single     the url is one chapter: no table of contents
 *   limit      only the first n chapters
 *   only       RegExp source: only chapters whose url or title matches
 *   refresh    ignore the download cache
 *   delay      ms between page requests
 *   videos     download <video> files (else poster image + link)
 */
export async function scrape(opts) {
  const log = opts.log || console.log;
  let slug = opts.slug ? slugify(opts.slug) : null;
  let saved = slug ? readJson(path.join(BOOKS_DIR, slug, 'book.json'), {}) : {};
  const startUrl = opts.url || saved.scrape?.url;
  if (!startUrl) throw new Error('No URL given (and no saved scrape settings for that slug).');
  const start = new URL(startUrl);

  const profile = (opts.site && PROFILES.find((p) => p.name === opts.site)) || (!opts.site && PROFILES.find((p) => p.match(start)));
  if (!profile) throw new Error(`Unknown site profile "${opts.site}" (have: ${PROFILES.map((p) => p.name).join(', ')})`);
  const cfg = { ...(saved.scrape?.selectors || {}), ...clean(opts.selectors || {}) };
  const single = opts.single ?? saved.scrape?.single ?? false;
  const videos = opts.videos ?? saved.scrape?.videos ?? true;

  const fetcher = new Fetcher({ refresh: opts.refresh, delay: opts.delay ?? 800, log });
  const getDoc = async (u) => parse((await fetcher.get(u, { page: true })).toString('utf8'), PARSE_OPTS);

  // ---- table of contents ----
  log(`[${profile.name}] reading ${start.href}`);
  const startDoc = await getDoc(start.href);
  const detected = profile.book(startDoc, start, cfg);
  if (!slug) {
    slug = slugify(profile.defaults.slug || detected.title || start.hostname, 'site');
    saved = readJson(path.join(BOOKS_DIR, slug, 'book.json'), {});
  }
  const bookDir = path.join(BOOKS_DIR, slug);
  if (fs.existsSync(path.join(bookDir, 'chapters')) && saved.mode !== 'scraped' && fs.readdirSync(path.join(bookDir, 'chapters')).length)
    throw new Error(`books/${slug} already holds a ${saved.mode || 'hand-made'} book; pick another --slug`);

  let entries = single ? [{ url: start.href, title: profile.title(startDoc, cfg) || detected.title }] : profile.toc(startDoc, start, cfg);
  const seen = new Set();
  entries = entries.filter((e) => !seen.has(pageKey(e.url)) && seen.add(pageKey(e.url)));
  for (const e of entries) e.title = tidyTitle(e.title);
  if (opts.only) {
    const re = new RegExp(opts.only, 'i');
    entries = entries.filter((e) => re.test(e.url) || re.test(e.title));
  }
  if (opts.limit) entries = entries.slice(0, opts.limit);
  if (!entries.length) throw new Error('No chapter links found. Pass --toc "<css selector>" for the element holding them, or --single for a one-page book.');
  log(`  ${entries.length} chapter(s)${opts.limit || opts.only ? ' (filtered: the book will be partial)' : ''}`);

  // chapter files first, so links between chapters can point at each other
  const used = new Set();
  entries.forEach((e, i) => {
    e.num = String(i + 1).padStart(2, '0');
    e.file = `chapters/${e.num}-${uniqueId(slugify(e.title, 'chapter'), used)}.html`;
    e.imageDir = `chapter${i + 1}`;
  });
  const byKey = new Map(entries.map((e) => [pageKey(e.url), e]));

  // ---- pages ----
  const assets = new Map(); // url -> {url, file, kind, ok}
  const warnings = [];
  const chapters = [];
  for (const [i, e] of entries.entries()) {
    log(`  ${e.num}/${entries.length} ${e.title}`);
    let doc;
    try {
      doc = await getDoc(e.url);
    } catch (err) {
      warnings.push(`${e.url}: ${err.message} — chapter skipped`);
      log(`    ! ${err.message}, skipped`);
      chapters.push(null);
      continue;
    }
    const body = profile.content(doc, cfg);
    if (!body) {
      warnings.push(`${e.url}: no article body found — chapter skipped (try --content "<css>")`);
      chapters.push(null);
      continue;
    }
    const title = tidyTitle(profile.title(doc, cfg) || '') || e.title;
    for (const sel of [...(profile.remove || []), ...(cfg.remove ? cfg.remove.split(',') : [])]) for (const el of body.querySelectorAll(sel.trim())) el.remove();
    // the chapter title is the page heading: don't repeat it as the first section
    const firstH = body.querySelector('h1, h2');
    if (firstH && firstH.text.replace(/\s+/g, ' ').trim() === title) firstH.remove();

    const names = new Map(); // file name -> url, per chapter folder
    const ctx = {
      profile,
      videos,
      warn: (m) => warnings.push(`${e.file}: ${m}`),
      link: (href) => {
        let u;
        try {
          u = new URL(href, e.url);
        } catch {
          return href;
        }
        if (!/^https?:$/.test(u.protocol)) return u.href;
        const target = byKey.get(pageKey(u.href));
        if (target) return target.file.replace(/^chapters\//, '') + (target === e && !u.hash ? '#top' : u.hash);
        return u.href;
      },
      asset: (src, kind) => {
        if (!src) return null;
        let u;
        try {
          u = new URL(src, e.url);
        } catch {
          return null;
        }
        if (!/^(https?|data):$/.test(u.protocol)) return null;
        const key = `${e.imageDir}|${u.href}`;
        if (assets.has(key)) return assets.get(key).file;
        let base = u.protocol === 'data:' ? `inline.${(u.href.match(/^data:image\/(\w+)/) || [, 'png'])[1].replace('jpeg', 'jpg')}` : decodeURIComponent(path.posix.basename(u.pathname)) || 'image';
        let ext = path.extname(base).toLowerCase();
        if (!ext) ext = kind === 'video' ? '.mp4' : '.png';
        let stem = slugify(path.basename(base, path.extname(base)), kind);
        let name = stem + ext;
        for (let n = 2; names.has(name) && names.get(name) !== u.href; n++) name = `${stem}-${n}${ext}`;
        names.set(name, u.href);
        const file = `${e.imageDir}/${name}`;
        assets.set(key, { url: u.href, file, kind, ok: false });
        return file;
      },
    };
    const blocks = htmlToBlocks(body, ctx);
    chapters.push({ title, blocks, entry: e });
    if (!blocks.length) warnings.push(`${e.file}: empty page`);
  }

  // ---- assets ----
  const list = [...assets.values()];
  log(`  downloading ${list.length} asset(s)`);
  const data = new Map(); // file -> Buffer
  let next = 0;
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      while (next < list.length) {
        const a = list[next++];
        try {
          const buf = a.url.startsWith('data:') ? dataUri(a.url) : await fetcher.get(a.url);
          data.set(a.file, buf);
          a.ok = true;
        } catch (err) {
          warnings.push(`asset ${a.url}: ${err.message}`);
        }
      }
    }),
  );

  // sizes for <img width/height>; drop images that failed to download
  const sized = (b) => {
    const s = imageSize(data.get(b.file));
    if (s) Object.assign(b, s);
    return data.has(b.file);
  };
  for (const c of chapters.filter(Boolean)) {
    c.blocks = c.blocks.filter((b) => {
      if (b.type !== 'image') return true;
      if (b.panels) b.panels = b.panels.filter(sized);
      return sized(b);
    });
  }

  // ---- write ----
  const ok = chapters.filter(Boolean);
  if (!ok.length) throw new Error('No chapter could be scraped.');
  for (const dir of ['chapters', 'images']) fs.rmSync(path.join(bookDir, dir), { recursive: true, force: true });
  for (const [file, buf] of data) writeFile(path.join(bookDir, 'images', file), buf);

  const userKeys = Object.fromEntries(Object.entries(saved).filter(([k]) => !['mode', 'detected', 'scrape', 'chapters'].includes(k)));
  const meta = {
    mode: 'scraped',
    // first scrape: seed the editable keys; later scrapes keep whatever the user changed
    ...(saved.mode ? {} : { links: detected.links, footer: detected.footer }),
    ...userKeys,
    detected: { title: detected.title, author: detected.author || undefined, lang: detected.lang || 'en', description: detected.description || undefined },
    scrape: {
      url: start.href,
      site: profile.name,
      ...(Object.keys(cfg).length ? { selectors: cfg } : {}),
      ...(single ? { single: true } : {}),
      videos,
      scrapedAt: new Date().toISOString(),
    },
    chapters: ok.map(({ title, entry }) => ({
      file: entry.file,
      num: entry.num,
      title,
      ...(entry.part?.length ? { part: entry.part.map(tidyTitle) } : {}),
      originalUrl: entry.url,
    })),
  };
  const book = { slug, ...effective(meta) };
  ok.forEach((c, i) => {
    const prev = i > 0 ? meta.chapters[i - 1] : null;
    const nxt = meta.chapters[i + 1] || null;
    writeFile(path.join(bookDir, c.entry.file), chapterPage(book, c, meta.chapters[i], prev, nxt));
  });
  writeJson(path.join(bookDir, 'book.json'), meta);

  for (const w of warnings) log(`  warning: ${w}`);
  log(`  -> books/${slug}: ${ok.length} chapters, ${data.size} assets`);

  await sync({ only: slug, log });
  return { slug, chapters: ok.length, assets: data.size, warnings };
}

// soft hyphens and runs of spaces from the page markup
const tidyTitle = (s) => String(s || '').replace(/­/g, '').replace(/\s+/g, ' ').trim();

function clean(o) {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v != null && v !== ''));
}

function dataUri(uri) {
  const m = uri.match(/^data:[^,]*?(;base64)?,(.*)$/s);
  if (!m) throw new Error('bad data: URI');
  return m[1] ? Buffer.from(m[2], 'base64') : Buffer.from(decodeURIComponent(m[2]));
}
