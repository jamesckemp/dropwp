import { writeAgentsMd } from './agentsmd.js';
import { appendFolderLog, logLines } from './log.js';
import fs from 'node:fs';
import path from 'node:path';
import { acquireLock, resolveCredentials } from './config.js';
import { imageBlock, renderBlocks, type MediaRef } from './markdown.js';
import { scanFolder, type Desired, type Entry, type ScanResult } from './scan.js';
import { fetchSiteInfo, loadSiteInfo, saveSiteInfo } from './site.js';
import { loadCache, loadState, saveCache, saveState, type MediaState, type PostState, type State } from './state.js';
import { DropError, type Action, type Credentials, type FileError, type FileResult, type FileState, type SiteInfo, type SiteTaxonomy, type Warning } from './types.js';
import { MIME_TYPES, decodeEntities, escapeText, humanise, sha256, sleep, slugify, stableStringify } from './util.js';
import { WpClient, WpError, discover, fatalToDropError, isFatal } from './wp.js';

export interface SyncOptions {
  root: string;
  /** Limit the pass to this file or folder, relative to the root. */
  scope?: string | null;
  dryRun?: boolean;
  force?: boolean;
  allowDeletes?: boolean;
}

export interface SyncOutcome {
  results: FileResult[];
  /** Set when the pass had to stop: not connected, authentication failed or the site is unreachable. */
  fatal: DropError | null;
  /** True when some files were skipped because they were still being written. */
  retry: boolean;
}

interface RemotePost {
  id: number;
  slug: string;
  status: string;
  link: string;
  modified_gmt: string;
  title: { raw?: string };
  content: { raw?: string };
  excerpt?: { raw?: string };
}

interface RemoteMedia {
  id: number;
  source_url: string;
  media_details?: { sizes?: Record<string, { source_url: string }> };
}

type Step =
  | { kind: 'error'; entry: Entry }
  | { kind: 'none'; entry: Entry; post: PostState }
  | { kind: 'create'; entry: Entry }
  | { kind: 'update'; entry: Entry; post: PostState }
  | { kind: 'rename'; entry: Entry; post: PostState; oldKey: string }
  | { kind: 'trash'; key: string; post: PostState };

/** More than this many trashes in one pass are held for confirmation. */
const MAX_TRASH = 5;

function inScope(scope: string | null | undefined, ...paths: (string | undefined)[]): boolean {
  if (!scope) return true;
  return paths.some((p) => p !== undefined && (p === scope || p.startsWith(`${scope}/`)));
}

/** Compares the folder with the saved state and decides what each file needs. Does not contact the site. */
function buildPlan(scan: ScanResult, state: State, scope: string | null | undefined): Step[] {
  const steps: Step[] = [];
  const present = new Set(scan.entries.map((entry) => entry.key));
  const orphans = Object.entries(state.posts).filter(([key]) => !present.has(key));
  const fresh: Entry[] = [];

  for (const entry of scan.entries) {
    if (!inScope(scope, entry.path, entry.desired?.image?.rel)) continue;
    if (entry.error || !entry.desired) {
      steps.push({ kind: 'error', entry });
      continue;
    }
    const post = state.posts[entry.key];
    if (!post) fresh.push(entry);
    else if (post.hash === entry.hash && !state.issues[entry.key]) steps.push({ kind: 'none', entry, post });
    else steps.push({ kind: 'update', entry, post });
  }

  // A file that vanished and one that appeared with identical content are the same post, renamed.
  const renamed = new Set<string>();
  for (const entry of fresh) {
    const twins = fresh.filter((other) => other.src === entry.src && other.type === entry.type);
    const matches = orphans.filter(([key, post]) => !renamed.has(key) && post.src !== null && post.src === entry.src && post.type === entry.type);
    if (entry.src && twins.length === 1 && matches.length === 1) {
      const [oldKey, post] = matches[0]!;
      renamed.add(oldKey);
      steps.push({ kind: 'rename', entry, post, oldKey });
    } else steps.push({ kind: 'create', entry });
  }

  for (const [key, post] of orphans) {
    if (renamed.has(key) || !inScope(scope, post.path)) continue;
    steps.push({ kind: 'trash', key, post });
  }
  return steps;
}

function editUrl(site: SiteInfo, id: number): string {
  return `${site.url}/wp-admin/post.php?post=${id}&action=edit`;
}

function makeResult(
  site: SiteInfo,
  pathname: string,
  state: FileState,
  action: Action,
  extra: { post?: PostState | null; entry?: Entry | null; status?: string | null; warnings?: Warning[]; error?: FileError | null } = {},
): FileResult {
  const post = extra.post ?? null;
  return {
    path: pathname,
    state,
    action,
    id: post?.id ?? null,
    type: post?.type ?? extra.entry?.type ?? null,
    status: extra.status !== undefined ? extra.status : (post?.status ?? null),
    url: post?.link || null,
    edit_url: post ? editUrl(site, post.id) : null,
    warnings: extra.warnings ?? extra.entry?.warnings ?? [],
    error: extra.error ?? null,
  };
}

function sortResults(results: FileResult[]): FileResult[] {
  return results.sort((a, b) => a.path.localeCompare(b.path));
}

function heldWarning(count: number): Warning {
  return {
    code: 'held',
    message: `Not trashed. ${count === 1 ? 'This deletion is' : `${count} deletions are`} waiting for confirmation: run \`dropwp sync --allow-deletes\`, or put the files back.`,
  };
}

/** Which trashes must wait for `--allow-deletes`. */
function heldKeys(steps: Step[], scan: ScanResult, allowDeletes: boolean | undefined): Set<string> {
  const held = new Set<string>();
  if (allowDeletes) return held;
  const trashes = steps.filter((step): step is Extract<Step, { kind: 'trash' }> => step.kind === 'trash');
  const all = trashes.length > MAX_TRASH || (trashes.length > 0 && scan.entries.length === 0);
  for (const step of trashes) {
    const top = step.post.path.split('/')[0]!;
    if (all || step.post.held || !scan.topFolders.has(top)) held.add(step.key);
  }
  return held;
}

/** `dropwp status`: every file's state, from the folder and the saved state alone. */
export async function status(root: string, scope?: string | null): Promise<FileResult[]> {
  const site = loadSiteInfo(root);
  if (!site) return [];
  const state = loadState(root);
  const cache = loadCache(root);
  const scan = await scanFolder(root, site, cache);
  saveCache(root, cache);
  const steps = buildPlan(scan, state, scope);
  const held = heldKeys(steps, scan, false);
  const results: FileResult[] = [];

  for (const step of steps) {
    if (step.kind === 'error') {
      results.push(makeResult(site, step.entry.path, 'error', 'none', { post: state.posts[step.entry.key], entry: step.entry, error: step.entry.error }));
    } else if (step.kind === 'none') {
      results.push(makeResult(site, step.entry.path, 'synced', 'none', { post: step.post, entry: step.entry }));
    } else if (step.kind === 'trash') {
      const issue = state.issues[step.key];
      if (held.has(step.key)) results.push(makeResult(site, step.post.path, 'held', 'trash', { post: step.post, warnings: [heldWarning(held.size)] }));
      else if (issue?.state === 'conflict') {
        results.push(makeResult(site, step.post.path, 'conflict', 'none', { post: step.post, warnings: [], error: { code: issue.code, message: issue.message, line: null } }));
      } else results.push(makeResult(site, step.post.path, 'pending', 'trash', { post: step.post, warnings: [] }));
    } else {
      const entry = step.entry;
      const post = step.kind === 'create' ? null : step.post;
      const issue = state.issues[entry.key];
      const action: Action = step.kind === 'create' ? 'create' : step.kind === 'rename' || (post && post.path !== entry.path) ? 'move' : 'update';
      if (issue && (issue.state === 'conflict' || issue.hash === entry.hash)) {
        results.push(makeResult(site, entry.path, issue.state, 'none', { post, entry, error: { code: issue.code, message: issue.message, line: issue.line } }));
      } else results.push(makeResult(site, entry.path, 'pending', action, { post, entry, status: entry.desired!.status }));
    }
  }
  if (!scope) results.push(...scan.folderErrors);
  results.push(...scan.ignored.filter((item) => inScope(scope, item.path)));
  return sortResults(results);
}

function norm(text: string | undefined): string {
  return (text ?? '').replace(/\r\n/g, '\n').trim();
}

function fingerprint(remote: RemotePost): string {
  return sha256(stableStringify([remote.title?.raw ?? '', norm(remote.content?.raw), remote.status, norm(remote.excerpt?.raw)]));
}

/** Files that are still being written: their size or modified time changes while we watch. */
async function findUnstable(files: string[]): Promise<Set<string>> {
  const unstable = new Set<string>();
  const recent: { file: string; size: number; mtimeMs: number }[] = [];
  const now = Date.now();
  for (const file of new Set(files)) {
    try {
      const stat = fs.statSync(file);
      if (now - stat.mtimeMs < 10_000) recent.push({ file, size: stat.size, mtimeMs: stat.mtimeMs });
    } catch {
      unstable.add(file);
    }
  }
  if (recent.length === 0) return unstable;
  await sleep(350);
  for (const before of recent) {
    try {
      const stat = fs.statSync(before.file);
      if (stat.size !== before.size || stat.mtimeMs !== before.mtimeMs) unstable.add(before.file);
    } catch {
      unstable.add(before.file);
    }
  }
  return unstable;
}

class Runner {
  private termCache = new Map<string, number>();
  results: FileResult[] = [];
  retry = false;

  constructor(
    private root: string,
    private site: SiteInfo,
    private client: WpClient,
    private state: State,
    private options: SyncOptions,
  ) {}

  private route(type: string): string {
    return `wp/v2/${this.site.types[type]!.restBase}`;
  }

  private save(): void {
    if (!this.options.dryRun) saveState(this.root, this.state);
  }

  private push(pathname: string, state: FileState, action: Action, extra: Parameters<typeof makeResult>[4] = {}): void {
    this.results.push(makeResult(this.site, pathname, state, action, extra));
  }

  private issue(key: string, entry: Entry | null, pathname: string, kind: 'conflict' | 'error', error: FileError, post: PostState | null): void {
    if (!this.options.dryRun) {
      this.state.issues[key] = { path: pathname, state: kind, code: error.code, message: error.message, line: error.line, hash: entry?.hash ?? null };
      this.save();
    }
    this.push(pathname, kind, 'none', { post, entry, error, warnings: entry?.warnings ?? [] });
  }

  private forced(pathname: string): boolean {
    return !!this.options.force && inScope(this.options.scope, pathname);
  }

  // --- Media ---------------------------------------------------------------

  private async media(
    hash: string,
    abs: string,
    details: { title: string; alt?: string; caption?: string; post: number | null },
    upload: boolean,
  ): Promise<MediaState | null> {
    const slug = `dropwp-${hash.slice(0, 16)}`;
    let known: MediaState | undefined = this.state.media[hash];
    if (!known) {
      // Look before uploading, so a retry after a failed pass never uploads the same file twice.
      const found = await this.client.get<RemoteMedia[]>('wp/v2/media', { slug, _fields: 'id,source_url,media_details' });
      if (found.length > 0) known = this.remember(hash, found[0]!);
    }
    if (!known) {
      if (!upload) return null;
      const ext = path.extname(abs).toLowerCase();
      const form = new FormData();
      form.set('file', await fs.openAsBlob(abs, { type: MIME_TYPES[ext] ?? 'application/octet-stream' }), path.basename(abs));
      form.set('slug', slug);
      form.set('title', details.title);
      if (details.alt !== undefined) form.set('alt_text', details.alt);
      if (details.caption !== undefined) form.set('caption', details.caption);
      if (details.post) form.set('post', String(details.post));
      const created = await this.client.request<RemoteMedia>('POST', 'wp/v2/media', { form, timeoutMs: 600_000 });
      known = this.remember(hash, created);
      if (details.alt !== undefined) known.meta = sha256(stableStringify([details.title, details.alt, details.caption ?? '']));
      this.save();
      return known;
    }
    // A main image carries its title, alt text and caption on the attachment too.
    if (details.alt !== undefined && upload) {
      const meta = sha256(stableStringify([details.title, details.alt, details.caption ?? '']));
      if (known.meta !== meta) {
        await this.client.post(`wp/v2/media/${known.id}`, { title: details.title, alt_text: details.alt, caption: details.caption ?? '' });
        known.meta = meta;
        this.save();
      }
    }
    return known;
  }

  private remember(hash: string, media: RemoteMedia): MediaState {
    const large = media.media_details?.sizes?.large?.source_url;
    const known: MediaState = { id: media.id, url: large ?? media.source_url, sizeSlug: large ? 'large' : 'full' };
    this.state.media[hash] = known;
    return known;
  }

  /** Resolves every image a post uses. Returns null if one is not on the site yet and uploading is not allowed. */
  private async resolveMedia(entry: Entry, postId: number | null, upload: boolean): Promise<{ main: MediaState | null; refs: Map<string, MediaRef> } | null> {
    const desired = entry.desired!;
    const refs = new Map<string, MediaRef>();
    let main: MediaState | null = null;
    if (desired.image) {
      main = await this.media(desired.image.hash, desired.image.abs, { title: desired.title, alt: desired.image.alt, caption: desired.image.caption, post: postId }, upload);
      if (!main) return null;
    }
    for (const ref of desired.refs) {
      const found = await this.media(ref.hash, ref.abs, { title: humanise(path.basename(ref.rel, path.extname(ref.rel))), post: postId }, upload);
      if (!found) return null;
      refs.set(ref.src, found);
    }
    return { main, refs };
  }

  private content(entry: Entry, media: { main: MediaState | null; refs: Map<string, MediaRef> }): string {
    const desired = entry.desired!;
    let content = renderBlocks(entry.tokens, (src) => media.refs.get(src) ?? null);
    if (desired.image && media.main && desired.image.placement !== 'featured') {
      const block = imageBlock(media.main, media.main.url, desired.image.alt, desired.image.caption);
      content = content ? `${block}\n\n${content}` : block;
    }
    return content;
  }

  // --- Terms ---------------------------------------------------------------

  private async term(tax: SiteTaxonomy, name: string, parent: number | null): Promise<number> {
    const cacheKey = `${tax.name}\0${parent ?? '*'}\0${name.toLowerCase()}`;
    const cached = this.termCache.get(cacheKey);
    if (cached) return cached;
    const found = await this.client.get<{ id: number; name: string; slug: string; parent?: number }[]>(`wp/v2/${tax.restBase}`, {
      search: name,
      per_page: 100,
      _fields: 'id,name,slug,parent',
    });
    const wanted = name.toLowerCase();
    const slug = slugify(name);
    const matches = found
      .filter((term) => decodeEntities(term.name).toLowerCase() === wanted || term.slug === slug)
      .filter((term) => parent === null || (term.parent ?? 0) === parent)
      .sort((a, b) => Number(decodeEntities(b.name).toLowerCase() === wanted) - Number(decodeEntities(a.name).toLowerCase() === wanted) || (a.parent ?? 0) - (b.parent ?? 0));
    let id = matches[0]?.id;
    if (!id) {
      try {
        const created = await this.client.post<{ id: number }>(`wp/v2/${tax.restBase}`, parent ? { name, parent } : { name });
        id = created.id;
      } catch (error) {
        const existing = error instanceof WpError && error.code === 'term_exists' ? (error.data as { term_id?: number } | null)?.term_id : undefined;
        if (!existing) throw error;
        id = existing;
      }
    }
    this.termCache.set(cacheKey, id);
    return id;
  }

  private async terms(desired: Desired): Promise<Record<string, number[]>> {
    const out: Record<string, number[]> = {};
    for (const name of this.site.types[desired.type]!.taxonomies) {
      const tax = this.site.taxonomies[name];
      if (!tax) continue;
      const ids: number[] = [];
      for (const termPath of desired.terms[name] ?? []) {
        let id: number | null = null;
        for (const [index, segment] of termPath.entries()) id = await this.term(tax, segment, termPath.length === 1 ? null : index === 0 ? 0 : id);
        if (id && !ids.includes(id)) ids.push(id);
      }
      out[tax.restBase] = ids;
    }
    return out;
  }

  // --- Posts ---------------------------------------------------------------

  private wanted(entry: Entry, content: string) {
    const desired = entry.desired!;
    const type = this.site.types[desired.type]!;
    return { title: escapeText(desired.title), content, status: desired.status, excerpt: type.supports.includes('excerpt') ? (desired.excerpt ?? '') : null };
  }

  /** True when the post on the site already holds what the folder says. */
  private matches(remote: RemotePost, want: ReturnType<Runner['wanted']>): boolean {
    const statusOk = remote.status === want.status || (want.status === 'publish' && remote.status === 'future');
    return (
      statusOk &&
      (remote.title?.raw ?? '') === want.title &&
      norm(remote.content?.raw) === norm(want.content) &&
      (want.excerpt === null || norm(remote.excerpt?.raw) === norm(want.excerpt))
    );
  }

  private record(key: string, entry: Entry, remote: RemotePost, complete: boolean): PostState {
    const post: PostState = {
      path: entry.path,
      id: remote.id,
      type: entry.type,
      slug: entry.slug,
      hash: complete ? entry.hash : null,
      src: entry.src,
      modified: remote.modified_gmt,
      remote: fingerprint(remote),
      status: remote.status,
      link: remote.link,
    };
    this.state.posts[key] = post;
    if (complete) delete this.state.issues[key];
    this.save();
    return post;
  }

  private parentId(desired: Desired): number | null | undefined {
    if (!desired.parent) return null;
    return this.state.posts[`${desired.type}/${desired.parent}`]?.id;
  }

  /** Uploads what is needed and writes the full post. `id` is null to create. */
  private async write(entry: Entry, id: number | null): Promise<RemotePost> {
    const desired = entry.desired!;
    const type = this.site.types[desired.type]!;
    const attempt = async (): Promise<RemotePost> => {
      const media = (await this.resolveMedia(entry, id, true))!;
      const payload: Record<string, unknown> = {
        title: escapeText(desired.title),
        content: this.content(entry, media),
        status: desired.status,
        slug: desired.slug,
        ...(await this.terms(desired)),
      };
      if (type.supports.includes('excerpt')) payload.excerpt = desired.excerpt ?? '';
      if (type.supports.includes('thumbnail')) payload.featured_media = media.main && desired.image!.placement !== 'content' ? media.main.id : 0;
      if (type.hierarchical) payload.parent = this.parentId(desired) ?? 0;
      if (desired.date) payload[desired.dateGmt ? 'date_gmt' : 'date'] = desired.date;
      return this.client.post<RemotePost>(id ? `${this.route(entry.type)}/${id}` : this.route(entry.type), payload, { context: 'edit' });
    };
    try {
      return await attempt();
    } catch (error) {
      // An attachment we remembered was deleted on the site: forget it and upload again.
      if (error instanceof WpError && error.code === 'rest_invalid_featured_media' && desired.image) {
        delete this.state.media[desired.image.hash];
        return attempt();
      }
      throw error;
    }
  }

  private finish(entry: Entry, key: string, remote: RemotePost, action: Action): void {
    const post = this.record(key, entry, remote, true);
    const warnings = [...entry.warnings];
    if (remote.slug && remote.slug !== entry.slug && !remote.slug.startsWith(`${entry.slug}__`)) {
      warnings.push({ code: 'slug_changed', message: `WordPress saved this with the slug "${remote.slug}" instead of "${entry.slug}".` });
    }
    this.push(entry.path, 'synced', action, { post, entry, warnings });
  }

  private checkParent(entry: Entry): FileError | null {
    const desired = entry.desired!;
    if (desired.parent && this.parentId(desired) === undefined && !this.options.dryRun) {
      return { code: 'missing_parent', message: `The parent page "${desired.parent}" is not on the site yet. Fix that file first.`, line: null };
    }
    return null;
  }

  private async create(entry: Entry): Promise<void> {
    const desired = entry.desired!;
    const key = entry.key;
    const found = (
      await this.client.get<RemotePost[]>(this.route(entry.type), { slug: desired.slug, status: 'any', context: 'edit', per_page: 10 })
    ).filter((post) => post.slug === desired.slug);

    if (found.length > 0) {
      const remote = found[0]!;
      const stub = remote.status === 'draft' && norm(remote.content?.raw) === '' && (remote.title?.raw ?? '') === escapeText(desired.title);
      if (!stub) {
        const media = await this.resolveMedia(entry, remote.id, false);
        if (media && this.matches(remote, this.wanted(entry, this.content(entry, media)))) {
          // Same post, already on the site: adopt it without changing anything.
          if (this.options.dryRun) {
            const seen: PostState = { path: entry.path, id: remote.id, type: entry.type, slug: entry.slug, hash: entry.hash, src: entry.src, modified: remote.modified_gmt, remote: null, status: remote.status, link: remote.link };
            return this.push(entry.path, 'synced', 'none', { post: seen, entry });
          }
          const post = this.record(key, entry, remote, true);
          return this.push(entry.path, 'synced', 'none', { post, entry });
        }
        if (!this.forced(entry.path)) {
          return this.issue(key, entry, entry.path, 'conflict', {
            code: 'exists_on_site',
            message: `A different ${entry.type} with the slug "${desired.slug}" already exists on the site (ID ${remote.id}). Rename this file, or run \`dropwp sync --force ${entry.path}\` to replace the one on the site.`,
            line: null,
          }, null);
        }
      }
      if (this.options.dryRun) return this.push(entry.path, 'pending', stub ? 'create' : 'update', { entry, status: desired.status });
      this.record(key, entry, remote, false);
      return this.finish(entry, key, await this.write(entry, remote.id), stub ? 'create' : 'update');
    }

    if (this.options.dryRun) return this.push(entry.path, 'pending', 'create', { entry, status: desired.status });
    const parentError = this.checkParent(entry);
    if (parentError) return this.issue(key, entry, entry.path, 'error', parentError, null);

    if (desired.image || desired.refs.length > 0) {
      // Create an empty draft first so uploads can be attached to the post. It is never visible half-finished.
      const draft = await this.client.post<RemotePost>(this.route(entry.type), { title: escapeText(desired.title), slug: desired.slug, status: 'draft' }, { context: 'edit' });
      this.record(key, entry, draft, false);
      return this.finish(entry, key, await this.write(entry, draft.id), 'create');
    }
    this.finish(entry, key, await this.write(entry, null), 'create');
  }

  private async fetch(type: string, id: number): Promise<RemotePost | null> {
    try {
      return await this.client.get<RemotePost>(`${this.route(type)}/${id}`, { context: 'edit' });
    } catch (error) {
      if (error instanceof WpError && error.status === 404) return null;
      throw error;
    }
  }

  private async update(entry: Entry, post: PostState, oldKey: string | null): Promise<void> {
    const desired = entry.desired!;
    const key = entry.key;
    const moved = oldKey !== null || post.path !== entry.path;
    const action: Action = moved ? 'move' : 'update';
    const force = this.forced(entry.path);

    if (oldKey !== null) {
      const taken = (
        await this.client.get<RemotePost[]>(this.route(entry.type), { slug: desired.slug, status: 'any', context: 'edit', per_page: 10 })
      ).filter((other) => other.slug === desired.slug && other.id !== post.id);
      if (taken.length > 0) {
        return this.issue(key, entry, entry.path, 'error', {
          code: 'slug_taken',
          message: `Another ${entry.type} on the site already uses the slug "${desired.slug}" (ID ${taken[0]!.id}). Choose a different filename.`,
          line: null,
        }, post);
      }
    }

    const remote = await this.fetch(post.type, post.id);
    if (!remote) {
      if (!force) {
        return this.issue(key, entry, entry.path, 'conflict', {
          code: 'deleted_on_site',
          message: `This post was permanently deleted on the site. Run \`dropwp sync --force ${entry.path}\` to create it again.`,
          line: null,
        }, post);
      }
      if (this.options.dryRun) return this.push(entry.path, 'pending', 'create', { entry, status: desired.status });
      delete this.state.posts[oldKey ?? key];
      this.save();
      return this.create(entry);
    }

    const unfinished = post.hash === null && remote.status === 'draft' && norm(remote.content?.raw) === '';
    const changed = remote.status === 'trash' || remote.modified_gmt !== post.modified || (post.remote !== null && fingerprint(remote) !== post.remote);
    if (changed && !unfinished && !force) {
      const media = await this.resolveMedia(entry, post.id, false);
      if (remote.status !== 'trash' && media && this.matches(remote, this.wanted(entry, this.content(entry, media)))) {
        // The site already has this version: a previous update got through but its answer was lost.
        if (this.options.dryRun) return this.push(entry.path, 'synced', 'none', { post, entry });
        if (oldKey) delete this.state.posts[oldKey];
        const saved = this.record(key, entry, remote, true);
        return this.push(entry.path, 'synced', 'none', { post: saved, entry });
      }
      return this.issue(key, entry, entry.path, 'conflict', {
        code: remote.status === 'trash' ? 'trashed_on_site' : 'edited_on_site',
        message:
          remote.status === 'trash'
            ? `This post was moved to the trash on the site. Run \`dropwp sync --force ${entry.path}\` to restore it from this file, or delete the file.`
            : `This post was edited on the site after its last sync, so it was not overwritten. Run \`dropwp sync --force ${entry.path}\` to make this file win.`,
        line: null,
      }, post);
    }

    if (this.options.dryRun) return this.push(entry.path, 'pending', action, { post, entry, status: desired.status });
    const parentError = this.checkParent(entry);
    if (parentError) return this.issue(key, entry, entry.path, 'error', parentError, post);

    const written = await this.write(entry, post.id);
    if (oldKey) {
      delete this.state.posts[oldKey];
      delete this.state.issues[oldKey];
    }
    this.finish(entry, key, written, action);
  }

  private async trash(key: string, post: PostState): Promise<void> {
    const type = this.site.types[post.type];
    const gone = () => {
      if (this.options.dryRun) return this.push(post.path, 'pending', 'trash', { post, warnings: [] });
      delete this.state.posts[key];
      delete this.state.issues[key];
      this.save();
      this.push(post.path, 'synced', 'trash', { post: { ...post, link: '' }, status: 'trash', warnings: [] });
    };
    if (!type) return gone();
    const remote = await this.fetch(post.type, post.id);
    if (!remote || remote.status === 'trash') return gone();

    const changed = remote.modified_gmt !== post.modified || (post.remote !== null && fingerprint(remote) !== post.remote);
    if (changed && post.hash !== null && !this.forced(post.path)) {
      return this.issue(key, null, post.path, 'conflict', {
        code: 'edited_on_site',
        message: `The file was deleted, but this post was edited on the site after its last sync, so it was not trashed. Run \`dropwp sync --force ${post.path}\` to trash it anyway.`,
        line: null,
      }, post);
    }
    if (this.options.dryRun) return this.push(post.path, 'pending', 'trash', { post, warnings: [] });
    try {
      await this.client.request('DELETE', `${this.route(post.type)}/${post.id}`);
    } catch (error) {
      if (error instanceof WpError && error.code === 'rest_trash_not_supported') {
        return this.issue(key, null, post.path, 'error', {
          code: 'trash_disabled',
          message: 'This site has the trash turned off, and DropWP never deletes permanently. Delete the post in wp-admin.',
          line: null,
        }, post);
      }
      throw error;
    }
    gone();
  }

  private signedInResult: boolean | null = null;

  private async signedIn(): Promise<boolean> {
    if (this.signedInResult === null) {
      try {
        await this.client.get('wp/v2/users/me', { _fields: 'id' });
        this.signedInResult = true;
      } catch (error) {
        if (error instanceof WpError && error.network) throw error;
        this.signedInResult = false;
      }
    }
    return this.signedInResult;
  }

  /** Runs one step. A problem with one file is recorded against that file; anything that stops the pass is thrown. */
  private async guarded(pathname: string, key: string, entry: Entry | null, post: PostState | null, run: () => Promise<void>): Promise<void> {
    try {
      await run();
    } catch (error) {
      if (isFatal(error)) throw error;
      // With a wrong password WordPress treats us as a visitor, and requests fail in ways that look like
      // a problem with one file. Check who we are before blaming the file.
      if (error instanceof WpError && [400, 401, 403].includes(error.status) && !(await this.signedIn())) {
        throw new WpError('rest_not_logged_in', 'the username or application password is wrong', 401);
      }
      const wp = error instanceof WpError ? error : null;
      const message = wp ? wp.message.replace(/<[^>]+>/g, '') : error instanceof Error ? error.message : String(error);
      this.issue(key, entry, pathname, 'error', { code: wp?.code ?? 'failed', message: `The site refused this: ${message}`, line: null }, this.state.posts[key] ?? post);
    }
  }

  async run(steps: Step[], scan: ScanResult): Promise<void> {
    const working = steps.filter((step): step is Extract<Step, { kind: 'create' | 'update' | 'rename' }> => step.kind === 'create' || step.kind === 'update' || step.kind === 'rename');
    const unstable = await findUnstable(working.flatMap((step) => step.entry.files));
    const held = heldKeys(steps, scan, this.options.allowDeletes);

    // Parents before children.
    const depth = (entry: Entry): number => {
      let levels = 0;
      let parent = entry.desired?.parent;
      const byKey = new Map(scan.entries.map((e) => [e.key, e]));
      while (parent && levels < 50) {
        levels += 1;
        parent = byKey.get(`${entry.type}/${parent}`)?.desired?.parent ?? null;
      }
      return levels;
    };
    const ordered = [...steps].sort((a, b) => {
      const rank = (step: Step) => (step.kind === 'trash' ? 1 : 0);
      if (rank(a) !== rank(b)) return rank(a) - rank(b);
      if (a.kind === 'trash' || b.kind === 'trash') return 0;
      return depth(a.entry) - depth(b.entry) || a.entry.path.localeCompare(b.entry.path);
    });

    let fatal: unknown = null;
    for (const step of ordered) {
      if (fatal) {
        // The pass stopped: report what is left as still waiting.
        if (step.kind === 'trash') this.push(step.post.path, 'pending', 'trash', { post: step.post, warnings: [] });
        else if (step.kind === 'error') this.push(step.entry.path, 'error', 'none', { post: this.state.posts[step.entry.key], entry: step.entry, error: step.entry.error });
        else if (step.kind === 'none') this.push(step.entry.path, 'synced', 'none', { post: step.post, entry: step.entry });
        else this.push(step.entry.path, 'pending', step.kind === 'create' ? 'create' : step.kind === 'rename' ? 'move' : 'update', { post: step.kind === 'create' ? null : step.post, entry: step.entry });
        continue;
      }
      try {
        if (step.kind === 'error') {
          this.push(step.entry.path, 'error', 'none', { post: this.state.posts[step.entry.key], entry: step.entry, error: step.entry.error });
        } else if (step.kind === 'none') {
          if (step.post.path !== step.entry.path || step.post.held) {
            // Moved somewhere that changes nothing on the site: just remember the new path.
            if (!this.options.dryRun) {
              step.post.path = step.entry.path;
              delete step.post.held;
              this.save();
            }
          }
          this.push(step.entry.path, 'synced', 'none', { post: step.post, entry: step.entry });
        } else if (step.kind === 'trash') {
          if (held.has(step.key)) {
            if (!this.options.dryRun && !step.post.held) {
              step.post.held = true;
              this.save();
            }
            this.push(step.post.path, 'held', 'trash', { post: step.post, warnings: [heldWarning(held.size)] });
          } else await this.guarded(step.post.path, step.key, null, step.post, () => this.trash(step.key, step.post));
        } else {
          const entry = step.entry;
          const post = step.kind === 'create' ? null : step.post;
          if (entry.files.some((file) => unstable.has(file))) {
            this.retry = true;
            const action: Action = step.kind === 'create' ? 'create' : step.kind === 'rename' ? 'move' : 'update';
            this.push(entry.path, 'pending', action, {
              post,
              entry,
              warnings: [...entry.warnings, { code: 'still_writing', message: 'This file is still being written. It will sync once it stops changing.' }],
            });
            continue;
          }
          if (post?.held && !this.options.dryRun) delete post.held;
          await this.guarded(entry.path, entry.key, entry, post, () =>
            step.kind === 'create' ? this.create(entry) : this.update(entry, step.post, step.kind === 'rename' ? step.oldKey : null),
          );
        }
      } catch (error) {
        fatal = error;
        if (step.kind === 'trash') this.push(step.post.path, 'pending', 'trash', { post: step.post, warnings: [] });
        else if (step.kind !== 'error' && step.kind !== 'none') {
          this.push(step.entry.path, 'pending', step.kind === 'create' ? 'create' : step.kind === 'rename' ? 'move' : 'update', { post: step.kind === 'create' ? null : step.post, entry: step.entry });
        }
      }
    }
    if (fatal) throw fatal;
  }
}

/** Loads what DropWP knows about the site, asking the site when it has to. */
export async function ensureSite(root: string, creds: Credentials, refresh: boolean): Promise<{ site: SiteInfo; client: WpClient }> {
  let site = loadSiteInfo(root);
  if (site && site.requested !== creds.site) site = null;
  if (site && !refresh) return { site, client: new WpClient(site.apiRoot, creds.user, creds.password) };
  try {
    const index = await discover(creds.site);
    const client = new WpClient(index.apiRoot, creds.user, creds.password);
    site = { ...(await fetchSiteInfo(client, index)), requested: creds.site };
    saveSiteInfo(root, site);
    return { site, client };
  } catch (error) {
    if (isFatal(error)) throw fatalToDropError(error, creds.site);
    if (error instanceof WpError) throw new DropError('site_error', `${creds.site} could not list its post types: ${error.message}`, 2);
    throw error;
  }
}

/** `dropwp sync`: one pass. */
export async function sync(options: SyncOptions): Promise<SyncOutcome> {
  const { root } = options;
  const creds = resolveCredentials(root);
  const release = await acquireLock(root);
  try {
    let { site, client } = await ensureSite(root, creds, false);
    const cache = loadCache(root);
    let scan = await scanFolder(root, site, cache);
    const unknownKeys = scan.entries.some((entry) => entry.warnings.some((warning) => warning.code === 'unknown_key'));
    if ((scan.staleSiteInfo || unknownKeys) && Date.now() - Date.parse(site.fetchedAt) > 60_000) {
      // A folder or key we do not recognise may be a post type or taxonomy added since we last looked.
      ({ site, client } = await ensureSite(root, creds, true));
      scan = await scanFolder(root, site, cache);
    }
    saveCache(root, cache);
    if (!options.dryRun) writeAgentsMd(root, site);

    const state = loadState(root);
    const steps = buildPlan(scan, state, options.scope);
    const runner = new Runner(root, site, client, state, options);
    let fatal: DropError | null = null;
    try {
      await runner.run(steps, scan);
    } catch (error) {
      if (isFatal(error)) fatal = fatalToDropError(error, creds.site);
      else throw error;
    }
    const results = [...runner.results];
    if (!options.scope) results.push(...scan.folderErrors);
    results.push(...scan.ignored.filter((item) => inScope(options.scope, item.path)));
    if (!options.dryRun) {
      appendFolderLog(root, logLines(root, results, !!options.scope));
      if (fatal) appendFolderLog(root, [`stopped: ${fatal.message}`], true);
    }
    return { results: sortResults(results), fatal, retry: runner.retry };
  } catch (error) {
    if (error instanceof DropError && !options.dryRun) appendFolderLog(root, [`stopped: ${error.message}`], true);
    throw error;
  } finally {
    release();
  }
}
