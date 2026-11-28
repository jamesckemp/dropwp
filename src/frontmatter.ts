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

/**
 * Changes a Markdown file's front matter and, optionally, its body, keeping everything else (key order,
 * comments, formatting) as it was. A field set to `undefined` is removed. Lists are written on one line.
 */
export function rewriteFile(source: string, fields: Record<string, unknown>, body: string | null): string {
  if (Object.keys(fields).length === 0 && body === null) return source;
  const input = source.replace(/^\uFEFF/, '');
  let yamlText = '';
  let rest = input;
  const open = OPEN.exec(input);
  if (open) {
    const after = input.slice(open[0].length);
    const close = /(^|\r?\n)---[ \t]*(\r?\n|$)/.exec(after);
    if (close) {
      yamlText = after.slice(0, close.index + close[1]!.length);
      rest = after.slice(close.index + close[0].length);
    }
  }
  const keys = Object.keys(fields);
  let front = yamlText;
  if (keys.length > 0) {
    const doc = parseDocument(yamlText);
    if (!isMap(doc.contents)) doc.contents = doc.createNode({}) as unknown as typeof doc.contents;
    for (const key of keys) {
      const value = fields[key];
      if (value === undefined) doc.delete(key);
      else doc.set(key, Array.isArray(value) ? doc.createNode(value, { flow: true }) : value);
    }
    front = isMap(doc.contents) && doc.contents.items.length > 0 ? doc.toString({ lineWidth: 0, flowCollectionPadding: false }) : '';
  }
  const text = body === null ? rest : body.trim() ? `\n${body.trim()}\n` : '';
  if (!front.trim()) return body === null ? rest.replace(/^\r?\n/, '') : `${body.trim()}\n`;
  return `---\n${front.endsWith('\n') ? front : `${front}\n`}---\n${text}`;
}
