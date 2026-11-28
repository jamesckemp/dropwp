import { Lexer, type Token, type Tokens } from 'marked';
import { splitBlocks } from './blocks.js';
import { escapeAll, escapeAttr, escapeText } from './util.js';

/** An uploaded image, as an image block needs it. */
export interface MediaRef {
  id: number;
  url: string;
  sizeSlug: string;
}

export interface ParsedBody {
  tokens: Token[];
  /** Text of the opening `# heading`, if it was taken as the title. */
  title: string | null;
  /** Image paths that point at local files, exactly as written. */
  localImages: string[];
}

export type MediaResolver = (src: string) => MediaRef | null;

export function isLocalSrc(src: string): boolean {
  return !/^([a-z][a-z0-9+.-]*:|\/\/|#)/i.test(src.trim());
}

/** Plain text of inline tokens, with formatting removed. */
export function plainText(tokens: Token[] | undefined): string {
  if (!tokens) return '';
  let out = '';
  for (const token of tokens) {
    const t = token as Tokens.Generic;
    if (t.type === 'br') out += ' ';
    else if (t.type === 'html') continue;
    else if (t.type === 'image') out += t.text ?? '';
    else if (t.tokens && t.tokens.length) out += plainText(t.tokens);
    else out += t.text ?? '';
  }
  return out.replace(/\s+/g, ' ').trim();
}

function collectImages(tokens: Token[] | undefined, found: string[]): void {
  if (!tokens) return;
  for (const token of tokens) {
    const t = token as Tokens.Generic;
    if (t.type === 'image' && typeof t.href === 'string' && isLocalSrc(t.href)) found.push(t.href);
    if (t.tokens) collectImages(t.tokens, found);
    if (t.type === 'list') for (const item of (t as Tokens.List).items) collectImages(item.tokens, found);
    if (t.type === 'table') {
      const table = t as Tokens.Table;
      for (const cell of table.header) collectImages(cell.tokens, found);
      for (const row of table.rows) for (const cell of row) collectImages(cell.tokens, found);
    }
  }
}

/** Parses a Markdown body. With `takeTitle`, an opening `# heading` is removed and returned as the title. */
export function parseBody(body: string, takeTitle: boolean): ParsedBody {
  // Block markup written into the file goes to the site exactly as written.
  const tokens: Token[] = [];
  for (const segment of splitBlocks(body)) {
    if (segment.kind === 'block') tokens.push({ type: 'wpblock', raw: segment.text } as unknown as Token);
    else tokens.push(...(new Lexer({ gfm: true }).lex(segment.text) as Token[]));
  }
  let title: string | null = null;
  if (takeTitle) {
    const first = tokens.findIndex((token) => token.type !== 'space');
    const heading = tokens[first] as Tokens.Heading | undefined;
    if (heading && heading.type === 'heading' && heading.depth === 1) {
      title = plainText(heading.tokens) || null;
      if (title) tokens.splice(first, 1);
    }
  }
  const localImages: string[] = [];
  collectImages(tokens, localImages);
  return { tokens, title, localImages: [...new Set(localImages)] };
}

function inline(tokens: Token[] | undefined, media: MediaResolver): string {
  if (!tokens) return '';
  let out = '';
  for (const token of tokens) {
    const t = token as Tokens.Generic;
    switch (t.type) {
      case 'text':
        out += t.tokens && t.tokens.length ? inline(t.tokens, media) : escapeText(String(t.text ?? '')).replace(/\r?\n/g, ' ');
        break;
      case 'escape':
        out += escapeAll(String(t.text ?? ''));
        break;
      case 'strong':
        out += `<strong>${inline(t.tokens, media)}</strong>`;
        break;
      case 'em':
        out += `<em>${inline(t.tokens, media)}</em>`;
        break;
      case 'del':
        out += `<s>${inline(t.tokens, media)}</s>`;
        break;
      case 'codespan':
        out += `<code>${escapeAll(String(t.text ?? ''))}</code>`;
        break;
      case 'br':
        out += '<br>';
        break;
      case 'link':
        out += `<a href="${escapeAttr(String(t.href ?? ''))}">${inline(t.tokens, media)}</a>`;
        break;
      case 'image': {
        const src = String(t.href ?? '');
        const ref = isLocalSrc(src) ? media(src) : null;
        const cls = ref ? ` class="wp-image-${ref.id}"` : '';
        out += `<img${cls} src="${escapeAttr(ref ? ref.url : src)}" alt="${escapeAttr(String(t.text ?? ''))}"/>`;
        break;
      }
      case 'html':
        out += String(t.text ?? '');
        break;
      case 'checkbox':
        out += (t as unknown as { checked: boolean }).checked ? '☑ ' : '☐ ';
        break;
      default:
        out += t.tokens ? inline(t.tokens, media) : escapeText(String(t.text ?? t.raw ?? ''));
    }
  }
  return out;
}

/** An image block. `ref` is null for a remote image, which is linked as it is. */
export function imageBlock(ref: MediaRef | null, src: string, alt: string, caption: string): string {
  const figcaption = caption ? `<figcaption class="wp-element-caption">${escapeText(caption)}</figcaption>` : '';
  if (!ref) {
    return `<!-- wp:image -->\n<figure class="wp-block-image"><img src="${escapeAttr(src)}" alt="${escapeAttr(alt)}"/>${figcaption}</figure>\n<!-- /wp:image -->`;
  }
  const attrs = JSON.stringify({ id: ref.id, sizeSlug: ref.sizeSlug, linkDestination: 'none' });
  return `<!-- wp:image ${attrs} -->\n<figure class="wp-block-image size-${ref.sizeSlug}"><img src="${escapeAttr(ref.url)}" alt="${escapeAttr(alt)}" class="wp-image-${ref.id}"/>${figcaption}</figure>\n<!-- /wp:image -->`;
}

function paragraph(html: string): string {
  return `<!-- wp:paragraph -->\n<p>${html}</p>\n<!-- /wp:paragraph -->`;
}

function htmlBlock(raw: string): string {
  return `<!-- wp:html -->\n${raw.trim()}\n<!-- /wp:html -->`;
}

/** Code content as the code block saves it. */
function codeContent(text: string): string {
  return escapeAll(text)
    .replace(/\[/g, '&#91;')
    .replace(/^(\s*https?:)\/\/([^\s<>"]+\s*)$/m, '$1&#47;&#47;$2');
}

/** A paragraph that holds nothing but images becomes image blocks. */
function imagesOnly(tokens: Token[]): Tokens.Image[] | null {
  const images: Tokens.Image[] = [];
  for (const token of tokens) {
    if (token.type === 'image') images.push(token as Tokens.Image);
    else if (token.type === 'text' && !String((token as Tokens.Text).text).trim()) continue;
    else if (token.type === 'br') continue;
    else return null;
  }
  return images.length ? images : null;
}

function listItem(item: Tokens.ListItem, media: MediaResolver): string {
  const parts: string[] = [];
  let nested = '';
  let lead = '';
  for (const token of item.tokens) {
    const t = token as Tokens.Generic;
    if (t.type === 'checkbox') lead = (t as unknown as { checked: boolean }).checked ? '☑ ' : '☐ ';
    else if (t.type === 'list') nested += list(t as Tokens.List, media);
    else if (t.type === 'space') continue;
    else if (t.type === 'code') parts.push(`<code>${escapeAll(String(t.text ?? '')).replace(/\r?\n/g, '<br>')}</code>`);
    else if (t.type === 'text' || t.type === 'paragraph' || t.type === 'heading') parts.push(inline(t.tokens ?? [t as Token], media));
    else parts.push(escapeText(plainText(t.tokens) || String(t.text ?? '')));
  }
  return `<!-- wp:list-item -->\n<li>${lead}${parts.join('<br><br>')}${nested}</li>\n<!-- /wp:list-item -->`;
}

function list(token: Tokens.List, media: MediaResolver): string {
  const items = token.items.map((item) => listItem(item, media)).join('\n\n');
  if (!token.ordered) return `<!-- wp:list -->\n<ul class="wp-block-list">${items}</ul>\n<!-- /wp:list -->`;
  const start = typeof token.start === 'number' && token.start !== 1 ? token.start : null;
  const attrs = start === null ? { ordered: true } : { ordered: true, start };
  const startAttr = start === null ? '' : ` start="${start}"`;
  return `<!-- wp:list ${JSON.stringify(attrs)} -->\n<ol${startAttr} class="wp-block-list">${items}</ol>\n<!-- /wp:list -->`;
}

function table(token: Tokens.Table, media: MediaResolver): string {
  const cell = (tag: 'th' | 'td', c: Tokens.TableCell) => {
    const align = c.align ? ` class="has-text-align-${c.align}" data-align="${c.align}"` : '';
    return `<${tag}${align}>${inline(c.tokens, media)}</${tag}>`;
  };
  const head = `<thead><tr>${token.header.map((c) => cell('th', c)).join('')}</tr></thead>`;
  const body = `<tbody>${token.rows.map((row) => `<tr>${row.map((c) => cell('td', c)).join('')}</tr>`).join('')}</tbody>`;
  return `<!-- wp:table -->\n<figure class="wp-block-table"><table class="has-fixed-layout">${head}${body}</table></figure>\n<!-- /wp:table -->`;
}

function blocks(tokens: Token[], media: MediaResolver): string[] {
  const out: string[] = [];
  for (const token of tokens) {
    const t = token as Tokens.Generic;
    switch (t.type) {
      case 'space':
      case 'def':
        break;
      case 'wpblock':
        out.push(String(t.raw).trim());
        break;
      case 'heading': {
        const level = Math.min(Math.max(Number(t.depth) || 2, 1), 6);
        const attrs = level === 2 ? '' : ` ${JSON.stringify({ level })}`;
        out.push(`<!-- wp:heading${attrs} -->\n<h${level} class="wp-block-heading">${inline(t.tokens, media)}</h${level}>\n<!-- /wp:heading -->`);
        break;
      }
      case 'paragraph':
      case 'text': {
        const children = t.tokens ?? [];
        const images = imagesOnly(children);
        if (images) {
          for (const image of images) {
            const local = isLocalSrc(image.href);
            out.push(imageBlock(local ? media(image.href) : null, image.href, image.text ?? '', image.title ?? ''));
          }
        } else {
          const html = children.length ? inline(children, media) : escapeText(String(t.text ?? ''));
          if (html.trim()) out.push(paragraph(html));
        }
        break;
      }
      case 'list':
        out.push(list(t as Tokens.List, media));
        break;
      case 'blockquote':
        out.push(`<!-- wp:quote -->\n<blockquote class="wp-block-quote">${blocks(t.tokens ?? [], media).join('\n\n')}</blockquote>\n<!-- /wp:quote -->`);
        break;
      case 'code':
        out.push(`<!-- wp:code -->\n<pre class="wp-block-code"><code>${codeContent(String(t.text ?? ''))}</code></pre>\n<!-- /wp:code -->`);
        break;
      case 'hr':
        out.push('<!-- wp:separator -->\n<hr class="wp-block-separator has-alpha-channel-opacity"/>\n<!-- /wp:separator -->');
        break;
      case 'table':
        out.push(table(t as Tokens.Table, media));
        break;
      case 'html': {
        const raw = String(t.text ?? t.raw ?? '').trim();
        if (/^<!--\s*more\s*-->$/i.test(raw)) out.push('<!-- wp:more -->\n<!--more-->\n<!-- /wp:more -->');
        else if (raw) out.push(htmlBlock(raw));
        break;
      }
      default: {
        const raw = String(t.raw ?? t.text ?? '').trim();
        if (raw) out.push(htmlBlock(escapeText(raw)));
      }
    }
  }
  return out;
}

/** Converts parsed Markdown to block markup. Everything is a named core block; nothing becomes a Classic block. */
export function renderBlocks(tokens: Token[], media: MediaResolver): string {
  return blocks(tokens, media).join('\n\n');
}

/** The same, one string per top-level block. */
export function renderBlockList(tokens: Token[], media: MediaResolver): string[] {
  return blocks(tokens, media);
}
