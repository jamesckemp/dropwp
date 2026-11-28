// The acceptance tests from SPEC.md section 10, numbered as they are there.
// They run the real command against a local WordPress site with a `photo` post type and a `series` taxonomy.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CLI,
  FIXTURES,
  baseEnv,
  bySlug,
  credsEnv,
  dropwp,
  flakyProxy,
  getPost,
  jpeg,
  site,
  siteWithoutAppPasswords,
  sleep,
  status,
  sync,
  tmpFolder,
  uniq,
  uploadMedia,
  uploads,
  waitFor,
  wp,
  write,
} from './helpers.js';

const RESULT_KEYS = ['action', 'edit_url', 'error', 'id', 'path', 'state', 'status', 'type', 'url', 'warnings'];
const mac = process.platform === 'darwin';

describe('Setup', () => {
  it.skipIf(!mac)('1, 4, 5: connect leaves a working folder, a running service and no password in the folder', async () => {
    const s = site();
    const folder = path.join(tmpFolder('connect'), 'site');
    const pluginsBefore = (await wp<any[]>('GET', 'wp/v2/plugins')).length;
    // A password of its own, since disconnect revokes it and the other tests share theirs.
    const own = (await wp<{ password: string }>('POST', 'wp/v2/users/me/application-passwords', { name: uniq('DropWP') })).password;
    const signsIn = async (password: string) =>
      (await fetch(`${s.url}/wp-json/wp/v2/users/me`, { headers: { Authorization: `Basic ${Buffer.from(`${s.user}:${password}`).toString('base64')}` } })).status === 200;
    expect(await signsIn(own)).toBe(true);
    const connectEnv = baseEnv({ DROPWP_APP_PASSWORD: own, DROPWP_UPDATE_CHECK_MS: '1000' });
    const plain = baseEnv();

    try {
      const connected = await dropwp(path.dirname(folder), ['connect', s.url, folder, '--user', s.user, '--json', '--no-browser'], connectEnv);
      expect(connected.json, connected.stdout + connected.stderr).toMatchObject({ ok: true, user: s.user, service: 'running' });
      const root = connected.json.folder as string;

      // 1. The folder, the service, and an empty status with no credentials in the environment.
      for (const name of ['posts', 'pages', 'AGENTS.md', 'CLAUDE.md']) expect(fs.existsSync(path.join(root, name)), name).toBe(true);
      const first = await dropwp(root, ['status', '--json'], plain);
      expect(first.json).toEqual([]);
      expect(first.code).toBe(0);
      expect((await wp<any[]>('GET', 'wp/v2/plugins')).length).toBe(pluginsBefore);

      // The background service, started by connect, publishes a file with nobody running a command.
      const slug = uniq('from-service');
      write(root, `posts/${slug}.md`, '# Written while nobody was looking\n\nSynced by the background service.\n');
      const made = await waitFor(async () => (await bySlug('posts', slug))[0], 45_000);
      expect(made.status).toBe('draft');
      await waitFor(async () => fs.existsSync(path.join(root, 'dropwp.log')) && fs.readFileSync(path.join(root, 'dropwp.log'), 'utf8').includes(`synced create posts/${slug}.md`));

      // 4. The password is nowhere inside the folder.
      const walk = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((item) => (item.isDirectory() ? walk(path.join(dir, item.name)) : [path.join(dir, item.name)]));
      for (const file of walk(root)) expect(fs.readFileSync(file, 'utf8').includes(own), file).toBe(false);

      // 5. AGENTS.md names the photo post type and its series taxonomy.
      const agents = fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8');
      expect(agents).toMatch(/`photos\/`.*`photo`.*`series`/);
      // A plugin's internal type, viewable but kept out of menus, is not offered.
      expect(agents).not.toContain('`internals/`');

      // When DropWP is updated, the service restarts itself on the new version.
      const serviceLog = () => {
        const dir = connectEnv.DROPWP_LOG_DIR!;
        return fs.readdirSync(dir).map((name) => fs.readFileSync(path.join(dir, name), 'utf8')).join('');
      };
      const watching = () => (serviceLog().match(/Watching /g) ?? []).length;
      const before = watching();
      const now = new Date();
      fs.utimesSync(path.join(path.dirname(CLI), 'sync.js'), now, now);
      await waitFor(async () => serviceLog().includes('DropWP was updated') && watching() > before, 60_000, 1000);

      // Safe to run again, and it never overwrites what you add to AGENTS.md. With no folder given, it connects the current one.
      fs.appendFileSync(path.join(root, 'AGENTS.md'), '\nMy own note.\n');
      const again = await dropwp(root, ['connect', s.url, '--user', s.user, '--json', '--no-browser'], connectEnv);
      expect(again.json).toMatchObject({ ok: true, service: 'running', folder: root });
      expect(fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8')).toContain('My own note.');

      // disconnect removes the service and the saved password, and leaves the folder alone.
      const gone = await dropwp(root, ['disconnect', '--json'], plain);
      expect(gone.json).toMatchObject({ ok: true, service_removed: true, password_removed: true, password_revoked: true });
      expect(await signsIn(own)).toBe(false);
      expect(await signsIn(s.password)).toBe(true);
      expect(fs.existsSync(path.join(root, 'posts', `${slug}.md`))).toBe(true);
      const after = await dropwp(root, ['sync', '--json'], plain);
      expect(after.code).toBe(2);
      expect(after.json.error.code).toBe('not_connected');
    } finally {
      if (fs.existsSync(folder)) await dropwp(folder, ['disconnect', '--json'], plain);
    }
  });

  it('2: a site without Application Passwords fails with the reason and creates nothing', async () => {
    const fake = await siteWithoutAppPasswords();
    const folder = path.join(tmpFolder('nopass'), 'site');
    try {
      const run = await dropwp(path.dirname(folder), ['connect', fake.url, folder, '--user', 'someone', '--json', '--no-service'], baseEnv({ DROPWP_APP_PASSWORD: 'x' }));
      expect(run.code).toBe(2);
      expect(run.json.error.code).toBe('app_passwords_unavailable');
      expect(run.json.error.message).toMatch(/HTTPS/);
      expect(run.json.error.message).toMatch(/5\.6/);
      expect(fs.existsSync(folder)).toBe(false);
    } finally {
      await fake.close();
    }
  });

  it('connect in the home folder is refused before anything happens', async () => {
    const home = tmpFolder('home');
    const run = await dropwp(home, ['connect', 'http://127.0.0.1:1', '--user', 'someone', '--json', '--no-service'], baseEnv({ HOME: home, DROPWP_APP_PASSWORD: 'x' }));
    expect(run.code).toBe(2);
    expect(run.json.error.code).toBe('unsafe_folder');
    expect(fs.readdirSync(home)).toEqual([]);
  });

  it('dropwp.log in the folder records changes, and each problem once', async () => {
    const folder = tmpFolder();
    const slug = uniq('logged');
    write(folder, `posts/${slug}.md`, '# Logged\n\nBody.\n');
    write(folder, 'posts/broken.md', '---\ntitle: [unclosed\n---\n\nBody.\n');
    await sync(folder, '--dry-run');
    expect(fs.existsSync(path.join(folder, 'dropwp.log'))).toBe(false);
    await sync(folder);
    await sync(folder);
    const log = fs.readFileSync(path.join(folder, 'dropwp.log'), 'utf8');
    expect(log).toContain(`synced create posts/${slug}.md`);
    expect(log.match(/^\S+ error\b.*posts\/broken\.md/gm)).toHaveLength(1);
    expect((await status(folder)).files['dropwp.log']).toBeUndefined();
  });

  it('3: with the three environment variables and no terminal, sync works without a browser or a prompt', async () => {
    const folder = tmpFolder();
    const slug = uniq('env-only');
    write(folder, `posts/${slug}.md`, '# Env only\n\nNo terminal here.\n');
    const run = await sync(folder);
    expect(run.code, run.stdout + run.stderr).toBe(0);
    expect(run.files[`posts/${slug}.md`]).toMatchObject({ state: 'synced', action: 'create' });
  });
});

describe('Create and update', () => {
  it('6: a Markdown file creates one draft with its slug and its title from the first heading; a second sync changes nothing', async () => {
    const folder = tmpFolder();
    const slug = uniq('hello');
    write(folder, `posts/${slug}.md`, '# Hello from a folder\n\nFirst paragraph.\n');
    const first = await sync(folder);
    const result = first.files[`posts/${slug}.md`]!;
    expect(result).toMatchObject({ state: 'synced', action: 'create', type: 'post', status: 'draft' });

    const post = await getPost('posts', result.id!);
    expect(post.slug).toBe(slug);
    expect(post.status).toBe('draft');
    expect(post.title.raw).toBe('Hello from a folder');
    expect(post.content.raw).toBe('<!-- wp:paragraph -->\n<p>First paragraph.</p>\n<!-- /wp:paragraph -->');
    expect(await bySlug('posts', slug)).toHaveLength(1);

    const second = await sync(folder);
    expect(second.code).toBe(0);
    expect(second.files[`posts/${slug}.md`]).toMatchObject({ state: 'synced', action: 'none', id: result.id });
    expect((await getPost('posts', result.id!)).modified_gmt).toBe(post.modified_gmt);
  });

  it('7: status: publish publishes it, and the JSON has the live URL', async () => {
    const folder = tmpFolder();
    const slug = uniq('live');
    write(folder, `posts/${slug}.md`, '---\nstatus: publish\n---\n# Live post\n\nVisible to everyone.\n');
    const run = await sync(folder);
    const result = run.files[`posts/${slug}.md`]!;
    expect(result.status).toBe('publish');
    expect(result.url).toContain(slug);
    const page = await fetch(result.url!);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('Visible to everyone.');
  });

  it('8: editing the body updates the same post', async () => {
    const folder = tmpFolder();
    const slug = uniq('edit');
    write(folder, `posts/${slug}.md`, '# Title\n\nBefore.\n');
    const first = (await sync(folder)).files[`posts/${slug}.md`]!;
    write(folder, `posts/${slug}.md`, '# Title\n\nAfter.\n');
    const second = (await sync(folder)).files[`posts/${slug}.md`]!;
    expect(second).toMatchObject({ state: 'synced', action: 'update', id: first.id });
    expect((await getPost('posts', first.id!)).content.raw).toContain('<p>After.</p>');
  });

  it('9: every supported Markdown element becomes a named core block', async () => {
    const folder = tmpFolder();
    const slug = uniq('elements');
    write(folder, `posts/${slug}.md`, fs.readFileSync(path.join(FIXTURES, 'every-element.md')));
    write(folder, 'posts/img/local.jpg', jpeg());
    const result = (await sync(folder)).files[`posts/${slug}.md`]!;
    expect(result.state).toBe('synced');
    const raw: string = (await getPost('posts', result.id!)).content.raw;

    // Nothing sits outside a block: with the blocks removed, only whitespace is left.
    // (The editor's own validator is run over the same output by test/tools/validate-blocks.cjs.)
    const names = [...raw.matchAll(/<!-- wp:([a-z-]+)/g)].map((m) => m[1]);
    expect(new Set(names)).toEqual(new Set(['paragraph', 'heading', 'list', 'list-item', 'quote', 'code', 'separator', 'table', 'image', 'html', 'more']));
    let depth = 0;
    let outside = '';
    for (const part of raw.split(/(<!-- \/?wp:[^>]*-->)/)) {
      if (part.startsWith('<!-- wp:')) depth += part.endsWith('/-->') ? 0 : 1;
      else if (part.startsWith('<!-- /wp:')) depth -= 1;
      else if (depth === 0) outside += part;
    }
    expect(depth).toBe(0);
    expect(outside.trim()).toBe('');
    expect(raw).not.toContain('wp:freeform');
  });

  it('10: invalid front matter fails that file with a code, a message and a line; other files still sync', async () => {
    const folder = tmpFolder();
    const bad = uniq('bad');
    const worse = uniq('worse');
    const good = uniq('good');
    write(folder, `posts/${bad}.md`, '---\ntitle: Fine\nstatus: live\n---\nBody\n');
    write(folder, `posts/${worse}.md`, '---\ntitle: "unclosed\ntags: [a\n---\nBody\n');
    write(folder, `posts/${good}.md`, '# Good\n\nBody\n');
    const run = await sync(folder);
    expect(run.code).toBe(1);
    expect(run.files[`posts/${bad}.md`]).toMatchObject({ state: 'error', id: null, error: { code: 'invalid_value', line: 3 } });
    expect(run.files[`posts/${bad}.md`]!.error!.message).toMatch(/draft, publish, private, pending/);
    expect(run.files[`posts/${worse}.md`]).toMatchObject({ state: 'error', error: { code: 'invalid_front_matter' } });
    expect(run.files[`posts/${worse}.md`]!.error!.line).toBeGreaterThan(1);
    expect(run.files[`posts/${good}.md`]).toMatchObject({ state: 'synced', action: 'create' });
    expect(await bySlug('posts', bad)).toHaveLength(0);
  });
});

describe('Structure', () => {
  it('11: a top-level folder is a post type, and an unknown one creates nothing', async () => {
    const folder = tmpFolder();
    const slug = uniq('typed');
    write(folder, `photos/${slug}.md`, '# A photo post\n');
    write(folder, `recipes/${slug}.md`, '# Not a type here\n');
    write(folder, `secret/${slug}.md`, '# A type hidden from the REST API\n');
    write(folder, `_notes/${slug}.md`, '# Ignored on purpose\n');
    write(folder, 'README.md', 'A file at the top level is ignored.\n');
    write(folder, 'stray-post.md', '# Dropped beside the folders instead of inside one\n');
    const run = await sync(folder);
    expect(run.code).toBe(1);
    expect(run.files[`photos/${slug}.md`]).toMatchObject({ state: 'synced', type: 'photo' });
    expect((await bySlug('photos', slug))[0].type).toBe('photo');
    expect(run.files['recipes/']).toMatchObject({ state: 'error', error: { code: 'unknown_type' } });
    expect(run.files['recipes/']!.error!.message).toMatch(/posts, pages, photos/);
    expect(run.files['secret/']).toMatchObject({ state: 'error', error: { code: 'unknown_type' } });
    // A post left at the top level is not synced, and says where it should go.
    expect(run.files['stray-post.md']).toMatchObject({ state: 'ignored', id: null });
    expect(run.files['stray-post.md']!.warnings[0]!.message).toMatch(/posts\/, pages\/, photos\//);
    expect(Object.keys(run.files).sort()).toEqual([`photos/${slug}.md`, 'recipes/', 'secret/', 'stray-post.md']);
    expect(await bySlug('posts', slug)).toHaveLength(0);
  });

  it('12: front matter assigns categories, tags and custom taxonomy terms, creating any that are missing', async () => {
    const folder = tmpFolder();
    const slug = uniq('terms');
    const cat = uniq('Cat');
    const tagA = uniq('Tag A');
    const tagB = uniq('Tag B');
    const series = uniq('Series');
    write(folder, `posts/${slug}.md`, `---\ncategories: [${cat}]\ntags:\n  - ${tagA}\n  - ${tagB}\n---\n# Terms\n`);
    write(folder, `photos/${slug}.md`, `---\nseries: ${series}\n---\n# Photo terms\n`);
    const run = await sync(folder);
    const post = await getPost('posts', run.files[`posts/${slug}.md`]!.id!);
    const photo = await getPost('photos', run.files[`photos/${slug}.md`]!.id!);
    const names = async (base: string, ids: number[]) => Promise.all(ids.map(async (id) => (await wp('GET', `wp/v2/${base}/${id}`)).name));
    expect(await names('categories', post.categories)).toEqual([cat]);
    expect((await names('tags', post.tags)).sort()).toEqual([tagA, tagB].sort());
    expect(await names('series', photo.series)).toEqual([series]);

    // A key that is not a taxonomy of the type is a warning, not an error.
    write(folder, `posts/${slug}.md`, `---\ncategories: [${cat}]\nseries: Nope\n---\n# Terms\n`);
    const second = await sync(folder);
    expect(second.files[`posts/${slug}.md`]).toMatchObject({ state: 'synced', action: 'update' });
    expect(second.files[`posts/${slug}.md`]!.warnings.map((w) => w.code)).toContain('unknown_key');
    expect((await getPost('posts', post.id)).tags).toEqual([]);
  });

  it('13: _defaults.md applies to a folder and below, a file wins over it, and changing it updates the posts that inherit it', async () => {
    const folder = tmpFolder();
    const [a, b, c] = [uniq('inherits'), uniq('deeper'), uniq('overrides')];
    const tag = uniq('Shared');
    write(folder, 'posts/news/_defaults.md', `---\nstatus: publish\ntags: [${tag}]\n---\n`);
    write(folder, `posts/news/${a}.md`, '# A\n');
    write(folder, `posts/news/2026/${b}.md`, '# B\n');
    write(folder, `posts/news/${c}.md`, '---\nstatus: draft\ntags: []\n---\n# C\n');
    write(folder, `posts/${uniq('outside')}.md`, '# Outside the folder with defaults\n');
    const first = await sync(folder);
    expect(first.files[`posts/news/${a}.md`]!.status).toBe('publish');
    expect(first.files[`posts/news/2026/${b}.md`]!.status).toBe('publish');
    expect(first.files[`posts/news/${c}.md`]!.status).toBe('draft');
    expect(Object.values(first.files).find((file) => file.path.includes('outside'))!.status).toBe('draft');
    expect((await getPost('posts', first.files[`posts/news/${a}.md`]!.id!)).tags).toHaveLength(1);
    expect((await getPost('posts', first.files[`posts/news/${c}.md`]!.id!)).tags).toHaveLength(0);

    write(folder, 'posts/news/_defaults.md', `---\nstatus: private\ntags: [${tag}]\n---\n`);
    const second = await sync(folder);
    expect(second.files[`posts/news/${a}.md`]).toMatchObject({ action: 'update', status: 'private', id: first.files[`posts/news/${a}.md`]!.id });
    expect(second.files[`posts/news/2026/${b}.md`]).toMatchObject({ action: 'update', status: 'private' });
    expect(second.files[`posts/news/${c}.md`]).toMatchObject({ action: 'none', status: 'draft' });
  });

  it('14: with subfolders: series, a subfolder is a Series term, and moving the file keeps the post and changes the term', async () => {
    const folder = tmpFolder();
    const slug = uniq('in-series');
    const [lakes, coast] = [uniq('Lake District'), uniq('Coast')];
    write(folder, 'photos/_defaults.md', '---\nsubfolders: series\n---\n');
    write(folder, `photos/${lakes}/${slug}.md`, '# In a series\n');
    const first = (await sync(folder)).files[`photos/${lakes}/${slug}.md`]!;
    const termName = async (id: number) => (await wp('GET', `wp/v2/series/${id}`)).name;
    const before = await getPost('photos', first.id!);
    expect(await Promise.all(before.series.map(termName))).toEqual([lakes]);

    fs.mkdirSync(path.join(folder, 'photos', coast));
    fs.renameSync(path.join(folder, 'photos', lakes, `${slug}.md`), path.join(folder, 'photos', coast, `${slug}.md`));
    const second = (await sync(folder)).files[`photos/${coast}/${slug}.md`]!;
    expect(second).toMatchObject({ state: 'synced', action: 'move', id: first.id });
    expect(await Promise.all((await getPost('photos', first.id!)).series.map(termName))).toEqual([coast]);
    expect(await bySlug('photos', slug)).toHaveLength(1);
  });

  it('15: without subfolders, a subfolder under posts/ changes nothing about the post', async () => {
    const folder = tmpFolder();
    const slug = uniq('filed');
    write(folder, `posts/${slug}.md`, '# Filed away\n');
    const first = (await sync(folder)).files[`posts/${slug}.md`]!;
    const before = await getPost('posts', first.id!);
    fs.mkdirSync(path.join(folder, 'posts', '2026', 'drafts'), { recursive: true });
    fs.renameSync(path.join(folder, 'posts', `${slug}.md`), path.join(folder, 'posts', '2026', 'drafts', `${slug}.md`));
    const run = await sync(folder);
    expect(run.files[`posts/2026/drafts/${slug}.md`]).toMatchObject({ state: 'synced', action: 'none', id: first.id });
    expect(Object.keys(run.files)).toEqual([`posts/2026/drafts/${slug}.md`]);
    const after = await getPost('posts', first.id!);
    expect(after.modified_gmt).toBe(before.modified_gmt);
    expect(after.categories).toEqual(before.categories);
  });

  it('16: renaming a file keeps the post and changes the slug', async () => {
    const folder = tmpFolder();
    const [from, to] = [uniq('old-name'), uniq('new-name')];
    write(folder, `posts/${from}.md`, '---\ntitle: Stays the same\n---\nBody.\n');
    const first = (await sync(folder)).files[`posts/${from}.md`]!;
    fs.renameSync(path.join(folder, 'posts', `${from}.md`), path.join(folder, 'posts', `${to}.md`));
    const run = await sync(folder);
    expect(run.files[`posts/${to}.md`]).toMatchObject({ state: 'synced', action: 'move', id: first.id });
    expect(Object.keys(run.files)).toEqual([`posts/${to}.md`]);
    expect((await getPost('posts', first.id!)).slug).toBe(to);
    expect(await bySlug('posts', from)).toHaveLength(0);
  });

  it('17: a page in a subfolder is a child of the page that folder is named after, and an error without it', async () => {
    const folder = tmpFolder();
    const [about, team, orphan] = [uniq('about'), uniq('team'), uniq('orphan')];
    write(folder, `pages/${about}.md`, '# About\n');
    write(folder, `pages/${about}/${team}.md`, '# Team\n');
    write(folder, `pages/nowhere/${orphan}.md`, '# Orphan\n');
    const run = await sync(folder);
    expect(run.code).toBe(1);
    const parent = run.files[`pages/${about}.md`]!;
    const child = run.files[`pages/${about}/${team}.md`]!;
    expect((await getPost('pages', child.id!)).parent).toBe(parent.id);
    expect(run.files[`pages/nowhere/${orphan}.md`]).toMatchObject({ state: 'error', id: null, error: { code: 'missing_parent' } });
    expect(run.files[`pages/nowhere/${orphan}.md`]!.error!.message).toContain('pages/nowhere.md');
    expect(await bySlug('pages', orphan)).toHaveLength(0);
  });

  it('18: two files with the same slug under one top-level folder both report duplicate_slug and create nothing', async () => {
    const folder = tmpFolder();
    const slug = uniq('twice');
    write(folder, `posts/${slug}.md`, '# One\n');
    write(folder, `posts/archive/${slug}.md`, '# Two\n');
    const run = await sync(folder);
    expect(run.code).toBe(1);
    expect(run.files[`posts/${slug}.md`]).toMatchObject({ state: 'error', error: { code: 'duplicate_slug' } });
    expect(run.files[`posts/archive/${slug}.md`]).toMatchObject({ state: 'error', error: { code: 'duplicate_slug' } });
    expect(await bySlug('posts', slug)).toHaveLength(0);
  });
});

describe('Images', () => {
  it('19: a Markdown file with a same-named image creates one post with that image featured, uploaded once', async () => {
    const folder = tmpFolder();
    const slug = uniq('featured');
    const image = jpeg();
    write(folder, `photos/${slug}.md`, '# Featured\n');
    write(folder, `photos/${slug}.jpg`, image);
    const run = await sync(folder);
    const result = run.files[`photos/${slug}.md`]!;
    expect(Object.keys(run.files)).toEqual([`photos/${slug}.md`]);
    expect(result.warnings.map((w) => w.code)).toEqual(['missing_alt']);
    const media = await uploads(image);
    expect(media).toHaveLength(1);
    const post = await getPost('photos', result.id!);
    expect(post.featured_media).toBe(media[0].id);
    expect(media[0].post).toBe(post.id);
    expect(post.content.raw).toBe('');
    expect(await bySlug('photos', slug)).toHaveLength(1);

    // With alt text, the warning goes and the attachment carries it.
    write(folder, `photos/${slug}.md`, '---\nalt: A described picture\ncaption: Somewhere, sometime\n---\n# Featured\n');
    const second = (await sync(folder)).files[`photos/${slug}.md`]!;
    expect(second.warnings).toEqual([]);
    const described = (await uploads(image))[0];
    expect(described.alt_text).toBe('A described picture');
    expect(described.caption.raw).toBe('Somewhere, sometime');
  });

  it('20: image_placement decides between the featured image, an image block, or both', async () => {
    const folder = tmpFolder();
    const [inContent, both] = [uniq('in-content'), uniq('both')];
    const [imageA, imageB] = [jpeg(), jpeg()];
    write(folder, `photos/${inContent}.md`, '---\nimage_placement: content\nalt: Alt A\ncaption: Caption A\n---\nText below the image.\n');
    write(folder, `photos/${inContent}.jpg`, imageA);
    write(folder, `photos/${both}.md`, '---\nimage_placement: both\nalt: Alt B\n---\n');
    write(folder, `photos/${both}.jpg`, imageB);
    const run = await sync(folder);

    const a = await getPost('photos', run.files[`photos/${inContent}.md`]!.id!);
    const mediaA = (await uploads(imageA))[0];
    expect(a.featured_media).toBe(0);
    expect(a.content.raw.startsWith(`<!-- wp:image {"id":${mediaA.id},`)).toBe(true);
    expect(a.content.raw).toContain('alt="Alt A"');
    expect(a.content.raw).toContain('<figcaption class="wp-element-caption">Caption A</figcaption>');
    expect(a.content.raw).toContain('<p>Text below the image.</p>');

    const b = await getPost('photos', run.files[`photos/${both}.md`]!.id!);
    const mediaB = (await uploads(imageB))[0];
    expect(b.featured_media).toBe(mediaB.id);
    expect(b.content.raw).toContain(`wp-image-${mediaB.id}`);
  });

  it("21: date: image sets the post date to the image's capture date", async () => {
    const folder = tmpFolder();
    const slug = uniq('dated');
    write(folder, `photos/${slug}.md`, '---\ndate: image\nstatus: publish\n---\n');
    write(folder, `photos/${slug}.jpg`, jpeg('tagged'));
    const result = (await sync(folder)).files[`photos/${slug}.md`]!;
    const post = await getPost('photos', result.id!);
    expect(post.date).toBe('2024-05-01T06:30:00');
    // The embedded title and description fill in what the file leaves out.
    expect(post.title.raw).toBe('Lake sunrise');
    expect(result.warnings).toEqual([]);
    expect((await fetch(result.url!)).status).toBe(200);
  });

  it('22: editing the Markdown does not upload the image again; replacing the image uploads the new one to the same post', async () => {
    const folder = tmpFolder();
    const slug = uniq('replace');
    const [first, replacement] = [jpeg(), jpeg()];
    write(folder, `photos/${slug}.md`, '---\nalt: One\n---\n# Replace me\n');
    write(folder, `photos/${slug}.jpg`, first);
    const created = (await sync(folder)).files[`photos/${slug}.md`]!;
    const firstId = (await uploads(first))[0].id;
    const mediaTotal = async () => Number((await fetch(`${site().url}/wp-json/wp/v2/media?per_page=1`)).headers.get('x-wp-total'));
    const total = await mediaTotal();

    write(folder, `photos/${slug}.md`, '---\nalt: One\n---\n# Replace me\n\nNow with words.\n');
    const edited = (await sync(folder)).files[`photos/${slug}.md`]!;
    expect(edited).toMatchObject({ action: 'update', id: created.id });
    expect(await mediaTotal()).toBe(total);
    expect((await getPost('photos', created.id!)).featured_media).toBe(firstId);

    write(folder, `photos/${slug}.jpg`, replacement);
    const replaced = (await sync(folder)).files[`photos/${slug}.md`]!;
    expect(replaced).toMatchObject({ action: 'update', id: created.id });
    const newMedia = await uploads(replacement);
    expect(newMedia).toHaveLength(1);
    expect(await mediaTotal()).toBe(total + 1);
    expect((await getPost('photos', created.id!)).featured_media).toBe(newMedia[0].id);
  });

  it('23: a lone image is ignored with a hint, becomes a post with lone_images: post, and a Markdown file added later updates that post', async () => {
    const folder = tmpFolder();
    const slug = uniq('lone');
    const image = jpeg('tagged');
    write(folder, `photos/${slug}.jpg`, image);
    const ignored = await sync(folder);
    expect(ignored.code).toBe(0);
    expect(ignored.files[`photos/${slug}.jpg`]).toMatchObject({ state: 'ignored', action: 'none', id: null });
    expect(ignored.files[`photos/${slug}.jpg`]!.warnings[0]!.message).toContain(`${slug}.md`);
    expect(await uploads(image)).toHaveLength(0);
    expect(await bySlug('photos', slug)).toHaveLength(0);

    write(folder, 'photos/_defaults.md', '---\nlone_images: post\nstatus: publish\nimage_placement: both\ndate: image\n---\n');
    const posted = (await sync(folder)).files[`photos/${slug}.jpg`]!;
    expect(posted).toMatchObject({ state: 'synced', action: 'create', type: 'photo', status: 'publish' });
    const media = await uploads(image);
    expect(media).toHaveLength(1);
    const post = await getPost('photos', posted.id!);
    expect(post.title.raw).toBe('Lake sunrise');
    expect(post.date).toBe('2024-05-01T06:30:00');
    expect(post.featured_media).toBe(media[0].id);
    expect(post.content.raw).toContain('alt="Mist over the lake at dawn"');

    // The Markdown file arrives afterwards: same post, its values win, the rest still comes from the defaults.
    write(folder, `photos/${slug}.md`, '---\ntitle: Derwentwater at dawn\nalt: A still lake under mist\nstatus: draft\n---\nA few words about it.\n');
    const run = await sync(folder);
    expect(Object.keys(run.files)).toEqual([`photos/${slug}.md`]);
    expect(run.files[`photos/${slug}.md`]).toMatchObject({ state: 'synced', id: posted.id, status: 'draft' });
    expect(await uploads(image)).toHaveLength(1);
    const updated = await getPost('photos', posted.id!);
    expect(updated.title.raw).toBe('Derwentwater at dawn');
    expect(updated.content.raw).toContain('alt="A still lake under mist"');
    expect(updated.content.raw).toContain('<p>A few words about it.</p>');
    expect(updated.featured_media).toBe(media[0].id);
    expect(updated.date).toBe('2024-05-01T06:30:00');

    // Removing the Markdown file returns the post to the defaults instead of trashing it.
    fs.rmSync(path.join(folder, 'photos', `${slug}.md`));
    const back = (await sync(folder)).files[`photos/${slug}.jpg`]!;
    expect(back).toMatchObject({ state: 'synced', id: posted.id, status: 'publish' });
    expect((await getPost('photos', posted.id!)).title.raw).toBe('Lake sunrise');
  });

  it('24: an image referenced from Markdown uploads once, is linked in the post, and is not a post of its own', async () => {
    const folder = tmpFolder();
    const [one, two] = [uniq('refers'), uniq('also-refers')];
    const chart = jpeg();
    write(folder, 'posts/img/chart.jpg', chart);
    write(folder, `posts/${one}.md`, '# One\n\n![A chart](img/chart.jpg "Figure 1")\n\nAnd a remote one: ![Remote](https://example.com/x.png)\n');
    write(folder, `posts/${two}.md`, '# Two\n\n![The same chart](img/chart.jpg)\n');
    const run = await sync(folder);
    expect(Object.keys(run.files).sort()).toEqual([`posts/${one}.md`, `posts/${two}.md`].sort());
    const media = await uploads(chart);
    expect(media).toHaveLength(1);
    const post = await getPost('posts', run.files[`posts/${one}.md`]!.id!);
    expect(post.content.raw).toContain(`<!-- wp:image {"id":${media[0].id},`);
    expect(post.content.raw).toContain(`src="${media[0].source_url}" alt="A chart"`);
    expect(post.content.raw).toContain('<figcaption class="wp-element-caption">Figure 1</figcaption>');
    expect(post.content.raw).toContain('src="https://example.com/x.png"');
    expect(post.featured_media).toBe(0);

    // A missing file is an error for that post only.
    write(folder, `posts/${two}.md`, '# Two\n\n![Gone](img/missing.jpg)\n');
    const second = await sync(folder);
    expect(second.files[`posts/${two}.md`]).toMatchObject({ state: 'error', error: { code: 'missing_image', line: 3 } });
    expect(second.files[`posts/${one}.md`]).toMatchObject({ state: 'synced' });
  });

  it('25: a file that is still growing is not uploaded until it is stable', async () => {
    const folder = tmpFolder();
    const slug = uniq('growing');
    const image = jpeg();
    const file = path.join(folder, 'photos', `${slug}.jpg`);
    write(folder, `photos/${slug}.md`, '---\nalt: Still arriving\n---\n');
    write(folder, `photos/${slug}.jpg`, image.subarray(0, 100));

    // Something is still writing the image, a little at a time.
    let offset = 100;
    const writer = setInterval(() => {
      if (offset >= image.length) return;
      const next = Math.min(offset + 20, image.length - 1);
      fs.appendFileSync(file, image.subarray(offset, next));
      offset = next;
    }, 100);
    try {
      const during = await sync(folder);
      expect(during.files[`photos/${slug}.md`]).toMatchObject({ state: 'pending', action: 'create', id: null });
      expect(during.files[`photos/${slug}.md`]!.warnings.map((w) => w.code)).toContain('still_writing');
      expect(await bySlug('photos', slug)).toHaveLength(0);
    } finally {
      clearInterval(writer);
    }
    fs.writeFileSync(file, image);
    const after = await sync(folder);
    expect(after.files[`photos/${slug}.md`]).toMatchObject({ state: 'synced', action: 'create' });
    expect(await uploads(image)).toHaveLength(1);
  });
});

describe('Safety', () => {
  it('26: deleting a Markdown file trashes its post and keeps the media', async () => {
    const folder = tmpFolder();
    const slug = uniq('to-trash');
    const image = jpeg();
    write(folder, `photos/${slug}.md`, '---\nalt: Soon gone\n---\n');
    write(folder, `photos/${slug}.jpg`, image);
    const stays = uniq('stays');
    write(folder, `posts/${stays}.md`, '# Stays\n');
    const created = (await sync(folder)).files[`photos/${slug}.md`]!;
    fs.rmSync(path.join(folder, 'photos', `${slug}.md`));
    fs.rmSync(path.join(folder, 'photos', `${slug}.jpg`));
    const run = await sync(folder);
    expect(run.code).toBe(0);
    expect(run.files[`photos/${slug}.md`]).toMatchObject({ state: 'synced', action: 'trash', id: created.id, status: 'trash' });
    expect((await getPost('photos', created.id!)).status).toBe('trash');
    expect(await uploads(image)).toHaveLength(1);
    expect(Object.keys((await sync(folder)).files)).toEqual([`posts/${stays}.md`]);

    // Deleting the last file in the folder is held: an empty folder is more often a mistake than a decision.
    fs.rmSync(path.join(folder, 'posts', `${stays}.md`));
    const last = await sync(folder);
    expect(last.code).toBe(1);
    expect(last.files[`posts/${stays}.md`]).toMatchObject({ state: 'held', action: 'trash' });
  });

  it('27: deleting 6 files at once, or a whole folder, trashes nothing until --allow-deletes', async () => {
    const folder = tmpFolder();
    const slugs = Array.from({ length: 6 }, (_, i) => uniq(`bulk-${i}`));
    for (const slug of slugs) write(folder, `posts/${slug}.md`, `# ${slug}\n`);
    const keep = uniq('keeper');
    write(folder, `posts/${keep}.md`, '# Keeper\n');
    const created = await sync(folder);
    for (const slug of slugs) fs.rmSync(path.join(folder, 'posts', `${slug}.md`));

    const held = await sync(folder);
    expect(held.code).toBe(1);
    for (const slug of slugs) {
      expect(held.files[`posts/${slug}.md`]).toMatchObject({ state: 'held', action: 'trash' });
      expect((await getPost('posts', created.files[`posts/${slug}.md`]!.id!)).status).toBe('draft');
    }
    expect((await status(folder)).files[`posts/${slugs[0]}.md`]).toMatchObject({ state: 'held' });

    // Putting one back releases it; the rest stay held even though five are left.
    write(folder, `posts/${slugs[0]}.md`, `# ${slugs[0]}\n`);
    const partial = await sync(folder);
    expect(partial.files[`posts/${slugs[0]}.md`]).toMatchObject({ state: 'synced', action: 'none' });
    expect(partial.files[`posts/${slugs[1]}.md`]).toMatchObject({ state: 'held' });

    const released = await sync(folder, '--allow-deletes');
    expect(released.code).toBe(0);
    for (const slug of slugs.slice(1)) {
      expect(released.files[`posts/${slug}.md`]).toMatchObject({ state: 'synced', action: 'trash' });
      expect((await getPost('posts', created.files[`posts/${slug}.md`]!.id!)).status).toBe('trash');
    }
    expect((await getPost('posts', created.files[`posts/${keep}.md`]!.id!)).status).toBe('draft');

    // Removing a whole folder holds its posts too, however few there are.
    const other = tmpFolder();
    const lone = uniq('page');
    write(other, `pages/${lone}.md`, '# Page\n');
    write(other, `posts/${uniq('stays')}.md`, '# Stays\n');
    const page = (await sync(other)).files[`pages/${lone}.md`]!;
    fs.rmSync(path.join(other, 'pages'), { recursive: true });
    expect((await sync(other)).files[`pages/${lone}.md`]).toMatchObject({ state: 'held', action: 'trash' });
    fs.rmSync(path.join(other, 'posts'), { recursive: true });
    const empty = await sync(other);
    expect(Object.values(empty.files).every((file) => file.state === 'held')).toBe(true);
    expect((await getPost('pages', page.id!)).status).toBe('draft');
  });

  it('28: a post edited in wp-admin and in its file is not overwritten; the file is marked conflict, and --force makes the folder win', async () => {
    const folder = tmpFolder();
    const slug = uniq('contested');
    write(folder, `posts/${slug}.md`, '# Contested\n\nFrom the folder.\n');
    const created = (await sync(folder)).files[`posts/${slug}.md`]!;
    const edited = '<!-- wp:paragraph -->\n<p>Edited in wp-admin.</p>\n<!-- /wp:paragraph -->';
    await wp('POST', `wp/v2/posts/${created.id}`, { content: edited });
    // Edited in the folder too, before the site's change was pulled: both sides changed.
    write(folder, `posts/${slug}.md`, '# Contested\n\nFrom the folder, again.\n');
    const conflict = await sync(folder);
    expect(conflict.code).toBe(1);
    expect(conflict.files[`posts/${slug}.md`]).toMatchObject({ state: 'conflict', action: 'none', id: created.id, error: { code: 'edited_on_site' } });
    expect(conflict.files[`posts/${slug}.md`]!.error!.message).toContain(`dropwp sync --force posts/${slug}.md`);
    expect(conflict.files[`posts/${slug}.md`]!.error!.message).toContain(`dropwp sync --from-site posts/${slug}.md`);
    expect(fs.readFileSync(path.join(folder, 'posts', `${slug}.md`), 'utf8')).toContain('From the folder, again.');
    expect((await getPost('posts', created.id!)).content.raw).toBe(edited);
    const offline = await status(folder);
    expect(offline.code).toBe(1);
    expect(offline.files[`posts/${slug}.md`]).toMatchObject({ state: 'conflict' });

    // --force needs a path, so it cannot be applied to everything by accident.
    const careless = await sync(folder, '--force');
    expect(careless.code).toBe(2);
    expect(careless.json.error.code).toBe('usage');

    const forced = await sync(folder, '--force', `posts/${slug}.md`);
    expect(forced.code).toBe(0);
    expect(forced.files[`posts/${slug}.md`]).toMatchObject({ state: 'synced', action: 'update', id: created.id });
    expect((await getPost('posts', created.id!)).content.raw).toContain('From the folder, again.');
    expect((await status(folder)).files[`posts/${slug}.md`]).toMatchObject({ state: 'synced' });
  });

  it('29: a post that DropWP did not create or adopt is never changed', async () => {
    const folder = tmpFolder();
    const slug = uniq('not-mine');
    const theirs = await wp('POST', 'wp/v2/posts', { title: 'Made in wp-admin', slug, status: 'publish', content: '<!-- wp:paragraph -->\n<p>Theirs.</p>\n<!-- /wp:paragraph -->' });
    const bystander = await wp('POST', 'wp/v2/posts', { title: 'Bystander', slug: uniq('bystander'), status: 'publish', content: 'Untouched.' });

    write(folder, `posts/${slug}.md`, '# Mine\n\nFrom the folder.\n');
    const run = await sync(folder);
    expect(run.code).toBe(1);
    expect(run.files[`posts/${slug}.md`]).toMatchObject({ state: 'conflict', id: null, error: { code: 'exists_on_site' } });

    fs.rmSync(path.join(folder, 'posts', `${slug}.md`));
    expect((await sync(folder)).json).toEqual([]);
    fs.rmSync(path.join(folder, 'posts'), { recursive: true });
    await sync(folder, '--allow-deletes');

    for (const original of [theirs, bystander]) {
      const now = await getPost('posts', original.id);
      expect(now.status).toBe('publish');
      expect(now.modified_gmt).toBe(original.modified_gmt);
      expect(now.content.raw).toBe(original.content.raw);
    }
    expect(await bySlug('posts', slug)).toHaveLength(1);
  });

  it('30: with state.json deleted, the next sync adopts every post by slug and creates no duplicates', async () => {
    const folder = tmpFolder();
    const [plain, photo, changed] = [uniq('adopt-plain'), uniq('adopt-photo'), uniq('adopt-changed')];
    const image = jpeg();
    write(folder, `posts/${plain}.md`, `---\nstatus: publish\ntags: [${uniq('Adopted')}]\nexcerpt: A summary.\n---\n# Plain\n\nBody.\n`);
    write(folder, `photos/${photo}.md`, '---\nimage_placement: both\nalt: Adopted photo\n---\n# Photo\n');
    write(folder, `photos/${photo}.jpg`, image);
    write(folder, `posts/${changed}.md`, '# Changed\n\nOriginal.\n');
    const before = await sync(folder);

    fs.rmSync(path.join(folder, '.dropwp', 'state.json'));
    write(folder, `posts/${changed}.md`, '# Changed\n\nEdited while the state was lost.\n');
    const after = await sync(folder);
    expect(after.files[`posts/${plain}.md`]).toMatchObject({ state: 'synced', action: 'none', id: before.files[`posts/${plain}.md`]!.id });
    expect(after.files[`photos/${photo}.md`]).toMatchObject({ state: 'synced', action: 'none', id: before.files[`photos/${photo}.md`]!.id });
    // One that differs is a conflict: there is no telling which side is right.
    expect(after.files[`posts/${changed}.md`]).toMatchObject({ state: 'conflict', error: { code: 'exists_on_site' } });
    expect(await bySlug('posts', plain)).toHaveLength(1);
    expect(await bySlug('photos', photo)).toHaveLength(1);
    expect(await bySlug('posts', changed)).toHaveLength(1);
    expect(await uploads(image)).toHaveLength(1);
    expect((await sync(folder)).files[`posts/${plain}.md`]).toMatchObject({ state: 'synced', action: 'none' });
  });

  it('31: a network failure in the middle of a sync leaves no duplicate posts or media after the next pass', async () => {
    const proxy = await flakyProxy();
    const s = site();
    const env = credsEnv({ DROPWP_SITE: proxy.url });
    try {
      // Lose the answer to each write in turn: the first post, the empty draft, the upload, the finished photo post.
      for (const lost of [1, 2, 3, 4]) {
        const folder = tmpFolder();
        const [post, photo] = [uniq(`net-post-${lost}`), uniq(`net-photo-${lost}`)];
        const image = jpeg();
        write(folder, `posts/${post}.md`, `---\ntags: [${uniq('Net')}]\n---\n# Post ${lost}\n\nBody.\n`);
        write(folder, `photos/${photo}.md`, '---\nalt: Through a bad connection\nimage_placement: both\n---\n# Photo\n');
        write(folder, `photos/${photo}.jpg`, image);

        proxy.loseWrite(lost);
        const failed = await dropwp(folder, ['sync', '--json'], env);
        expect(failed.code, `lost write ${lost}: ${failed.stdout}`).toBe(2);
        expect(failed.json.error.code).toBe('unreachable');

        proxy.loseWrite(0);
        const retried = await dropwp(folder, ['sync', '--json'], env);
        expect(retried.code, `retry after lost write ${lost}: ${retried.stdout}`).toBe(0);
        expect(retried.files[`posts/${post}.md`]!.state).toBe('synced');
        expect(retried.files[`photos/${photo}.md`]!.state).toBe('synced');

        expect(await bySlug('posts', post), `posts after lost write ${lost}`).toHaveLength(1);
        expect(await bySlug('photos', photo), `photos after lost write ${lost}`).toHaveLength(1);
        const media = await uploads(image);
        expect(media, `media after lost write ${lost}`).toHaveLength(1);
        const saved = (await bySlug('photos', photo))[0];
        expect(saved.featured_media).toBe(media[0].id);
        expect(saved.content.raw).toContain(`wp-image-${media[0].id}`);
        expect((await bySlug('posts', post))[0].content.raw).toContain('<p>Body.</p>');
        const settled = await dropwp(folder, ['sync', '--json'], credsEnv({ DROPWP_SITE: proxy.url }));
        expect(Object.values(settled.files).every((file) => file.action === 'none' && file.state === 'synced')).toBe(true);
      }
      expect(s.url).not.toBe(proxy.url);
    } finally {
      await proxy.close();
    }
  });
});

describe('Agents', () => {
  it('32: every command accepts --json, matches the documented shape and returns the documented exit codes', async () => {
    const folder = tmpFolder();
    const [good, bad] = [uniq('shape-good'), uniq('shape-bad')];
    write(folder, `posts/${good}.md`, '# Good\n');
    write(folder, `photos/${uniq('shape-lone')}.jpg`, jpeg());

    const pending = await status(folder);
    expect(pending.code).toBe(0);
    const clean = await sync(folder);
    expect(clean.code).toBe(0);
    write(folder, `posts/${bad}.md`, '---\nstatus: nope\n---\n');
    const failing = await sync(folder);
    expect(failing.code).toBe(1);
    expect((await status(folder)).code).toBe(1);

    for (const run of [pending, clean, failing]) {
      expect(Array.isArray(run.json)).toBe(true);
      for (const file of run.json) {
        expect(Object.keys(file).sort()).toEqual(RESULT_KEYS);
        expect(['synced', 'pending', 'conflict', 'held', 'error', 'ignored']).toContain(file.state);
        expect(['create', 'update', 'move', 'trash', 'none']).toContain(file.action);
        expect(Array.isArray(file.warnings)).toBe(true);
        if (file.error) expect(Object.keys(file.error).sort()).toEqual(['code', 'line', 'message']);
      }
    }
    const synced = clean.files[`posts/${good}.md`]!;
    expect(synced.url).toBe(`${site().url}/?p=${synced.id}`);
    expect(synced.edit_url).toBe(`${site().url}/wp-admin/post.php?post=${synced.id}&action=edit`);

    const info = await dropwp(folder, ['info', '--json']);
    expect(info.code).toBe(0);
    expect(info.json).toMatchObject({ ok: true, folder, site: site().url, paused: false });
    expect(info.json.post_types.map((type: { folder: string }) => type.folder)).toEqual(['posts', 'pages', 'photos', 'notes', 'guides']);

    for (const command of ['pause', 'resume']) {
      const run = await dropwp(folder, [command, '--json']);
      expect(run.code).toBe(0);
      expect(run.json).toMatchObject({ ok: true, paused: command === 'pause' });
    }
    expect((await dropwp(folder, ['--version', '--json'])).json.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect((await dropwp(folder, ['disconnect', '--json'])).json).toMatchObject({ ok: true });

    // Exit code 2: wrong password, unreachable site, not connected, bad usage. Always with an error object.
    write(folder, `posts/${uniq('needs-the-site')}.md`, '# Needs the site\n');
    const wrong = await dropwp(folder, ['sync', '--json'], credsEnv({ DROPWP_APP_PASSWORD: 'wrongwrongwrongwrongwron' }));
    expect(wrong.code).toBe(2);
    expect(wrong.json.error.code).toBe('auth_failed');
    const fresh = tmpFolder();
    write(fresh, 'posts/x.md', '# X\n');
    const down = await dropwp(fresh, ['sync', '--json'], credsEnv({ DROPWP_SITE: 'http://127.0.0.1:9' }));
    expect(down.code).toBe(2);
    expect(down.json.error.code).toBe('unreachable');
    const nowhere = await dropwp(tmpFolder(), ['status', '--json'], baseEnv());
    expect(nowhere.code).toBe(2);
    expect(nowhere.json.error.code).toBe('not_connected');
    const typo = await dropwp(folder, ['snyc', '--json']);
    expect(typo.code).toBe(2);
    expect(typo.json.error.code).toBe('usage');
  });

  it('33: sync --dry-run reports exactly the actions the following real sync performs', async () => {
    const folder = tmpFolder();
    const [same, edited, renamed, renamedTo, removed, added, broken, photo] = ['same', 'edited', 'renamed', 'renamed-to', 'removed', 'added', 'broken', 'photo'].map(uniq);
    write(folder, `posts/${same}.md`, '# Same\n');
    write(folder, `posts/${edited}.md`, '# Edited\n\nBefore.\n');
    write(folder, `posts/${renamed}.md`, '---\ntitle: Renamed\n---\nBody.\n');
    write(folder, `posts/${removed}.md`, '# Removed\n');
    const preview0 = await sync(folder, '--dry-run');
    expect(Object.values(preview0.files).every((file) => file.state === 'pending' && file.action === 'create' && file.id === null)).toBe(true);
    expect(fs.existsSync(path.join(folder, '.dropwp', 'state.json'))).toBe(false);
    expect(await bySlug('posts', same)).toHaveLength(0);
    await sync(folder);

    write(folder, `posts/${edited}.md`, '# Edited\n\nAfter.\n');
    fs.renameSync(path.join(folder, 'posts', `${renamed}.md`), path.join(folder, 'posts', `${renamedTo}.md`));
    fs.rmSync(path.join(folder, 'posts', `${removed}.md`));
    write(folder, `posts/${added}.md`, '# Added\n');
    write(folder, `posts/${broken}.md`, '---\ndate: whenever\n---\n');
    write(folder, `photos/${photo}.md`, '---\nalt: New photo\n---\n');
    write(folder, `photos/${photo}.jpg`, jpeg());

    const stateBefore = fs.readFileSync(path.join(folder, '.dropwp', 'state.json'), 'utf8');
    const preview = await sync(folder, '--dry-run');
    expect(fs.readFileSync(path.join(folder, '.dropwp', 'state.json'), 'utf8')).toBe(stateBefore);
    expect(await bySlug('posts', added)).toHaveLength(0);
    const real = await sync(folder);

    const actions = (run: typeof real) => Object.fromEntries(Object.values(run.files).map((file) => [file.path, file.action]));
    expect(actions(preview)).toEqual(actions(real));
    expect(actions(real)).toEqual({
      [`posts/${same}.md`]: 'none',
      [`posts/${edited}.md`]: 'update',
      [`posts/${renamedTo}.md`]: 'move',
      [`posts/${removed}.md`]: 'trash',
      [`posts/${added}.md`]: 'create',
      [`posts/${broken}.md`]: 'none',
      [`photos/${photo}.md`]: 'create',
    });
    expect(preview.files[`posts/${added}.md`]).toMatchObject({ state: 'pending' });
    expect(real.files[`posts/${added}.md`]).toMatchObject({ state: 'synced' });
    expect(preview.code).toBe(1);
  });

  it('34: pause stops background publishing, sync still works, and resume restores it', async () => {
    const folder = tmpFolder();
    const [first, second, third] = [uniq('watched'), uniq('while-paused'), uniq('after-resume')];
    const watcher = spawn(process.execPath, [CLI, 'watch', '--folder', folder], { env: credsEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    let log = '';
    watcher.stdout.on('data', (chunk) => (log += chunk));
    watcher.stderr.on('data', (chunk) => (log += chunk));
    try {
      await waitFor(async () => log.includes('Watching'), 15_000, 100);
      write(folder, `posts/${first}.md`, '# Watched\n');
      await waitFor(async () => (await bySlug('posts', first))[0], 30_000);

      expect((await dropwp(folder, ['pause', '--json'])).json.paused).toBe(true);
      write(folder, `posts/${second}.md`, '# While paused\n');
      await sleep(6000);
      expect(await bySlug('posts', second)).toHaveLength(0);
      expect((await status(folder)).files[`posts/${second}.md`]).toMatchObject({ state: 'pending', action: 'create' });

      const manual = await sync(folder);
      expect(manual.files[`posts/${second}.md`]).toMatchObject({ state: 'synced', action: 'create' });

      write(folder, `posts/${third}.md`, '# After resume\n');
      await sleep(4000);
      expect(await bySlug('posts', third)).toHaveLength(0);
      expect((await dropwp(folder, ['resume', '--json'])).json.paused).toBe(false);
      await waitFor(async () => (await bySlug('posts', third))[0], 30_000);
      expect(await bySlug('posts', second)).toHaveLength(1);
    } finally {
      watcher.kill('SIGTERM');
    }
  });
});

describe('Keychain', () => {
  it.skipIf(!mac)('the test password was removed from the Keychain again', () => {
    const found = spawnSync('security', ['find-generic-password', '-s', 'DropWP-test'], { encoding: 'utf8' });
    expect(found.status).not.toBe(0);
  });
});

describe('Two-way sync', () => {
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
  const read = (folder: string, rel: string) => fs.readFileSync(path.join(folder, rel), 'utf8');

  it('block markup written into a file reaches the site exactly as written', async () => {
    const folder = tmpFolder();
    const slug = uniq('blocks-in');
    write(folder, `posts/${slug}.md`, `# Blocks\n\nBefore.\n\n${columns}\n\nAfter.\n`);
    const result = (await sync(folder)).files[`posts/${slug}.md`]!;
    expect(result.state).toBe('synced');
    const raw: string = (await getPost('posts', result.id!)).content.raw;
    expect(raw).toBe(`<!-- wp:paragraph -->\n<p>Before.</p>\n<!-- /wp:paragraph -->\n\n${columns}\n\n<!-- wp:paragraph -->\n<p>After.</p>\n<!-- /wp:paragraph -->`);
  });

  it('a post edited on the site is written into its unchanged file, and nothing is sent back', async () => {
    const folder = tmpFolder();
    const slug = uniq('pulled');
    const rel = `posts/${slug}.md`;
    write(folder, rel, '---\ntags: [Before]\n---\n# Pulled\n\nFrom the folder.\n');
    const created = (await sync(folder)).files[rel]!;
    const tag = await wp('POST', 'wp/v2/tags', { name: uniq('After') });
    await wp('POST', `wp/v2/posts/${created.id}`, {
      title: 'Pulled & renamed',
      status: 'publish',
      tags: [tag.id],
      content: `<!-- wp:paragraph -->\n<p>Edited <strong>on the site</strong>.</p>\n<!-- /wp:paragraph -->\n\n${columns}`,
    });
    const before = await getPost('posts', created.id!);

    const run = await sync(folder);
    expect(run.code).toBe(0);
    expect(run.files[rel]).toMatchObject({ state: 'synced', action: 'pull', id: created.id, status: 'publish' });
    const text = read(folder, rel);
    expect(text).toContain('status: publish');
    expect(text).toContain(`tags: [${tag.name}]`);
    expect(text).toContain('# Pulled & renamed');
    expect(text).toContain('Edited **on the site**.');
    expect(text).toContain(columns);
    expect((await getPost('posts', created.id!)).modified_gmt).toBe(before.modified_gmt);
    expect((await sync(folder)).files[rel]).toMatchObject({ state: 'synced', action: 'none' });

    // Editing the file now sends the whole post back, and what came from the site arrives unchanged.
    write(folder, rel, text.replace('Edited **on the site**.', 'Edited in both places.'));
    expect((await sync(folder)).files[rel]).toMatchObject({ state: 'synced', action: 'update' });
    const after = await getPost('posts', created.id!);
    expect(after.content.raw).toBe(`<!-- wp:paragraph -->\n<p>Edited in both places.</p>\n<!-- /wp:paragraph -->\n\n${columns}`);
    expect(after.tags).toEqual([tag.id]);
    expect(after.title.raw).toBe('Pulled &amp; renamed');
  });

  it('with both sides edited, --from-site makes the site win', async () => {
    const folder = tmpFolder();
    const slug = uniq('site-wins');
    const rel = `posts/${slug}.md`;
    write(folder, rel, '# Site wins\n\nOriginal.\n');
    const created = (await sync(folder)).files[rel]!;
    await wp('POST', `wp/v2/posts/${created.id}`, { content: '<!-- wp:paragraph -->\n<p>The site version.</p>\n<!-- /wp:paragraph -->' });
    write(folder, rel, '# Site wins\n\nThe folder version.\n');
    expect((await sync(folder)).files[rel]).toMatchObject({ state: 'conflict', error: { code: 'edited_on_site' } });

    const careless = await sync(folder, '--from-site');
    expect(careless.code).toBe(2);
    expect(careless.json.error.code).toBe('usage');

    const won = await sync(folder, '--from-site', rel);
    expect(won.code).toBe(0);
    expect(won.files[rel]).toMatchObject({ state: 'synced', action: 'pull', id: created.id });
    expect(read(folder, rel)).toBe('# Site wins\n\nThe site version.\n');
    expect((await getPost('posts', created.id!)).content.raw).toBe('<!-- wp:paragraph -->\n<p>The site version.</p>\n<!-- /wp:paragraph -->');
    expect((await status(folder)).files[rel]).toMatchObject({ state: 'synced' });
  });

  it('a post trashed on the site has its file put aside in .dropwp/trash, and is not restored', async () => {
    const folder = tmpFolder();
    const slug = uniq('trashed-there');
    const rel = `posts/${slug}.md`;
    write(folder, rel, '# Trashed there\n');
    const created = (await sync(folder)).files[rel]!;
    await wp('DELETE', `wp/v2/posts/${created.id}`);

    const run = await sync(folder);
    expect(run.code).toBe(0);
    expect(run.files[rel]).toMatchObject({ state: 'synced', action: 'remove', id: created.id, status: 'trash' });
    expect(fs.existsSync(path.join(folder, rel))).toBe(false);
    const aside = fs.readdirSync(path.join(folder, '.dropwp', 'trash'));
    expect(fs.readFileSync(path.join(folder, '.dropwp', 'trash', aside[0]!, rel), 'utf8')).toBe('# Trashed there\n');
    expect((await getPost('posts', created.id!)).status).toBe('trash');
    expect((await sync(folder)).json).toEqual([]);
  });

  it('import brings existing posts into the folder without changing them, then keeps up with the site', async () => {
    const folder = tmpFolder();
    const [rich, classic, binned, later] = [uniq('note-rich'), uniq('note-classic'), uniq('note-binned'), uniq('note-later')];
    const tag = await wp('POST', 'wp/v2/tags', { name: uniq('Imported') });
    const picture = jpeg();
    const media = await uploadMedia(picture, `${rich}.jpg`);
    const content = [
      '<!-- wp:paragraph -->\n<p>A <em>rich</em> note.</p>\n<!-- /wp:paragraph -->',
      '<!-- wp:heading -->\n<h2 class="wp-block-heading">A heading</h2>\n<!-- /wp:heading -->',
      '<!-- wp:list -->\n<ul class="wp-block-list"><!-- wp:list-item -->\n<li>one</li>\n<!-- /wp:list-item -->\n\n<!-- wp:list-item -->\n<li>two</li>\n<!-- /wp:list-item --></ul>\n<!-- /wp:list -->',
      columns,
    ].join('\n\n');
    const one = await wp('POST', 'wp/v2/notes', { title: 'Imported note', slug: rich, status: 'publish', content, excerpt: 'Short.', tags: [tag.id], featured_media: media.id });
    const two = await wp('POST', 'wp/v2/notes', { title: 'Classic note', slug: classic, status: 'draft', content: 'Line one.\n\nLine <em>two</em>.' });
    const three = await wp('POST', 'wp/v2/notes', { title: 'Binned', slug: binned, status: 'publish', content: 'Gone.' });
    await wp('DELETE', `wp/v2/notes/${three.id}`);

    const run = await dropwp(folder, ['import', 'notes', '--json']);
    expect(run.code, run.stdout).toBe(0);
    expect(run.files[`notes/${rich}.md`]).toMatchObject({ state: 'synced', action: 'pull', id: one.id, status: 'publish' });
    // The image came without alt text, and the warning says so; nothing could not be converted.
    expect(run.files[`notes/${rich}.md`]!.warnings.map((w) => w.code)).toEqual(['missing_alt']);
    expect(run.files[`notes/${classic}.md`]).toMatchObject({ state: 'synced', action: 'pull', id: two.id, status: 'draft' });
    expect(run.files[`notes/${classic}.md`]!.warnings.map((w) => w.code)).toEqual(['converted']);
    expect(run.files[`notes/${binned}.md`]).toBeUndefined();
    expect(fs.existsSync(path.join(folder, 'notes', `${binned}.md`))).toBe(false);

    const text = read(folder, `notes/${rich}.md`);
    expect(text).toContain('title: Imported note');
    expect(text).toContain('status: publish');
    expect(text).toContain('excerpt: Short.');
    expect(text).toContain(`tags: [${tag.name}]`);
    expect(text).toContain('A *rich* note.\n\n## A heading\n\n-   one\n-   two');
    expect(text).toContain(columns);
    expect(fs.readFileSync(path.join(folder, 'notes', `${rich}.jpg`)).equals(picture)).toBe(true);
    expect(read(folder, `notes/${classic}.md`)).toContain('Line one.\n\nLine *two*.');
    for (const original of [one, two]) expect((await getPost('notes', original.id)).modified_gmt).toBe(original.modified_gmt);

    const again = await sync(folder);
    expect(again.code).toBe(0);
    for (const rel of [`notes/${rich}.md`, `notes/${classic}.md`]) expect(again.files[rel]).toMatchObject({ state: 'synced', action: 'none' });

    // An edit in the folder keeps the featured image and the blocks that stayed as markup.
    write(folder, `notes/${rich}.md`, text.replace('A *rich* note.', 'A *richer* note.'));
    expect((await sync(folder)).files[`notes/${rich}.md`]).toMatchObject({ state: 'synced', action: 'update' });
    const edited = await getPost('notes', one.id);
    expect(edited.featured_media).toBe(media.id);
    expect(edited.content.raw).toBe(content.replace('A <em>rich</em> note.', 'A <em>richer</em> note.'));
    expect(edited.tags).toEqual([tag.id]);

    // A new featured image chosen on the site replaces the image in the folder.
    const replacement = jpeg();
    const newMedia = await uploadMedia(replacement, `${rich}-new.jpg`);
    await wp('POST', `wp/v2/notes/${one.id}`, { featured_media: newMedia.id });
    expect((await sync(folder)).files[`notes/${rich}.md`]).toMatchObject({ state: 'synced', action: 'pull' });
    expect(fs.readFileSync(path.join(folder, 'notes', `${rich}.jpg`)).equals(replacement)).toBe(true);
    expect((await sync(folder)).files[`notes/${rich}.md`]).toMatchObject({ state: 'synced', action: 'none' });
    expect((await getPost('notes', one.id)).featured_media).toBe(newMedia.id);

    // A note created on the site afterwards appears in the folder.
    const four = await wp('POST', 'wp/v2/notes', { title: 'Written later', slug: later, status: 'publish', content: '<!-- wp:paragraph -->\n<p>Later.</p>\n<!-- /wp:paragraph -->' });
    expect((await sync(folder)).files[`notes/${later}.md`]).toMatchObject({ state: 'synced', action: 'pull', id: four.id });
    expect(read(folder, `notes/${later}.md`)).toBe('---\ntitle: Written later\nstatus: publish\n---\n\nLater.\n');
  });

  it('a rate-limited site is waited for, not given up on', async () => {
    const proxy = await flakyProxy();
    try {
      const folder = tmpFolder();
      const slug = uniq('patient');
      write(folder, `posts/${slug}.md`, '# Patient\n');
      proxy.refuse(3);
      const run = await dropwp(folder, ['sync', '--json'], credsEnv({ DROPWP_SITE: proxy.url }));
      expect(run.code, run.stdout).toBe(0);
      expect(run.files[`posts/${slug}.md`]).toMatchObject({ state: 'synced', action: 'create' });
      expect(proxy.refused).toBe(3);
    } finally {
      await proxy.close();
    }
  });

  it('an import that was interrupted finishes on the next pass', async () => {
    const folder = tmpFolder();
    const slug = uniq('note-interrupted');
    const tag = await wp('POST', 'wp/v2/tags', { name: uniq('Kept') });
    const note = await wp('POST', 'wp/v2/notes', { title: 'Interrupted', slug, status: 'publish', tags: [tag.id], content: '<!-- wp:paragraph -->\n<p>Half way.</p>\n<!-- /wp:paragraph -->' });
    expect((await dropwp(folder, ['import', 'notes', '--json'])).code).toBe(0);
    // As if the pass stopped after writing the file but before recording it, and before writing its tags.
    const rel = `notes/${slug}.md`;
    const state = JSON.parse(fs.readFileSync(path.join(folder, '.dropwp', 'state.json'), 'utf8'));
    delete state.posts[`note/${slug}`];
    fs.writeFileSync(path.join(folder, '.dropwp', 'state.json'), JSON.stringify(state));
    write(folder, rel, '---\ntitle: Interrupted\nstatus: publish\n---\n\nHalf way.\n');

    const run = await sync(folder);
    expect(run.code, run.stdout).toBe(0);
    expect(run.files[rel]).toMatchObject({ state: 'synced', action: 'pull', id: note.id });
    expect(read(folder, rel)).toContain(`tags: [${tag.name}]`);
    expect((await getPost('notes', note.id)).modified_gmt).toBe(note.modified_gmt);
  });

  it('import puts a child page in its parent page\'s folder, and a dry run changes nothing', async () => {
    const folder = tmpFolder();
    const [parent, child] = [uniq('guide-parent'), uniq('guide-child')];
    const top = await wp('POST', 'wp/v2/guides', { title: 'Parent guide', slug: parent, status: 'publish', content: '<!-- wp:paragraph -->\n<p>Top.</p>\n<!-- /wp:paragraph -->' });
    const sub = await wp('POST', 'wp/v2/guides', { title: 'Child guide', slug: child, status: 'publish', parent: top.id, content: '<!-- wp:paragraph -->\n<p>Below.</p>\n<!-- /wp:paragraph -->' });

    const dry = await dropwp(folder, ['import', 'guides', '--dry-run', '--json']);
    expect(dry.code).toBe(0);
    expect(dry.files[`guides/${parent}/${child}.md`]).toMatchObject({ state: 'pending', action: 'pull' });
    expect(fs.existsSync(path.join(folder, 'guides'))).toBe(false);

    const run = await dropwp(folder, ['import', 'guides', '--json']);
    expect(run.code, run.stdout).toBe(0);
    expect(run.files[`guides/${parent}.md`]).toMatchObject({ state: 'synced', action: 'pull', id: top.id });
    expect(run.files[`guides/${parent}/${child}.md`]).toMatchObject({ state: 'synced', action: 'pull', id: sub.id });
    expect((await sync(folder)).files[`guides/${parent}/${child}.md`]).toMatchObject({ state: 'synced', action: 'none' });
    expect((await getPost('guides', sub.id)).modified_gmt).toBe(sub.modified_gmt);
  });
});
