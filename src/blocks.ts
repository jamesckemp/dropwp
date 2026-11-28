/**
 * Block markup as WordPress stores it: `<!-- wp:name {"attrs"} -->…<!-- /wp:name -->`, or `<!-- wp:name /-->`.
 * Only the top level matters to DropWP: a block it cannot express in Markdown is kept whole, exactly as it is.
 */

/** One block comment. Groups: closer, namespace, name, attributes, void. Mirrors WordPress's block parser. */
const COMMENT = /<!--\s+(\/)?wp:([a-z][a-z0-9_-]*\/)?([a-z][a-z0-9_-]*)\s+(\{[\s\S]*?\}\s+)?(\/)?-->/g;

export type TopLevel =
  | { kind: 'block'; name: string; attrs: Record<string, unknown>; raw: string }
  | { kind: 'freeform'; raw: string };

function attrsOf(text: string | undefined): Record<string, unknown> {
  if (!text) return {};
  try {
    const value = JSON.parse(text.trim()) as unknown;
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** Splits post content into its top-level blocks, and the classic (freeform) HTML between them. */
export function parseBlocks(content: string): TopLevel[] {
  const items: TopLevel[] = [];
  const stack: { name: string; start: number; attrs: Record<string, unknown> }[] = [];
  let last = 0;
  const freeform = (text: string) => {
    if (text.trim()) items.push({ kind: 'freeform', raw: text.trim() });
  };
  COMMENT.lastIndex = 0;
  for (let m = COMMENT.exec(content); m; m = COMMENT.exec(content)) {
    const name = `${m[2] ?? 'core/'}${m[3]}`;
    const end = m.index + m[0].length;
    if (m[5]) {
      // A void block: `<!-- wp:name /-->`.
      if (stack.length === 0) {
        freeform(content.slice(last, m.index));
        items.push({ kind: 'block', name, attrs: attrsOf(m[4]), raw: m[0] });
        last = end;
      }
    } else if (!m[1]) {
      if (stack.length === 0) {
        freeform(content.slice(last, m.index));
        last = m.index;
      }
      stack.push({ name, start: m.index, attrs: attrsOf(m[4]) });
    } else if (stack.length > 0) {
      const open = stack.pop()!;
      if (stack.length === 0) {
        items.push({ kind: 'block', name: open.name, attrs: open.attrs, raw: content.slice(open.start, end) });
        last = end;
      }
    }
  }
  freeform(content.slice(last));
  return items;
}

/** Where the block that opens at `start` ends, or -1 if it never closes. */
function blockEnd(text: string, start: number): number {
  COMMENT.lastIndex = start;
  let depth = 0;
  for (let m = COMMENT.exec(text); m; m = COMMENT.exec(text)) {
    if (depth === 0 && m.index !== start) return -1;
    if (m[5]) {
      if (depth === 0) return m.index + m[0].length;
    } else if (!m[1]) depth += 1;
    else {
      depth -= 1;
      if (depth === 0) return m.index + m[0].length;
    }
  }
  return -1;
}

export type Segment = { kind: 'markdown'; text: string } | { kind: 'block'; text: string };

/**
 * Splits a Markdown body into Markdown and block markup. A line that starts with `<!-- wp:` begins a block,
 * which runs to its closing comment and is sent to the site exactly as written. Code fences are respected,
 * so block markup inside a fence stays code.
 */
export function splitBlocks(body: string): Segment[] {
  const segments: Segment[] = [];
  let pos = 0;
  let from = 0;
  let fence: string | null = null;
  while (pos < body.length) {
    const newline = body.indexOf('\n', pos);
    const lineEnd = newline === -1 ? body.length : newline;
    const line = body.slice(pos, lineEnd);
    const next = newline === -1 ? body.length : newline + 1;
    if (fence) {
      const close = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line);
      if (close && close[1]![0] === fence[0] && close[1]!.length >= fence.length) fence = null;
      pos = next;
      continue;
    }
    const open = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (open) {
      fence = open[1]!;
      pos = next;
      continue;
    }
    if (line.startsWith('<!-- wp:')) {
      const end = blockEnd(body, pos);
      if (end !== -1) {
        const after = body.indexOf('\n', end);
        const rest = body.slice(end, after === -1 ? body.length : after);
        if (!rest.trim()) {
          if (body.slice(from, pos).trim()) segments.push({ kind: 'markdown', text: body.slice(from, pos) });
          segments.push({ kind: 'block', text: body.slice(pos, end) });
          pos = after === -1 ? body.length : after + 1;
          from = pos;
          continue;
        }
      }
    }
    pos = next;
  }
  if (body.slice(from).trim() || segments.length === 0) segments.push({ kind: 'markdown', text: body.slice(from) });
  return segments;
}
