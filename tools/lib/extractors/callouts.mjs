/**
 * Boxed notes ("Important", "Warning", "Caveat emptor" panels) in the IR.
 *
 * Extractors mark a drawn box around prose with a `callout-start` / `callout-end` block pair.
 * normalizeCallouts() then:
 *   - joins a box that runs onto the next page (end immediately followed by a start whose
 *     content does not begin with its own title) into one note;
 *   - turns the title heading at the top of a box into a `callout-title` block, so it is not a
 *     section of the chapter (no heading level, not in the sidebar contents);
 *   - wraps a paragraph led by a bold/italic label — "Warning:", "Note:", "Hint:" … — in a
 *     note of its own (books that set them without a box).
 * It drops unmatched markers. Mutates and returns `blocks`; running it twice changes nothing.
 */

const LABEL_RE = /^\s*(?:<(?:strong|em|b|i)>\s*)+(warning|caution|note|notes|important|hint|tip|remark|attention|danger|caveat(?: emptor)?)\s*(?::\s*)?(?:<\/(?:strong|em|b|i)>\s*)+:?/i;

const KIND = { warning: 'warning', caution: 'warning', danger: 'warning', attention: 'warning', important: 'warning', caveat: 'warning', 'caveat emptor': 'warning' };

export function normalizeCallouts(blocks) {
  // 1) join a note split by a page break
  for (let i = blocks.length - 2; i >= 0; i--) {
    if (blocks[i].type === 'callout-end' && blocks[i + 1].type === 'callout-start' && blocks[i + 2]?.type !== 'heading' && blocks[i + 2]?.type !== 'callout-title') {
      blocks.splice(i, 2);
      // (a sentence cut by the page break: "… so the results would be" + "inconsistent …")
      const a = blocks[i - 1];
      const b = blocks[i];
      if (a?.type === 'paragraph' && b?.type === 'paragraph' && !/[.!?:]\s*(<[^>]+>\s*)*$/.test(a.html) && /^\s*(<[^>]+>\s*)*[a-z]/.test(b.html)) {
        a.html = a.html + ' ' + b.html;
        blocks.splice(i, 1);
      }
    }
  }
  // 2) balance the markers and lift each box's title
  const out = [];
  let open = null;
  for (const b of blocks) {
    if (b.type === 'callout-start') {
      if (open) out.push({ type: 'callout-end' });
      open = { type: 'callout-start', ...(b.kind ? { kind: b.kind } : {}) };
      out.push(open);
      continue;
    }
    if (b.type === 'callout-end') {
      if (!open) continue;
      // (an empty box: drop it)
      if (out[out.length - 1] === open) out.pop();
      else out.push(b);
      open = null;
      continue;
    }
    if (open && out[out.length - 1] === open && b.type === 'heading' && b.text.length <= 60) {
      open.kind = open.kind || KIND[b.text.trim().toLowerCase()] || 'note';
      out.push({ type: 'callout-title', text: b.text });
      continue;
    }
    if (!open && b.type === 'paragraph' && LABEL_RE.test(b.html)) {
      const kind = KIND[b.html.match(LABEL_RE)[1].toLowerCase()] || 'note';
      out.push({ type: 'callout-start', kind }, b, { type: 'callout-end' });
      continue;
    }
    out.push(b);
  }
  if (open) out.push({ type: 'callout-end' });
  blocks.length = 0;
  blocks.push(...out);
  return blocks;
}
