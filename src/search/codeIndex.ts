import fs from 'node:fs/promises';
import path from 'node:path';
import type { ParseResult } from 'oxc-parser';
import { findClientModules, TEST_FILE } from '../analyzer/clientModules.js';
import { ProjectIndex, type ProjectChange } from '../analyzer/projectIndex.js';
import { isServerEntry } from '../analyzer/projectScanner.js';
import { parseSource, type ScannedModule, type SourceFacts } from '../analyzer/sourceFacts.js';
import type { Workspace } from '../analyzer/workspace.js';
import type { ProjectSnapshot, RouteInfo } from '../types.js';
import { SavedIndex, savedIndexMode } from './savedIndex.js';
import { findClientRequests } from './apiClients.js';
import { indexFile, UNNAMED_DEFAULT, type Definition, type FactSite, type FileIndex, type ModuleExport, type Token } from './fileIndex.js';

export interface IndexedFile extends FileIndex {
  absolutePath: string;
  /** Path shown to the reader and accepted in filters. */
  path: string;
  /** Path inside the app, as the dashboard shows it. */
  appPath: string;
  side: 'client' | 'server';
  /** Facts read from this file alone. `facts` adds requests made through the project's API client. */
  ownFacts: FactSite[];
}

/** The place that declares a name, after following every re-export. */
export interface Origin {
  file: string;
  local: string;
}

export interface Reference {
  file: IndexedFile;
  token: Token;
}

/** Where tRPC routers are written by convention: `_app.ts`, `root.ts`, `users.router.ts` or an index in their folder. */
const ROUTER_FILE = /\/(?:_?app|root|[\w.-]*router|(?:routers?|trpc)\/index)\.[cm]?tsx?$/i;

/**
 * Every name and string in one Next.js app, kept in memory.
 * `refresh` re-reads only the files that changed on disk.
 */
export class CodeIndex {
  private readonly project: ProjectIndex;
  private readonly parsed = new Map<string, FileIndex>();
  private readonly stamps = new Map<string, string>();
  private readonly configFiles: string[];
  private filesByPath = new Map<string, IndexedFile>();
  private origins = new Map<string, Origin | null>();
  private targets = new Map<string, string | undefined>();
  private routeMap: Map<string, RouteInfo[]> | undefined;
  private known = new Set<string>();
  /**
   * Files of the shared packages that the app never imports, which the scan leaves out, with the state they were read in.
   * Tests use the app's code, and a tRPC root router is often imported only as a type.
   */
  private readonly extras = new Map<string, string>();
  private pending: Promise<void> = Promise.resolve();
  /** An update that has not started yet, which sees every change made before now. */
  private waiting: Promise<void> | undefined;
  private current: ProjectSnapshot | undefined;

  readonly workspaceRoot: string;
  private readonly saved: SavedIndex | undefined;

  /** `shownFrom` is the folder that paths are shown for, when a copy of the project is scanned. */
  constructor(readonly projectRoot: string, private readonly workspace: Workspace, readonly displayRoot: string, private readonly shownFrom = projectRoot) {
    const mode = savedIndexMode();
    this.workspaceRoot = workspace.root;
    this.saved = mode && new SavedIndex(workspace.root, shownFrom, mode);
    this.project = new ProjectIndex(projectRoot, {
      workspace,
      evaluateConfig: false,
      known: (file, source) => this.recall(file, source),
      onParse: (file, source, result, facts) => this.read(file, source, result, facts),
    });
    const names = ['package.json', 'tsconfig.json', 'jsconfig.json', 'next.config.js', 'next.config.mjs', 'next.config.cjs', 'next.config.ts'];
    this.configFiles = names.map((name) => path.join(projectRoot, name));
  }

  get snapshot(): ProjectSnapshot {
    if (!this.current) throw new Error('The project is not scanned yet.');
    return this.current;
  }

  get files(): ReadonlyMap<string, IndexedFile> {
    return this.filesByPath;
  }

  /** Bring the index up to date with the disk. Calls that arrive during an update share the next one. */
  refresh(): Promise<void> {
    if (this.waiting) return this.waiting;
    const next = this.pending.then(() => {
      this.waiting = undefined;
      return this.update();
    });
    this.waiting = next;
    this.pending = next.catch(() => undefined);
    return next;
  }

  private async update(): Promise<void> {
    if (!this.current) {
      const started = Date.now();
      await this.saved?.load();
      await this.saved?.attach(this.project.resolver, this.workspace.packages);
      const snapshot = await this.project.coldScan();
      const files = await this.project.listCurrentFiles();
      await this.stamp([...new Set([...files, ...this.configFiles, ...this.project.scannedModules().keys()])]);
      // A file saved during the scan may have been read before the save, so it is read again next time.
      for (const [file, stamp] of this.stamps) if (parseFloat(stamp) >= started) this.stamps.set(file, 'read again');
      this.known = new Set(files);
      await this.readExtras(files);
      this.saved?.release();
      this.publish(snapshot);
      this.keep();
      return;
    }
    const listed = new Set(await this.project.listCurrentFiles());
    const scanned = this.project.scannedModules();
    const changes: ProjectChange[] = [];
    for (const file of listed) if (!this.known.has(file) && !scanned.has(file)) changes.push({ kind: 'add', filePath: file });
    const changed = await this.stamp([...new Set([...scanned.keys(), ...listed, ...this.configFiles])]);
    for (const [file, exists] of changed) {
      if (scanned.has(file) || this.configFiles.includes(file)) changes.push({ kind: exists ? 'change' : 'unlink', filePath: file });
    }
    this.known = listed;
    const snapshot = changes.length ? await this.project.applyChanges(changes) : undefined;
    const extrasChanged = await this.readExtras([...listed]);
    // A copy, because what is derived from a snapshot is kept for as long as the snapshot is the same.
    if (snapshot ?? extrasChanged) {
      this.publish(snapshot ?? { ...this.current });
      this.keep();
    }
  }

  /** Read those that are new or changed. Returns whether there were any. */
  private async readExtras(listed: readonly string[]): Promise<boolean> {
    const scanned = this.project.scannedModules();
    const wanted = new Set(listed.filter((file) => !scanned.has(file) && (TEST_FILE.test(file) || ROUTER_FILE.test(file))));
    let changed = false;
    for (const file of this.extras.keys()) {
      if (wanted.has(file)) continue;
      this.extras.delete(file);
      changed = true;
    }
    const stale = [...wanted].filter((file) => this.extras.get(file) !== this.stamps.get(file));
    for (let offset = 0; offset < stale.length; offset += 32) {
      const batch = stale.slice(offset, offset + 32);
      const sources = await Promise.all(batch.map((file) => fs.readFile(file, 'utf8').catch(() => null)));
      for (const [at, file] of batch.entries()) {
        const source = sources[at];
        this.extras.set(file, this.stamps.get(file) ?? '');
        if (typeof source === 'string') {
          if (!this.recall(file, source)) parseSource(file, source, (result, facts) => this.read(file, source, result, facts));
        } else this.parsed.delete(file);
        changed = true;
      }
    }
    return changed;
  }

  /** Use what an earlier run read from this file, when its text is the same. */
  private recall(file: string, source: string): SourceFacts | undefined {
    const known = this.saved?.get(file, source);
    if (known) this.parsed.set(file, known.index);
    return known?.facts;
  }

  private saving: NodeJS.Timeout | undefined;

  /** Save shortly after the answer. A scan of a commit only reads the saved index. */
  private keep(): void {
    if (!this.saved || this.shownFrom !== this.projectRoot) return;
    clearTimeout(this.saving);
    this.saving = setTimeout(() => {
      void this.saved!.save(new Set(this.parsed.keys())).catch((error: unknown) => console.error(`nextdevtool: could not save the index: ${String(error)}`));
    }, 500);
  }

  private read(file: string, source: string, result: ParseResult, facts: SourceFacts): void {
    try {
      const parsed = indexFile(source, result, facts, defaultExportName(file));
      const error = result.errors[0];
      if (error) parsed.syntaxError = { message: error.message, start: error.labels[0]?.start ?? 0 };
      this.parsed.set(file, parsed);
      this.saved?.put(file, source, facts, parsed);
    } catch (error) {
      // One file that cannot be read must not hide the rest of the project.
      this.parsed.delete(file);
      console.error(`nextdevtool: could not index ${file}: ${error instanceof Error ? error.message : error}`);
    }
  }

  /** Record size and time of each file. Returns those that differ from last time, with whether they still exist. */
  private async stamp(files: readonly string[]): Promise<Map<string, boolean>> {
    const changed = new Map<string, boolean>();
    await Promise.all(files.map(async (file) => {
      const stat = await fs.stat(file).catch(() => null);
      const stamp = stat ? `${stat.mtimeMs}:${stat.size}` : '';
      if ((this.stamps.get(file) ?? '') === stamp) return;
      if (stamp) this.stamps.set(file, stamp);
      else this.stamps.delete(file);
      changed.set(file, stat !== null);
    }));
    return changed;
  }

  private publish(snapshot: ProjectSnapshot): void {
    this.current = snapshot;
    const modules = this.project.scannedModules();
    for (const file of this.parsed.keys()) if (!modules.has(file) && !this.extras.has(file)) this.parsed.delete(file);
    const client = findClientModules([...modules.values()], isServerEntry);
    this.filesByPath = new Map();
    const add = (absolutePath: string, relativePath: string, side: IndexedFile['side']) => {
      const parsed = this.parsed.get(absolutePath);
      if (!parsed) return;
      this.filesByPath.set(absolutePath, Object.assign(parsed, {
        absolutePath,
        ownFacts: (parsed as Partial<IndexedFile>).ownFacts ?? parsed.facts,
        path: toDisplayPath(this.displayRoot, path.resolve(this.shownFrom, relativePath)),
        appPath: relativePath,
        side,
      }));
    };
    for (const [absolutePath, mod] of modules) {
      add(absolutePath, mod.relativePath, client.has(absolutePath) || isPagesClient(mod) || callsClientHook(mod) ? 'client' : 'server');
    }
    for (const file of this.extras.keys()) add(file, toDisplayPath(this.projectRoot, file), 'server');
    this.origins = new Map();
    this.targets = new Map();
    this.routeMap = undefined;
    // Copies, because a constant in another file can complete a URL and change later.
    for (const file of this.filesByPath.values()) file.facts = file.ownFacts.map((site) => ({ ...site }));
    for (const [file, sites] of findClientRequests(this)) this.filesByPath.get(file)!.facts.push(...sites);
  }

  byAppPath(appPath: string): IndexedFile | undefined {
    return this.filesByPath.get(path.resolve(this.projectRoot, appPath)) ??
      [...this.filesByPath.values()].find((file) => file.appPath === appPath);
  }

  /** Path shown to the reader for a path inside the app, also of a file that is gone. */
  shownPath(appPath: string): string {
    return toDisplayPath(this.displayRoot, path.resolve(this.shownFrom, appPath));
  }

  /** Scanned file behind an import, or undefined for a package. */
  target(fromFile: string, specifier: string): string | undefined {
    const key = `${fromFile}\0${specifier}`;
    if (!this.targets.has(key)) this.targets.set(key, this.project.resolveScanned(fromFile, specifier, this.extras));
    return this.targets.get(key);
  }

  /** Where an exported name is declared, through renames, barrels and `export *`. */
  originOfExport(file: string, name: string, seen = new Set<string>()): Origin | undefined {
    const key = `${file}\0${name}`;
    const cached = this.origins.get(key);
    if (cached !== undefined) return cached ?? undefined;
    if (seen.has(key)) return undefined;
    seen.add(key);
    const found = this.findOrigin(file, name, seen);
    if (found || seen.size === 1) this.origins.set(key, found ?? null);
    return found;
  }

  private findOrigin(file: string, name: string, seen: Set<string>): Origin | undefined {
    const index = this.filesByPath.get(file);
    if (!index) return undefined;
    const local = index.exports.get(name);
    if (local !== undefined) return this.originOfLocal(file, local, seen);
    const named = index.reExports.find((item) => item.exported === name);
    if (named) {
      const target = this.target(file, named.specifier);
      if (!target) return undefined;
      return named.imported === '*' ? { file: target, local: '*' } : this.originOfExport(target, named.imported, seen);
    }
    if (name === 'default') return undefined;
    for (const star of index.reExports) {
      if (star.exported !== undefined) continue;
      const target = this.target(file, star.specifier);
      const found = target && this.originOfExport(target, name, seen);
      if (found) return found;
    }
    return undefined;
  }

  /** Where the exports that `import()` or `require()` loads are declared. */
  originsOfLoad(file: string, { specifier, imported }: ModuleExport): Origin[] {
    const target = this.target(file, specifier);
    if (!target) return [];
    if (imported === '*') return this.exportsOf(target);
    const origin = this.originOfExport(target, imported);
    return origin ? [origin] : [];
  }

  /** Where everything that a file exports is declared. */
  exportsOf(file: string, seen = new Set<string>()): Origin[] {
    const index = this.filesByPath.get(file);
    if (!index || seen.has(file)) return [];
    seen.add(file);
    const names = [...index.exports.keys(), ...index.reExports.flatMap((item) => item.exported ?? [])];
    return [
      ...names.flatMap((name) => this.originOfExport(file, name) ?? []),
      ...index.reExports.flatMap((item) => {
        const target = item.exported === undefined ? this.target(file, item.specifier) : undefined;
        return target ? this.exportsOf(target, seen) : [];
      }),
    ];
  }

  /** The declarations that a use refers to. A namespace that is passed on as a value can stand for all of its exports. */
  originsOf(file: IndexedFile, token: Token): Origin[] {
    if (token.loads) return this.originsOfLoad(file.absolutePath, token.loads);
    let origin: Origin | undefined;
    if (token.binding === 'module') {
      origin = this.originOfLocal(file.absolutePath, token.name);
      if (origin?.local === '*') {
        const next = file.source.slice(token.start + token.name.length, token.start + token.name.length + 40).trimStart();
        return token.role === 'type' || /^\??\.(?!\[)/.test(next) ? [] : this.exportsOf(origin.file);
      }
    } else if (token.object !== undefined) {
      const holder = this.originOfLocal(file.absolutePath, token.object);
      if (holder?.local === '*') origin = this.originOfExport(holder.file, token.name);
    }
    return origin && origin.local !== '*' ? [origin] : [];
  }

  /** Where a top-level name of a file is declared: that file, or the module it is imported from. */
  originOfLocal(file: string, local: string, seen?: Set<string>): Origin | undefined {
    const binding = this.filesByPath.get(file)?.imports.find((item) => item.local === local);
    if (!binding) return { file, local };
    const target = this.target(file, binding.specifier);
    if (!target) return undefined;
    return binding.imported === '*' ? { file: target, local: '*' } : this.originOfExport(target, binding.imported, seen);
  }

  /**
   * Every place that names a top-level declaration, in any file and under any
   * import name. The declaration itself is left out.
   */
  references(origin: Origin): Reference[] {
    const found: Reference[] = [];
    const same = (other: Origin | undefined) => other?.file === origin.file && other.local === origin.local;
    for (const file of this.filesByPath.values()) {
      const locals = new Set<string>();
      const namespaces = new Map<string, string>();
      const importedAt = new Set<number>();
      if (file.absolutePath === origin.file) locals.add(origin.local);
      for (const binding of file.imports) {
        const target = this.target(file.absolutePath, binding.specifier);
        if (!target) continue;
        if (binding.imported === '*') namespaces.set(binding.local, target);
        else if (same(this.originOfExport(target, binding.imported))) {
          locals.add(binding.local);
          importedAt.add(binding.start);
        }
      }
      for (const item of file.reExports) {
        if (item.imported === '*') continue;
        const target = this.target(file.absolutePath, item.specifier);
        if (target && same(this.originOfExport(target, item.imported))) importedAt.add(item.start);
      }
      if (!locals.size && !namespaces.size && !importedAt.size && !file.tokens.some((token) => token.loads)) continue;
      const seen = new Set<number>();
      for (const token of file.tokens) {
        const namespace = token.object !== undefined ? namespaces.get(token.object) : undefined;
        const hit = token.loads ? token.loads.imported !== '*' && this.originsOfLoad(file.absolutePath, token.loads).some(same) : token.role === 'import' ? importedAt.has(token.start)
          : token.binding === 'module' ? locals.has(token.name)
            : namespace !== undefined && token.binding === 'member' && same(this.originOfExport(namespace, token.name));
        if (!hit || seen.has(token.start)) continue;
        seen.add(token.start);
        found.push({ file, token });
      }
    }
    return found;
  }

  /** Pages, layouts and other route files whose code reaches this file. A barrel does not connect the files it lists. */
  routesOf(file: string): readonly RouteInfo[] {
    this.routeMap ??= this.mapRoutes();
    return this.routeMap.get(file) ?? [];
  }

  private mapRoutes(): Map<string, RouteInfo[]> {
    const map = new Map<string, RouteInfo[]>();
    const dependencies = new Map<string, Set<string>>();
    const dependenciesOf = (file: string) => {
      let list = dependencies.get(file);
      if (list) return list;
      list = new Set<string>();
      dependencies.set(file, list);
      const index = this.filesByPath.get(file);
      const named = new Set<string>();
      for (const binding of index?.imports ?? []) {
        named.add(binding.specifier);
        const target = this.target(file, binding.specifier);
        if (!target || binding.typeOnly) continue;
        if (binding.imported !== '*') {
          list.add(this.originOfExport(target, binding.imported)?.file ?? target);
          continue;
        }
        list.add(target);
        for (const token of index!.tokens) {
          const origin = token.object === binding.local ? this.originOfExport(target, token.name) : undefined;
          if (origin) list.add(origin.file);
        }
      }
      for (const item of index?.reExports ?? []) named.add(item.specifier);
      // Side-effect imports, require() and import() name no binding.
      for (const [specifier, target] of this.project.scannedModules().get(file)?.importTargets ?? []) {
        if (!named.has(specifier)) list.add(target);
      }
      return list;
    };
    for (const route of this.snapshot.routes) {
      const start = path.resolve(this.projectRoot, route.file);
      const queue = [start];
      const seen = new Set(queue);
      for (const file of queue) {
        const routes = map.get(file);
        if (routes) routes.push(route);
        else map.set(file, [route]);
        for (const next of dependenciesOf(file)) {
          if (seen.has(next)) continue;
          seen.add(next);
          queue.push(next);
        }
      }
    }
    return map;
  }

  /** The declaration an origin points to. */
  definitionOf(origin: Origin): { file: IndexedFile; definition: Definition } | undefined {
    const file = this.filesByPath.get(origin.file);
    const definition = file?.definitions.find((item) => item.procedure ? origin.local === `${item.procedure}.${item.name}`
      : item.topLevel && (origin.local === UNNAMED_DEFAULT ? item.unnamed : item.name === origin.local && !item.unnamed));
    return file && definition ? { file, definition } : undefined;
  }
}

function toDisplayPath(root: string, file: string): string {
  return path.relative(root, file).split(path.sep).join('/');
}

/** Pages Router pages run in the browser too. API routes and `_document` do not. */
function isPagesClient(mod: ScannedModule): boolean {
  const page = /^(?:src\/)?pages\/(.*)$/.exec(mod.relativePath)?.[1];
  return page !== undefined && !mod.workspacePackage && !/^(?:api\/|api\.|_document\.)/.test(page);
}

/** React hooks that throw in a server component, and SWR, which uses them. */
const CLIENT_HOOK = /^use(?:State|Effect|Reducer|LayoutEffect|InsertionEffect|EffectEvent|SyncExternalStore|ImperativeHandle|Ref|Context|Transition|DeferredValue|Optimistic|ActionState|FormStatus|SWR\w*)$/;

/** A file without `'use client'` that a server file imports still runs in the browser when it calls one of these. */
function callsClientHook(mod: ScannedModule): boolean {
  return mod.facts.hookCalls.some((call) => CLIENT_HOOK.test(call.name.split('.').pop()!));
}

/** Name for `export default () => ...`: the file name, or the folder for an index, page or route file. */
export function defaultExportName(file: string): string {
  const base = path.basename(file).replace(/\.[^.]+$/, '');
  const name = base === 'index' ? path.basename(path.dirname(file)) : base;
  return name.split(/[^A-Za-z0-9]+/).filter(Boolean).map((part) => part[0]!.toUpperCase() + part.slice(1)).join('') || 'Default';
}
