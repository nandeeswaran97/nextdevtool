import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import path from 'node:path';
import type { CodeIndex, IndexedFile } from '../search/codeIndex.js';
import { changedFiles } from '../search/gitBaseline.js';
import { findImpact, ownerOf } from '../search/impact.js';
import { createMcpClient, readCompilationIssues, readLiveErrors, readLogFilePath, type NextMcpClient } from '../server/mcpClient.js';
import { projectLogPath } from '../server/liveFeed.js';
import { DEFAULT_PROBE_PORTS, resolveDevServerTarget, runningDevPort } from '../server/resolveTarget.js';
import { count, lineStart, some } from './format.js';

const MAX_ROWS = 25;
const MAX_MESSAGE = 600;
/** Error lines of the log that are shown when no log lines were asked for. */
const MAX_LOG_ERRORS = 5;
const MAX_LOG_BYTES = 256 * 1024;
const QUICK_MS = 5_000;
/** Next.js builds the module graph of every route for this, which takes a while the first time. */
const COMPILE_MS = 25_000;

export interface ErrorsArguments { logs?: number; query?: string }

interface Found { url: string; client: NextMcpClient; other?: string }

/** What the running Next.js dev server knows: compile errors, errors in open pages, and its log. */
export async function errorsAnswer(index: CodeIndex, target: string | undefined, { logs, query }: ErrorsArguments): Promise<string> {
  const distDir = index.snapshot.nextConfig?.distDir ?? '.next';
  const { found, others } = await findServer(index.projectRoot, distDir, target);
  if (!found) {
    return [
      target ? `No Next.js dev server with an MCP endpoint answers at ${target}.` : 'No running Next.js dev server of this app was found on ports 3000 to 3010, or on the port that Next.js notes in its build folder.',
      ...others.map((item) => `The server at ${item.url} runs another project: ${item.other}.`),
      'This tool needs Next.js 16 or later and a running "next dev". Another port can be set by starting this server with --target http://localhost:<port>. The other tools work without one.',
    ].join('\n');
  }

  const { url, client } = found;
  const slow = createMcpClient(endpointOf(url), COMPILE_MS);
  const ask = async <T>(from: NextMcpClient, tool: string, read: (payload: unknown) => T): Promise<{ value: T } | { failed: string }> => {
    try {
      return { value: read(await from.callTool(tool, {}, new AbortController().signal)) };
    } catch (error) {
      return { failed: error instanceof Error ? error.name === 'TimeoutError' ? 'no answer in time' : error.message.split('\n')[0]! : String(error) };
    }
  };
  const [errors, compile, log, edited] = await Promise.all([
    ask(client, 'get_errors', (payload) => ({ ...readLiveErrors(payload), frames: readFrames(payload) })),
    ask(slow, 'get_compilation_issues', readCompilationIssues),
    logs === 0 ? undefined : ask(client, 'get_logs', readLogFilePath),
    changedFiles(index.workspaceRoot, 'HEAD').then((files) => new Set(files), () => undefined),
  ]);

  const lines = [`Dev server at ${url}${found.other ? `\n! It runs another project: ${found.other}` : ''}`];
  const none: string[] = [];
  const unknown: string[] = [];
  const section = (title: string, rows: string[]) => {
    if (!rows.length) none.push(title.toLowerCase());
    else lines.push('', `${title}: ${rows.length}`, ...rows.slice(0, MAX_ROWS), ...(rows.length > MAX_ROWS ? [`${rows.length - MAX_ROWS} more are not shown.`] : []));
  };
  const place = (file: string, line?: number) => `${scannedFile(index, file)?.path ?? plainPath(file)}${line === undefined ? '' : `:${line}`}`;

  if ('failed' in compile) unknown.push(`Compile errors are not known (${compile.failed}). Next.js reports them only with Turbopack.`);
  else if (!compile.value) unknown.push('Compile errors are not known. Next.js reports them only with Turbopack.');
  else {
    section('Compile errors', compile.value.map((issue) =>
      `${issue.filePath ? `${place(issue.filePath, issue.line)}  ` : ''}${issue.severity} ${short(issue.title.replaceAll('**', ''))}${issue.description ? `\n    ${short(issue.description)}` : ''}`));
  }
  if ('failed' in errors) unknown.push(`Errors in open pages are not known (${errors.failed}).`);
  else {
    const { value } = errors;
    if (value.notice) unknown.push('Errors in open pages are not known, because no page of the app is open in a browser.');
    if (!value.notice || value.errors.length) {
      section('Errors in open pages', value.errors.map((error) => {
        const frame = value.frames.get(error.message);
        return [
          `${error.url ?? error.source}  ${error.name ? `${error.name}: ` : ''}${short(error.message)}`,
          ...(frame ? [`    at ${frame.method} ${place(frame.file, frame.line)}`, ...describeSource(index, frame, error.url, edited)] : []),
        ].join('\n');
      }));
    }
  }
  if (log) {
    // The dev server can know the folder by another name, such as a link or a short Windows name.
    const real = 'value' in log && log.value ? await realpath(log.value).catch(() => null) : null;
    const file = await projectLogPath(index.projectRoot, distDir, real);
    const rows = file ? await readLog(file, query).catch(() => undefined) : undefined;
    if (!rows) unknown.push('The log is not available.');
    else if (logs === undefined && !query) {
      const failed = rows.filter((row) => /^\S+ \S+ ERROR\b|⨯/.test(row));
      if (failed.length) lines.push('', `Errors in the log, last ${Math.min(MAX_LOG_ERRORS, failed.length)} of ${failed.length} recent, oldest first. Some may be fixed by now.`, ...failed.slice(-MAX_LOG_ERRORS));
      else none.push('errors in the log');
    } else if (!rows.length) lines.push('', query ? `Log: no recent line contains "${query}".` : 'Log: empty.');
    else lines.push('', `Log${query ? ` lines with "${query}"` : ''}, last ${Math.min(logs ?? 20, rows.length)} of ${rows.length} recent, oldest first`, ...rows.slice(-(logs ?? 20)));
  }
  if (none.length) lines.push('', `None: ${none.join(', ')}.`);
  if (unknown.length) lines.push('', ...unknown);
  return lines.join('\n');
}

function endpointOf(url: string): string {
  return new URL('/_next/mcp', `${url}/`).toString();
}

/** The dev server of this project. Another project's server on a nearby port is not used. */
async function findServer(projectRoot: string, distDir: string, target: string | undefined): Promise<{ found?: Found; others: Found[] }> {
  const root = await realpath(projectRoot).catch(() => projectRoot);
  const connect = async (url: string): Promise<{ server: Found; known: boolean }> => {
    const client = createMcpClient(endpointOf(url), QUICK_MS);
    const metadata = await client.callTool('get_project_metadata', {}, new AbortController().signal).catch(() => undefined);
    const folder = (metadata as { projectPath?: unknown } | undefined)?.projectPath;
    if (typeof folder !== 'string') return { server: { url, client }, known: false };
    const same = await realpath(folder).catch(() => folder) === root;
    return { server: { url, client, ...(same ? {} : { other: folder }) }, known: true };
  };
  if (target !== undefined) {
    const hint = await resolveDevServerTarget(target);
    return hint?.mcpReachable ? { found: (await connect(hint.url)).server, others: [] } : { others: [] };
  }
  const own = await runningDevPort(projectRoot, distDir);
  const ports = own === null ? DEFAULT_PROBE_PORTS : [own, ...DEFAULT_PROBE_PORTS.filter((port) => port !== own)];
  const tried = await Promise.all(ports.map(async (port) => {
    const hint = await resolveDevServerTarget(undefined, [port]);
    return hint?.mcpReachable ? { port, ...await connect(hint.url) } : undefined;
  }));
  const servers = tried.filter((item) => item !== undefined);
  // The port in the build folder can be left over from a server that has stopped, so a stated path decides first.
  const found = servers.find((item) => item.known && !item.server.other) ?? servers.find((item) => item.port === own && !item.known);
  return { ...(found ? { found: found.server } : {}), others: servers.filter((item) => item.server.other).map((item) => item.server) };
}

interface Frame { method: string; file: string; line?: number }

/** The first line of the stack in the app's own code, by error message. */
function readFrames(payload: unknown): Map<string, Frame> {
  const frames = new Map<string, Frame>();
  type Raw = { sessionErrors?: { runtimeErrors?: { message?: unknown; stack?: { file?: unknown; methodName?: unknown; line?: unknown }[] }[] }[] };
  const sessions = (payload as Raw | null)?.sessionErrors;
  for (const session of Array.isArray(sessions) ? sessions : []) {
    for (const error of Array.isArray(session?.runtimeErrors) ? session.runtimeErrors : []) {
      const stack = Array.isArray(error?.stack) ? error.stack : [];
      const top = stack.find((frame) => typeof frame?.file === 'string' && !/node_modules|^<|^node:/.test(frame.file));
      if (!top || typeof error.message !== 'string' || frames.has(error.message)) continue;
      frames.set(error.message, {
        method: typeof top.methodName === 'string' ? top.methodName : '<anonymous>',
        file: top.file as string,
        ...(typeof top.line === 'number' ? { line: top.line } : {}),
      });
    }
  }
  return frames;
}

/** The other pages that use the code an error comes from, and whether its file was edited. */
function describeSource(index: CodeIndex, frame: Frame, url: string | undefined, edited: ReadonlySet<string> | undefined): string[] {
  const file = scannedFile(index, frame.file);
  if (!file) return [];
  const lines: string[] = [];
  const start = frame.line === undefined ? undefined : lineStart(file, frame.line);
  // The end of the line, because a declaration can start in the middle of it.
  const definition = start === undefined ? undefined : ownerOf(file)(start) ?? ownerOf(file)(Math.max(start, file.source.indexOf('\n', start) - 1));
  if (definition) {
    const here = url?.replace(/^https?:\/\/[^/]+/, '').replace(/[?#].*$/, '') || undefined;
    const pages = [...new Set(findImpact(index, [{ file, definition }]).pages.map(({ route }) => route.path))].filter((route) => route !== here);
    if (pages.length) lines.push(`    ${here ? 'Also used by' : 'Used by'}: ${some(pages, 8)}${pages.length > 8 ? ` (${count(pages.length, 'page')})` : ''}`);
  }
  if (edited) lines.push(`    ${edited.has(file.absolutePath) ? 'This file was edited since the last commit.' : 'This file was not edited since the last commit.'}`);
  return lines;
}

/** Next.js writes `[project]/app/page.tsx` or a path from the app folder. */
const plainPath = (file: string) => file.replace(/^\[project\]\//, '').replace(/^file:\/\//, '').replace(/^\.\//, '');

function scannedFile(index: CodeIndex, file: string): IndexedFile | undefined {
  for (const root of [index.projectRoot, index.workspaceRoot]) {
    const known = index.files.get(path.resolve(root, plainPath(file)));
    if (known) return known;
  }
  return undefined;
}

async function readLog(file: string, query: string | undefined): Promise<string[]> {
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const { size } = await handle.stat();
    const length = Math.min(size, MAX_LOG_BYTES);
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(length), 0, length, size - length);
    const lines = buffer.toString('utf8', 0, bytesRead).split(/\r?\n/);
    // The first line can be a part of one.
    if (length < size) lines.shift();
    const wanted = query?.toLowerCase();
    return lines.map(logLine).filter((line) => line && (!wanted || line.toLowerCase().includes(wanted)));
  } finally {
    await handle.close();
  }
}

/** Next.js writes one JSON object per line. */
function logLine(line: string): string {
  let text = line;
  try {
    const { timestamp, source, level, message } = JSON.parse(line) as Record<string, unknown>;
    if (typeof message === 'string') {
      // The terminal repeats what a page logs, which has a line of its own.
      if (!message.trim() || (source === 'Server' && message.startsWith('[browser] '))) return '';
      const [first, ...rest] = message.trim().split('\n');
      // Stack lines help. The code frame below them can be read from the file.
      const stack = rest.filter((item) => /^\s*at /.test(item)).slice(0, 2);
      text = [`${String(timestamp)} ${String(source)} ${String(level)}  ${first}`, ...(stack.length ? stack : rest.slice(0, 2))].join('\n');
    }
  } catch {
    // Older versions write plain text.
  }
  // eslint-disable-next-line no-control-regex
  return short(text.replace(/\u001b\[[\d;]*m/g, ''));
}

function short(text: string): string {
  const clean = text.trim().replace(/\n\s*/g, '\n    ');
  return clean.length > MAX_MESSAGE ? `${clean.slice(0, MAX_MESSAGE)}…` : clean;
}
