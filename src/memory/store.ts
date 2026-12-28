import { randomBytes, randomInt } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { maskSecrets } from '../mcp/secrets.js';
import type { CheckedNote, Note, NoteKind, NoteLink } from '../types.js';
import { MAX_NOTE_TEXT, NOTE_KINDS } from '../ui/notes.js';
import { LinkChecker } from './links.js';

const FORMAT = 1;
const MAX_NOTES = 2_000;
const MAX_AUTHOR = 60;
/** A lock this old was left by a process that stopped. A write takes a few milliseconds. */
const LOCK_AGE_MS = 10_000;
const LOCK_WAIT_MS = 15_000;
const LINK_TYPES = ['route', 'symbol', 'file'];

export class NoteError extends Error {
  constructor(readonly reason: 'invalid' | 'missing' | 'conflict' | 'unreadable', message: string) {
    super(message);
  }
}

export interface NoteChange {
  text?: string;
  kind?: NoteKind;
  pinned?: boolean;
  /** Replaces what the note is about. */
  links?: NoteLink[];
  /** The note is still true, so later changes are measured from the code as it is now. Links to code that is gone are dropped. */
  confirm?: boolean;
}

/**
 * The notes of one app, in `.nextdevtool/memory.json`. Every agent and the
 * dashboard use the file directly. A lock file keeps their writes apart, and
 * the version of a note stops a change that was based on an older text.
 */
export class NoteStore {
  readonly file: string;
  readonly links: LinkChecker;
  private readonly folder: string;
  private writing: Promise<unknown> = Promise.resolve();

  constructor(projectRoot: string, workspaceRoot = projectRoot) {
    this.folder = path.join(projectRoot, '.nextdevtool');
    this.file = path.join(this.folder, 'memory.json');
    this.links = new LinkChecker(projectRoot, workspaceRoot);
  }

  /** Every note, pinned ones first and then the latest, with whether its code changed. */
  async list(): Promise<CheckedNote[]> {
    const notes = await Promise.all((await this.load()).map((note) => this.links.check(note)));
    return notes.sort((a, b) => Number(b.pinned) - Number(a.pinned) || (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
  }

  /** Quicker than `list`, because it does not look at the code that notes are about. */
  async hasNotes(): Promise<boolean> {
    return (await this.load()).length > 0;
  }

  /** Returns the note that already says the same about the same code, when there is one. */
  async add(input: { text: string; kind: NoteKind; links: NoteLink[]; author: string }): Promise<{ note: CheckedNote; existed: boolean }> {
    const text = readText(input.text);
    const about = JSON.stringify(input.links.map(target));
    return this.write(async (notes) => {
      const same = notes.find((note) => note.text === text && JSON.stringify(note.links.map(target)) === about);
      if (same) return { note: await this.links.check(same), existed: true };
      if (notes.length >= MAX_NOTES) throw new NoteError('invalid', `The memory is full with ${MAX_NOTES} notes. Delete some that are no longer needed.`);
      const now = new Date().toISOString();
      let id: string;
      do id = Array.from({ length: 6 }, () => randomInt(36).toString(36)).join(''); while (notes.some((note) => note.id === id));
      const note: Note = { id, version: 1, kind: input.kind, text, links: input.links, pinned: false, author: readAuthor(input.author), createdAt: now, updatedAt: now };
      notes.push(note);
      return { note: await this.links.check(note), existed: false };
    });
  }

  async edit(id: string, version: number, change: NoteChange): Promise<CheckedNote> {
    const text = change.text === undefined ? undefined : readText(change.text);
    return this.write(async (notes) => {
      const note = current(notes, id, version);
      if (text !== undefined) note.text = text;
      if (change.kind) note.kind = change.kind;
      if (change.pinned !== undefined) note.pinned = change.pinned;
      if (change.links) note.links = change.links;
      else if (change.confirm) {
        const links = await Promise.all(note.links.map(({ type, name, files }) => this.links.take({ type, ...(name === undefined ? {} : { name }), files })));
        note.links = links.filter((link) => link !== undefined);
      }
      note.version += 1;
      note.updatedAt = new Date().toISOString();
      return this.links.check(note);
    });
  }

  async remove(id: string, version: number): Promise<Note> {
    return this.write((notes) => {
      const note = current(notes, id, version);
      notes.splice(notes.indexOf(note), 1);
      return note;
    });
  }

  private async load(): Promise<Note[]> {
    let text: string;
    try {
      text = await retryBusy(() => fs.readFile(this.file, 'utf8'));
    } catch (error) {
      if (codeOf(error) === 'ENOENT') return [];
      throw new NoteError('unreadable', `${this.file} could not be read: ${(error as Error).message}`);
    }
    let data: unknown;
    try {
      data = JSON.parse(text.replace(/^\uFEFF/, ''));
    } catch {
      throw new NoteError('unreadable', `${this.file} is not valid JSON, for example after a merge conflict. Repair it or delete it. It was left as it is.`);
    }
    const { format, notes } = (data ?? {}) as { format?: unknown; notes?: unknown };
    if (typeof format === 'number' && format > FORMAT) throw new NoteError('unreadable', `${this.file} was written by a newer nextdevtool. Update nextdevtool to use it.`);
    if (!Array.isArray(notes) || !notes.every(isNote)) throw new NoteError('unreadable', `${this.file} does not hold notes in the expected form. Repair it or delete it. It was left as it is.`);
    return notes;
  }

  private write<T>(change: (notes: Note[]) => T | Promise<T>): Promise<T> {
    const run = async () => {
      // A new folder keeps itself out of git. Deleting its .gitignore shares the notes, and it is not made again.
      if (await fs.mkdir(this.folder, { recursive: true })) await fs.writeFile(path.join(this.folder, '.gitignore'), '*\n');
      const unlock = await takeLock(`${this.file}.lock`);
      try {
        const notes = await this.load();
        const before = JSON.stringify(notes);
        const result = await change(notes);
        if (JSON.stringify(notes) !== before) {
          const temporary = `${this.file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
          try {
            await fs.writeFile(temporary, `${JSON.stringify({ format: FORMAT, notes }, null, 2)}\n`);
            await retryBusy(() => fs.rename(temporary, this.file));
          } catch (error) {
            await fs.rm(temporary, { force: true });
            throw error;
          }
        }
        return result;
      } finally {
        await unlock();
      }
    };
    const result = this.writing.then(run);
    this.writing = result.catch(() => undefined);
    return result;
  }
}

function current(notes: Note[], id: string, version: number): Note {
  const note = notes.find((item) => item.id === id);
  if (!note) throw new NoteError('missing', `There is no note ${id}. It may have been deleted.`);
  if (note.version !== version) {
    throw new NoteError('conflict', `Note ${id} was changed by someone else and is now version ${note.version}, not ${version}. Nothing was saved. It now says:\n${note.text}`);
  }
  return note;
}

function target({ type, name, files }: NoteLink): unknown[] {
  return [type, name, files];
}

/** Masked before it is saved, so a credential in a note does not reach the disk in the formats that are known. */
function readText(value: string): string {
  const text = maskSecrets(value.replace(/\r\n?/g, '\n').trim());
  if (!text) throw new NoteError('invalid', 'A note needs a text.');
  if (text.length > MAX_NOTE_TEXT) throw new NoteError('invalid', `A note can have ${MAX_NOTE_TEXT} characters, and this one has ${text.length}. Shorten it, or save one note per fact.`);
  return text;
}

function readAuthor(value: string): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, MAX_AUTHOR) || 'agent';
}

function isNote(value: unknown): value is Note {
  const note = value as Partial<Note> | null;
  return typeof note === 'object' && note !== null && typeof note.id === 'string' && Number.isInteger(note.version) && typeof note.text === 'string' &&
    NOTE_KINDS.includes(note.kind as NoteKind) && typeof note.pinned === 'boolean' && typeof note.author === 'string' &&
    typeof note.createdAt === 'string' && typeof note.updatedAt === 'string' && Array.isArray(note.links) && note.links.every((link) =>
    typeof link === 'object' && link !== null && LINK_TYPES.includes(link.type) && typeof link.hash === 'string' && Array.isArray(link.files) && link.files.length > 0 &&
      link.files.every((file) => typeof file === 'string') && (link.type === 'file' || typeof link.name === 'string'));
}

function codeOf(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

/** Windows refuses to read or replace a file for a moment while another process has it open. */
async function retryBusy<T>(action: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await action();
    } catch (error) {
      if (attempt === 20 || !['EPERM', 'EACCES', 'EBUSY'].includes(codeOf(error) ?? '') || process.platform !== 'win32') throw error;
      await sleep(10 + randomInt(20));
    }
  }
}

async function takeLock(file: string): Promise<() => Promise<void>> {
  const own = randomBytes(8).toString('hex');
  const until = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      await fs.writeFile(file, own, { flag: 'wx' });
      return async () => {
        // After a very long pause another process may have taken over, and its lock stays.
        if (await fs.readFile(file, 'utf8').catch(() => '') === own) await retryBusy(() => fs.rm(file, { force: true }));
      };
    } catch (error) {
      const code = codeOf(error);
      if (code !== 'EEXIST' && !(process.platform === 'win32' && (code === 'EPERM' || code === 'EBUSY'))) throw error;
      if (Date.now() > until) throw new NoteError('unreadable', `Another process has kept ${file} for too long. Delete that file and try again.`);
    }
    const holder = await fs.readFile(file, 'utf8').catch(() => undefined);
    const stat = await fs.stat(file).catch(() => null);
    if (stat && holder !== undefined && Date.now() - stat.mtimeMs > LOCK_AGE_MS && await fs.readFile(file, 'utf8').catch(() => undefined) === holder) {
      await fs.rm(file, { force: true }).catch(() => undefined);
    }
    await sleep(10 + randomInt(30));
  }
}
