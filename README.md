# DropWP

A folder on your Mac is your WordPress site's content. Save a Markdown file into it and it becomes a post.
Drop a photo beside it and that is the post's image. Edit a post in wp-admin and its file is updated. A background
service keeps the two in step. Nothing is installed on the site.

It runs on macOS: the password is kept in the Keychain and background sync is a LaunchAgent. On Linux or in CI,
`dropwp sync` works with the password in the environment (see below), without the background service.

Version 0.1.0, early but in daily use. [SPEC.md](SPEC.md) describes exactly how it behaves.

## Set up

Until it is published to npm, install it from source:

```
git clone https://github.com/jamesckemp/dropwp.git
cd dropwp
npm install
npm run build
npm link
```

Then, in the folder you want to sync, connect it to a site:

```
mkdir -p ~/DropWP/example.com && cd ~/DropWP/example.com
dropwp connect example.com
```

Or give the folder instead: `dropwp connect example.com ~/DropWP/example.com`. That asks for your WordPress
username, opens the site's "Authorise application" screen, and asks you to paste the password WordPress shows. The
password goes in the macOS Keychain. The folder gets `posts/`, `pages/` and `AGENTS.md`, and a background service
syncs it.

To bring the posts and pages already on the site into the folder:

```
dropwp import                  posts and pages
dropwp import photos           any other post type, by its folder name
```

Each post becomes a Markdown file, and its featured image is downloaded beside it. From then on, posts of those
types created on the site appear in the folder too. Import never changes anything on the site.

The site needs WordPress 5.6 or later, HTTPS, and Application Passwords left on (they are by default).

## Update

Pull and rebuild (`git pull && npm run build`), or once published, `npm update -g dropwp`. Nothing else: the
background service notices within a minute and restarts on the new version, and the next sync refreshes the
DropWP section of each folder's `AGENTS.md`. Notes you add outside that section are kept.

## Use

```
~/DropWP/example.com/
  posts/hello.md          a post
  pages/about.md          a page
  photos/lake.md          a post of a custom type the site has
  photos/lake.jpg         that post's main image
  photos/_defaults.md     settings for everything in photos/
  AGENTS.md               the rules, written for a coding agent
  dropwp.log              what DropWP changed on the site, and any problems
```

```markdown
---
title: Hello
status: publish
categories: [News]
---

The body, in Markdown.
```

New files are drafts until they say `status: publish`. Deleting a file moves its post to the trash.

Changes made on the site come back too, checked about once a minute. A post edited in wp-admin is written into its
file, as long as the file has not changed since the last sync. A post trashed on the site has its file moved to
`.dropwp/trash/`. A post edited in both places is a conflict, and neither side is overwritten until you choose:
`dropwp sync --force <path>` for the file, `dropwp sync --from-site <path>` for the site.

Blocks that Markdown cannot express, such as columns, buttons or a plugin's blocks, appear in the file as WordPress
block markup (`<!-- wp:columns -->` … `<!-- /wp:columns -->`) and go back to the site exactly as they are. You can
write block markup into a file yourself too. Classic editor posts are converted to Markdown as well as they can be,
and become blocks the next time their file is edited.

| Command | Does |
|---|---|
| `dropwp connect <site> [folder]` | Setup. Safe to run again |
| `dropwp status [path]` | Every file's state, without contacting the site |
| `dropwp sync [path]` | Syncs now, both ways. `--dry-run`, `--force <path>`, `--from-site <path>`, `--allow-deletes` |
| `dropwp import [folder...]` | Brings the site's existing posts into the folder (default: posts and pages). `--dry-run` |
| `dropwp pause` / `dropwp resume` | Stops and restarts background syncing |
| `dropwp info` | The connected site and whether background sync is running |
| `dropwp watch` | Syncs on every change, in the foreground |
| `dropwp disconnect` | Removes the service, and revokes and deletes the saved password |
| `dropwp completion zsh\|bash` | Prints the tab completion script. Add `eval "$(dropwp completion zsh)"` to `~/.zshrc` to use it |

Every command takes `--json`. The full rules are in the `AGENTS.md` that `connect` writes into the folder, and in
[SPEC.md](SPEC.md).

Without a terminal (CI, a cloud agent), set `DROPWP_SITE`, `DROPWP_USER` and `DROPWP_APP_PASSWORD` and run
`dropwp sync` in the folder. That works on Linux too.

## Develop

```
npm test                 builds, starts a local WordPress, runs every test (about 4 minutes)
npm run test:site        starts the test site on its own at http://127.0.0.1:9471
DROPWP_TEST_SITE=http://127.0.0.1:9471 npx vitest run    runs the tests against that site
```

The test site is WordPress Playground, so there is no Docker. `test/site/mu-plugins/dropwp-test.php` gives it a
`photo` post type with a `series` taxonomy, `note` and `guide` types for the import tests, and turns Application
Passwords on without HTTPS.

`test/acceptance.test.ts` holds the acceptance tests from SPEC.md section 10, under the same numbers. On a Mac,
test 1 saves a password in the Keychain under the service name `DropWP-test` and starts a real LaunchAgent, then
removes both.

The block markup DropWP writes is checked against WordPress's own block validator by
`test/tools/validate-blocks.cjs`. That needs about 500 MB of packages, so it is run by hand: the file says how.

| File | Holds |
|---|---|
| `src/scan.ts` | Reads the folder and works out what each file says the site should hold |
| `src/sync.ts` | Compares that with the saved state and the site, then creates, updates, moves and trashes |
| `src/markdown.ts`, `src/blocks.ts` | Markdown to block markup, with block markup in a file passed through |
| `src/tomarkdown.ts` | Block markup back to Markdown, keeping each block only if it converts back exactly |
| `src/fields.ts`, `src/frontmatter.ts` | Front matter parsing and validation |
| `src/wp.ts`, `src/site.ts` | The REST client, and the site's post types and taxonomies |
| `src/connect.ts`, `src/service.ts`, `src/watch.ts` | Setup, the LaunchAgent, and the watcher it runs |
| `src/agentsmd.ts` | The `AGENTS.md` written into each folder |

## Licence

GPL-2.0-or-later, like WordPress. See [LICENSE](LICENSE).
