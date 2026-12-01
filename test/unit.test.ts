import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import os from 'node:os';
import { writeAgentsMd } from '../src/agentsmd.js';
import { completionHint, completionScript } from '../src/completion.js';
import { parseDate } from '../src/fields.js';
import { parseBlocks } from '../src/blocks.js';
import { parseFrontMatter, rewriteFile } from '../src/frontmatter.js';
import { toMarkdown } from '../src/tomarkdown.js';
import { parseBody, renderBlocks } from '../src/markdown.js';
import { escapeText, humanise, safeSlug, slugify } from '../src/util.js';
import { buildUrl, normaliseSite } from '../src/wp.js';
import { FIXTURES } from './helpers.js';
// @ts-expect-error plain JavaScript helper shared with the block validator tool
import { renderFixture } from './tools/render-fixture.mjs';

describe('slugify', () => {
  it('follows WordPress closely enough that the site keeps the slug', () => {
    expect(slugify('Hello World')).toBe('hello-world');
    expect(slugify("Don't Stop -- Believin'")).toBe('dont-stop-believin');
    expect(slugify('Crème brûlée.final')).toBe('creme-brulee-final');
    expect(slugify('IMG_1234')).toBe('img_1234');
    expect(slugify('a/b  c')).toBe('a-b-c');
    expect(slugify('日本語')).toBe('日本語');
    expect(slugify('!!!')).toBe('');
  });
});

describe('humanise', () => {
  it('makes a readable title from a filename', () => {
    expect(humanise('lake-sunrise')).toBe('Lake sunrise');
    expect(humanise('IMG_1234')).toBe('IMG 1234');
    expect(humanise('Hello World')).toBe('Hello World');
  });
});

describe('front matter', () => {
  it('reads keys with their line numbers', () => {
    const parsed = parseFrontMatter('---\ntitle: Hi\ntags:\n  - a\n  - b\nstatus: publish\n---\nBody\n');
    expect(parsed.error).toBeNull();
    expect(parsed.data).toEqual({ title: 'Hi', tags: ['a', 'b'], status: 'publish' });
    expect(parsed.lines).toEqual({ title: 2, tags: 3, status: 6 });
    expect(parsed.body).toBe('Body\n');
  });

  it('treats a file with none as all body, and an empty block as no keys', () => {
    expect(parseFrontMatter('# Just a heading\n').data).toEqual({});
    expect(parseFrontMatter('---\n---\n').body).toBe('');
    expect(parseFrontMatter('---\n---\nText').body).toBe('Text');
    expect(parseFrontMatter('﻿---\r\ntitle: Windows\r\n---\r\nBody').data).toEqual({ title: 'Windows' });
  });

  it('reports invalid YAML with a line number instead of throwing', () => {
    const parsed = parseFrontMatter('---\ntitle: ok\ntags: [a, b\n---\nBody\n');
    expect(parsed.error?.code).toBe('invalid_front_matter');
    expect(parsed.error?.line).toBeGreaterThanOrEqual(3);
    expect(parseFrontMatter('---\ntitle: never closed\n').error?.line).toBe(1);
  });
});

describe('dates', () => {
  it('accepts the documented forms', () => {
    expect(parseDate('2026-01-31')).toEqual({ date: '2026-01-31T00:00:00', gmt: false });
    expect(parseDate('2026-01-31 09:30')).toEqual({ date: '2026-01-31T09:30:00', gmt: false });
    expect(parseDate('2026-01-31T09:30:00+02:00')).toEqual({ date: '2026-01-31T07:30:00', gmt: true });
    expect(parseDate('image')).toEqual({ date: 'image', gmt: false });
    expect(parseDate('next tuesday')).toBeNull();
    expect(parseDate('2026-13-45')).toBeNull();
  });
});

describe('Markdown to blocks', () => {
  it('takes an opening # heading as the title, and only when asked', () => {
    expect(parseBody('# The title\n\nBody', true).title).toBe('The title');
    expect(parseBody('Intro\n\n# Not first', true).title).toBeNull();
    expect(parseBody('# Kept as a heading', false).title).toBeNull();
    expect(renderBlocks(parseBody('# Kept as a heading', false).tokens, () => null)).toContain('<h1 class="wp-block-heading">');
  });

  it('finds local images and leaves remote ones alone', () => {
    const body = parseBody('![a](one.jpg) ![b](https://example.com/two.jpg) ![c](../img/three.png)\n\n- ![d](one.jpg)', false);
    expect(body.localImages).toEqual(['one.jpg', '../img/three.png']);
  });

  it('renders every supported element exactly as the validated fixture', () => {
    // every-element.html has been checked with WordPress's block validator (test/tools/validate-blocks.cjs).
    // If this fails after a deliberate change, run test/tools/render-fixture.mjs and validate the new file.
    expect(renderFixture()).toBe(fs.readFileSync(path.join(FIXTURES, 'every-element.html'), 'utf8'));
  });

  it('escapes text without double-escaping entities', () => {
    expect(escapeText('a & b &amp; c <d> &copy;')).toBe('a &amp; b &amp; c &lt;d&gt; &copy;');
  });
});

describe('site addresses', () => {
  it('adds https and keeps an explicit scheme and path', () => {
    expect(normaliseSite('example.com')).toBe('https://example.com');
    expect(normaliseSite('http://localhost:8080/')).toBe('http://localhost:8080');
    expect(normaliseSite('https://example.com/blog/')).toBe('https://example.com/blog');
  });

  it('builds REST URLs for pretty and plain permalinks', () => {
    expect(buildUrl('https://example.com/wp-json/', 'wp/v2/posts', { slug: 'a b' })).toBe('https://example.com/wp-json/wp/v2/posts?slug=a+b');
    expect(buildUrl('https://example.com/?rest_route=/', 'wp/v2/posts', { slug: 'x' })).toBe('https://example.com/?rest_route=%2Fwp%2Fv2%2Fposts&slug=x');
  });
});

describe('tab completion', () => {
  it('prints a script for zsh and bash, and the line that loads it', () => {
    expect(completionScript('zsh')).toContain('compdef _dropwp dropwp');
    expect(completionScript('bash')).toContain('complete -o filenames -F _dropwp dropwp');
    expect(completionScript('fish')).toBeNull();
    expect(completionHint('/bin/zsh')).toEqual({ file: '~/.zshrc', line: 'eval "$(dropwp completion zsh)"' });
    expect(completionHint('/bin/bash')?.file).toBe('~/.bash_profile');
    expect(completionHint('/usr/local/bin/fish')).toBeNull();
  });
});

describe('AGENTS.md', () => {
  const site = (types: string[]): any => ({
    name: 'Test',
    home: 'https://example.com',
    url: 'https://example.com',
    apiRoot: 'https://example.com/wp-json/',
    fetchedAt: new Date().toISOString(),
    taxonomies: {},
    types: Object.fromEntries(types.map((name) => [name, { name, restBase: `${name}s`, label: name, hierarchical: false, taxonomies: [], supports: ['thumbnail'] }])),
  });

  it('keeps its own section current and leaves everything else alone', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dropwp-agents-'));
    const file = path.join(root, 'AGENTS.md');
    expect(writeAgentsMd(root, site(['post']))).toBe(true);
    expect(writeAgentsMd(root, site(['post']))).toBe(false);
    fs.writeFileSync(file, `My notes first.\n\n${fs.readFileSync(file, 'utf8')}\nAnd after.\n`);
    expect(writeAgentsMd(root, site(['post', 'recipe']))).toBe(true);
    const text = fs.readFileSync(file, 'utf8');
    expect(text).toContain('`recipes/`');
    expect(text.startsWith('My notes first.')).toBe(true);
    expect(text.trimEnd().endsWith('And after.')).toBe(true);
    expect(text.match(/dropwp:start/g)).toHaveLength(1);
  });

  it('replaces a file from an earlier version, keeping a copy, and puts its section above a file of your own', () => {
    const old = fs.mkdtempSync(path.join(os.tmpdir(), 'dropwp-agents-'));
    fs.writeFileSync(path.join(old, 'AGENTS.md'), '# This folder is the content of a WordPress site\n\nOld rules.\n');
    writeAgentsMd(old, site(['post']));
    expect(fs.readFileSync(path.join(old, 'AGENTS.md'), 'utf8')).not.toContain('Old rules.');
    expect(fs.readFileSync(path.join(old, '.dropwp', 'AGENTS.md.before-update'), 'utf8')).toContain('Old rules.');

    const mine = fs.mkdtempSync(path.join(os.tmpdir(), 'dropwp-agents-'));
    fs.writeFileSync(path.join(mine, 'AGENTS.md'), '# My project\n\nMy rules.\n');
    writeAgentsMd(mine, site(['post']));
    const text = fs.readFileSync(path.join(mine, 'AGENTS.md'), 'utf8');
    expect(text.startsWith('<!-- dropwp:start')).toBe(true);
    expect(text).toContain('My rules.');
  });
});

describe('block markup in Markdown', () => {
  const columns = [
    '<!-- wp:columns -->',
    '<div class="wp-block-columns"><!-- wp:column -->',
    '<div class="wp-block-column"><!-- wp:paragraph -->',
    '<p>Left</p>',
    '<!-- /wp:paragraph --></div>',
    '<!-- /wp:column -->',
    '',
    '<!-- wp:column -->',
    '<div class="wp-block-column"><!-- wp:paragraph -->',
    '<p>Right</p>',
    '<!-- /wp:paragraph --></div>',
    '<!-- /wp:column --></div>',
    '<!-- /wp:columns -->',
  ].join('\n');

  it('sends a block written into the file exactly as it is', () => {
    const html = renderBlocks(parseBody(`Before.\n\n${columns}\n\nAfter.\n`, false).tokens, () => null);
    expect(html).toBe(`<!-- wp:paragraph -->\n<p>Before.</p>\n<!-- /wp:paragraph -->\n\n${columns}\n\n<!-- wp:paragraph -->\n<p>After.</p>\n<!-- /wp:paragraph -->`);
  });

  it('leaves block markup inside a code fence as code', () => {
    const html = renderBlocks(parseBody('```\n<!-- wp:separator /-->\n```\n', false).tokens, () => null);
    expect(html).toContain('<!-- wp:code -->');
    expect(html).toContain('&lt;!-- wp:separator /--&gt;');
  });

  it('splits content into its top-level blocks', () => {
    const items = parseBlocks(`<!-- wp:paragraph -->\n<p>A</p>\n<!-- /wp:paragraph -->\n\n${columns}\n\n<!-- wp:separator /-->\n\nloose html`);
    expect(items.map((item) => (item.kind === 'block' ? item.name : 'freeform'))).toEqual(['core/paragraph', 'core/columns', 'core/separator', 'freeform']);
  });
});

describe('site content to Markdown', () => {
  const columns = '<!-- wp:columns -->\n<div class="wp-block-columns"><!-- wp:column -->\n<div class="wp-block-column"></div>\n<!-- /wp:column --></div>\n<!-- /wp:columns -->';

  it('turns every supported element back into the Markdown it came from, exactly', () => {
    const html: string = renderFixture();
    const ref = { id: 42, url: 'https://example.com/wp-content/uploads/local-1024x683.jpg', sizeSlug: 'large' };
    const converted = toMarkdown(html, { imageSrc: (id) => (id === 42 ? 'local.jpg' : null), resolver: () => ref });
    expect(converted.exact).toBe(true);
    expect(renderBlocks(parseBody(converted.markdown, false).tokens, () => ref)).toBe(html);
    // Most of it is plain Markdown. What Markdown cannot say exactly stays as block markup: the Custom HTML
    // block, the full-size image, and paragraphs holding entities or inline HTML.
    const kept = parseBlocks(converted.markdown).filter((item) => item.kind === 'block');
    const total = parseBlocks(html).length;
    expect(kept.length).toBeLessThanOrEqual(5);
    expect(total).toBeGreaterThan(15);
  });

  it('keeps blocks Markdown cannot express as block markup, and converts the rest', () => {
    const content = `<!-- wp:heading {"level":3} -->\n<h3 class="wp-block-heading">Section</h3>\n<!-- /wp:heading -->\n\n${columns}\n\n<!-- wp:paragraph -->\n<p>Some <strong>bold</strong> text.</p>\n<!-- /wp:paragraph -->`;
    const converted = toMarkdown(content);
    expect(converted).toEqual({ markdown: `### Section\n\n${columns}\n\nSome **bold** text.`, exact: true });
  });

  it('keeps a paragraph with attributes Markdown cannot carry as block markup', () => {
    const content = '<!-- wp:paragraph {"align":"center"} -->\n<p class="has-text-align-center">Centred</p>\n<!-- /wp:paragraph -->';
    expect(toMarkdown(content)).toEqual({ markdown: content, exact: true });
  });

  it('keeps two lists in a row apart', () => {
    const list = (word: string) => `<!-- wp:list -->\n<ul class="wp-block-list"><!-- wp:list-item -->\n<li>${word}</li>\n<!-- /wp:list-item --></ul>\n<!-- /wp:list -->`;
    const content = `${list('One')}\n\n${list('Two')}`;
    const converted = toMarkdown(content);
    expect(converted.exact).toBe(true);
    expect(renderBlocks(parseBody(converted.markdown, false).tokens, () => null)).toBe(content);
  });

  it('converts classic editor content as well as it can, and says it is not exact', () => {
    const converted = toMarkdown('First paragraph with <a href="https://example.com">a link</a>.\n\nSecond line one\nline two.\n\n<h2>Heading</h2>');
    expect(converted.exact).toBe(false);
    expect(converted.markdown).toBe('First paragraph with [a link](https://example.com).\n\nSecond line one  \nline two.\n\n## Heading');
  });
});

describe('rewriting a file', () => {
  it('changes only the keys given, keeping order and comments', () => {
    const source = '---\n# made by hand\ntitle: Old\nstatus: draft # for now\ntags: [a]\n---\n\nBody stays.\n';
    expect(rewriteFile(source, { title: 'New: improved', tags: ['a', 'b'], excerpt: undefined }, null)).toBe(
      '---\n# made by hand\ntitle: "New: improved"\nstatus: draft # for now\ntags: [a, b]\n---\n\nBody stays.\n',
    );
  });

  it('adds front matter to a file without it, and replaces the body', () => {
    expect(rewriteFile('Just text.\n', { status: 'publish' }, 'New text.')).toBe('---\nstatus: publish\n---\n\nNew text.\n');
    expect(rewriteFile('---\nstatus: draft\n---\nText\n', { status: undefined }, null)).toBe('Text\n');
    expect(rewriteFile('Same.\n', {}, null)).toBe('Same.\n');
  });
});

describe('slugs from the site', () => {
  it('never become a path outside the folder', () => {
    expect(safeSlug('hello-world')).toBe('hello-world');
    expect(safeSlug('caf%C3%A9')).toBe('café');
    for (const bad of ['%2e%2e%2f%2e%2e%2fescape', '..%2fescape', '%2fetc%2fpasswd', 'a%5Cb', '.hidden', 'a%00b']) {
      const slug = safeSlug(bad);
      expect(slug).not.toMatch(/[/\\\x00]|^\./);
      expect(slug.length).toBeGreaterThan(0);
    }
  });
});
