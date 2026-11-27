import { LineCounter, isMap, isScalar, parseDocument } from 'yaml';
import type { FileError } from './types.js';

export interface ParsedFile {
  /** Front matter keys and their values, as written. */
  data: Record<string, unknown>;
  /** Line number in the file of each key, for error messages. */
  lines: Record<string, number>;
  body: string;
  /** Line number in the file where the body starts. */
  bodyLine: number;
  error: FileError | null;
}

const OPEN = /^---[ \t]*\r?\n/;

/** Splits a Markdown file into YAML front matter and body. Never throws: problems come back as `error`. */
export function parseFrontMatter(input: string): ParsedFile {
  const source = input.replace(/^﻿/, '');
  const empty: ParsedFile = { data: {}, lines: {}, body: source, bodyLine: 1, error: null };
  const open = OPEN.exec(source);
  if (!open) return empty;

  const rest = source.slice(open[0].length);
  const close = /(^|\r?\n)---[ \t]*(\r?\n|$)/.exec(rest);
  if (!close) {
    return {
      ...empty,
      error: { code: 'invalid_front_matter', message: 'Front matter opens with --- but never closes. Add a line containing only ---.', line: 1 },
    };
  }

  const yamlText = rest.slice(0, close.index);
  const body = rest.slice(close.index + close[0].length);
  const yamlLines = yamlText === '' ? 0 : yamlText.split(/\r?\n/).length;
  const bodyLine = 1 + yamlLines + 2;

  const lineCounter = new LineCounter();
  const doc = parseDocument(yamlText, { lineCounter, prettyErrors: false, uniqueKeys: true });
  if (doc.errors.length > 0) {
    const err = doc.errors[0]!;
    const line = lineCounter.linePos(err.pos[0]).line + 1;
    return {
      data: {},
      lines: {},
      body,
      bodyLine,
      error: { code: 'invalid_front_matter', message: `Front matter is not valid YAML: ${err.message.split('\n')[0]}`, line },
    };
  }

  const data: Record<string, unknown> = {};
  const lines: Record<string, number> = {};
  if (doc.contents === null) return { data, lines, body, bodyLine, error: null };
  if (!isMap(doc.contents)) {
    return {
      data,
      lines,
      body,
      bodyLine,
      error: { code: 'invalid_front_matter', message: 'Front matter must be a list of `key: value` lines.', line: 2 },
    };
  }
  for (const pair of doc.contents.items) {
    const keyNode = pair.key;
    const key = isScalar(keyNode) ? String(keyNode.value) : String(keyNode);
    const value = pair.value && typeof (pair.value as { toJSON?: unknown }).toJSON === 'function' ? (pair.value as { toJSON(): unknown }).toJSON() : null;
    data[key] = value;
    const offset = isScalar(keyNode) && keyNode.range ? keyNode.range[0] : 0;
    lines[key] = lineCounter.linePos(offset).line + 1;
  }
  return { data, lines, body, bodyLine, error: null };
}
