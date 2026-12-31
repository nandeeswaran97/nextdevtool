import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { closeSync, fstatSync, openSync, readFileSync, readSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import v8 from 'node:v8';
import type { ImportResolver } from '../analyzer/importResolver.js';
import { indexSourceLines } from '../analyzer/sourceLines.js';
import type { SourceFacts } from '../analyzer/sourceFacts.js';
import type { IndexedFile } from './codeIndex.js';
import type { CodeScope, FileIndex, Token } from './fileIndex.js';

/**
 * TRIAL, off unless NEXTDEVTOOL_SAVED_INDEX is set.
 *
 * `parse`   What was read from one file is reused while the text of that file is the same. It depends on
 *           nothing else, so routes, imports and connections are still worked out from the disk each time.
 * `imports` Where each import leads is reused too, while `workspaceState` is the same.
 */
export type SavedIndexMode = 'parse' | 'imports';

/** Read again from the source, or worked out from the whole project. */
const NOT_SAVED = new Set(['source', 'lineAt', 'absolutePath', 'path', 'appPath', 'side', 'ownFacts', 'tokens']);
const FORMAT = 1;
const VERSION = (JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string }).version;

type Saved = Omit<FileIndex, 'source' | 'lineAt'>;
type PackedToken = Omit<Token, 'role' | 'name' | 'start' | 'scope' | 'detail' | 'binding' | 'object'>;
/** Tokens are by far the most of an index, so they are kept as numbers. Each points to a text or a scope that is written once. */
interface PackedTokens { texts: string[]; scopes: CodeScope[]; numbers: Uint32Array; rest: [at: number, PackedToken][] }
interface SavedFile { facts: SourceFacts; saved: Omit<Saved, 'tokens'>; tokens: PackedTokens }
interface Entry { hash: string; at: number; length: number; sum: string }
interface Header {
  files: [key: string, hash: string, at: number, length: number, sum: string][];
  state?: string;
  imports?: [file: string, targets: [specifier: string, target: string | null][]][];
}

const COLUMNS = 7;

function pack(tokens: readonly Token[]): PackedTokens {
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

function unpack({ texts, scopes, numbers, rest }: PackedTokens): Token[] {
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

export function savedIndexMode(): SavedIndexMode | undefined {
  const mode = process.env.NEXTDEVTOOL_SAVED_INDEX;
  return mode === 'parse' || mode === 'imports' ? mode : undefined;
}

function cacheDirectory(): string {
  if (process.env.NEXTDEVTOOL_CACHE_DIR) return process.env.NEXTDEVTOOL_CACHE_DIR;
  if (process.platform === 'win32') return path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'), 'nextdevtool', 'Cache');
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Caches', 'nextdevtool');
  return path.join(process.env.XDG_CACHE_HOME ?? path.join(os.homedir(), '.cache'), 'nextdevtool');
}

export class SavedIndex {
  private readonly file: string;
  private entries = new Map<string, Entry>();
  private readonly fresh = new Map<string, { hash: string; facts: SourceFacts; index: FileIndex }>();
  private handle: number | undefined;
  private imports = new Map<string, Map<string, string | null>>();
  private savedState: string | undefined;
  private state: string | undefined;
  private importsUsable = false;
  /** One save at a time, as they share the open file. */
  private saving: Promise<unknown> = Promise.resolve();
  hits = 0;
  misses = 0;

  /** `root` is the folder that is scanned, `identity` the project it is a copy of, or the same folder. */
  constructor(private readonly root: string, identity: string, readonly mode: SavedIndexMode) {
    // Another version can read the same text in another way, and V8 can write the same values in another way.
    const key = createHash('sha1').update([FORMAT, VERSION, process.versions.v8, identity].join('\0')).digest('hex').slice(0, 16);
    this.file = path.join(cacheDirectory(), `${path.basename(identity)}-${key}.idx`);
  }

  /** Read the list of files. The rest is read file by file, so that it is never in memory as a whole. */
  async load(): Promise<void> {
    this.release();
    try {
      this.handle = openSync(this.file, 'r');
      const size = fstatSync(this.handle).size;
      const end = this.bytes(size - 24, 24);
      const content = this.bytes(size - 24 - end.readUInt32LE(0), end.readUInt32LE(0));
      if (!createHash('sha1').update(content).digest().equals(end.subarray(4))) throw new Error('damaged');
      const header = v8.deserialize(content) as Header;
      this.entries = new Map(header.files.map(([key, hash, at, length, sum]) => [key, { hash, at, length, sum }]));
      this.savedState = header.state;
      this.imports = new Map((header.imports ?? []).map(([file, targets]) => [file, new Map(targets)]));
    } catch {
      // No saved index yet, or one that was cut short. The scan then reads everything.
      this.release();
    }
  }

  private bytes(at: number, length: number): Buffer {
    const buffer = Buffer.allocUnsafe(length);
    if (at < 0 || readSync(this.handle!, buffer, 0, length, at) !== length) throw new Error('cut short');
    return buffer;
  }

  private key(file: string): string {
    return path.relative(this.root, file).split(path.sep).join('/');
  }

  get(file: string, source: string): { facts: SourceFacts; index: FileIndex } | undefined {
    const key = this.key(file);
    const entry = this.entries.get(key);
    if (!entry || entry.hash !== hashOf(source)) {
      this.misses += 1;
      return undefined;
    }
    try {
      const body = this.bytes(entry.at, entry.length);
      if (sumOf(body) !== entry.sum) throw new Error('damaged');
      const { facts, saved, tokens } = v8.deserialize(body) as SavedFile;
      this.hits += 1;
      return { facts, index: { ...saved, tokens: unpack(tokens), source, lineAt: indexSourceLines(source) } };
    } catch {
      this.entries.delete(key);
      this.misses += 1;
      return undefined;
    }
  }

  put(file: string, source: string, facts: SourceFacts, index: FileIndex): void {
    this.fresh.set(this.key(file), { hash: hashOf(source), facts, index });
  }

  /** Let the resolver reuse where imports lead, when nothing that decides it has changed. */
  async attach(resolver: ImportResolver, packages: readonly { name: string; directory: string }[]): Promise<void> {
    if (this.mode !== 'imports') return;
    this.state = await workspaceState(this.root, packages);
    this.importsUsable = this.state === this.savedState;
    if (!this.importsUsable) this.imports = new Map();
    resolver.remember({
      get: (file, specifier) => this.imports.get(file)?.get(specifier),
      set: (file, specifier, target) => {
        let targets = this.imports.get(file);
        if (!targets) this.imports.set(file, targets = new Map());
        targets.set(specifier, target);
      },
      clear: () => {
        this.imports = new Map();
        this.state = undefined;
      },
    });
  }

  /** Write what was read since the last save. Nothing is written when every file was known. */
  save(present: ReadonlySet<string>): Promise<boolean> {
    const next = this.saving.then(() => this.write(present));
    this.saving = next.catch(() => undefined);
    return next;
  }

  private async write(present: ReadonlySet<string>): Promise<boolean> {
    if (!this.fresh.size && (this.mode === 'parse' || this.importsUsable)) return false;
    const fresh = new Map(this.fresh);
    this.fresh.clear();
    const { imports, state } = this;
    // The file is opened again, as another server may have written it since.
    await this.load();
    this.imports = imports;
    await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const temporary = `${this.file}.${process.pid}`;
    const files: Header['files'] = [];
    const output = await fs.open(temporary, 'w', 0o600);
    try {
      let at = 0;
      for (const file of present) {
        const key = this.key(file);
        const read = fresh.get(key);
        const known = this.entries.get(key);
        if (!read && !known) continue;
        const body = read ? record(read.facts, read.index) : this.bytes(known!.at, known!.length);
        files.push([key, read?.hash ?? known!.hash, at, body.length, read ? sumOf(body) : known!.sum]);
        at += body.length;
        // Waiting for each write lets a call be answered in between.
        await output.write(body);
      }
      const header = v8.serialize({ files, ...(state ? { state, imports: [...imports].map(([file, targets]) => [file, [...targets]]) } : {}) } satisfies Header);
      const end = Buffer.alloc(24);
      end.writeUInt32LE(header.length, 0);
      createHash('sha1').update(header).digest().copy(end, 4);
      await output.write(Buffer.concat([header, end]));
    } finally {
      await output.close();
      this.release();
    }
    // Two servers can save at once, so each writes its own file and moves it into place.
    await fs.rename(temporary, this.file);
    this.importsUsable = state !== undefined;
    return true;
  }

  /** Close the file. It is not needed after the first scan. */
  release(): void {
    if (this.handle !== undefined) closeSync(this.handle);
    this.handle = undefined;
    this.entries = new Map();
  }
}

function record(facts: SourceFacts, index: FileIndex): Buffer {
  // What the project adds to a file is left out, as it can change while the file does not.
  const own = Object.fromEntries(Object.entries(index).filter(([name]) => !NOT_SAVED.has(name))) as Omit<Saved, 'tokens'>;
  own.facts = (index as Partial<IndexedFile>).ownFacts ?? index.facts;
  return v8.serialize({ facts, saved: own, tokens: pack(index.tokens) } satisfies SavedFile);
}

function sumOf(body: Buffer): string {
  return createHash('sha1').update(body).digest('base64');
}

function hashOf(source: string): string {
  return createHash('sha1').update(source).digest('base64');
}

const SKIPPED = new Set(['.git', '.next', '.turbo', '.yarn']);
const CONFIG = /^(?:package|jsconfig|tsconfig.*)\.json$|^pnpm-workspace\.yaml$/;

/**
 * A hash of everything that decides where an import leads: the name of every file in the workspace,
 * the text of every package.json and tsconfig, and where the workspace packages are linked in node_modules.
 */
async function workspaceState(root: string, packages: readonly { name: string; directory: string }[]): Promise<string> {
  const lines: string[] = [];
  const visit = async (directory: string): Promise<void> => {
    const entries = await fs.readdir(directory, { withFileTypes: true }).catch(() => []);
    await Promise.all(entries.map(async (entry) => {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules') {
          if (!SKIPPED.has(entry.name)) await visit(file);
          return;
        }
        await Promise.all(packages.map(async ({ name }) => {
          const target = await fs.realpath(path.join(file, name)).catch(() => undefined);
          if (target) lines.push(`${file}\0${name}\0${target}`);
        }));
        return;
      }
      if (entry.isSymbolicLink()) lines.push(`${file}\0${await fs.realpath(file).catch(() => '')}`);
      else lines.push(CONFIG.test(entry.name) ? `${file}\0${hashOf(await fs.readFile(file, 'utf8').catch(() => ''))}` : file);
    }));
  };
  await visit(root);
  const hash = createHash('sha1');
  for (const line of lines.sort()) hash.update(line).update('\n');
  return hash.digest('base64');
}
