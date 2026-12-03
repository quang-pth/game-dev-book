/**
 * learnopengl.com — Joey de Vries' OpenGL tutorials.
 *
 * Every page carries the whole menu in #nav as nested <ol>s: <li><a href> is a page,
 * <li><span> a section label holding its own <ol>. The article is #content; its title is
 * #content-title. Notes/warnings are custom <note>/<warning> tags, function names are
 * <fun><function id>…</function></fun>, definitions <def>, enum values <var>; math is
 * MathJax LaTeX; ads sit in #in_content_ad_* / waldo-tag / ezoic placeholders.
 */
export const name = 'learnopengl';

export const match = (url) => /(^|\.)learnopengl\.com$/i.test(url.hostname);

export const defaults = {
  slug: 'learnopengl',
  start: 'https://learnopengl.com/',
};

export function book(doc, url) {
  const description = doc.querySelector('meta[name="description"]')?.getAttribute('content')?.trim();
  return {
    title: 'Learn OpenGL',
    author: 'Joey de Vries',
    lang: 'en',
    description:
      description ||
      'Learn OpenGL, extensive tutorial resource for learning Modern OpenGL: from creating a window and drawing a triangle up to lighting, model loading, advanced lighting and physically based rendering.',
    links: [{ label: { en: 'Original website', ja: '元のウェブサイト', vi: 'Trang web gốc' }, href: url.origin + '/' }],
    footer: {
      notice: {
        en: 'Unofficial offline reader copy of LearnOpenGL by Joey de Vries (learnopengl.com), scraped automatically. Formatting may differ from the original; all content belongs to its author — refer to the original site for the authoritative version and its licence.',
        ja: 'Joey de Vries 著 LearnOpenGL (learnopengl.com) を自動取得した非公式のオフライン閲覧用コピーです。体裁は原文と異なる場合があります。内容の権利は著者に帰属します。正確な内容とライセンスは元サイトをご参照ください。',
        vi: 'Bản đọc ngoại tuyến không chính thức của LearnOpenGL (learnopengl.com) của Joey de Vries, được tải tự động. Định dạng có thể khác bản gốc; toàn bộ nội dung thuộc về tác giả — vui lòng xem trang gốc để có nội dung và giấy phép chính xác.',
      },
    },
  };
}

/** [{url, title, part: ["In Practice", "2D Game"]}] in menu order. */
export function toc(doc, url) {
  const menu = doc.querySelector('#nav > ol') || doc.querySelector('#nav ol');
  if (!menu) return [];
  const out = [];
  const walk = (ol, path) => {
    for (const li of ol.childNodes.filter((n) => n.nodeType === 1 && n.rawTagName.toLowerCase() === 'li')) {
      const a = li.childNodes.find((n) => n.nodeType === 1 && n.rawTagName.toLowerCase() === 'a');
      const label = li.childNodes.find((n) => n.nodeType === 1 && n.rawTagName.toLowerCase() === 'span');
      const sub = li.childNodes.find((n) => n.nodeType === 1 && n.rawTagName.toLowerCase() === 'ol');
      if (a?.getAttribute('href')) {
        const href = new URL(a.getAttribute('href'), url);
        if (href.hostname === url.hostname) out.push({ url: href.href, title: a.text.trim(), part: path });
      }
      // (a sub-menu nests under its label, or under its own page when the parent is a link)
      const name = (label || a)?.text.trim();
      if (sub) walk(sub, name ? [...path, name] : path);
    }
  };
  walk(menu, []);
  return out;
}

export const content = (doc) => doc.querySelector('#content');

export const title = (doc) => doc.querySelector('#content-title')?.text.trim();

export const remove = [
  '#content-title',
  '#content-url',
  '[id^="in_content_ad"]',
  '[id^="waldo-tag"]',
  '[id^="ezoic"]',
  '[class*="ezoic"]',
  '#hover',
  '#disqus_thread',
];

// <fun><function id='12'>glGenBuffers</function></fun> -> <code>glGenBuffers</code>
export const inline = { def: 'strong', fun: 'code', function: 'code', var: 'code' };

export const callouts = { note: 'note', warning: 'warning' };
