import path from 'node:path';
import type { SiteInfo, SiteTaxonomy, SiteType } from './types.js';
import { readJson, writeFileAtomic } from './util.js';
import type { SiteIndex, WpClient } from './wp.js';

interface RawType {
  slug: string;
  name: string;
  rest_base: string;
  rest_namespace?: string;
  hierarchical: boolean;
  viewable?: boolean;
  visibility?: { show_ui?: boolean; show_in_nav_menus?: boolean };
  taxonomies?: string[];
  supports?: Record<string, unknown>;
}

interface RawTaxonomy {
  slug: string;
  name: string;
  rest_base: string;
  rest_namespace?: string;
  hierarchical: boolean;
}

const INTERNAL_TYPES = new Set(['attachment', 'nav_menu_item', 'revision']);

/** Reads the post types and taxonomies DropWP can use on this site. */
export async function fetchSiteInfo(client: WpClient, index: SiteIndex): Promise<SiteInfo> {
  const [rawTypes, rawTaxonomies] = await Promise.all([
    client.get<Record<string, RawType>>('wp/v2/types', { context: 'edit' }),
    client.get<Record<string, RawTaxonomy>>('wp/v2/taxonomies', { context: 'edit' }),
  ]);

  const taxonomies: Record<string, SiteTaxonomy> = {};
  for (const [name, tax] of Object.entries(rawTaxonomies ?? {})) {
    if ((tax.rest_namespace ?? 'wp/v2') !== 'wp/v2') continue;
    taxonomies[name] = { name, restBase: tax.rest_base, label: tax.name, hierarchical: !!tax.hierarchical };
  }

  const types: Record<string, SiteType> = {};
  for (const [name, type] of Object.entries(rawTypes ?? {})) {
    if (INTERNAL_TYPES.has(name) || name.startsWith('wp_')) continue;
    if ((type.rest_namespace ?? 'wp/v2') !== 'wp/v2') continue;
    if (type.viewable === false) continue;
    // Types a plugin keeps to itself (emails, redirects, form entries) are viewable but left out of menus.
    if (type.visibility && (type.visibility.show_ui === false || type.visibility.show_in_nav_menus === false)) continue;
    if (/[^a-z0-9_-]/i.test(type.rest_base)) continue;
    types[name] = {
      name,
      restBase: type.rest_base,
      label: type.name,
      hierarchical: !!type.hierarchical,
      taxonomies: (type.taxonomies ?? []).filter((tax) => taxonomies[tax]),
      supports: Object.keys(type.supports ?? {}),
    };
  }

  const used = new Set(Object.values(types).flatMap((type) => type.taxonomies));
  for (const name of Object.keys(taxonomies)) if (!used.has(name)) delete taxonomies[name];

  return {
    name: index.name,
    home: index.home,
    url: index.url,
    apiRoot: index.apiRoot,
    types,
    taxonomies,
    fetchedAt: new Date().toISOString(),
  };
}

export function siteInfoPath(root: string): string {
  return path.join(root, '.dropwp', 'site.json');
}

export function loadSiteInfo(root: string): SiteInfo | null {
  const info = readJson<SiteInfo>(siteInfoPath(root));
  return info && info.types && info.taxonomies ? info : null;
}

export function saveSiteInfo(root: string, info: SiteInfo): void {
  writeFileAtomic(siteInfoPath(root), `${JSON.stringify(info, null, 2)}\n`);
}

/** Which post type a top-level folder holds. `posts` and `pages` always work; others match a type's name or REST base. */
export function resolveFolderType(folder: string, site: SiteInfo): SiteType | null {
  const name = folder.toLowerCase();
  if (name === 'posts' && site.types.post) return site.types.post;
  if (name === 'pages' && site.types.page) return site.types.page;
  for (const type of Object.values(site.types)) {
    if (type.name.toLowerCase() === name || type.restBase.toLowerCase() === name) return type;
  }
  return null;
}

/** The folder name to suggest for each post type. */
export function folderNameFor(type: SiteType): string {
  return type.restBase || type.name;
}

/** The front matter key for a taxonomy. */
export function keyForTaxonomy(tax: SiteTaxonomy): string {
  if (tax.name === 'category') return 'categories';
  if (tax.name === 'post_tag') return 'tags';
  return tax.name;
}
