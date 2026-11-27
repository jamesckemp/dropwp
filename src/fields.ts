import type { FileError, SiteInfo, SiteType, Warning } from './types.js';

export type PostStatus = 'draft' | 'publish' | 'private' | 'pending';
export type Placement = 'featured' | 'content' | 'both';

/** Front matter after validation. Only keys that were written are present. */
export interface Fields {
  title?: string;
  status?: PostStatus;
  /** Normalised `YYYY-MM-DDTHH:MM:SS`, or the word `image`. */
  date?: string;
  dateGmt?: boolean;
  excerpt?: string;
  image?: string | false;
  image_placement?: Placement;
  alt?: string;
  caption?: string;
  /** Taxonomy name to term names. */
  terms?: Record<string, string[]>;
  /** Folder-only: taxonomy that subfolders become terms of, or false to turn it off. */
  subfolders?: string | false;
  /** Folder-only. */
  lone_images?: 'post' | 'ignore';
}

export interface FieldsResult {
  fields: Fields;
  warnings: Warning[];
  error: FileError | null;
}

const STATUSES = ['draft', 'publish', 'private', 'pending'];
const PLACEMENTS = ['featured', 'content', 'both'];
const DATE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?)?\s*(Z|[+-]\d{2}:?\d{2})?$/;

/** Finds the taxonomy a front matter key refers to for this post type, or null. */
export function resolveTaxonomy(key: string, type: SiteType, site: SiteInfo): string | null {
  const wanted = key.toLowerCase();
  for (const name of type.taxonomies) {
    const tax = site.taxonomies[name];
    if (!tax) continue;
    if (name.toLowerCase() === wanted || tax.restBase.toLowerCase() === wanted) return name;
  }
  return null;
}

function asString(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return null;
}

function asList(value: unknown): string[] | null {
  if (value === null || value === undefined) return [];
  if (Array.isArray(value)) {
    const out: string[] = [];
    for (const item of value) {
      const s = asString(item);
      if (s === null) return null;
      if (s.trim()) out.push(s.trim());
    }
    return out;
  }
  const s = asString(value);
  if (s === null) return null;
  return s
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
}

export function parseDate(value: unknown): { date: string; gmt: boolean } | null {
  let text: string | null = null;
  if (value instanceof Date) text = value.toISOString();
  else text = asString(value);
  if (text === null) return null;
  text = text.trim();
  if (text.toLowerCase() === 'image') return { date: 'image', gmt: false };
  const m = DATE.exec(text);
  if (!m) return null;
  const [, y, mo, d, h = '00', mi = '00', s = '00', zone] = m;
  const local = `${y}-${mo}-${d}T${h}:${mi}:${s}`;
  if (!zone) {
    const check = new Date(`${local}Z`);
    return Number.isNaN(check.getTime()) ? null : { date: local, gmt: false };
  }
  const offset = zone === 'Z' ? 'Z' : zone.includes(':') ? zone : `${zone.slice(0, 3)}:${zone.slice(3)}`;
  const instant = new Date(`${local}${offset}`);
  if (Number.isNaN(instant.getTime())) return null;
  return { date: instant.toISOString().slice(0, 19), gmt: true };
}

/**
 * Validates front matter for one post type.
 * `folder` is true for `_defaults.md`, which may not set `title` or `image` and may set the folder-only keys.
 */
export function readFields(
  data: Record<string, unknown>,
  lines: Record<string, number>,
  type: SiteType,
  site: SiteInfo,
  folder: boolean,
  fileLabel: string,
): FieldsResult {
  const fields: Fields = {};
  const warnings: Warning[] = [];
  let error: FileError | null = null;
  const fail = (key: string, message: string) => {
    if (!error) error = { code: 'invalid_value', message, line: lines[key] ?? null };
  };
  const taxonomyHelp = () => {
    const names = type.taxonomies
      .map((name) => site.taxonomies[name])
      .filter(Boolean)
      .map((tax) => (tax!.name === 'category' ? 'categories' : tax!.name === 'post_tag' ? 'tags' : tax!.name));
    return names.length ? ` Taxonomies for ${type.name}: ${names.join(', ')}.` : '';
  };

  for (const [key, value] of Object.entries(data)) {
    switch (key) {
      case 'title': {
        if (folder) {
          warnings.push({ code: 'unknown_key', message: `\`title\` cannot be a folder default. Remove it from ${fileLabel}.` });
          break;
        }
        const s = asString(value);
        if (s === null) fail(key, '`title` must be text.');
        else fields.title = s.trim();
        break;
      }
      case 'status': {
        const s = asString(value)?.trim().toLowerCase();
        if (!s || !STATUSES.includes(s)) fail(key, `\`status\` must be one of ${STATUSES.join(', ')}.`);
        else fields.status = s as PostStatus;
        break;
      }
      case 'date': {
        const parsed = parseDate(value);
        if (!parsed) fail(key, '`date` must look like 2026-01-31, 2026-01-31 09:30, or the word `image`.');
        else {
          fields.date = parsed.date;
          fields.dateGmt = parsed.gmt;
        }
        break;
      }
      case 'excerpt':
      case 'alt':
      case 'caption': {
        const s = value === null ? '' : asString(value);
        if (s === null) fail(key, `\`${key}\` must be text.`);
        else fields[key] = s.trim();
        break;
      }
      case 'image': {
        if (folder) {
          warnings.push({ code: 'unknown_key', message: `\`image\` cannot be a folder default. Remove it from ${fileLabel}.` });
          break;
        }
        if (value === false || value === null) fields.image = false;
        else {
          const s = asString(value);
          if (s === null || !s.trim()) fail(key, '`image` must be a path to an image, or `false` for no image.');
          else fields.image = s.trim();
        }
        break;
      }
      case 'image_placement': {
        const s = asString(value)?.trim().toLowerCase();
        if (!s || !PLACEMENTS.includes(s)) fail(key, `\`image_placement\` must be one of ${PLACEMENTS.join(', ')}.`);
        else fields.image_placement = s as Placement;
        break;
      }
      case 'subfolders': {
        if (!folder) {
          warnings.push({ code: 'unknown_key', message: '`subfolders` only works in a `_defaults.md` file.' });
          break;
        }
        if (value === false || value === null) {
          fields.subfolders = false;
          break;
        }
        const s = asString(value)?.trim();
        const tax = s ? resolveTaxonomy(s, type, site) : null;
        if (!tax) fail(key, `\`subfolders\` must name a taxonomy of this post type.${taxonomyHelp()}`);
        else fields.subfolders = tax;
        break;
      }
      case 'lone_images': {
        if (!folder) {
          warnings.push({ code: 'unknown_key', message: '`lone_images` only works in a `_defaults.md` file.' });
          break;
        }
        const s = asString(value)?.trim().toLowerCase();
        if (s !== 'post' && s !== 'ignore') fail(key, '`lone_images` must be `post` or `ignore`.');
        else fields.lone_images = s;
        break;
      }
      default: {
        const tax = resolveTaxonomy(key, type, site);
        if (!tax) {
          warnings.push({
            code: 'unknown_key',
            message: `Unknown key \`${key}\` was ignored.${taxonomyHelp()}`,
          });
          break;
        }
        const list = asList(value);
        if (list === null) fail(key, `\`${key}\` must be a list of names.`);
        else (fields.terms ??= {})[tax] = list;
      }
    }
  }
  return { fields, warnings, error };
}

/** Later sets of fields win. A value replaces the inherited value for the same key; lists are not merged. */
export function mergeFields(layers: Fields[]): Fields {
  const out: Fields = {};
  for (const layer of layers) {
    const { terms, ...rest } = layer;
    Object.assign(out, rest);
    if (terms) out.terms = { ...(out.terms ?? {}), ...terms };
  }
  return out;
}
