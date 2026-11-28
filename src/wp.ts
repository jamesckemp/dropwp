import { DropError } from './types.js';
import { VERSION } from './util.js';

export class WpError extends Error {
  code: string;
  status: number;
  data: unknown;
  /** True when the site could not be reached at all. */
  network: boolean;
  constructor(code: string, message: string, status: number, data: unknown = null, network = false) {
    super(message);
    this.code = code;
    this.status = status;
    this.data = data;
    this.network = network;
  }
}

const AUTH_CODES = new Set([
  'rest_not_logged_in',
  'incorrect_password',
  'invalid_username',
  'invalid_email',
  'application_passwords_disabled',
  'application_passwords_disabled_for_user',
]);

/** Errors that stop the whole pass, as opposed to a problem with one file. */
export function isFatal(error: unknown): error is WpError {
  return error instanceof WpError && (error.network || error.status === 401 || error.status === 429 || AUTH_CODES.has(error.code));
}

export function fatalToDropError(error: WpError, site: string): DropError {
  if (error.network) return new DropError('unreachable', `Could not reach ${site}: ${error.message}`, 2);
  if (error.status === 429) return new DropError('rate_limited', `${site} is rate-limiting requests. Try again in a few minutes.`, 2);
  return new DropError(
    'auth_failed',
    `${site} rejected the application password (${error.message.replace(/<[^>]+>/g, '')}). Run \`dropwp connect\` again to create a new one.`,
    2,
  );
}

type Query = Record<string, string | number | boolean | undefined>;

interface RequestOptions {
  query?: Query;
  json?: unknown;
  form?: FormData;
  timeoutMs?: number;
}

export function buildUrl(apiRoot: string, route: string, query?: Query): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query ?? {})) if (value !== undefined) params.set(key, String(value));
  const clean = route.replace(/^\/+/, '');
  if (apiRoot.includes('rest_route=')) {
    const [base] = apiRoot.split('?');
    const all = new URLSearchParams({ rest_route: `/${clean}` });
    for (const [key, value] of params) all.set(key, value);
    return `${base}?${all.toString()}`;
  }
  const qs = params.toString();
  return `${apiRoot.replace(/\/+$/, '')}/${clean}${qs ? `?${qs}` : ''}`;
}

async function parseResponse(response: Response): Promise<unknown> {
  const text = await response.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    throw new WpError(
      'bad_response',
      `The site answered with something that is not JSON (HTTP ${response.status}). A security plugin or firewall may be blocking the REST API.`,
      response.status,
    );
  }
  if (!response.ok) {
    const err = (body ?? {}) as { code?: string; message?: string; data?: unknown };
    throw new WpError(err.code ?? `http_${response.status}`, err.message ?? `HTTP ${response.status}`, response.status, err.data ?? null);
  }
  return body;
}

export class WpClient {
  readonly apiRoot: string;
  private readonly auth: string | null;

  constructor(apiRoot: string, user?: string, password?: string) {
    this.apiRoot = apiRoot;
    this.auth = user && password ? `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}` : null;
  }

  async request<T = unknown>(method: string, route: string, options: RequestOptions = {}): Promise<T> {
    const headers: Record<string, string> = { Accept: 'application/json', 'User-Agent': `dropwp/${VERSION}` };
    if (this.auth) headers.Authorization = this.auth;
    let body: string | FormData | undefined;
    if (options.form) body = options.form;
    else if (options.json !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(options.json);
    }
    let response: Response;
    try {
      response = await fetch(buildUrl(this.apiRoot, route, options.query), {
        method,
        headers,
        body,
        signal: AbortSignal.timeout(options.timeoutMs ?? 60_000),
      });
    } catch (cause) {
      const reason = cause instanceof Error ? ((cause.cause as Error | undefined)?.message ?? cause.message) : String(cause);
      throw new WpError('unreachable', reason, 0, null, true);
    }
    return (await parseResponse(response)) as T;
  }

  get<T = unknown>(route: string, query?: Query): Promise<T> {
    return this.request<T>('GET', route, { query });
  }

  post<T = unknown>(route: string, json: unknown, query?: Query): Promise<T> {
    return this.request<T>('POST', route, { json, query });
  }
}

/**
 * Revokes the Application Password these credentials sign in with. WordPress 5.7 and later can say which
 * one that is; on older sites nothing is revoked.
 */
export async function revokePassword(apiRoot: string, user: string, password: string): Promise<{ revoked: boolean; reason: string }> {
  const client = new WpClient(apiRoot, user, password);
  try {
    const current = await client.request<{ uuid?: string }>('GET', 'wp/v2/users/me/application-passwords/introspect', { timeoutMs: 15_000 });
    if (!current?.uuid) return { revoked: false, reason: 'the site did not say which password this is' };
    await client.request('DELETE', `wp/v2/users/me/application-passwords/${encodeURIComponent(current.uuid)}`, { timeoutMs: 15_000 });
    return { revoked: true, reason: '' };
  } catch (error) {
    if (error instanceof WpError && error.status === 401) return { revoked: true, reason: 'it was already revoked' };
    return { revoked: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

export interface SiteIndex {
  apiRoot: string;
  name: string;
  url: string;
  home: string;
  /** Application Passwords authorisation screen, or null when the site does not offer them. */
  authUrl: string | null;
}

interface RawIndex {
  name?: string;
  url?: string;
  home?: string;
  namespaces?: string[];
  authentication?: Record<string, { endpoints?: { authorization?: string } }>;
}

async function fetchIndex(url: string): Promise<{ index: RawIndex; finalUrl: string } | null> {
  const response = await fetch(url, {
    headers: { Accept: 'application/json', 'User-Agent': `dropwp/${VERSION}` },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) return null;
  try {
    const index = (await response.json()) as RawIndex;
    if (!index || !Array.isArray(index.namespaces)) return null;
    return { index, finalUrl: response.url || url };
  } catch {
    return null;
  }
}

/** `example.com` becomes `https://example.com`. A scheme given explicitly is kept. */
export function normaliseSite(input: string): string {
  let site = input.trim();
  if (!/^https?:\/\//i.test(site)) site = `https://${site}`;
  const url = new URL(site);
  return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, '')}`;
}

/** Finds a site's REST API and reads its index. */
export async function discover(siteInput: string): Promise<SiteIndex> {
  const site = normaliseSite(siteInput);
  const candidates = [`${site}/wp-json/`, `${site}/?rest_route=/`];
  let found: { index: RawIndex; finalUrl: string } | null = null;
  try {
    found = await fetchIndex(candidates[0]!);
    if (!found) {
      const home = await fetch(`${site}/`, { method: 'HEAD', signal: AbortSignal.timeout(30_000) }).catch(() => null);
      const link = home?.headers.get('link') ?? '';
      const match = /<([^>]+)>;\s*rel="https:\/\/api\.w\.org\/"/.exec(link);
      if (match) found = await fetchIndex(match[1]!);
    }
    if (!found) found = await fetchIndex(candidates[1]!);
  } catch (cause) {
    const reason = cause instanceof Error ? ((cause.cause as Error | undefined)?.message ?? cause.message) : String(cause);
    throw new DropError('unreachable', `Could not reach ${site}: ${reason}`, 2);
  }
  if (!found) {
    throw new DropError('not_wordpress', `No WordPress REST API found at ${site}. Check the address, and that the REST API is not blocked.`, 2);
  }
  const { index, finalUrl } = found;
  const apiRoot = finalUrl.includes('rest_route=') ? `${finalUrl.split('?')[0]}?rest_route=/` : finalUrl.replace(/\/*$/, '/');
  return {
    apiRoot,
    name: index.name ?? site,
    url: (index.url ?? site).replace(/\/+$/, ''),
    home: (index.home ?? site).replace(/\/+$/, ''),
    authUrl: index.authentication?.['application-passwords']?.endpoints?.authorization ?? null,
  };
}
