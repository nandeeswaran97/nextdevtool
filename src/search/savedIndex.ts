import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { closeSync, fstatSync, openSync, readdirSync, readFileSync, readSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import v8 from 'node:v8';
import { indexSourceLines } from '../analyzer/sourceLines.js';
import type { SourceFacts } from '../analyzer/sourceFacts.js';
import type { IndexedFile } from './codeIndex.js';
import type { CodeScope, FileIndex, Token } from './fileIndex.js';

type PackedToken = Omit<Token, 'role' | 'name' | 'start' | 'scope' | 'detail' | 'binding' | 'object'>;
/** Tokens are by far the most of an index, so they are kept as numbers. Each points to a text or a scope that is written once. */
interface PackedTokens { texts: string[]; scopes: CodeScope[]; numbers: Uint32Array; rest: [at: number, PackedToken][] }
type SavedParts = Omit<FileIndex, 'source' | 'lineAt' | 'tokens'>;
interface SavedFile { facts: SourceFacts; saved: SavedParts; tokens: PackedTokens }
interface Entry { hash: string; at: number; length: number; sum: string }
type Contents = [key: string, hash: string, at: number, length: number, sum: string][];

/** Read again from the source, worked out from the whole project, or packed. */
const NOT_SAVED = new Set(['source', 'lineAt', 'absolutePath', 'path', 'appPath', 'side', 'ownFacts', 'tokens']);
const COLUMNS = 7;
/** Length and hash of the contents, which come last in the file. */
const END = 24;
/** Reading a few files again is faster than writing the whole index after every edit. */
const WORTH_SAVING = 0.05;
const DAY = 24 * 60 * 60_000;
const KEPT_DAYS = 14;
/** `web-<project>-<build>.idx`, or with a process id while it is written. */
const OWN_FILE = /-[0-9a-f]{16}-[0-9a-f]{16}\.idx(\.\d+)?$/;

function packTokens(tokens: readonly Token[]): PackedTokens {
  const texts = new Map<string, number>();
  const scopes = new Map<CodeScope, number>();
  // 0 stands for a value that is not there.
  const at = <T>(list: Map<T, number>, value: T | undefined): number => {
    if (value === undefined) return 0;
    let known = list.get(value);
    if (known === undefined) list.set(value, known = list.size + 1);
    return known;
  };
  const numbers = new Uint32Array(tokens.length * COLUMNS);
  const rest: PackedTokens['rest'] = [];
  tokens.forEach(({ role, name, start, scope, detail, binding, object, ...other }, index) => {
    numbers.set([at(texts, role), at(texts, name), start, at(scopes, scope), at(texts, detail), at(texts, binding), at(texts, object)], index * COLUMNS);
    if (Object.keys(other).length) rest.push([index, other]);
  });
  return { texts: [...texts.keys()], scopes: [...scopes.keys()], numbers, rest };
}

function unpackTokens({ texts, scopes, numbers, rest }: PackedTokens): Token[] {
  const tokens: Token[] = [];
  for (let at = 0; at < numbers.length; at += COLUMNS) {
    const token: Token = { role: texts[numbers[at]! - 1] as Token['role'], name: texts[numbers[at + 1]! - 1]!, start: numbers[at + 2]! };
    const scope = numbers[at + 3]!;
    const detail = numbers[at + 4]!;
    const binding = numbers[at + 5]!;
    const object = numbers[at + 6]!;
    if (scope) token.scope = scopes[scope - 1]!;
    if (detail) token.detail = texts[detail - 1]!;
    if (binding) token.binding = texts[binding - 1] as NonNullable<Token['binding']>;
    if (object) token.object = texts[object - 1]!;
    tokens.push(token);
  }
  for (const [at, other] of rest) Object.assign(tokens[at]!, other);
  return tokens;
}

/** Where indexes are saved. Undefined when they are turned off. */
function cacheDirectory(): string | undefined {
  const { env } = process;
  if (/^(?:0|off|false|no)$/i.test(env.NEXTDEVTOOL_CACHE ?? '')) return undefined;
  if (env.NEXTDEVTOOL_CACHE_DIR) return path.resolve(env.NEXTDEVTOOL_CACHE_DIR);
  if (process.platform === 'win32') return path.join(env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'nextdevtool', 'Cache');
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Caches', 'nextdevtool');
  return path.join(env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'nextdevtool');
}

let build: string | undefined;

/** A hash of the code that reads source files. Another build can read the same text in another way. */
function buildId(): string {
  if (build) return build;
  const hash = createHash('sha1').update(process.versions.v8);
  for (const folder of ['../analyzer', '.']) {
    const directory = path.join(import.meta.dirname, folder);
    for (const name of readdirSync(directory).filter((file) => file.endsWith('.js')).sort()) hash.update(readFileSync(path.join(directory, name)));
  }
  hash.update(readFileSync(createRequire(import.meta.url).resolve('oxc-parser/package.json')));
  return build = hash.digest('hex').slice(0, 16);
}

/**
 * What was read from each file of a project, kept in the user's cache folder between runs.
 * It is used while the text of a file is the same, and depends on nothing but that text and the file's path.
 * What depends on other files, such as where an import leads, is worked out again at every start.
 */
export class SavedIndex {
  private entries = new Map<string, Entry>();
  private readonly fresh = new Map<string, { hash: string; facts: SourceFacts; index: FileIndex }>();
  private handle: number | undefined;
  /** There is a file on disk that can be used. */
  private exists = false;
  /** One save at a time, as they share the open file. */
  private saving: Promise<unknown> = Promise.resolve();

  private constructor(private readonly root: string, private readonly file: string) {}

  /** `root` is the workspace that is scanned. `project` is the app, or the app that `root` holds a copy of. */
  static open(root: string, project: string): SavedIndex | undefined {
    const directory = cacheDirectory();
    if (!directory) return undefined;
    try {
      const key = createHash('sha1').update(project).digest('hex').slice(0, 16);
      return new SavedIndex(root, path.join(directory, `${path.basename(project)}-${key}-${buildId()}.idx`));
    } catch {
      return undefined;
    }
  }

  /** Read the list of files. The rest is read file by file, so that it is never in memory as a whole. */
  load(): void {
    this.release();
    this.exists = false;
    try {
      this.handle = openSync(this.file, 'r');
      const { size, mtimeMs } = fstatSync(this.handle);
      const end = this.bytes(size - END, END);
      const length = end.readUInt32LE(0);
      const contents = this.bytes(size - END - length, length);
      if (!createHash('sha1').update(contents).digest().equals(end.subarray(4))) throw new Error('damaged');
      this.entries = new Map((v8.deserialize(contents) as Contents).map(([key, hash, at, bytes, sum]) => [key, { hash, at, length: bytes, sum }]));
      this.exists = true;
      // The time says when it was last used.
      if (Date.now() - mtimeMs > DAY) void fs.utimes(this.file, new Date(), new Date()).catch(() => undefined);
    } catch {
      // Nothing is saved yet, or the file was cut short. The scan then reads everything.
      this.release();
    }
  }

  private bytes(at: number, length: number): Buffer {
    const buffer = Buffer.allocUnsafe(length);
    if (at < 0 || readSync(this.handle!, buffer, 0, length, at) !== length) throw new Error('cut short');
    return buffer;
  }

  private body(entry: Entry): Buffer {
    const body = this.bytes(entry.at, entry.length);
    if (hashOf(body) !== entry.sum) throw new Error('damaged');
    return body;
  }

  private key(file: string): string {
    return path.relative(this.root, file).split(path.sep).join('/');
  }

  get(file: string, source: string): { facts: SourceFacts; index: FileIndex } | undefined {
    const entry = this.entries.get(this.key(file));
    if (!entry || entry.hash !== hashOf(source)) return undefined;
    try {
      const { facts, saved, tokens } = v8.deserialize(this.body(entry)) as SavedFile;
      return { facts, index: { ...saved, tokens: unpackTokens(tokens), source, lineAt: indexSourceLines(source) } };
    } catch {
      return undefined;
    }
  }

  put(file: string, source: string, facts: SourceFacts, index: FileIndex): void {
    this.fresh.set(this.key(file), { hash: hashOf(source), facts, index });
  }

  /** Write the index of the files in `present`, when enough of them were read since the last time. Returns whether it did. */
  save(present: readonly string[]): Promise<boolean> {
    const next = this.saving.then(() => this.write(present));
    this.saving = next.catch(() => undefined);
    return next;
  }

  private async write(present: readonly string[]): Promise<boolean> {
    if (!this.fresh.size || (this.exists && this.fresh.size <= present.length * WORTH_SAVING)) return false;
    const fresh = new Map(this.fresh);
    this.fresh.clear();
    const directory = path.dirname(this.file);
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    // Another server may have written the file since it was read.
    this.load();
    const temporary = `${this.file}.${process.pid}`;
    try {
      const output = await fs.open(temporary, 'w', 0o600);
      try {
        const contents: Contents = [];
        let at = 0;
        for (const file of present) {
          const key = this.key(file);
          const read = fresh.get(key);
          const known = this.entries.get(key);
          let body: Buffer;
          try {
            if (read) body = pack(read.facts, read.index);
            else if (known) body = this.body(known);
            else continue;
          } catch {
            continue;
          }
          contents.push([key, read?.hash ?? known!.hash, at, body.length, hashOf(body)]);
          at += body.length;
          // Waiting for each write lets a call be answered in between.
          await output.writeFile(body);
        }
        const list = v8.serialize(contents);
        const end = Buffer.alloc(END);
        end.writeUInt32LE(list.length, 0);
        createHash('sha1').update(list).digest().copy(end, 4);
        await output.writeFile(Buffer.concat([list, end]));
      } finally {
        await output.close();
        this.release();
      }
      // Two servers can save at once, so each writes its own file and moves it into place.
      await fs.rename(temporary, this.file);
    } catch (error) {
      await fs.rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
    this.exists = true;
    await removeOld(directory);
    return true;
  }

  /** Close the file. It is not needed after the first scan. */
  release(): void {
    if (this.handle !== undefined) closeSync(this.handle);
    this.handle = undefined;
    this.entries = new Map();
  }
}

/** Delete the indexes of projects and versions that are no longer used, and those whose server stopped while writing. */
async function removeOld(directory: string): Promise<void> {
  for (const name of await fs.readdir(directory).catch(() => [])) {
    const own = OWN_FILE.exec(name);
    if (!own) continue;
    const file = path.join(directory, name);
    const stat = await fs.stat(file).catch(() => undefined);
    if (stat && Date.now() - stat.mtimeMs > (own[1] ? DAY : KEPT_DAYS * DAY)) await fs.rm(file, { force: true }).catch(() => undefined);
  }
}

function pack(facts: SourceFacts, index: FileIndex): Buffer {
  // What the project adds to a file is left out, as it can change while the file does not.
  const saved = Object.fromEntries(Object.entries(index).filter(([name]) => !NOT_SAVED.has(name))) as unknown as SavedParts;
  saved.facts = (index as Partial<IndexedFile>).ownFacts ?? index.facts;
  // One call, so that a scope that several places share is still one scope when it is read.
  return v8.serialize({ facts, saved, tokens: packTokens(index.tokens) } satisfies SavedFile);
}

function hashOf(content: string | Buffer): string {
  return createHash('sha1').update(content).digest('base64');
}
