import TurndownService from 'turndown';
import { parseBlocks, type TopLevel } from './blocks.js';
import { parseBody, renderBlockList, type MediaResolver } from './markdown.js';

/** Core blocks that have a Markdown equivalent. Everything else stays as block markup in the file. */
const CONVERTIBLE = new Set(['core/paragraph', 'core/heading', 'core/list', 'core/quote', 'core/code', 'core/separator', 'core/table', 'core/image']);

export interface ToMarkdownOptions {
  /** The path to write for an image block, given its attachment ID and URL. Null keeps the URL. */
  imageSrc?: (id: number | null, url: string) => string | null;
  /** Resolves those paths back to uploads, to check that the Markdown gives back the same block. */
  resolver?: MediaResolver;
}

export interface Converted {
  markdown: string;
  /** True when the Markdown turns back into exactly the content it came from. */
  exact: boolean;
}

/** The parts of a DOM element used here. Turndown parses with its own DOM, so the DOM types are not loaded. */
interface El {
  nodeName: string;
  textContent: string | null;
  innerHTML: string;
  children: ArrayLike<El>;
  getAttribute(name: string): string | null;
  querySelector(selector: string): El | null;
  querySelectorAll(selector: string): ArrayLike<El>;
}
const el = (node: unknown) => node as El;

function attr(value: string): string {
  return value.replace(/[\\"]/g, (c) => `\\${c}`);
}

function service(options: ToMarkdownOptions): TurndownService {
  const td = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced', bulletListMarker: '-', emDelimiter: '*', strongDelimiter: '**', hr: '---' });
  td.addRule('strike', { filter: ['del', 's'], replacement: (content) => `~~${content}~~` });
  td.addRule('figureImage', {
    filter: (node) => node.nodeName === 'FIGURE' && !!el(node).querySelector('img') && !el(node).querySelector('table'),
    replacement: (_content, node) => {
      const figure = el(node);
      return `\n\n${image(figure.querySelector('img')!, figure.querySelector('figcaption')?.textContent ?? '', options)}\n\n`;
    },
  });
  td.addRule('image', {
    filter: 'img',
    replacement: (_content, node) => image(el(node), '', options),
  });
  td.addRule('table', {
    filter: 'table',
    replacement: (_content, node) => `\n\n${table(el(node), td)}\n\n`,
  });
  // Turndown drops comments, which is right for block delimiters. The "more" tag is the one comment that matters.
  td.addRule('more', { filter: (node) => node.nodeName === 'P' && node.textContent === '' && /<!--more-->/.test(el(node).innerHTML), replacement: () => '\n\n<!--more-->\n\n' });
  return td;
}

function image(img: El, caption: string, options: ToMarkdownOptions): string {
  const url = img.getAttribute('src') ?? '';
  const id = Number(/(?:^|\s)wp-image-(\d+)(?:\s|$)/.exec(img.getAttribute('class') ?? '')?.[1]) || null;
  const src = options.imageSrc?.(id, url) ?? url;
  const alt = (img.getAttribute('alt') ?? '').replace(/([\\[\]])/g, '\\$1');
  return `![${alt}](${src.replace(/ /g, '%20')}${caption ? ` "${attr(caption)}"` : ''})`;
}

function table(node: El, td: TurndownService): string {
  const rows = Array.from(node.querySelectorAll('tr'));
  if (rows.length === 0) return '';
  const cells = (row: El) => Array.from(row.children).map((cell) => td.turndown(cell.innerHTML).replace(/\n+/g, ' ').replace(/\|/g, '\\|').trim());
  const head = rows[0]!;
  const width = head.children.length;
  const align = Array.from(head.children).map((cell) => {
    const a = cell.getAttribute('data-align');
    return a === 'center' ? ':---:' : a === 'right' ? '---:' : a === 'left' ? ':---' : '---';
  });
  const line = (values: string[]) => `| ${Array.from({ length: width }, (_, i) => values[i] ?? '').join(' | ')} |`;
  return [line(cells(head)), `| ${align.join(' | ')} |`, ...rows.slice(1).map((row) => line(cells(row)))].join('\n');
}

/** Classic editor content has no paragraph tags: WordPress adds them when it displays the post. */
export function autop(html: string): string {
  const blockTag = /^<\/?(p|div|h[1-6]|ul|ol|li|blockquote|pre|table|thead|tbody|tr|td|th|figure|hr|dl|dd|dt|form|address|section|article|aside|header|footer|nav|iframe|script|style)\b/i;
  return html
    .replace(/\r\n/g, '\n')
    .split(/\n\s*\n/)
    .map((chunk) => chunk.trim())
    .filter(Boolean)
    .map((chunk) => (blockTag.test(chunk) ? chunk : `<p>${chunk.replace(/\n/g, '<br>\n')}</p>`))
    .join('\n\n');
}

function render(markdown: string, resolver: MediaResolver): string[] {
  return renderBlockList(parseBody(markdown, false).tokens, resolver).map((block) => block.trim());
}

/**
 * Turns post content into Markdown. Each core block with a Markdown equivalent is converted, and kept only if it
 * turns back into exactly the same block; anything else stays as block markup. Classic content, which has no
 * blocks, is converted as well as it can be and is not exact.
 */
export function toMarkdown(content: string, options: ToMarkdownOptions = {}): Converted {
  const resolver: MediaResolver = options.resolver ?? (() => null);
  const td = service(options);
  const items = parseBlocks(content.replace(/\r\n/g, '\n'));
  let exact = true;
  const parts: { item: TopLevel; md: string | null }[] = items.map((item) => {
    if (item.kind === 'freeform') {
      exact = false;
      return { item, md: td.turndown(autop(item.raw)).trim() };
    }
    if (item.name === 'core/more' && /^<!-- wp:more -->\s*<!--more-->\s*<!-- \/wp:more -->$/.test(item.raw)) return { item, md: '<!--more-->' };
    if (!CONVERTIBLE.has(item.name)) return { item, md: null };
    let md: string;
    try {
      md = td.turndown(item.raw).trim();
    } catch {
      return { item, md: null };
    }
    const back = render(md, resolver);
    return { item, md: md && back.length === 1 && back[0] === item.raw.trim() ? md : null };
  });

  const join = () => parts.map((part) => part.md ?? part.item.raw.trim()).filter(Boolean).join('\n\n');
  if (!exact) return { markdown: join(), exact };

  // Blocks that convert on their own can still merge with a neighbour (two lists in a row become one list).
  // Keep the first one that does as block markup, and check again.
  const expected = items.map((item) => item.raw.trim());
  for (let attempt = 0; attempt <= parts.length; attempt += 1) {
    const got = render(join(), resolver);
    const bad = expected.findIndex((block, i) => got[i] !== block);
    if (bad === -1 && got.length === expected.length) return { markdown: join(), exact: true };
    const index = bad === -1 ? expected.length - 1 : bad;
    const target = parts.slice(0, index + 1).reverse().find((part) => part.md !== null);
    if (!target) break;
    target.md = null;
  }
  return { markdown: join(), exact: false };
}
