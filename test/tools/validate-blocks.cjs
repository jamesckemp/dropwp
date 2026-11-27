// Checks block markup with WordPress's own block validator, the one the editor runs when it opens a post.
// It is not part of `npm test` because the validator's packages are about 500 MB. To run it:
//
//   mkdir /tmp/wp-blocks && cd /tmp/wp-blocks && npm init -y
//   npm install @wordpress/blocks @wordpress/block-library jsdom global-jsdom
//   NODE_PATH=/tmp/wp-blocks/node_modules node <repo>/test/tools/validate-blocks.cjs <repo>/test/fixtures/every-element.html
//
// Exits 0 when every block is a named core block that loads without a validation warning.
const fs = require('node:fs');
require('global-jsdom/register');
const { parse } = require('@wordpress/blocks');
const { registerCoreBlocks } = require('@wordpress/block-library');

registerCoreBlocks();
const blocks = parse(fs.readFileSync(process.argv[2], 'utf8'));
const names = {};
let bad = 0;
const walk = (list) => {
  for (const block of list) {
    names[block.name] = (names[block.name] ?? 0) + 1;
    if (!block.isValid || !block.name || block.name === 'core/freeform' || block.name === 'core/missing') {
      bad += 1;
      console.log(`INVALID ${block.name}: ${JSON.stringify(block.originalContent)}`);
    }
    walk(block.innerBlocks);
  }
};
walk(blocks);
console.log(JSON.stringify(names));
console.log(bad ? `${bad} invalid` : 'ALL VALID');
process.exit(bad ? 1 : 0);
