export type FileState = 'synced' | 'pending' | 'conflict' | 'held' | 'error' | 'ignored';
/** `pull`: the file was written from the site. `remove`: the post went from the site, so its file was put aside. */
export type Action = 'create' | 'update' | 'move' | 'trash' | 'pull' | 'remove' | 'none';

export interface Warning {
  code: string;
  message: string;
}

export interface FileError {
  code: string;
  message: string;
  line: number | null;
}

/** One object per file, as documented in SPEC.md section 8. */
export interface FileResult {
  path: string;
  state: FileState;
  action: Action;
  id: number | null;
  type: string | null;
  status: string | null;
  url: string | null;
  edit_url: string | null;
  warnings: Warning[];
  error: FileError | null;
}

export interface SiteType {
  name: string;
  restBase: string;
  label: string;
  hierarchical: boolean;
  taxonomies: string[];
  supports: string[];
}

export interface SiteTaxonomy {
  name: string;
  restBase: string;
  label: string;
  hierarchical: boolean;
}

export interface SiteInfo {
  name: string;
  /** Front-end address, no trailing slash. */
  home: string;
  /** WordPress address (where wp-admin lives), no trailing slash. */
  url: string;
  apiRoot: string;
  /** The address the folder was connected with, which may differ from `home` (www, a redirect). */
  requested?: string;
  types: Record<string, SiteType>;
  taxonomies: Record<string, SiteTaxonomy>;
  fetchedAt: string;
}

export interface FolderConfig {
  site: string;
  apiRoot: string;
  user: string;
}

export interface Credentials {
  site: string;
  apiRoot: string | null;
  user: string;
  password: string;
  source: 'env' | 'keychain';
}

/** Raised for problems that stop a whole command. `exitCode` 2 means not connected, auth failed or site unreachable. */
export class DropError extends Error {
  code: string;
  exitCode: number;
  constructor(code: string, message: string, exitCode = 2) {
    super(message);
    this.code = code;
    this.exitCode = exitCode;
  }
}
