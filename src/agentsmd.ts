import fs from 'node:fs';
import path from 'node:path';
import { folderNameFor, keyForTaxonomy } from './site.js';
import type { SiteInfo } from './types.js';

/** The rules an agent reads to use this folder. Kept current inside AGENTS.md by `writeAgentsMd`. */
export function agentsMd(site: SiteInfo): string {
  const rows = Object.values(site.types).map((type) => {
    const folder = type.name === 'post' ? 'posts' : type.name === 'page' ? 'pages' : folderNameFor(type);
    const keys = type.taxonomies
      .map((name) => site.taxonomies[name])
      .filter(Boolean)
      .map((tax) => `\`${keyForTaxonomy(tax!)}\``);
    const notes = [type.hierarchical ? 'subfolders are parents' : '', type.supports.includes('thumbnail') ? '' : 'no featured image'].filter(Boolean).join(', ');
    return `| \`${folder}/\` | ${type.label} (\`${type.name}\`)${notes ? `, ${notes}` : ''} | ${keys.length ? keys.join(', ') : 'none'} |`;
  });

  return `# This folder is the content of a WordPress site

Site: ${site.name} (${site.home})

[DropWP](https://www.npmjs.com/package/dropwp) syncs this folder with that site, both ways. A file you save is
sent to the site; a post edited on the site is written back into its file. If the person has run \`dropwp import\`,
posts created on the site appear here too.

## Publish something

1. Write a Markdown file in a post type folder, for example \`posts/my-first-post.md\`.
2. Run \`dropwp sync --json\` and read the result.

\`\`\`markdown
---
title: My first post
status: publish
categories: [News]
tags: [intro, welcome]
---

The body, in Markdown.
\`\`\`

A new file is a **draft** unless it, or its folder's \`_defaults.md\`, says \`status: publish\`.

A background service may also be syncing this folder a few seconds after each save. If it gets there first,
your \`dropwp sync\` reports \`"state": "synced"\` with \`"action": "none"\`. That is success, not a no-op.
\`dropwp info --json\` says whether the service is running or paused.

## How the folder maps to the site

| In the folder | On the site |
|---|---|
| Top-level folder | Post type (table below) |
| Filename without extension | Slug. \`Hello World.md\` becomes \`hello-world\` |
| \`.md\` file | One post of that type |
| Image with the same name as a \`.md\` file, side by side | That post's main image |
| Image referenced from Markdown, \`![alt](img/chart.png)\` | Uploaded once and linked |
| Image with no \`.md\` file | Nothing. \`dropwp status\` lists it as \`ignored\` with a hint |
| \`_defaults.md\` | Front matter for every file in that folder and below |
| Subfolder | No meaning, unless the post type is hierarchical or \`_defaults.md\` sets \`subfolders\` |
| A file at the top level, beside the post type folders | Not synced. A Markdown file or image there is listed as \`ignored\`: move it into a post type folder |
| Anything starting with \`.\` or \`_\` | Ignored, so \`_drafts/\` or \`_notes.md\` are safe places for working files |
| \`dropwp.log\` | Written by DropWP: every change it made to the site, and each problem when it first appeared. Read it to see what the background service did |

Post types on this site, and the folder name for each:

| Folder | Post type | Front matter keys for its taxonomies |
|---|---|---|
${rows.join('\n')}

If a folder in this table does not exist yet, create it. DropWP does not create post types or taxonomies:
a top-level folder with any other name is reported as \`unknown_type\`.

A post is identified by its top-level folder and filename. Two files with the same name under one top-level
folder are an error (\`duplicate_slug\`). There is no ID to keep in the file.

## Front matter

Every key is optional.

| Key | Meaning | Default |
|---|---|---|
| \`title\` | Post title | The first \`# heading\` if it opens the file, else the filename |
| \`status\` | \`draft\`, \`publish\`, \`private\` or \`pending\` | \`draft\` |
| \`date\` | \`2026-01-31\` or \`2026-01-31 09:30\`. A future date with \`status: publish\` schedules the post. \`date: image\` uses the main image's capture date | Set by WordPress |
| Taxonomy keys from the table above | A list of term names, created if missing | None |
| \`excerpt\` | Excerpt | None |
| \`image\` | Path to the main image, relative to the Markdown file and inside this folder, or \`false\` for none | The image with the same name as the file |
| \`image_placement\` | \`featured\`, \`content\` (an image block at the top) or \`both\` | \`featured\` |
| \`alt\`, \`caption\` | Alt text and caption for the main image | The image's embedded description, else empty |

Any other key is ignored with an \`unknown_key\` warning. The slug always comes from the filename, and it is
the last part of the public URL, so choose the filename with care: renaming a published file changes its URL.

The body becomes core blocks: paragraphs, headings, lists, quotes, code, images, separators and tables.
Raw HTML becomes an HTML block.

**Block markup.** Blocks that Markdown cannot express (columns, buttons, a centred paragraph, anything from a
plugin) appear in the file as WordPress block markup, from a \`<!-- wp:name -->\` line to its \`<!-- /wp:name -->\`
line. It is sent to the site exactly as written. Leave it as it is unless you mean to change that block, and keep
the comment lines intact. You can also write block markup yourself, starting on its own line.

## Photos

A photo post is a Markdown file with an image of the same name beside it:

\`\`\`
photos/lake-sunrise.jpg
photos/lake-sunrise.md
\`\`\`

\`\`\`markdown
---
title: Lake sunrise
alt: Mist over a still lake, with the sun rising behind dark hills
caption: Derwentwater, May 2024
---
\`\`\`

**To publish a photo from an image:**

1. Put the image in the photo post type's folder from the table above, creating the folder if needed. Rename a
   camera filename such as \`IMG_4821.jpg\` to something meaningful first, because the filename becomes the URL.
2. Look at the image. Write a Markdown file with the same name beside it, with \`title\` and \`alt\`, plus
   \`caption\` and terms where you know them. Leave out anything you cannot state truthfully. The body is optional.
3. Add \`status: publish\` to make it live. Without it the post is a draft.
4. Run \`dropwp sync --json\` and check the result.

\`dropwp status --json\` lists images that are waiting for a Markdown file as \`ignored\`.
Supported: .jpg, .jpeg, .png, .webp, .gif.

## Changes made on the site

Each sync, and the background service about once a minute, also looks at the site:

- A post edited on the site whose file has not changed since the last sync is written into its file: title,
  status, excerpt, terms, featured image and body. The result says \`"action": "pull"\`.
- A post edited on the site **and** in its file is a \`conflict\`. Neither side is overwritten.
- A post trashed or deleted on the site has its file moved to \`.dropwp/trash/\` (\`"action": "remove"\`).
- After \`dropwp import\`, posts of that type created on the site are written into new files.

So read a file again before you edit it if some time has passed, and run \`dropwp sync --json\` soon after.

## Folder defaults: \`_defaults.md\`

Front matter only. It applies to every file in that folder and below. A deeper \`_defaults.md\` wins over a
shallower one, and a file's own front matter wins over both. A value replaces the inherited one; lists are not merged.

Any key except \`title\` and \`image\` can be a default. Two keys work only here:

| Key | Meaning |
|---|---|
| \`subfolders: <taxonomy>\` | Each subfolder name becomes a term in that taxonomy, added to the terms in front matter |
| \`lone_images: post\` | An image with no Markdown file becomes a post, using these defaults |

Changing \`_defaults.md\` updates every post that inherits from it. Adding \`status: publish\` there publishes the
whole folder, so preview with a dry run first.

## Commands

| Command | Does |
|---|---|
| \`dropwp status [path] --json\` | Every file's state, without contacting the site |
| \`dropwp sync [path] --json\` | Syncs now, both ways, and waits. Add \`--dry-run\` to see what would happen |
| \`dropwp import [folder...] --json\` | Brings the posts already on the site into the folder (default \`posts\` and \`pages\`), and keeps posts created there coming |
| \`dropwp pause\` / \`dropwp resume\` | Stops and restarts background syncing. \`sync\` still works while paused |
| \`dropwp info --json\` | The connected site, the post type folders, and whether background sync is running or paused |

\`status\` and \`sync\` return one object per file:

\`\`\`json
{
  "path": "photos/lake-sunrise.md",
  "state": "synced",
  "action": "create",
  "id": 123,
  "type": "photo",
  "status": "draft",
  "url": "${site.home}/?p=123",
  "edit_url": "${site.url}/wp-admin/post.php?post=123&action=edit",
  "warnings": [{ "code": "missing_alt", "message": "No alt text. Add \`alt:\` to lake-sunrise.md." }],
  "error": null
}
\`\`\`

- \`state\`: \`synced\`, \`pending\`, \`conflict\`, \`held\`, \`error\` or \`ignored\`.
- \`action\`: \`create\`, \`update\`, \`move\`, \`trash\`, \`pull\` (the file was written from the site), \`remove\`
  (the post went from the site, so its file was put aside) or \`none\`. With \`--dry-run\` it is what would happen.
- \`url\`: the address of the post. A draft has a preview-style address like the one above; a published post has its permalink.
- \`error\`: \`null\`, or \`{ "code", "message", "line" }\`. The message says what to change.
- Exit code \`0\`: everything synced. \`1\`: a file is in \`error\`, \`conflict\` or \`held\`. \`2\`: not connected,
  authentication failed or the site is unreachable (the output is then \`{ "error": { "code", "message" } }\`).

## Rules

- Do not edit anything in \`.dropwp/\`. Reading it is fine, but everything you need is in this file and the commands.
- Rename a file and edit it in separate syncs. Renamed with its content unchanged, it stays the same post with
  a new slug. Renamed and edited together, it becomes a new post and the old one is trashed.
- Deleting a Markdown file moves its post to the trash. Nothing is ever deleted permanently.
- Deleting more than 5 at once is held. Ask the person before running \`dropwp sync --allow-deletes\`.
- \`conflict\` means the post was edited on the site and in its file since the last sync, and neither was
  overwritten. Ask the person which should win: \`dropwp sync --force <path>\` makes the file win, and
  \`dropwp sync --from-site <path>\` replaces the file with the site's version.
- For a batch of changes: \`dropwp pause\`, edit, \`dropwp sync --dry-run --json\`, \`dropwp sync --json\`, \`dropwp resume\`.
- The site's password is not in this folder and is not needed for any of the above.
`;
}

export const CLAUDE_MD = `@AGENTS.md
`;

const START = '<!-- dropwp:start: DropWP rewrites this section when it updates. Add your own notes outside it. -->';
const END = '<!-- dropwp:end -->';
const TITLE = '# This folder is the content of a WordPress site';

/**
 * Writes the DropWP section of AGENTS.md, leaving everything outside it alone. Called by `connect` and on every
 * sync, so the rules follow DropWP updates and the site's post types. Returns true when the file changed.
 */
export function writeAgentsMd(root: string, site: SiteInfo): boolean {
  const file = path.join(root, 'AGENTS.md');
  const block = `${START}\n${agentsMd(site).trimEnd()}\n${END}`;
  let existing: string | null = null;
  try {
    existing = fs.readFileSync(file, 'utf8');
  } catch {
    /* no file yet */
  }
  let next: string;
  const start = existing?.indexOf(START) ?? -1;
  const end = existing?.indexOf(END) ?? -1;
  if (existing === null) next = `${block}\n`;
  else if (start !== -1 && end > start) next = existing.slice(0, start) + block + existing.slice(end + END.length);
  else if (existing.startsWith(TITLE)) {
    // Written whole by an earlier version, so there is no telling the rules from anything added: keep a copy.
    fs.mkdirSync(path.join(root, '.dropwp'), { recursive: true });
    fs.writeFileSync(path.join(root, '.dropwp', 'AGENTS.md.before-update'), existing);
    next = `${block}\n`;
  } else next = `${block}\n\n${existing}`;
  if (next === existing) return false;
  try {
    fs.writeFileSync(file, next);
    return true;
  } catch {
    return false;
  }
}
