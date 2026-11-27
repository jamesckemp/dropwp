// Renders test/fixtures/every-element.md to block markup, exactly as the unit test does.
// Run directly to rewrite test/fixtures/every-element.html after a deliberate renderer change,
// then check the result with validate-blocks.cjs.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { imageBlock, parseBody, renderBlocks } from '../../dist/markdown.js';

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures');

export function renderFixture() {
  const body = parseBody(fs.readFileSync(path.join(fixtures, 'every-element.md'), 'utf8'), true);
  const ref = { id: 42, url: 'https://example.com/wp-content/uploads/local-1024x683.jpg', sizeSlug: 'large' };
  return [
    imageBlock(ref, ref.url, 'Main "alt" & more', 'Main <caption> & more'),
    imageBlock({ ...ref, sizeSlug: 'full' }, ref.url, '', ''),
    renderBlocks(body.tokens, () => ref),
  ].join('\n\n');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  fs.writeFileSync(path.join(fixtures, 'every-element.html'), renderFixture());
  console.log('Wrote test/fixtures/every-element.html');
}
