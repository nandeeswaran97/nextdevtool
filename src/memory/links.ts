import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isWithin } from '../analyzer/importResolver.js';
import { parseSource } from '../analyzer/sourceFacts.js';
import { defaultExportName } from '../search/codeIndex.js';
import { indexFile } from '../search/fileIndex.js';
import type { CheckedNote, Note, NoteLink, NoteLinkState } from '../types.js';

const SOURCE = /\.(?:[cm]?[jt]sx?)$/;
const MAX_FILE = 5_000_000;
/** Files whose hashes are kept. A project with more linked files only reads some again. */
const MAX_KEPT = 1_000;

interface FileHashes {
  stamp: string;
  whole: string;
  /** Hash of each declaration by name. */
  names: Map<string, string>;
}

/** Hashes the code that notes are about, to tell when it changed. Works from the disk, so the dashboard and the MCP server agree. */
export class LinkChecker {
  private readonly kept = new Map<string, FileHashes>();

  constructor(private readonly projectRoot: string, private readonly workspaceRoot: string) {}

  /** The link with the hash of its code as it is now, or undefined when that code is not there. */
  async take(link: Omit<NoteLink, 'hash'>): Promise<NoteLink | undefined> {
    const hash = await this.hashOf(link);
    return hash === undefined ? undefined : { ...link, hash };
  }

  async check(note: Note): Promise<CheckedNote> {
    const links = await Promise.all(note.links.map(async (link) => {
      const hash = await this.hashOf(link);
      const state: NoteLinkState = hash === undefined ? 'missing' : hash === link.hash ? 'same' : 'changed';
      return { ...link, state };
    }));
    return { ...note, links, stale: links.some((link) => link.state !== 'same') };
  }

  private async hashOf({ type, name, files }: Omit<NoteLink, 'hash'>): Promise<string | undefined> {
    const hashes = await Promise.all(files.map((file) => this.read(file)));
    const parts: string[] = [];
    for (const item of hashes) {
      const part = type === 'symbol' ? item?.names.get(name!) : item?.whole;
      if (part === undefined) return undefined;
      parts.push(part);
    }
    return parts.length === 1 ? parts[0] : digest(parts.join('\0'));
  }

  private async read(file: string): Promise<FileHashes | undefined> {
    const absolute = path.resolve(this.projectRoot, file);
    // The file can come from a shared repository, so its paths are not trusted. Env files are never read.
    if (!isWithin(this.workspaceRoot, absolute) || path.basename(absolute).startsWith('.env')) return undefined;
    const stat = await fs.stat(absolute).catch(() => null);
    if (!stat?.isFile() || stat.size > MAX_FILE) return undefined;
    const stamp = `${stat.mtimeMs}:${stat.size}`;
    const known = this.kept.get(absolute);
    if (known?.stamp === stamp) return known;
    const source = await fs.readFile(absolute, 'utf8').catch(() => null);
    if (source === null) return undefined;
    const result = { stamp, ...hashSource(absolute, source) };
    if (this.kept.size >= MAX_KEPT) this.kept.clear();
    this.kept.set(absolute, result);
    return result;
  }
}

function hashSource(file: string, source: string): Omit<FileHashes, 'stamp'> {
  const names = new Map<string, string>();
  let whole: string | undefined;
  if (SOURCE.test(file)) {
    parseSource(file, source, (result, facts) => {
      const comments = result.comments;
      const code = (from: number, end: number) => {
        let text = '';
        let at = from;
        for (const comment of comments) {
          if (comment.start < at || comment.end > end) continue;
          text += source.slice(at, comment.start);
          at = comment.end;
        }
        return plain(text + source.slice(at, end));
      };
      whole = digest(code(0, source.length));
      const { definitions } = indexFile(source, result, facts, defaultExportName(file));
      const texts = new Map<string, string>();
      // As in the search, a top-level name wins over the same name inside a function.
      const top = new Set(definitions.filter((item) => item.topLevel).map((item) => item.name));
      for (const item of definitions) {
        if (!item.topLevel && top.has(item.name)) continue;
        texts.set(item.name, `${texts.get(item.name) ?? ''}${code(item.from, item.end)}\0`);
      }
      for (const [name, text] of texts) names.set(name, digest(text));
    });
  }
  return { whole: whole ?? digest(plain(source)), names };
}

/** Leaves out what a formatter changes: white space, semicolons, trailing commas and the kind of quotes. */
function plain(text: string): string {
  return text.replace(/[\s;]+/g, '').replace(/,(?=[)\]}])/g, '').replace(/'/g, '"');
}

function digest(text: string): string {
  return createHash('sha256').update(text).digest('base64url').slice(0, 22);
}
