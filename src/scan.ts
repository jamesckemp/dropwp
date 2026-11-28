import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Token } from 'marked';
import { mergeFields, readFields, type Fields, type Placement, type PostStatus } from './fields.js';
import { parseFrontMatter, type ParsedFile } from './frontmatter.js';
import { readImageMeta, type ImageMeta } from './imagemeta.js';
import { parseBody } from './markdown.js';
import { resolveFolderType } from './site.js';
import type { Cache } from './state.js';
import type { FileError, FileResult, SiteInfo, SiteType, Warning } from './types.js';
import { IMAGE_EXTENSIONS, humanise, sha256, slugify, stableStringify } from './util.js';

/** Bump when the block markup DropWP produces changes, so existing posts are refreshed. */
const RENDER_VERSION = 1;

export interface MainImage {
  rel: string;
  abs: string;
  hash: string;
  alt: string;
  caption: string;
  placement: Placement;
}

export interface LocalRef {
  /** The path exactly as written in the Markdown. */
  src: string;
  rel: string;
  abs: string;
  hash: string;
}

/** Everything the folder says about one post. */
export interface Desired {
  type: string;
  slug: string;
  title: string;
  status: PostStatus;
  date: string | null;
  dateGmt: boolean;
  excerpt: string | null;
  /** Taxonomy name to terms. Each term is a path of names, longer than one only for nested subfolders. */
  terms: Record<string, string[][]>;
  /** Slug of the parent, for hierarchical post types. */
  parent: string | null;
  image: MainImage | null;
  refs: LocalRef[];
  body: string;
  /** True when the title was taken from the body's opening heading, which is then left out of the content. */
  headingTitle: boolean;
}

export interface Entry {
  /** `<post type>/<slug>` */
  key: string;
  /** Path shown to the user, relative to the folder. */
  path: string;
  type: string;
  slug: string;
  /** True for an image posted without a Markdown file. */
  lone: boolean;
  desired: Desired | null;
  tokens: Token[];
  hash: string | null;
  src: string | null;
  warnings: Warning[];
  error: FileError | null;
  /** Files that make up this post, checked for still being written. */
  files: string[];
  /** The file's own front matter, and what its folders' `_defaults.md` files give it. */
  own: Fields;
  inherited: Fields;
}

export interface ScanResult {
  entries: Entry[];
  ignored: FileResult[];
  folderErrors: FileResult[];
  /** Names of the top-level folders that exist. */
  topFolders: Set<string>;
  /** True when a top-level folder matched no post type, so the site's types are worth refreshing. */
  staleSiteInfo: boolean;
}

interface DefaultsFile {
  rel: string;
  dir: string;
  parsed: ParsedFile;
  /** Validated per post type, since taxonomies differ. */
  byType: Map<string, ReturnType<typeof readFields>>;
}

interface FoundFile {
  rel: string;
  abs: string;
  /** Directory relative to the folder root, posix style. */
  dir: string;
  base: string;
  ext: string;
  chain: DefaultsFile[];
}

const MARKDOWN = ['.md', '.markdown'];
const RESERVED = new Set(['agents.md', 'claude.md']);
/** Top-level files that are expected, so they are not reported as misplaced. */
const TOP_LEVEL_DOCS = new Set(['agents.md', 'claude.md', 'readme.md', 'license.md', 'changelog.md']);

function skipped(name: string): boolean {
  return name.startsWith('.') || name.startsWith('_') || name === 'node_modules';
}

function hashFile(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    fs.createReadStream(file)
      .on('data', (chunk) => hash.update(chunk))
      .on('error', reject)
      .on('end', () => resolve(hash.digest('hex')));
  });
}

function result(pathname: string, type: string | null, state: FileResult['state'], warnings: Warning[], error: FileError | null): FileResult {
  return { path: pathname, state, action: 'none', id: null, type, status: null, url: null, edit_url: null, warnings, error };
}

class Scanner {
  entries: Entry[] = [];
  ignored: FileResult[] = [];
  folderErrors: FileResult[] = [];
  topFolders = new Set<string>();
  staleSiteInfo = false;
  private seenImages = new Set<string>();

  constructor(
    private root: string,
    private site: SiteInfo,
    private cache: Cache,
  ) {}

  private loadDefaults(dirRel: string): DefaultsFile | null {
    const rel = dirRel ? `${dirRel}/_defaults.md` : '_defaults.md';
    const abs = path.join(this.root, rel);
    if (!fs.existsSync(abs)) return null;
    let source = '';
    try {
      source = fs.readFileSync(abs, 'utf8');
    } catch {
      return null;
    }
    return { rel, dir: dirRel, parsed: parseFrontMatter(source), byType: new Map() };
  }

  private defaultsFor(file: DefaultsFile, type: SiteType) {
    let found = file.byType.get(type.name);
    if (!found) {
      found = file.parsed.error
        ? { fields: {}, warnings: [], error: file.parsed.error }
        : readFields(file.parsed.data, file.parsed.lines, type, this.site, true, file.rel);
      file.byType.set(type.name, found);
    }
    return found;
  }

  /** Folder defaults that apply in a directory, nearest last, and any problem with them. */
  private inherited(chain: DefaultsFile[], type: SiteType): { layers: Fields[]; warnings: Warning[]; error: FileError | null; subfolderAnchor: string | null } {
    const layers: Fields[] = [];
    const warnings: Warning[] = [];
    let error: FileError | null = null;
    let subfolderAnchor: string | null = null;
    for (const file of chain) {
      const read = this.defaultsFor(file, type);
      if (read.error && !error) {
        error = {
          code: 'invalid_defaults',
          message: `${file.rel}${read.error.line ? ` line ${read.error.line}` : ''}: ${read.error.message}`,
          line: null,
        };
      }
      warnings.push(...read.warnings.map((w) => ({ code: w.code, message: `${file.rel}: ${w.message}` })));
      layers.push(read.fields);
      if (read.fields.subfolders !== undefined) subfolderAnchor = file.dir;
    }
    return { layers, warnings, error, subfolderAnchor };
  }

  private async imageInfo(file: FoundFile | { rel: string; abs: string }): Promise<{ hash: string; meta: ImageMeta }> {
    const stat = fs.statSync(file.abs);
    this.seenImages.add(file.rel);
    const cached = this.cache.images[file.rel];
    if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) return cached;
    const entry = { size: stat.size, mtimeMs: stat.mtimeMs, hash: await hashFile(file.abs), meta: await readImageMeta(file.abs) };
    this.cache.images[file.rel] = entry;
    return entry;
  }

  private walk(dirRel: string, chain: DefaultsFile[], markdown: FoundFile[], images: FoundFile[], others: FoundFile[]): void {
    const own = this.loadDefaults(dirRel);
    const here = own ? [...chain, own] : chain;
    let names: fs.Dirent[];
    try {
      names = fs.readdirSync(path.join(this.root, dirRel), { withFileTypes: true });
    } catch {
      return;
    }
    names.sort((a, b) => a.name.localeCompare(b.name));
    for (const item of names) {
      if (skipped(item.name)) continue;
      const rel = `${dirRel}/${item.name}`;
      if (item.isDirectory()) {
        this.walk(rel, here, markdown, images, others);
        continue;
      }
      if (!item.isFile()) continue;
      if (RESERVED.has(item.name.toLowerCase())) continue;
      const ext = path.extname(item.name).toLowerCase();
      const found: FoundFile = { rel, abs: path.join(this.root, rel), dir: dirRel, base: path.basename(item.name, path.extname(item.name)), ext, chain: here };
      if (MARKDOWN.includes(ext)) markdown.push(found);
      else if (IMAGE_EXTENSIONS.includes(ext)) images.push(found);
      else others.push(found);
    }
  }

  private hasFiles(dirRel: string): boolean {
    let names: fs.Dirent[];
    try {
      names = fs.readdirSync(path.join(this.root, dirRel), { withFileTypes: true });
    } catch {
      return false;
    }
    return names.some((item) => !skipped(item.name) && (item.isFile() || (item.isDirectory() && this.hasFiles(`${dirRel}/${item.name}`))));
  }

  private subfolderTerms(type: SiteType, taxonomy: string, anchor: string | null, top: string, dir: string): string[][] {
    const from = anchor && anchor.length >= top.length ? anchor : top;
    const below = dir.length > from.length ? dir.slice(from.length + 1).split('/').filter(Boolean) : [];
    if (below.length === 0) return [];
    return this.site.taxonomies[taxonomy]?.hierarchical ? [below] : below.map((name) => [name]);
  }

  private async scanType(top: string, type: SiteType, rootDefaults: DefaultsFile | null): Promise<void> {
    const markdown: FoundFile[] = [];
    const images: FoundFile[] = [];
    const others: FoundFile[] = [];
    this.walk(top, rootDefaults ? [rootDefaults] : [], markdown, images, others);

    const imageByPath = new Map(images.map((image) => [image.rel.toLowerCase(), image]));
    const used = new Set<string>();
    const built: Entry[] = [];

    for (const file of markdown) {
      const slug = slugify(file.base);
      const entry: Entry = {
        key: `${type.name}/${slug}`,
        path: file.rel,
        type: type.name,
        slug,
        lone: false,
        desired: null,
        tokens: [],
        hash: null,
        src: null,
        warnings: [],
        error: null,
        files: [file.abs],
        own: {},
        inherited: {},
      };
      built.push(entry);
      if (!slug) {
        entry.error = { code: 'invalid_name', message: 'This filename has no letters or digits to make a slug from. Rename the file.', line: null };
        continue;
      }

      let source: string;
      try {
        source = fs.readFileSync(file.abs, 'utf8');
      } catch (cause) {
        entry.error = { code: 'unreadable', message: `Could not read the file: ${(cause as Error).message}`, line: null };
        continue;
      }
      const parsed = parseFrontMatter(source);
      const inherited = this.inherited(file.chain, type);
      entry.warnings.push(...inherited.warnings);

      // A same-named image is claimed even when the file has an error, so it is never mistaken for a lone image.
      const sameName = IMAGE_EXTENSIONS.map((ext) => imageByPath.get(`${file.dir}/${file.base}${ext}`.toLowerCase())).filter(Boolean) as FoundFile[];
      for (const image of sameName) used.add(image.rel);

      if (parsed.error) {
        entry.error = parsed.error;
        continue;
      }
      if (inherited.error) {
        entry.error = inherited.error;
        continue;
      }
      const own = readFields(parsed.data, parsed.lines, type, this.site, false, file.rel);
      entry.warnings.push(...own.warnings);
      if (own.error) {
        entry.error = own.error;
        continue;
      }
      const fields = mergeFields([...inherited.layers, own.fields]);
      entry.own = own.fields;
      entry.inherited = mergeFields(inherited.layers);
      const body = parseBody(parsed.body, !fields.title);
      entry.tokens = body.tokens;

      // Main image: `image:` in front matter, else the image with the same name.
      let main: FoundFile | null = null;
      if (fields.image === false) main = null;
      else if (typeof fields.image === 'string') {
        const rel = path.posix.normalize(fields.image.startsWith('/') ? fields.image.slice(1) : `${file.dir}/${fields.image}`);
        const abs = path.join(this.root, rel);
        const ext = path.extname(rel).toLowerCase();
        if (rel.startsWith('..') || !fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
          entry.error = { code: 'missing_image', message: `\`image: ${fields.image}\` points at a file that does not exist.`, line: parsed.lines.image ?? null };
          continue;
        }
        if (!IMAGE_EXTENSIONS.includes(ext)) {
          entry.error = { code: 'unsupported_image', message: `\`image\` must be one of ${IMAGE_EXTENSIONS.join(', ')}.`, line: parsed.lines.image ?? null };
          continue;
        }
        main = imageByPath.get(rel.toLowerCase()) ?? { rel, abs, dir: path.posix.dirname(rel), base: path.basename(rel, ext), ext, chain: [] };
        used.add(main.rel);
      } else if (sameName.length > 0) {
        main = sameName[0]!;
        if (sameName.length > 1) {
          entry.warnings.push({ code: 'multiple_images', message: `Several images are named ${file.base}. Using ${path.basename(main.rel)}.` });
        }
      }

      // Images referenced from the body.
      const refs: LocalRef[] = [];
      for (const src of body.localImages) {
        let decoded = src;
        try {
          decoded = decodeURI(src);
        } catch {
          /* keep as written */
        }
        const clean = decoded.split(/[?#]/)[0]!;
        const rel = path.posix.normalize(clean.startsWith('/') ? clean.slice(1) : `${file.dir}/${clean}`);
        const abs = path.join(this.root, rel);
        const ext = path.extname(rel).toLowerCase();
        const lineIndex = source.split(/\r?\n/).findIndex((line) => line.includes(src));
        const line = lineIndex >= 0 ? lineIndex + 1 : null;
        if (rel.startsWith('..') || !fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
          entry.error = { code: 'missing_image', message: `The image ${src} does not exist. Paths are relative to this file.`, line };
          break;
        }
        if (!IMAGE_EXTENSIONS.includes(ext)) {
          entry.error = { code: 'unsupported_image', message: `${src} is not a supported image (${IMAGE_EXTENSIONS.join(', ')}).`, line };
          break;
        }
        used.add(rel);
        const info = await this.imageInfo({ rel, abs });
        refs.push({ src, rel, abs, hash: info.hash });
        entry.files.push(abs);
      }
      if (entry.error) continue;

      let image: MainImage | null = null;
      let meta: ImageMeta | null = null;
      if (main) {
        const info = await this.imageInfo(main);
        meta = info.meta;
        entry.files.push(main.abs);
        image = {
          rel: main.rel,
          abs: main.abs,
          hash: info.hash,
          alt: fields.alt ?? meta.alt ?? meta.description ?? '',
          caption: fields.caption ?? meta.description ?? '',
          placement: fields.image_placement ?? 'featured',
        };
        if (!image.alt) entry.warnings.push({ code: 'missing_alt', message: `No alt text. Add \`alt:\` to ${path.basename(file.rel)}.` });
      }

      entry.desired = this.desired(type, slug, fields, inherited.subfolderAnchor, top, file.dir, {
        title: fields.title || body.title || meta?.title || humanise(file.base),
        image,
        meta,
        refs,
        body: parsed.body,
        headingTitle: !fields.title && !!body.title,
        warnings: entry.warnings,
      });
      entry.src = sha256(`${source}\0${image?.hash ?? ''}`);
    }

    // Images that belong to no Markdown file.
    for (const image of images) {
      if (used.has(image.rel)) continue;
      const inherited = this.inherited(image.chain, type);
      const fields = mergeFields(inherited.layers);
      if (fields.lone_images !== 'post' || inherited.error) {
        const warnings: Warning[] = inherited.error
          ? [{ code: 'invalid_defaults', message: inherited.error.message }]
          : [{ code: 'lone_image', message: `Not uploaded. Add ${image.base}.md beside it to make it a post, or set \`lone_images: post\` in this folder's _defaults.md.` }];
        this.ignored.push(result(image.rel, type.name, 'ignored', warnings, null));
        continue;
      }
      const slug = slugify(image.base);
      const entry: Entry = {
        key: `${type.name}/${slug}`,
        path: image.rel,
        type: type.name,
        slug,
        lone: true,
        desired: null,
        tokens: [],
        hash: null,
        src: null,
        warnings: [...inherited.warnings],
        error: null,
        files: [image.abs],
        own: {},
        inherited: fields,
      };
      built.push(entry);
      if (!slug) {
        entry.error = { code: 'invalid_name', message: 'This filename has no letters or digits to make a slug from. Rename the file.', line: null };
        continue;
      }
      const info = await this.imageInfo(image);
      const main: MainImage = {
        rel: image.rel,
        abs: image.abs,
        hash: info.hash,
        alt: fields.alt ?? info.meta.alt ?? info.meta.description ?? '',
        caption: fields.caption ?? info.meta.description ?? '',
        placement: fields.image_placement ?? 'featured',
      };
      if (!main.alt) entry.warnings.push({ code: 'missing_alt', message: `No alt text. Add ${image.base}.md beside the image with \`alt:\`.` });
      entry.desired = this.desired(type, slug, fields, inherited.subfolderAnchor, top, image.dir, {
        title: info.meta.title || humanise(image.base),
        image: main,
        meta: info.meta,
        refs: [],
        body: '',
        headingTitle: false,
        warnings: entry.warnings,
      });
      entry.src = sha256(`lone\0${info.hash}`);
    }

    for (const other of others) {
      this.ignored.push(
        result(other.rel, type.name, 'ignored', [{ code: 'unsupported_file', message: `Not synced. DropWP reads Markdown files and ${IMAGE_EXTENSIONS.join(', ')} images.` }], null),
      );
    }

    // Two files with one slug: neither is synced.
    const byKey = new Map<string, Entry[]>();
    for (const entry of built) byKey.set(entry.key, [...(byKey.get(entry.key) ?? []), entry]);
    for (const group of byKey.values()) {
      if (group.length < 2 || !group[0]!.slug) continue;
      for (const entry of group) {
        const rivals = group.filter((other) => other !== entry).map((other) => other.path);
        entry.desired = null;
        entry.error = { code: 'duplicate_slug', message: `Same slug as ${rivals.join(', ')}. Rename one of them.`, line: null };
      }
    }

    // Parents, for hierarchical post types.
    const valid = new Map(built.filter((entry) => entry.desired).map((entry) => [entry.key, entry]));
    for (const entry of built) {
      if (!entry.desired?.parent) continue;
      const parent = valid.get(`${type.name}/${entry.desired.parent}`);
      if (!parent) {
        entry.error = {
          code: 'missing_parent',
          message: `This file is in the folder "${path.posix.basename(path.posix.dirname(entry.path))}", so it needs a parent page: add ${top}/${entry.desired.parent}.md.`,
          line: null,
        };
        entry.desired = null;
      }
    }

    for (const entry of built) {
      if (entry.desired) entry.hash = hashDesired(entry.desired);
      this.entries.push(entry);
    }
  }

  private desired(
    type: SiteType,
    slug: string,
    fields: Fields,
    subfolderAnchor: string | null,
    top: string,
    dir: string,
    extra: { title: string; image: MainImage | null; meta: ImageMeta | null; refs: LocalRef[]; body: string; headingTitle: boolean; warnings: Warning[] },
  ): Desired {
    const terms: Record<string, string[][]> = {};
    for (const [taxonomy, names] of Object.entries(fields.terms ?? {})) terms[taxonomy] = names.map((name) => [name]);

    let parent: string | null = null;
    if (typeof fields.subfolders === 'string') {
      const fromFolders = this.subfolderTerms(type, fields.subfolders, subfolderAnchor, top, dir);
      if (fromFolders.length) terms[fields.subfolders] = [...(terms[fields.subfolders] ?? []), ...fromFolders];
    } else if (type.hierarchical) {
      // The folder a page sits in is its parent. A page named like its own folder belongs to the folder above.
      const folders = dir.length > top.length ? dir.slice(top.length + 1).split('/').filter(Boolean).map(slugify) : [];
      while (folders.length && folders[folders.length - 1] === slug) folders.pop();
      parent = folders.length ? folders[folders.length - 1]! : null;
    }

    let date: string | null = fields.date ?? null;
    if (date === 'image') {
      date = extra.meta?.date ?? null;
      if (!date) extra.warnings.push({ code: 'no_capture_date', message: '`date: image` was set but the image has no capture date. WordPress will set the date.' });
    }

    if (extra.image && extra.image.placement !== 'content' && !type.supports.includes('thumbnail')) {
      extra.warnings.push({ code: 'featured_unsupported', message: `The ${type.name} post type has no featured image. Set \`image_placement: content\`.` });
    }
    if (fields.excerpt && !type.supports.includes('excerpt')) {
      extra.warnings.push({ code: 'excerpt_unsupported', message: `The ${type.name} post type has no excerpt, so \`excerpt\` was ignored.` });
    }

    return {
      type: type.name,
      slug,
      title: extra.title,
      status: fields.status ?? 'draft',
      date,
      dateGmt: date !== null && fields.date !== 'image' && !!fields.dateGmt,
      excerpt: fields.excerpt ?? null,
      terms,
      parent,
      image: extra.image,
      refs: extra.refs,
      body: extra.body,
      headingTitle: extra.headingTitle,
    };
  }

  async run(): Promise<ScanResult> {
    let top: fs.Dirent[] = [];
    try {
      top = fs.readdirSync(this.root, { withFileTypes: true });
    } catch {
      /* a missing folder is reported by the caller */
    }
    const rootDefaults = this.loadDefaults('');
    const folders = Object.values(this.site.types).map((t) => (t.name === 'post' ? 'posts/' : t.name === 'page' ? 'pages/' : `${t.restBase}/`));
    for (const item of top.sort((a, b) => a.name.localeCompare(b.name))) {
      if (item.isFile() && !skipped(item.name) && !TOP_LEVEL_DOCS.has(item.name.toLowerCase())) {
        // A post or photo dropped beside the folders instead of inside one is the easiest mistake to make.
        const ext = path.extname(item.name).toLowerCase();
        if (MARKDOWN.includes(ext) || IMAGE_EXTENSIONS.includes(ext)) {
          this.ignored.push(
            result(item.name, null, 'ignored', [{ code: 'top_level', message: `Not synced: files at the top level are ignored. Move it into a post type folder (${folders.join(', ')}).` }], null),
          );
        }
        continue;
      }
      if (!item.isDirectory() || skipped(item.name)) continue;
      this.topFolders.add(item.name);
      const type = resolveFolderType(item.name, this.site);
      if (!type) {
        if (!this.hasFiles(item.name)) continue;
        this.staleSiteInfo = true;
        const valid = Object.values(this.site.types).map((t) => (t.name === 'post' ? 'posts' : t.name === 'page' ? 'pages' : t.restBase));
        this.folderErrors.push(
          result(`${item.name}/`, null, 'error', [], {
            code: 'unknown_type',
            message: `No post type on this site matches the folder "${item.name}", so nothing in it is synced. Folder names that work: ${valid.join(', ')}. Start a folder name with _ to have DropWP ignore it.`,
            line: null,
          }),
        );
        continue;
      }
      await this.scanType(item.name, type, rootDefaults);
    }
    for (const rel of Object.keys(this.cache.images)) if (!this.seenImages.has(rel)) delete this.cache.images[rel];
    this.entries.sort((a, b) => a.path.localeCompare(b.path));
    return { entries: this.entries, ignored: this.ignored, folderErrors: this.folderErrors, topFolders: this.topFolders, staleSiteInfo: this.staleSiteInfo };
  }
}

export function hashDesired(desired: Desired): string {
  return sha256(
    stableStringify({
      v: RENDER_VERSION,
      type: desired.type,
      slug: desired.slug,
      title: desired.title,
      status: desired.status,
      date: desired.date,
      dateGmt: desired.dateGmt,
      excerpt: desired.excerpt,
      terms: desired.terms,
      parent: desired.parent,
      image: desired.image ? { hash: desired.image.hash, alt: desired.image.alt, caption: desired.image.caption, placement: desired.image.placement } : null,
      refs: desired.refs.map((ref) => [ref.src, ref.hash]),
      body: desired.body,
      headingTitle: desired.headingTitle,
    }),
  );
}

/** Reads the folder and works out what each file says the site should hold. Does not contact the site. */
export function scanFolder(root: string, site: SiteInfo, cache: Cache): Promise<ScanResult> {
  return new Scanner(root, site, cache).run();
}
