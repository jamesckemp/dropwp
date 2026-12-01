import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function sha256(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

/** JSON with object keys sorted, so equal values always hash the same. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
}

/** Filename to slug, following WordPress's sanitize_title closely enough that the site keeps what we send. */
/**
 * A slug the site sent, as a filename. WordPress keeps percent-encoded octets in slugs, so a decoded slug can hold
 * a slash or dots; anything that could leave its folder is slugified instead.
 */
export function safeSlug(raw: string): string {
  let slug = raw;
  try {
    slug = decodeURIComponent(raw);
  } catch {
    /* keep it as it is */
  }
  // eslint-disable-next-line no-control-regex
  if (/[/\\\x00-\x1f]/.test(slug) || slug.startsWith('.')) return slugify(slug);
  return slug;
}

export function slugify(name: string): string {
  let s = name.normalize('NFD').replace(/[̀-ͯ]/g, '').normalize('NFC');
  s = s.toLowerCase();
  s = s.replace(/[./–— ]/g, '-');
  s = s.replace(/[^\p{L}\p{N} _-]/gu, '');
  s = s.trim().replace(/\s+/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '');
  return s;
}

/** Filename to a readable title: "lake-sunrise" becomes "Lake sunrise". */
export function humanise(name: string): string {
  const s = name.replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (s && s === s.toLowerCase()) return s.charAt(0).toUpperCase() + s.slice(1);
  return s;
}

/** Escape text for HTML, leaving existing character references alone. */
export function escapeText(text: string): string {
  return text
    .replace(/&(?!(#\d{1,7}|#[Xx][a-fA-F0-9]{1,6}|[A-Za-z][A-Za-z0-9]{1,31});)/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/** Escape everything, for text that must appear literally (code). */
export function escapeAll(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function escapeAttr(text: string): string {
  return escapeText(text).replace(/"/g, '&quot;');
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

export function decodeEntities(text: string): string {
  return text.replace(/&(#\d+|#[xX][0-9a-fA-F]+|[A-Za-z]+);/g, (whole, body: string) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[body] ?? whole;
  });
}

export function writeFileAtomic(file: string, data: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

export function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return null;
  }
}

export function toPosix(p: string): string {
  return p.split(path.sep).join('/');
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export const IMAGE_EXTENSIONS = ['.jpg', '.jpeg', '.png', '.webp', '.gif'];

export const MIME_TYPES: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

export const VERSION = '0.1.0';
