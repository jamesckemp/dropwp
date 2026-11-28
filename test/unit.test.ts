import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import os from 'node:os';
import { completionScript, installCompletion } from '../src/completion.js';
import { parseDate } from '../src/fields.js';
import { parseFrontMatter } from '../src/frontmatter.js';
import { parseBody, renderBlocks } from '../src/markdown.js';
import { escapeText, humanise, slugify } from '../src/util.js';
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
  it('connect adds one line to the shell startup file, once, and keeps what was there', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dropwp-home-'));
    const config = path.join(home, 'config dir');
    fs.writeFileSync(path.join(home, '.zshrc'), 'export EDITOR=vim');
    expect(installCompletion(config, home, '/bin/zsh')).toEqual({ file: path.join(home, '.zshrc'), added: true });
    expect(installCompletion(config, home, '/bin/zsh')).toEqual({ file: path.join(home, '.zshrc'), added: false });
    const rc = fs.readFileSync(path.join(home, '.zshrc'), 'utf8');
    expect(rc.startsWith('export EDITOR=vim\n')).toBe(true);
    expect(rc.match(/DropWP tab completion/g)).toHaveLength(1);
    expect(fs.readFileSync(path.join(config, 'completion.zsh'), 'utf8')).toBe(completionScript('zsh'));
    expect(installCompletion(config, home, '/bin/bash')?.file).toBe(path.join(home, '.bash_profile'));
    expect(installCompletion(config, home, '/usr/local/bin/fish')).toBeNull();
  });
});
