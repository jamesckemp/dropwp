# DropWP: MVP spec

Working name. Status: built as version 0.1.0 on 27 November 2026 and passing its acceptance tests against a local test site (section 13). Not yet run against a real site. Source brief: https://claude.ai/artifact/WA5uTnRLtXPsMw8G73Yxon

## 1. What it is

A folder on your Mac is your WordPress site's content. Save a Markdown file into it and it becomes a post. A background service keeps the site in step with the folder. Sync was one-way, folder to site, in the MVP; it is now two-way (section 14).

The MVP is judged on two things:

- **Setup is very simple.** One command, one click in the browser, one paste. Nothing is installed on the site and no config file is edited.
- **It is agent friendly.** A coding agent that has never seen DropWP can open the folder, read one file, publish a post and confirm it worked.

## 2. MVP scope

In:

- A command-line tool, `dropwp`, with a background service on macOS.
- One-way sync from folder to site: create, update, move, rename, trash.
- Top-level folders are post types: posts, pages and any custom post type the site already has. Each Markdown file inside is one post.
- Front matter sets categories, tags and custom taxonomies. A `_defaults.md` file sets them for a whole folder.
- An image with the same name as a Markdown file is that post's main image. Other images referenced in Markdown are uploaded and linked.
- Conflict detection, so an edit made in wp-admin is never silently overwritten.
- Machine-readable status and dry runs for agents, and a generated `AGENTS.md` in the folder.

Out, in the order I would add them later:

1. Mac menu bar app (status icon, zero-paste connect).
2. Optional WordPress plugin: lock synced posts in wp-admin, "Edit this in your folder" notice, a ready-made Photo post type with a Series taxonomy.
3. Built-in AI descriptions for images.
4. ~~Importing a site's existing posts into the folder.~~ Done (section 14).
5. ~~Metadata-only two-way sync (title, status, tags edited in wp-admin written back).~~ Done, including the body (section 14).

Also out: registering post types or taxonomies, custom fields, WordPress.com sites that need OAuth, folders stored in iCloud Drive or Dropbox, Windows and Linux background sync, comments.

## 3. Why these cuts

Each cut removes a setup step or a place the rules could go wrong.

| Cut | What it saves | What replaces it in the MVP |
|---|---|---|
| No two-way sync | Lossy blocks-to-Markdown conversion and merge rules | Conflict detection (section 7.5) |
| No WordPress plugin | An install on the site | Conflict detection instead of locking |
| No built-in AI | An API key | An agent writes the description as a file (section 6.2) |
| No Mac app | Apple Developer account, notarisation | CLI plus a background service and macOS notifications |
| Does not register post types | A plugin | Uses any post type and taxonomy the site already exposes |
| No import | Lossy blocks-to-Markdown conversion | The MVP only manages posts it created or adopted |

Prior art that shaped this:

- **wpsync** needs a JWT plugin, a `wp-config.php` edit, an `.htaccess` change and a fresh login every 7 days. Its state lives in `posts.json`; delete that and everything uploads again. DropWP avoids both problems (sections 4 and 7.7).
- **Push MD** makes the path the identity (`post/{slug}.md`), ships `AGENTS.md` in the checkout and rejects stale pushes. DropWP borrows all three. It differs by needing no plugin and no Git, treating the folder as the source of truth, and handling images.

## 4. Setup

```
npm install -g dropwp
dropwp connect example.com
```

`connect` does this:

1. Reads the site's REST index and finds the Application Passwords authorisation URL. If it is missing, stops with the reason (no HTTPS, WordPress older than 5.6, or disabled by a plugin).
2. Asks for the WordPress username.
3. Opens the browser at the site's "Authorise application" screen with the app name filled in. The user clicks approve and WordPress shows a password.
4. Asks the user to paste that password. Verifies it and checks the user can publish posts and upload files.
5. Saves the password in the macOS Keychain. It is never written into the folder.
6. Sets up the folder (default the current folder, or a path given as a second argument, which is created if missing; the home folder and `/` are refused before anything else happens) with `posts/`, `pages/`, `AGENTS.md`, `CLAUDE.md` and `.dropwp/`. `AGENTS.md` lists the site's other post types and their taxonomies, so a folder for one can be added by hand.
7. Installs and starts the background service, then prints the folder path and one example to try.

Setup budget: one command, one browser click, two prompts, under two minutes.

Without a terminal (CI, cloud agents): set `DROPWP_SITE`, `DROPWP_USER` and `DROPWP_APP_PASSWORD`. Every command then works with no Keychain and no prompts, and `dropwp sync` runs as a one-off on any platform.

One folder connects to one site. Several folders can each connect to their own site.

## 5. Folder structure

```
folder/
  posts/post-title.md
  pages/page-title.md
  photos/photo-title.md        a custom post type the site has
  photos/photo-title.jpg       that post's main image
  photos/_defaults.md          settings for everything in photos/
  AGENTS.md
```

| In the folder | On the site |
|---|---|
| Top-level folder | Post type. `posts/` and `pages/` always work. Any other name must match a post type the site exposes through its REST API, by the type's name or its REST base. |
| Filename without extension | Slug. `Hello World.md` becomes `hello-world`. |
| `.md` file | One post of that type |
| Image with the same name as a `.md` file, side by side | That post's main image (section 6.2) |
| Image referenced from a Markdown file | Media attached to that post |
| Image with no `.md` | Nothing by default. Listed as `ignored` with a hint (section 6.2) |
| `_defaults.md` | Front matter applied to every file in that folder and below (section 6.3) |
| Subfolder | No meaning by default, so files can be organised freely. Two exceptions follow. |

Subfolder exceptions:

- Under `pages/` and any other hierarchical post type, a subfolder is the parent. `pages/about/team.md` is a child of `pages/about.md`, which must exist. A page named like its own folder (`pages/about/about.md`) is that folder's page.
- A folder can opt in to turning subfolders into terms, for example Series (section 6.3).

DropWP does not create post types or taxonomies. A top-level folder that matches no post type is reported as `unknown_type` with the valid names, and nothing in it is synced.

Ignored: anything starting with a dot or an underscore (so `_drafts/` is a safe place for working files), `AGENTS.md` and `CLAUDE.md`. Files at the top level of the folder are not synced; a Markdown file or image left there is listed as `ignored` with a hint to move it into a post type folder.

**Identity.** A post is identified by its type and slug, which means by its top-level folder and filename. Nothing is written into the user's files. Two files with the same slug under the same top-level folder are an error (`duplicate_slug`) and neither is synced until one is renamed.

## 6. File formats

### 6.1 Markdown

Optional YAML front matter. Every key is optional.

| Key | Meaning | Default |
|---|---|---|
| `title` | Post title | First `# heading` if it opens the file (then removed from the body), else the main image's embedded title, else the filename |
| `status` | `draft`, `publish`, `private` or `pending` | `draft` |
| `date` | Publish date. A future date with `status: publish` schedules the post. `date: image` uses the main image's capture date. | Set by WordPress |
| `categories`, `tags` | Lists of terms, created if missing | None |
| Any other taxonomy the post type has, by name, for example `series` | List of terms, created if missing | None |
| `excerpt` | Excerpt | None |
| `image` | Path to the post's main image, relative to the file, or `false` for none | The image with the same name as the file, if there is one |
| `image_placement` | Where the main image goes: `featured`, `content` or `both` | `featured` |
| `alt`, `caption` | Alt text and caption for the main image | The image's embedded description, else empty. `alt` uses the image's embedded alt text first, if it has one |

A key that is neither in this table nor a taxonomy of that post type produces a warning (`unknown_key`) and is otherwise ignored. Invalid YAML or an invalid value is an error for that file only.

The body is converted to core blocks: paragraph, heading, list (nested, ordered and unordered), quote, code, image, separator and table, with bold, italic, strikethrough, links and inline code. Block markup written into the file (a line starting `<!-- wp:` through its closing comment, outside a code fence) is sent exactly as written. Anything else, including other raw HTML, goes into an HTML block. Nothing ever produces a Classic block.

### 6.2 Photos

A photo is a post like any other: a Markdown file, with an image of the same name beside it.

```
photos/lake-sunrise.md
photos/lake-sunrise.jpg
```

- The Markdown file holds the title, alt text, caption, terms and any text. It can be empty.
- `image_placement` decides how the site receives the image: as the featured image, as an image block at the top of the content, or both. Sites differ, so this is normally set once for the folder in `_defaults.md`.
- A main image with no alt text raises a `missing_alt` warning.
- Supported: `.jpg`, `.jpeg`, `.png`, `.webp`, `.gif`.

An image with no Markdown file does nothing. It is not uploaded, and `dropwp status` lists it as `ignored` with the hint to add a `.md` of the same name. That list is an agent's to-do list: look at each image, write its Markdown file, and the post appears.

A folder can opt in to posting lone images with `lone_images: post` in `_defaults.md`. Each lone image is then treated as if an empty Markdown file sat beside it, with its title taken from the image's embedded title or its filename. Everything else comes from the folder defaults.

Adding a Markdown file of the same name later updates that same post, because the slug is the same. Its front matter overrides the folder defaults and the image is not uploaded again. Removing the Markdown file returns the post to the defaults.

DropWP does not generate descriptions in the MVP. An agent, or a person, writes the Markdown file.

### 6.3 Folder defaults

`_defaults.md` contains front matter only. Its values apply to every file in that folder and below. A `_defaults.md` in a deeper folder wins over a shallower one, and a file's own front matter wins over both. A value replaces the inherited value for the same key; lists are not merged.

Any front matter key except `title` and `image` can be a default. Two keys exist only here:

| Key | Meaning |
|---|---|
| `subfolders: <taxonomy>` | Each subfolder name becomes a term in that taxonomy, created if missing and added to the terms set in front matter. Nested folders become child terms where the taxonomy allows it. |
| `lone_images: post` | An image with no Markdown file becomes a post (section 6.2). |

Example, `photos/_defaults.md` for a photo site where each subfolder is a series:

```
---
status: publish
image_placement: both
date: image
subfolders: series
---
```

### 6.4 Images in Markdown

`![alt](relative/path.jpg)` uploads the file once, keyed by its content hash, and points the image block at the uploaded copy. Remote URLs are left alone. A missing file is an error for that post.

Each upload is given an attachment slug made from its content hash (`dropwp-…`). That is how DropWP finds an image it has already uploaded when its state is lost or an upload's answer never arrived. The file's name and URL on the site are unchanged.

## 7. Sync rules

### 7.1 When sync runs

The service syncs when the folder changes and once at start. It waits until the folder has been quiet for 2 seconds and until each changed file's size has stopped changing, so a large export is never uploaded half-written. `dropwp sync` runs one pass immediately and waits for it to finish.

### 7.2 Create and update

- A file with no matching post creates one.
- A file whose content changed updates the same post. Content means the file, its main image, the images it references and the defaults it inherits.
- Running sync twice with no changes does nothing.
- Before creating, DropWP looks for an existing post with that type and slug, so a retry after a network failure cannot create a duplicate.

### 7.3 Move and rename

- Moved to another subfolder, same filename: same post. Its parent, and any terms that come from the folder, are updated.
- Renamed, content unchanged: same post, new slug. WordPress redirects the old URL. A main image renamed to match moves with it.
- Renamed and edited in the same pass, or moved to a different post type: treated as a delete and a create.

### 7.4 Delete

- A deleted Markdown file moves its post to the trash. Nothing is ever permanently deleted. Uploaded media stays in the library.
- The exception is a photo in a folder with `lone_images: post` whose image is still there: the post stays and returns to the folder defaults.
- A deleted main image removes the image from the post. The post stays, unless it had no Markdown file, in which case it is trashed.
- If one pass would trash more than 5 posts, or a whole top-level folder is gone, or the folder is missing or empty, nothing is trashed. Those posts are marked `held` until the user runs `dropwp sync --allow-deletes` or puts the files back. Deleting the last file in the folder is therefore held too.

### 7.5 Conflicts

DropWP records each post's modified time, and a fingerprint of its title, content, status and excerpt, after it syncs. Before an update or a trash it checks both again. If the post changed on the site and the file changed too, DropWP touches neither, marks the file `conflict`, and sends a notification. `dropwp sync --force <path>` makes the folder win for that file or folder; `dropwp sync --from-site <path>` makes the site win. Both always need a path. There is no merge.

A post changed on the site whose file is unchanged is not a conflict: it is pulled into the file (section 14).

### 7.6 Ownership

DropWP only ever changes or trashes posts it created or adopted. Every other post on the site is left alone. Posts created in wp-admin appear in the folder only for post types brought in with `dropwp import`.

### 7.7 State

`.dropwp/state.json` maps each path to its post ID, content hash and last-seen modified time. It holds no secrets and is safe to commit.

If the state is lost, the next sync adopts existing posts by type and slug. An adopted post whose content matches is marked synced. One that differs is marked `conflict`. No duplicates are created.

### 7.8 Errors

A problem with one file never blocks the others. The service retries failed files on the next pass. The first failure, a conflict, or held deletions raise a macOS notification. Every change made to the site, and each problem the first time it appears, is logged to `dropwp.log` in the folder (trimmed past 512 KB). The service's own output, such as crashes, goes to `~/Library/Logs/DropWP/`.

## 8. Commands

| Command | Does |
|---|---|
| `dropwp connect <site> [folder]` | Setup (section 4). Safe to run again. |
| `dropwp status [path]` | Reports every file's state without contacting the site |
| `dropwp sync [path]` | Runs one pass now, both ways. Flags: `--dry-run`, `--force`, `--from-site`, `--allow-deletes` |
| `dropwp import [folder...]` | Brings a post type's existing posts into the folder and mirrors it from then on (section 14). Default: posts and pages |
| `dropwp pause` / `dropwp resume` | Stops and restarts background syncing. `sync` still works while paused |
| `dropwp info` | Shows the connected site, the post type folders and whether background sync is running |
| `dropwp watch` | Runs the watcher in the foreground. This is what the service runs |
| `dropwp disconnect` | Revokes the saved Application Password on the site, then removes the service and the Keychain entry. Leaves the folder and its posts untouched |

Every command takes `--json` and never prompts when its input is not a terminal. `--folder <path>` points a command at a DropWP folder other than the one it runs in.

`status` and `sync` return one object per file:

```json
{
  "path": "photos/Lake District/lake-sunrise.md",
  "state": "synced",
  "action": "create",
  "id": 123,
  "type": "photo",
  "status": "draft",
  "url": "https://example.com/?p=123",
  "edit_url": "https://example.com/wp-admin/post.php?post=123&action=edit",
  "warnings": [{ "code": "missing_alt", "message": "No alt text. Add `alt:` to lake-sunrise.md." }],
  "error": null
}
```

- `state`: `synced`, `pending`, `conflict`, `held`, `error`, `ignored`.
- `action`: `create`, `update`, `move`, `trash`, `pull` (the file was written from the site), `remove` (the post went from the site and its file was put aside), `none`. With `--dry-run` it is what would happen.
- `error`: `null`, or `{ "code", "message", "line" }`. Codes are stable. Messages say what to change.

Exit codes: `0` everything synced, `1` at least one file is in `error`, `conflict` or `held`, `2` not connected, authentication failed or the site is unreachable. With exit code `2` the JSON output is `{ "error": { "code", "message" } }`, plus `files` if the pass had started.

## 9. What makes it agent friendly

- **One file explains everything.** `connect` writes `AGENTS.md` (and a `CLAUDE.md` that points to it) with the folder rules, the front matter keys, the site's post types and taxonomies, the commands and the safety rules below. DropWP owns a marked section of it and rewrites that section on every sync, so it follows DropWP updates and the site's post types. Anything outside the markers is the person's and is never touched.
- **A closed loop.** Write a file, run `dropwp sync --json`, read back the state, the URL and any errors.
- **Look before publishing.** `dropwp sync --dry-run --json` shows exactly what a sync will do.
- **Safe defaults.** New files are drafts. Deletes go to the trash. Bulk deletes are held. Conflicts are never overwritten.
- **Batch work.** `dropwp pause`, edit many files, dry run, `dropwp sync`, `dropwp resume`.
- **No hidden identity.** The folder is the post type and the filename is the slug. There is no ID line to preserve.
- **Settings are files.** How a folder behaves is in its `_defaults.md`, where an agent can read and change it.
- **No secrets in reach.** Credentials live in the Keychain or the environment, never in the folder.
- **Runs anywhere.** With the three environment variables, `dropwp sync` works in CI or a cloud agent's container.

Rules `AGENTS.md` states for agents: do not edit `.dropwp/`; rename and edit in separate syncs; a new file is a draft unless it or its folder says `status: publish`; deleting a Markdown file trashes its post; to publish a photo, look at the image and write a Markdown file of the same name with `title`, `alt`, `caption` and terms.

## 10. Acceptance tests

Run against a local WordPress site that has a `photo` post type with a `series` taxonomy. All must pass before DropWP touches a real site.

Setup

1. On a machine with nothing configured, `connect` leaves a folder containing `posts/`, `pages/` and `AGENTS.md`, a running service, and `status --json` returning `[]` with exit code 0. Nothing was installed on the site.
2. On a site without Application Passwords, `connect` fails with the reason and creates nothing.
3. With the three environment variables set and no terminal, `sync` works without a browser or a prompt.
4. After setup, the password appears nowhere inside the folder.
5. `AGENTS.md` lists the `photo` post type and its `series` taxonomy.

Create and update

6. `posts/hello.md` creates one draft with slug `hello` and its title from the first heading. A second sync changes nothing.
7. `status: publish` publishes it, and the JSON has the live URL.
8. Editing the body updates the same post ID.
9. A Markdown fixture covering every supported element produces only named core blocks that the block editor loads without a validation warning.
10. Invalid front matter fails that file with a code, a message and a line number. Other files still sync.

Structure

11. `photos/x.md` creates a post of type `photo`. A top-level folder matching no post type reports `unknown_type` and creates nothing.
12. Front matter `categories`, `tags` and `series` assign terms, creating any that are missing.
13. Values in `_defaults.md` apply to every file in the folder and below. A file's own front matter wins. Changing a value in `_defaults.md` updates the posts that inherit it.
14. With `subfolders: series`, `photos/Lake District/x.md` gets the Series term "Lake District". Moving it to another subfolder keeps the ID and changes the term.
15. Without `subfolders`, a subfolder under `posts/` changes nothing about the post.
16. Renaming a file keeps the ID and changes the slug.
17. `pages/about/team.md` becomes a child of `about`. Without `pages/about.md` it is an error.
18. Two files with the same slug under one top-level folder both report `duplicate_slug` and create nothing.

Images

19. `photos/x.md` with `photos/x.jpg` creates one post, uploads the image once and sets it as the featured image. With no alt text there is a `missing_alt` warning.
20. `image_placement: content` puts an image block at the top of the content and sets no featured image. `both` does both.
21. `date: image` sets the post date to the image's EXIF capture date.
22. Editing the Markdown file does not upload the image again. Replacing the image uploads the new one and updates the same post.
23. A lone image is not uploaded and is listed as `ignored` with a hint. With `lone_images: post` in the folder's defaults, it becomes a post. Adding `x.md` afterwards updates the same post ID with the file's values and does not upload the image again.
24. An image referenced from Markdown uploads once, is linked in the post, and does not become a post of its own.
25. A file that is still growing is not uploaded until it is stable.

Safety

26. Deleting a Markdown file trashes its post and keeps the media.
27. Deleting 6 files at once, or removing the folder, trashes nothing and marks the posts `held`. `--allow-deletes` releases them.
28. A post edited in wp-admin after its last sync is not overwritten when its file changes. The file is marked `conflict`, and `sync --force <path>` makes the folder win.
29. A post that DropWP did not create or adopt is never changed, whatever happens in the folder.
30. With `state.json` deleted, the next sync adopts every post by slug and creates no duplicates.
31. A network failure in the middle of a sync leaves no duplicate posts or media after the next pass.

Agents

32. Every command accepts `--json`, matches the documented shape and returns the documented exit codes.
33. `sync --dry-run --json` reports exactly the actions the following real sync performs.
34. `pause` stops background publishing, `sync` still works, `resume` restores it.
35. A coding agent given only the folder and the task "publish a photo from this image" succeeds with no other instructions.

## 11. Decisions for James

My pick is first in each.

1. **Form:** CLI with a background service now, Mac app next. The alternative is a Mac app first, which is simpler for non-developers but needs an Apple Developer account and is less useful to agents.
2. **wp-admin edits:** ~~one-way sync that detects conflicts and refuses to overwrite.~~ Now pulled into the file when the file is unchanged, and a conflict only when both sides changed (section 14). The alternative is a plugin that locks synced posts, which adds an install step.
3. **Photo descriptions:** written by an agent as the photo's Markdown file. The alternative is built-in generation, which needs an API key at setup.
4. **Lone images:** do nothing until a Markdown file exists, with a per-folder opt-in to post them automatically. The alternative is posting every image everywhere, which publishes undescribed photos and guesses how the site wants them.
5. **Subfolders:** no meaning unless the folder opts in with `subfolders: <taxonomy>`. The alternative is subfolders always being categories, which only fits posts.
6. **New files:** drafts unless they or their folder say `status: publish`.
7. **Name:** DropWP, with `dropwp.app`.

## 12. Build notes

- **Language:** TypeScript on Node, published to npm. It runs on a Mac and in a cloud agent's Linux container from the same package, and the later Mac app can wrap it through the `--json` contract. Swift is the alternative if the Mac app should share code with the core.
- **Test site:** WordPress Playground or `wp-env`, with Application Passwords forced on through the `wp_is_application_passwords_available` filter, and a small test plugin registering the `photo` type and `series` taxonomy.
- **To verify while building:** that the service survives a Node upgrade; how WordPress normalises saved block markup (affects the adoption comparison in 7.7); whether a locally generated helper app can register a `dropwp://` callback so `connect` needs no paste. WordPress rejects plain `http://` callback URLs but accepts custom app schemes.
- **npm name:** `dropwp` returned "not found" through the npm proxy on this machine, so it looks free. Confirm against the public registry before publishing.

## 13. As built: version 0.1.0

Built on 27 November 2026 in TypeScript on Node 20. The command is `dropwp`; `npm link` in this folder installs it.

**Acceptance tests.** Tests 1 to 34 are automated in `test/acceptance.test.ts` and pass against a local WordPress 7.1 site (WordPress Playground). Test 1 uses the real Keychain and a real LaunchAgent, under test names, and removes both. Test 35 was run once with a fresh coding agent given only a connected folder and the task: it read `AGENTS.md`, moved the image into `photos/`, wrote the Markdown file and published the photo. Its feedback led to the `info` command, the hint on files left at the top level, and a clearer photo recipe in `AGENTS.md`.

**Block markup.** The fixture `test/fixtures/every-element.md` renders to markup that WordPress's own block validator (`@wordpress/blocks` 16.2) accepts with no invalid blocks. A unit test pins the output, so a change to the renderer has to be validated again with `test/tools/validate-blocks.cjs`.

**The "to verify" items from section 12.**

- The service survives a Node upgrade. Its launcher runs the recorded Node, and if that has gone it finds `node` and `dropwp` again through the login shell. Checked by pointing the launcher at a Node path that does not exist.
- WordPress stores block markup exactly as sent for a user who may post unfiltered HTML (administrators and editors on a single site). For other roles WordPress may filter the markup, so an adoption after lost state may report a conflict that `--force` resolves.
- A `dropwp://` callback for zero-paste connect was not attempted. It belongs with the Mac app.

**Known limits.**

- One slug per top-level folder, even for pages with different parents, so `pages/a/pricing.md` and `pages/b/pricing.md` cannot both exist.
- Files sync one at a time. A first sync of several hundred large photos will be slow.
- The service's own output in `~/Library/Logs/DropWP/` is not rotated (`dropwp.log` in the folder is).
- Post types a plugin keeps out of menus (`show_ui` or `show_in_nav_menus` off) are not offered as folders, even when viewable.
- Not tested: a folder inside `~/Documents`, `~/Desktop` or iCloud Drive, where macOS privacy rules may stop the background service reading it. Folders under `~/DropWP/`, as the README suggests, are outside them.
- The npm name `dropwp` is still unconfirmed on the public registry.

**Not yet done:** publishing to npm.

## 14. Two-way sync and import

Added on 28 November 2026.

**When the site is read.** Every pass starts by reading the site, then sends the folder's changes. The background service also runs a pass every minute when nothing in the folder changes (`DROPWP_POLL_MS`). For each post type with posts in the folder, DropWP lists the site's posts of that type (ID, slug, status and modified time, 100 per request) and compares them with the saved state. Only posts that changed are fetched in full.

**A post changed on the site.**

| Folder since last sync | Site since last sync | Result |
|---|---|---|
| Unchanged | Edited | Pulled: the file is rewritten (`action: pull`) |
| Edited | Edited | `conflict` (section 7.5), unless both now say the same |
| Unchanged | Trashed or deleted | The file and its same-named main image move to `.dropwp/trash/<time>/` (`action: remove`). The post is not restored |
| Deleted | Edited | `conflict`: the post is not trashed |

A pull changes only what differs, and keeps the file's own formatting where it can:

- Title, status, excerpt and terms are written to front matter. A value the file inherits from `_defaults.md` is left alone when the site agrees with it. A title that came from the opening `# heading` is changed there. A post filed only under the default category does not get `categories` written.
- A scheduled post gets `status: publish` and its `date`.
- The body is replaced only if the site's content differs from what the file produces. A main image placed in the content by `image_placement` stays in front matter, not the body. Images the file references keep their local paths.
- A new featured image is downloaded as the file's same-named image, replacing the old one (which is put aside); a removed one sets `image: false`. The download is recorded as already uploaded, so it is never sent back.
- A changed slug renames the file, and its same-named image, unless another file already has that name.

**Blocks to Markdown.** Each top-level block of the site's content is handled on its own. A paragraph, heading, list, quote, code, separator, table or image block is converted to Markdown, and the conversion is kept only if that Markdown turns back into exactly the same block; then the whole body is checked the same way. Every other block, and any that fails the check, is written as block markup and goes back exactly as it came. So for block content the file reproduces the post exactly. Classic editor content has no blocks: it is converted as well as it can be, the result carries a `converted` warning, and the next edit to the file saves the post as blocks.

**Import.** `dropwp import [folder...]` adds post types to the folder's mirror list (`mirror` in `.dropwp/state.json`) and runs a pass. Every post of those types that is not trashed, and not already in the folder, is written as `<folder>/<slug>.md` with `title` and `status` in front matter, then pulled as above. Child pages go in their parent's folder. A post whose slug is already taken by a file, or whose status a file cannot hold, is reported as `not_imported`. Import writes nothing to the site. Afterwards, new posts of mirrored types created on the site are imported on every pass.

**Acceptance tests.** In `test/acceptance.test.ts` under "Two-way sync":

36. Block markup written into a file reaches the site exactly as written.
37. A post edited on the site (title, status, tags, content with a columns block) is written into its unchanged file and nothing is sent back. Editing the file afterwards sends the columns back unchanged.
38. With both sides edited, the file is a conflict, and `--from-site <path>` makes the site win.
39. A post trashed on the site has its file put aside in `.dropwp/trash/` and stays trashed.
40. `import notes` brings in a block post with tags, excerpt and featured image, and a classic post, changes nothing on the site, skips a trashed note, keeps up with a new featured image chosen on the site, and brings in a note created afterwards.
41. `import guides` puts a child page in its parent's folder, and `--dry-run` writes nothing.

**Known limits.**

- Listing every post of a type each minute costs one request per 100 posts. A site with thousands of posts of a mirrored type makes dozens of requests a minute.
- Changes the site makes without changing a post's modified time (some plugins set terms directly) are not noticed until the post is next edited.
- A post's parent changed on the site is not pulled: the file stays where it is, and the next push sends its folder's parent back.
- Images inside imported content stay as links to the site's media library; only featured images are downloaded.
- Edits to a featured image's alt text or caption on the site are not pulled.
