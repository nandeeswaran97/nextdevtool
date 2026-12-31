import path from 'node:path';
import { TEST_FILE } from '../analyzer/clientModules.js';
import type { ApiEndpointInfo, ProjectSnapshot, RouteInfo } from '../types.js';
import type { CodeIndex, IndexedFile } from './codeIndex.js';
import type { Definition } from './fileIndex.js';
import { keyOf, linkProcedures } from './procedures.js';
import { handlersFor, originOf, type SymbolPlace } from './search.js';
import { readRequestPath } from './urls.js';

/** A declaration, or a whole file when `definition` is missing, that depends on the edited code. */
export interface Dependent {
  file: IndexedFile;
  definition?: Definition;
  /** First place in it that uses `through`. */
  start: number;
  /** What it uses. Missing for the edited declarations themselves. */
  through?: Dependent;
}

export interface Impact {
  /** Everything that uses the code, directly or through something else, nearest first. */
  dependents: Dependent[];
  pages: { route: RouteInfo; by: Dependent }[];
  /** Layouts and other files around pages, with the pages below each. */
  around: { route: RouteInfo; by: Dependent; pages: RouteInfo[] }[];
  handlers: { endpoint: ApiEndpointInfo; by: Dependent }[];
  middleware: { file: string; by: Dependent }[];
  tests: IndexedFile[];
  /** Places that may use the code too, which the source does not settle. */
  unsure: string[];
}

interface Edge {
  user: string;
  file: IndexedFile;
  definition?: Definition;
  start: number;
  /** The use is a request, so the code runs apart from its user. */
  request?: true;
}

/** Code outside every declaration of a file. It runs whenever the file is imported. */
const REST = '*rest*';

/** Follow uses backwards from some declarations to the routes that reach them. Without `requests`, only code that runs as part of the route counts. */
export function findImpact(index: CodeIndex, places: readonly SymbolPlace[], requests = true): Impact {
  const users = mapUsers(index);
  const { inside } = linkProcedures(index);
  const reached = new Map<string, Dependent>();
  const queue: string[] = [];
  const reach = (key: string, item: Dependent) => {
    if (reached.has(key)) return;
    reached.set(key, item);
    queue.push(key);
  };
  for (const place of places) reach(keyOf(originOf(place)), { ...place, start: place.definition.start });
  const edited = reached.size;
  for (const key of queue) {
    const through = reached.get(key)!;
    for (const { user, file, definition, start, request } of users.get(key) ?? []) {
      if (request && !requests) continue;
      reach(user, { file, start, through, ...(definition ? { definition } : {}) });
    }
    // A router that changes can change each procedure in it.
    for (const origin of inside.get(key) ?? []) {
      const place = index.definitionOf(origin);
      if (place) reach(keyOf(origin), { ...place, start: place.definition.start, through });
    }
    // Every declaration of a file waits for the code around it, except in a test.
    if (!through.definition && !TEST_FILE.test(through.file.appPath)) {
      for (const definition of through.file.definitions) {
        if (definition.topLevel) reach(keyOf(originOf({ file: through.file, definition })), { file: through.file, definition, start: definition.start, through });
      }
    }
  }

  const all = [...reached.values()];
  const byFile = new Map<string, Dependent[]>();
  for (const item of all) byFile.set(item.file.appPath, [...byFile.get(item.file.appPath) ?? [], item]);
  const impact: Impact = { dependents: all.slice(edited), pages: [], around: [], handlers: [], middleware: [], tests: [], unsure: findUnsure(index, all) };
  const { routes, apiEndpoints, middleware } = index.snapshot;
  const pages = routes.filter((route) => route.kind === 'page');
  // A route file can also be reached through a helper it exports, so any name in it counts.
  for (const route of routes) {
    const by = byFile.get(route.file)?.[0] ?? reexported(index, route.file, reached);
    if (!by) continue;
    if (route.kind === 'page') impact.pages.push({ route, by });
    else if (route.kind !== 'route' && route.kind !== 'api') {
      const folder = `${path.posix.dirname(route.file)}/`;
      const below = route.segmentType === 'app' ? pages.filter((page) => page.segmentType === 'app' && page.file.startsWith(folder)) : [];
      impact.around.push({ route, by, pages: below });
    }
  }
  for (const endpoint of apiEndpoints) {
    if (!endpoint.path) continue;
    const by = byFile.get(endpoint.file)?.[0] ?? reexported(index, endpoint.file, reached);
    if (by) impact.handlers.push({ endpoint, by });
  }
  for (const { file } of middleware.items) {
    const by = byFile.get(file)?.[0];
    if (by) impact.middleware.push({ file, by });
  }
  impact.tests = [...new Set(impact.dependents.map(({ file }) => file).filter((file) => TEST_FILE.test(file.appPath)))];
  return impact;
}

/** `export { default } from './view'` in a route file declares nothing, so its target is looked up. */
function reexported(index: CodeIndex, appPath: string, reached: ReadonlyMap<string, Dependent>): Dependent | undefined {
  const file = index.byAppPath(appPath);
  for (const item of file?.reExports ?? []) {
    const origin = item.exported ? index.originOfExport(file!.absolutePath, item.exported) : undefined;
    const by = origin && reached.get(keyOf(origin));
    if (by) return by;
  }
  return undefined;
}

/** Imports of a path built at runtime that can load a file which is reached, and files that could not be read whole. */
function findUnsure(index: CodeIndex, reached: readonly Dependent[]): string[] {
  const files = new Set(reached.map(({ file }) => file.absolutePath));
  const unsure: string[] = [];
  for (const file of index.files.values()) {
    if (file.syntaxError) unsure.push(`${file.path}:${file.lineAt(file.syntaxError.start)} has a syntax error, so its uses may be missing`);
    if (TEST_FILE.test(file.appPath)) continue;
    for (const { prefix, start } of file.runtimeImports) {
      const folder = /^\.{1,2}\//.test(prefix) ? path.join(path.dirname(file.absolutePath), prefix) : undefined;
      if (folder && [...files].some((item) => item.startsWith(folder))) unsure.push(`${file.path}:${file.lineAt(start)} imports a path under ${prefix} that is built at runtime`);
    }
  }
  return unsure;
}

/** The declaration around a place. A tRPC procedure counts apart from its router. */
export function ownerOf(file: IndexedFile): (start: number) => Definition | undefined {
  const top = file.definitions.filter((item) => item.topLevel);
  const procedures = file.definitions.filter((item) => item.procedure);
  const around = (start: number) => (item: Definition) => start >= item.from && start < item.end;
  return (start) => {
    const inner = procedures.filter(around(start));
    return inner.length ? inner.reduce((a, b) => b.from > a.from ? b : a) : top.find(around(start));
  };
}

/** How many files use a declaration, tests left out. */
export function countUsingFiles(index: CodeIndex, key: string): number {
  return new Set((mapUsers(index).get(key) ?? []).filter(({ file }) => !TEST_FILE.test(file.appPath)).map(({ file }) => file)).size;
}

const kept = new WeakMap<ProjectSnapshot, Map<string, Edge[]>>();
const API_FILE = /(?:^|\/)(?:route\.[cm]?[jt]sx?$|pages\/api\/)/;

/** For each declaration, the declarations that use it. */
function mapUsers(index: CodeIndex): Map<string, Edge[]> {
  const known = kept.get(index.snapshot);
  if (known) return known;
  const users = new Map<string, Edge[]>();
  const links = linkProcedures(index);
  const add = (target: string, edge: Edge) => {
    const list = users.get(target);
    if (list) list.push(edge);
    else users.set(target, [edge]);
  };
  const userKey = (file: IndexedFile, definition: Definition | undefined) => definition ? keyOf(originOf({ file, definition })) : `${file.absolutePath}\0${REST}`;
  for (const file of index.files.values()) {
    const owner = ownerOf(file);
    const seen = new Set<string>();
    for (const token of file.tokens) {
      if (token.role !== 'usage' && token.role !== 'type') continue;
      if (!token.loads && token.binding !== 'module' && token.object === undefined) continue;
      const origins = index.originsOf(file, token);
      if (!origins.length) continue;
      const definition = owner(token.start);
      const user = userKey(file, definition);
      for (const origin of origins) {
        const target = keyOf(origin);
        // The procedures of a router are followed one by one, so the routers that hold it say nothing more.
        if (links.routers.has(target) && links.routers.has(user)) continue;
        if (user === target || seen.has(`${user}\0${target}`)) continue;
        // `Card.displayName = 'Card'` does not tie Card to the rest of its file.
        if (!definition && origin.file === file.absolutePath) continue;
        // Using a class or a value as a type has no effect when the code runs.
        if (token.role === 'type' && index.definitionOf(origin)?.definition.kind !== 'type') continue;
        seen.add(`${user}\0${target}`);
        add(target, { user, file, start: token.start, ...(definition ? { definition } : {}) });
      }
    }
  }
  // A handler is used by the code that sends requests to it.
  for (const file of index.files.values()) {
    for (const site of file.facts) {
      if (site.kind !== 'fetch' || !site.url || site.forwards) continue;
      for (const endpoint of handlersFor(index, readRequestPath(site.url, index.snapshot.nextConfig?.basePath))) {
        const handler = index.byAppPath(endpoint.file)?.absolutePath;
        if (!handler || handler === file.absolutePath || (site.method && endpoint.methods.length && !endpoint.methods.some((method) => method === site.method))) continue;
        const definition = ownerOf(file)(site.start);
        const names = [...(site.method ? [site.method] : endpoint.methods), 'default'];
        for (const name of names) {
          const origin = index.originOfExport(handler, name);
          if (origin) add(keyOf(origin), { user: userKey(file, definition), file, start: site.start, request: true, ...(definition ? { definition } : {}) });
        }
      }
    }
  }
  for (const [target, uses] of links.uses) {
    for (const { file, call } of uses) {
      const definition = ownerOf(file)(call.start);
      add(target, { user: userKey(file, definition), file, start: call.start, request: true, ...(definition ? { definition } : {}) });
    }
  }
  // `createCaller(usersRouter).list()` names the router and the procedure apart, and an API route serves all of its router.
  for (const [router, procedures] of links.inside) {
    const outside = (users.get(router) ?? []).filter(({ user }) => !links.routers.has(user));
    for (const edge of outside) {
      const names = API_FILE.test(edge.file.appPath) ? undefined
        : new Set(edge.file.tokens.filter((token) => token.binding === 'member' && (!edge.definition || (token.start >= edge.definition.from && token.start < edge.definition.end))).map((token) => token.name));
      for (const origin of procedures) {
        const name = origin.local.split('.').pop()!;
        if (!names || names.has(name)) add(keyOf(origin), edge);
      }
    }
  }
  kept.set(index.snapshot, users);
  return users;
}
