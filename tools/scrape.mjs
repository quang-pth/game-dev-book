#!/usr/bin/env node
/**
 * Scrape an online book / tutorial site into books/<slug>/ (same layout as the other books).
 *
 *   npm run scrape -- https://learnopengl.com/
 *   npm run scrape -- https://example.com/docs/ --slug my-docs --toc ".sidebar" --content "article"
 *   npm run scrape -- https://example.com/post.html --single
 *   npm run scrape -- --slug learnopengl              re-scrape with the settings saved in book.json
 *
 * Options:
 *   --slug <name>      book folder under books/ (default: from the site)
 *   --site <profile>   force a site profile (default: picked from the URL; "generic" for unknown sites)
 *   --toc <css>        element(s) holding the chapter links, in reading order
 *   --content <css>    article body on each chapter page
 *   --title <css>      chapter title on each chapter page
 *   --remove <css>     extra elements to strip from the body (comma-separated selectors)
 *   --single           the URL is the only chapter
 *   --limit <n>        only the first n chapters (quick test)
 *   --only <regex>     only chapters whose URL or title matches
 *   --delay <ms>       pause between page requests (default 800)
 *   --refresh          download again instead of using .scrape-cache/
 *   --no-video         don't download videos (keep the poster image and a link instead)
 */
import { PROFILES, scrape } from './lib/scraper/index.mjs';

const args = process.argv.slice(2);
const opts = { selectors: {} };
const valueOf = (i, name) => {
  const v = args[i + 1];
  if (v == null || v.startsWith('--')) throw new Error(`--${name} needs a value`);
  return v;
};

try {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith('--')) {
      opts.url = a;
      continue;
    }
    const name = a.slice(2);
    switch (name) {
      case 'slug':
      case 'site':
      case 'only':
        opts[name] = valueOf(i++, name);
        break;
      case 'limit':
      case 'delay':
        opts[name] = Number(valueOf(i++, name));
        break;
      case 'toc':
      case 'content':
      case 'title':
      case 'remove':
        opts.selectors[name] = valueOf(i++, name);
        break;
      case 'single':
        opts.single = true;
        break;
      case 'refresh':
        opts.refresh = true;
        break;
      case 'no-video':
        opts.videos = false;
        break;
      case 'help':
        console.log(`usage: npm run scrape -- <url> [--slug s] [--site ${PROFILES.map((p) => p.name).join('|')}] [--toc css] [--content css] [--title css] [--remove css] [--single] [--limit n] [--only regex] [--delay ms] [--refresh] [--no-video]`);
        process.exit(0);
      default:
        throw new Error(`unknown option ${a} (see --help)`);
    }
  }
  if (!opts.url && !opts.slug) throw new Error('give a URL to scrape, or --slug <name> to re-scrape a book (see --help)');
  const t0 = Date.now();
  const r = await scrape(opts);
  console.log(`done in ${((Date.now() - t0) / 1000).toFixed(1)}s — books/${r.slug}/index.html (${r.chapters} chapters, ${r.assets} assets, ${r.warnings.length} warning(s))`);
} catch (e) {
  console.error(`scrape failed: ${e.message}`);
  if (process.env.DEBUG) console.error(e.stack);
  process.exitCode = 1;
}
