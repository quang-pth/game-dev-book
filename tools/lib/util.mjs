import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const LANGS = ['en', 'ja', 'vi'];

export function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** URL/file-safe slug. Strips Latin diacritics, keeps CJK letters. */
export function slugify(s, fallback = 'untitled') {
  const slug = String(s)
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/đ/gi, 'd')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/g, '');
  return slug || fallback;
}

/** Make `base` unique inside `used` (a Set), appending -2, -3 ... */
export function uniqueId(base, used) {
  let id = base;
  for (let n = 2; used.has(id); n++) id = `${base}-${n}`;
  used.add(id);
  return id;
}

export function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

export function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return fallback;
    throw new Error(`Cannot parse ${file}: ${e.message}`);
  }
}

/** Write a file, creating folders; skips the write if the content is identical. Returns true if written. */
export function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    const existing = fs.readFileSync(file);
    const next = Buffer.isBuffer(content) ? content : Buffer.from(content);
    if (existing.equals(next)) return false;
  } catch {
    /* new file */
  }
  fs.writeFileSync(file, content);
  return true;
}

export function writeJson(file, data) {
  writeFile(file, JSON.stringify(data, null, 2) + '\n');
}

/** Relative URL (forward slashes) from directory `fromDir` to `toPath`. */
export function relUrl(fromDir, toPath) {
  return path.relative(fromDir, toPath).split(path.sep).join('/') || '.';
}

/** Very small language guess: ja / vi / en (default for any other Latin text). */
export function detectLang(text) {
  const sample = String(text).slice(0, 20000);
  const letters = (sample.match(/\p{L}/gu) || []).length || 1;
  const cjk = (sample.match(/[぀-ヿ㐀-鿿]/g) || []).length;
  if (cjk / letters > 0.1) return 'ja';
  const vi = (sample.match(/[ạảãầấẩẫậắằẳẵặẹẻẽềếểễệỉịọỏồốổỗộơớờởỡợụủưứừửữựỳỵỷỹđĐ]/g) || []).length;
  if (vi / letters > 0.012) return 'vi';
  return 'en';
}

export function titleFromFilename(file) {
  return path
    .basename(file, path.extname(file))
    .replace(/[_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Fold PDF/Word typographic ligatures back to plain letters. */
export function foldLigatures(s) {
  return s
    .replace(/ﬀ/g, 'ff')
    .replace(/ﬁ/g, 'fi')
    .replace(/ﬂ/g, 'fl')
    .replace(/ﬃ/g, 'ffi')
    .replace(/ﬄ/g, 'ffl')
    .replace(/­/g, '');
}
