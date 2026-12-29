import path from 'node:path';
import type { CodeIndex, IndexedFile } from '../search/codeIndex.js';
import type { RouteInfo } from '../types.js';
import { maskSecrets } from './secrets.js';

/** Longest answer of any tool. Agents cut or refuse much longer ones. */
const MAX_ANSWER = 30_000;
const MAX_LINE = 120;

export interface Paging { limit?: number; offset?: number }

export function count(number: number, one: string, many = `${one}s`): string {
  return `${number} ${number === 1 ? one : many}`;
}

/** `a, b and 3 more`. */
export function some(items: readonly string[], most: number): string {
  const shown = items.slice(0, most).join(', ');
  return items.length > most ? `${shown} and ${items.length - most} more` : shown;
}

export function pageNote(shown: number, total: number, from = 0): string {
  if (shown === total) return '';
  if (!shown) return `. None from ${from} on`;
  const more = from + shown < total ? `. Pass offset ${from + shown} for more` : '';
  return `. Showing ${from + 1} to ${from + shown}${more}`;
}

export function placeOf(file: IndexedFile, start: number): string {
  return `${file.path}:${file.lineAt(start)}`;
}

export function lineText(file: IndexedFile, start: number): string {
  const from = file.source.lastIndexOf('\n', start - 1) + 1;
  const newline = file.source.indexOf('\n', start);
  const line = file.source.slice(from, newline === -1 ? undefined : newline);
  // Masked before it is cut, because a part of a credential no longer looks like one.
  const text = maskSecrets(line.trim());
  if (text.length <= MAX_LINE) return text;
  // Keep the match in view on a long line.
  const at = start - from - (line.length - line.trimStart().length);
  const first = Math.max(0, Math.min(at - 40, text.length - MAX_LINE));
  return `${first ? '…' : ''}${text.slice(first, first + MAX_LINE)}${first + MAX_LINE < text.length ? '…' : ''}`;
}

/** Position of the first character of a line. */
export function lineStart(file: IndexedFile, line: number): number {
  let start = 0;
  for (let current = 1; current < line; current += 1) {
    const next = file.source.indexOf('\n', start);
    if (next === -1) break;
    start = next + 1;
  }
  return start;
}

/** Cut a very long answer at the end of a line. */
export function capAnswer(text: string): string {
  if (text.length <= MAX_ANSWER) return text;
  const end = text.lastIndexOf('\n', MAX_ANSWER);
  return `${text.slice(0, end > MAX_ANSWER / 2 ? end : MAX_ANSWER)}\n… The answer was cut at ${MAX_ANSWER.toLocaleString('en-US')} of ${text.length.toLocaleString('en-US')} characters. Ask for less, with limit and offset or a narrower question.`;
}

/** Methods of the route handler in a file. */
export function methodsOf(index: CodeIndex, route: RouteInfo): string {
  const endpoints = index.snapshot.apiEndpoints.filter((endpoint) => endpoint.file === route.file && endpoint.path);
  return [...new Set(endpoints.flatMap((endpoint) => endpoint.methods))].join(', ') || 'any method';
}

/** Folder that result paths start from: where the agent works, unless that is outside the project. */
export function chooseDisplayRoot(cwd: string, directory: string): string {
  const relative = path.relative(cwd, directory);
  const outside = relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
  const above = path.relative(directory, cwd);
  const inside = above !== '..' && !above.startsWith(`..${path.sep}`) && !path.isAbsolute(above);
  return outside && !inside ? directory : cwd;
}
