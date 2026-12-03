/**
 * Pixel size of a downloaded image, read from its header: PNG, GIF, JPEG, WebP, SVG.
 * Returns {width, height} or null when the format is unknown or the header is damaged.
 */
export function imageSize(buf) {
  if (!buf || buf.length < 24) return null;
  try {
    // PNG: IHDR is the first chunk
    if (buf.readUInt32BE(0) === 0x89504e47) return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    // GIF87a / GIF89a
    if (buf.toString('ascii', 0, 3) === 'GIF') return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
    // JPEG: walk the segments up to a start-of-frame marker
    if (buf[0] === 0xff && buf[1] === 0xd8) {
      let i = 2;
      while (i + 9 < buf.length) {
        if (buf[i] !== 0xff) return null;
        const marker = buf[i + 1];
        const len = buf.readUInt16BE(i + 2);
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc)
          return { width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) };
        i += 2 + len;
      }
      return null;
    }
    // WebP: RIFF....WEBP + VP8 / VP8L / VP8X
    if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
      const kind = buf.toString('ascii', 12, 16);
      if (kind === 'VP8 ') return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
      if (kind === 'VP8L') {
        const b = buf.readUInt32LE(21);
        return { width: (b & 0x3fff) + 1, height: ((b >> 14) & 0x3fff) + 1 };
      }
      if (kind === 'VP8X') return { width: buf.readUIntLE(24, 3) + 1, height: buf.readUIntLE(27, 3) + 1 };
      return null;
    }
    // SVG: width/height attributes, else the viewBox
    const head = buf.toString('utf8', 0, Math.min(buf.length, 4096));
    const svg = head.match(/<svg\b[^>]*>/i);
    if (svg) {
      const attr = (n) => (svg[0].match(new RegExp(`\\s${n}\\s*=\\s*["']([\\d.]+)(px)?["']`, 'i')) || [])[1];
      const w = attr('width');
      const h = attr('height');
      if (w && h) return { width: Math.round(+w), height: Math.round(+h) };
      const vb = svg[0].match(/viewBox\s*=\s*["'][\d.\-]+[\s,]+[\d.\-]+[\s,]+([\d.]+)[\s,]+([\d.]+)/i);
      if (vb) return { width: Math.round(+vb[1]), height: Math.round(+vb[2]) };
    }
  } catch {
    /* truncated header */
  }
  return null;
}
