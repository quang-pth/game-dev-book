/**
 * Library sync: scans books/, ingests any book whose source file is new or
 * changed, and regenerates the book index pages and the library home page.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SUPPORTED_EXTENSIONS, attachCaptions, extractorFor, normalizeCallouts } from './extractors/index.mjs';
import { applyFixes, fixesHash, loadFixes, renderCrops } from './fixes.mjs';
import { bookIndexPage, chapterPage, libraryPage, plain, resolveTocLinks } from './layout.mjs';
import { readJson, sha256, slugify, uniqueId, writeFile, writeJson } from './util.mjs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const BOOKS_DIR = path.join(ROOT, 'books');

const isSupported = (f) => SUPPORTED_EXTENSIONS.includes(path.extname(f).toLowerCase());
const posix = (p) => p.split(path.sep).join('/');

/** book.json values override what was detected from the source file. */
export function effective(meta) {
  return { ...(meta.detected || {}), ...meta };
}

/** Files dropped straight into books/ get their own folder: books/<name>/source/<file>. */
function adoptLooseFiles(log) {
  if (!fs.existsSync(BOOKS_DIR)) return;
  for (const entry of fs.readdirSync(BOOKS_DIR, { withFileTypes: true })) {
    if (!entry.isFile() || !isSupported(entry.name)) continue;
    const slug = slugify(path.basename(entry.name, path.extname(entry.name)), 'book');
    const dest = path.join(BOOKS_DIR, slug, 'source', entry.name);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.renameSync(path.join(BOOKS_DIR, entry.name), dest);
    log(`moved books/${entry.name} -> books/${slug}/source/${entry.name}`);
  }
}

function findSource(bookDir) {
  const dir = path.join(bookDir, 'source');
  if (!fs.existsSync(dir)) return null;
  const files = fs.readdirSync(dir).filter(isSupported).sort();
  return files.length ? path.join(dir, files[0]) : null;
}

function chapterFilesExist(bookDir, meta) {
  return (meta.chapters || []).length > 0 && meta.chapters.every((c) => fs.existsSync(path.join(bookDir, c.file)));
}

// The extracted blocks of the last ingest, so that editing only fixes/*.json re-renders in
// seconds instead of re-parsing the source (keyed on the source file and the extractor code).
const CACHE_DIR = path.join(ROOT, 'node_modules', '.cache', 'book-ir');
const EXTRACTORS_DIR = path.join(ROOT, 'tools', 'lib', 'extractors');
function extractionKey(sourceFile) {
  const code = fs.readdirSync(EXTRACTORS_DIR).sort().map((f) => fs.readFileSync(path.join(EXTRACTORS_DIR, f)));
  return sha256(Buffer.concat([fs.readFileSync(sourceFile), ...code]));
}

async function ingest(bookDir, slug, sourceFile, meta, log, { force = false } = {}) {
  const extractor = extractorFor(sourceFile);
  const key = extractionKey(sourceFile);
  const cacheFile = path.join(CACHE_DIR, `${slug}.json`);
  const cached = !force && fs.existsSync(path.join(bookDir, 'images')) ? readJson(cacheFile, null) : null;
  let result;
  if (cached?.key === key) {
    log(`re-rendering books/${slug} (source unchanged, fixes changed)`);
    result = { ...cached.result, assets: null };
  } else {
    log(`ingesting ${posix(path.relative(ROOT, sourceFile))}`);
    result = await extractor.extract(sourceFile, { log, lang: meta.lang });
    for (const c of result.chapters) c.blocks = normalizeCallouts(attachCaptions(c.blocks));
    const { assets, ...rest } = result;
    writeJson(cacheFile, { key, result: rest });
  }
  if (!result.chapters.length) throw new Error(`No readable text found in ${path.basename(sourceFile)}`);
  // hand fixes (books/<slug>/fixes/*.json) for blocks the parser gets wrong
  const fixes = loadFixes(bookDir);
  // (figures re-cut from the page: "crop" fixes)
  const cropAssets = await renderCrops(sourceFile, fixes);
  if (fixes.length) {
    const { applied, warnings } = applyFixes(result.chapters, fixes);
    result.warnings.push(...warnings);
    log(`  applied ${applied}/${fixes.length} hand fix(es)`);
  }

  // Generated output is owned by the tool: wipe the previous run before writing the new one.
  // (a re-render from the cache keeps the images it already wrote)
  for (const dir of result.assets ? ['chapters', 'images'] : ['chapters']) fs.rmSync(path.join(bookDir, dir), { recursive: true, force: true });

  for (const asset of [...(result.assets || []), ...cropAssets]) writeFile(path.join(bookDir, 'images', asset.name), asset.data);

  const used = new Set();
  const entries = result.chapters.map((c, i) => {
    const num = String(i + 1).padStart(2, '0');
    const file = `chapters/${num}-${uniqueId(slugify(c.title, 'chapter'), used)}.html`;
    return { file, num, title: c.title };
  });

  const nextMeta = {
    ...meta,
    mode: 'auto',
    detected: { title: result.title, author: result.author || undefined, lang: result.lang },
    source: {
      file: posix(path.relative(bookDir, sourceFile)),
      sha256: sha256(fs.readFileSync(sourceFile)),
      format: path.extname(sourceFile).slice(1).toLowerCase(),
      ...(result.pages ? { pages: result.pages } : {}),
      chapterStrategy: result.strategy,
      ...(fixesHash(bookDir) ? { fixes: fixesHash(bookDir) } : {}),
    },
    chapters: entries,
  };
  const book = { slug, ...effective(nextMeta) };
  // a printed table of contents links to the chapters and sections it lists
  resolveTocLinks(result.chapters, entries);

  result.chapters.forEach((chapter, i) => {
    writeFile(path.join(bookDir, entries[i].file), chapterPage(book, chapter, entries[i], entries[i - 1], entries[i + 1]));
  });
  writeJson(path.join(bookDir, 'book.json'), nextMeta);

  for (const w of result.warnings) log(`  warning: ${w}`);
  log(`  -> ${entries.length} chapters${result.assets ? `, ${result.assets.length} images` : ''} (split by ${result.strategy})`);
  return nextMeta;
}

/**
 * Bring the whole site up to date. Returns a summary.
 * @param {{force?: boolean, only?: string|null, log?: (m: string) => void}} opts
 */
export async function sync({ force = false, only = null, log = console.log } = {}) {
  adoptLooseFiles(log);
  fs.mkdirSync(BOOKS_DIR, { recursive: true });

  const books = [];
  const summary = { ingested: [], failed: [], skipped: [] };

  const dirs = fs
    .readdirSync(BOOKS_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
    .map((d) => d.name)
    .sort();

  for (const slug of dirs) {
    const bookDir = path.join(BOOKS_DIR, slug);
    let meta = readJson(path.join(bookDir, 'book.json'), {});
    const source = meta.mode === 'manual' || (only && only !== slug) ? null : findSource(bookDir);

    if (source) {
      const upToDate =
        !force &&
        meta.source?.sha256 === sha256(fs.readFileSync(source)) &&
        meta.source.file === posix(path.relative(bookDir, source)) &&
        (meta.source.fixes || '') === fixesHash(bookDir) &&
        chapterFilesExist(bookDir, meta);
      if (upToDate) {
        summary.skipped.push(slug);
      } else if (meta.mode !== 'auto' && fs.existsSync(path.join(bookDir, 'chapters')) && fs.readdirSync(path.join(bookDir, 'chapters')).length) {
        log(`skip books/${slug}: it already has chapters/ but book.json has no "mode": "auto" (use "mode": "manual" to protect hand-written chapters)`);
        summary.failed.push(slug);
        continue;
      } else {
        try {
          meta = await ingest(bookDir, slug, source, meta, log, { force });
          summary.ingested.push(slug);
        } catch (e) {
          log(`FAILED books/${slug}: ${e.message}`);
          summary.failed.push(slug);
          continue;
        }
      }
    }

    if (!meta.chapters?.length) {
      if (!source) log(`books/${slug}: nothing to publish (no chapters in book.json and no file in source/)`);
      continue;
    }
    const book = { slug, ...effective(meta) };
    if (!book.title) book.title = slug;
    writeFile(path.join(bookDir, 'index.html'), bookIndexPage(book));
    books.push(book);
  }

  books.sort((a, b) => (a.order ?? 1e9) - (b.order ?? 1e9) || plain(a.title).localeCompare(plain(b.title)));
  writeFile(path.join(ROOT, 'index.html'), libraryPage(books));
  summary.books = books.length;
  return summary;
}
