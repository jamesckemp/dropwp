import path from 'node:path';
import type { ImageMeta } from './imagemeta.js';
import { readJson, writeFileAtomic } from './util.js';

export interface MediaState {
  id: number;
  url: string;
  sizeSlug: string;
  /** Fingerprint of the title, alt text, caption and parent last sent for this attachment. */
  meta?: string;
}

export interface PostState {
  path: string;
  id: number;
  type: string;
  slug: string;
  /** Hash of what the folder said when this post was last synced. Null while a create is unfinished. */
  hash: string | null;
  /** Hash of the source file and its main image, used to recognise a rename. */
  src: string | null;
  /** The post's modified time on the site after our last write. */
  modified: string | null;
  /** Fingerprint of the title, content, status and excerpt on the site after our last write. */
  remote: string | null;
  status: string;
  link: string;
  /** True when trashing this post is waiting for `--allow-deletes`. */
  held?: boolean;
}

export interface Issue {
  path: string;
  state: 'conflict' | 'error';
  code: string;
  message: string;
  line: number | null;
  /** Hash of the folder's version when the problem was found. */
  hash: string | null;
}

export interface State {
  version: 1;
  /** Keyed by `<post type>/<slug>`: a post's identity is its top-level folder and filename. */
  posts: Record<string, PostState>;
  /** Uploaded files, keyed by content hash. */
  media: Record<string, MediaState>;
  issues: Record<string, Issue>;
  /** Post types whose every post is kept in the folder, including posts created on the site. Set by `dropwp import`. */
  mirror: string[];
}

export function statePath(root: string): string {
  return path.join(root, '.dropwp', 'state.json');
}

export function loadState(root: string): State {
  const state = readJson<State>(statePath(root));
  return {
    version: 1,
    posts: state?.posts ?? {},
    media: state?.media ?? {},
    issues: state?.issues ?? {},
    mirror: state?.mirror ?? [],
  };
}

export function saveState(root: string, state: State): void {
  const sorted = <T>(record: Record<string, T>) => Object.fromEntries(Object.entries(record).sort(([a], [b]) => a.localeCompare(b)));
  writeFileAtomic(
    statePath(root),
    `${JSON.stringify({ version: 1, mirror: [...state.mirror].sort(), posts: sorted(state.posts), media: sorted(state.media), issues: sorted(state.issues) }, null, 2)}\n`,
  );
}

// --- Image cache: hashing and reading metadata from large images is slow, so remember it per file. ---

export interface CacheEntry {
  size: number;
  mtimeMs: number;
  hash: string;
  meta: ImageMeta;
}

export interface Cache {
  images: Record<string, CacheEntry>;
}

function cachePath(root: string): string {
  return path.join(root, '.dropwp', 'cache.json');
}

export function loadCache(root: string): Cache {
  return { images: readJson<Cache>(cachePath(root))?.images ?? {} };
}

export function saveCache(root: string, cache: Cache): void {
  writeFileAtomic(cachePath(root), JSON.stringify(cache));
}
