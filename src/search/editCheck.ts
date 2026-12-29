import { createHash } from 'node:crypto';
import { TEST_FILE } from '../analyzer/clientModules.js';
import type { RouteInfo } from '../types.js';
import { hashDeclarations } from './changedCode.js';
import type { CodeIndex, IndexedFile } from './codeIndex.js';
import { ownerOf } from './impact.js';
import { describeEndpointPlace, factLabel, functionName, handlerPlace, handlersFor, type SymbolPlace } from './search.js';
import { fitRoute, readRequestPath } from './urls.js';

/** What `checkEdit` compares later. It holds plain values, because the index changes in place. */
export interface Baseline {
  /** A hash of each file's source. */
  sources: Map<string, string>;
  /** Hashes of the declarations in each file. */
  declarations: Map<string, Map<string, string>>;
  sides: Map<string, IndexedFile['side']>;
  pages: Map<string, RouteInfo[]>;
  /** Methods by API path. */
  handlers: Map<string, { place: string; file: string; methods: string[] }>;
  /** Where each request to this app is made, and the API paths that answer it. */
  requests: Map<string, { place: string; method?: string; paths: string[] }>;
  problems: Map<string, Problem>;
}

/** `place` is missing when the file is gone, or when the text names it. */
interface Problem { place?: string; text: string }

export interface EditCheck {
  changed: string[];
  added: string[];
  removed: string[];
  problems: Problem[];
  notes: string[];
  /** Problems that were there before the edit. */
  older: number;
  /** Code that sends requests to API routes that are gone. */
  callers: SymbolPlace[];
  /** Tests that do. */
  tests: string[];
}

/** Set by Next.js or the host, and not secret. */
const OPEN_ENV = /^(?:NEXT_PUBLIC_.*|NODE_ENV|NEXT_RUNTIME|CI|PORT|TZ|VERCEL|VERCEL_(?:ENV|URL|REGION|TARGET_ENV|BRANCH_URL|PROJECT_PRODUCTION_URL|GIT_\w+))$/;
const SECRET_NAME = /SECRET|PASSWORD|PRIVATE_KEY|SERVICE_ROLE/;
/** The value itself follows, so it is not tested, compared or passed to a function. */
const VALUE_BEFORE = /(?:[{:?]|\?\?|\|\|)\s*$/;
const API_FILE = /(?:^|\/)(?:route\.[cm]?[jt]sx?$|pages\/api\/)/;
const TEST_AFTER = /^!?\s*(?:[=!]==?|&&|\?(?!\?)|\)|\.)/;

export function takeBaseline(index: CodeIndex): Baseline {
  const files = [...index.files.values()];
  const pages = new Map<string, RouteInfo[]>();
  for (const route of index.snapshot.routes) {
    if (route.kind === 'page') pages.set(route.path, [...pages.get(route.path) ?? [], route]);
  }
  const handlers: Baseline['handlers'] = new Map();
  for (const endpoint of index.snapshot.apiEndpoints) {
    if (!endpoint.path) continue;
    const known = handlers.get(endpoint.path);
    handlers.set(endpoint.path, {
      place: known?.place ?? describeEndpointPlace(index, endpoint),
      file: known?.file ?? index.shownPath(endpoint.file),
      methods: [...known?.methods ?? [], ...endpoint.methods],
    });
  }
  const requests: Baseline['requests'] = new Map();
  for (const file of files) {
    for (const site of file.facts) {
      if (site.kind !== 'fetch' || !site.url || site.forwards) continue;
      const request = readRequestPath(site.url, index.snapshot.nextConfig?.basePath);
      if (!request || request.host) continue;
      const paths = handlersFor(index, request).map((endpoint) => endpoint.path);
      requests.set(`${file.path}\0${factLabel(site)}`, { place: `${file.path}:${file.lineAt(site.start)}`, paths, ...(site.method ? { method: site.method } : {}) });
    }
  }
  return {
    sources: new Map(files.map((file) => [file.path, hash(file.source)])),
    declarations: new Map(files.map((file) => [file.path, hashDeclarations(file)])),
    sides: new Map(files.map((file) => [file.path, file.side])),
    pages, handlers, requests,
    problems: new Map(files.flatMap((file) => findProblems(index, file))),
  };
}

/** Git can store other line endings than the ones on disk. */
function hash(source: string): string {
  return createHash('sha1').update(source.replace(/\r\n/g, '\n')).digest('base64');
}

/** Compare the project with an earlier state of it. Files in `skip` are left out. */
export function checkEdit(index: CodeIndex, before: Baseline, skip: ReadonlySet<string> = new Set()): EditCheck {
  const now = takeBaseline(index);
  for (const file of skip) {
    now.sources.delete(file);
    for (const key of now.problems.keys()) if (key.startsWith(`${file}\0`)) now.problems.delete(key);
  }
  const result: EditCheck = { changed: [], added: [], removed: [], problems: [], notes: [], older: 0, callers: [], tests: [] };
  for (const [file, source] of now.sources) {
    const old = before.sources.get(file);
    if (old === undefined) result.added.push(file);
    else if (old !== source) result.changed.push(file);
  }
  for (const file of before.sources.keys()) if (!now.sources.has(file)) result.removed.push(file);
  // A file that does not parse seems to export and call nothing, so what it makes of its routes is unknown.
  const broken = [...index.files.values()].filter((file) => file.syntaxError);
  const unsure = new Set(broken.flatMap((file) => index.routesOf(file.absolutePath)));
  const unread = (place: string) => broken.some((file) => place.startsWith(`${file.path}:`));
  const handlersUnknown = broken.some((file) => API_FILE.test(file.appPath));
  const shown = (route: RouteInfo) => index.shownPath(route.file);
  /** Requests that an API route which is gone explains, so they are no problem of their own. */
  const explained = new Set<string>();
  const sameCode = (old: string, current: string) => {
    if (before.sources.get(old) === now.sources.get(current)) return true;
    const [a, b] = [before.declarations.get(old), now.declarations.get(current)];
    return Boolean(a && b && a.size > 1 && a.size === b.size && [...a].every(([name, value]) => b.get(name) === value));
  };

  for (const [url, routes] of before.pages) {
    const current = now.pages.get(url);
    if (!current) {
      const files = routes.map(shown);
      const moved = [...now.pages].find(([path, list]) => !before.pages.has(path) && list.some((route) => files.some((file) => sameCode(file, shown(route)))));
      const links = linksTo(index, url);
      result.problems.push({ text: `page ${url} is gone${links.length ? `, but ${listed(links)} still ${links.length === 1 ? 'points' : 'point'} to it` : ''}.${moved ? `\nThe new page ${moved[0]} has the same code.` : ''}` });
      continue;
    }
    for (const route of current) {
      const old = routes.find((item) => item.file === route.file) ?? (routes.length === 1 && current.length === 1 ? routes[0] : undefined);
      const from = old?.dataFetching?.renderMode;
      const to = route.dataFetching?.renderMode;
      if (!from || !to || from === to || unsure.has(route)) continue;
      const reason = route.dataFetching?.reason ?? route.dataFetching?.sources.filter((source) => !old?.dataFetching?.sources.includes(source)).join(', ');
      const cached = (mode: string) => mode === 'static' || mode === 'isr';
      if (cached(from) && !cached(to)) {
        result.problems.push({ place: shown(route), text: `page ${url} was ${from} and now renders on each request${reason ? `\n${reason}` : ''}` });
      } else result.notes.push(`page ${url} was ${from} and is now ${to}`);
    }
  }
  for (const [url, { place, file, methods }] of before.handlers) {
    const current = now.handlers.get(url);
    if (unread(current?.place ?? place)) continue;
    if (!current) {
      const callers = [...now.requests].filter(([key]) => before.requests.get(key)?.paths.includes(url)).map(([, request]) => request);
      for (const { place: caller } of callers) {
        explained.add(caller);
        const file = [...index.files.values()].find((item) => caller.startsWith(`${item.path}:`));
        const owner = file && placeAround(file, caller);
        if (file && TEST_FILE.test(file.appPath)) result.tests.push(file.path);
        else if (owner) result.callers.push(owner);
      }
      const moved = [...now.handlers].find(([path, item]) => !before.handlers.has(path) && sameCode(file, item.file));
      // Another route such as /api/tags/[id] may answer these requests now, which is rarely what they need.
      const reached = [...new Set(callers.flatMap((request) => request.paths))];
      const sends = callers.length === 1 ? `${callers[0]!.place} still sends ${callers[0]!.method ?? 'a request'} to it` : `${listed(callers.map((request) => request.place))} still send requests to it`;
      result.problems.push({ text: `API route ${url} is gone${callers.length ? `, but ${sends}` : ''}.${moved ? `\nThe new route ${moved[0]} has the same handlers.` : ''}${reached.length ? `\n${reached.join(', ')} answers now.` : ''}` });
    }
    else if (current.methods.length) {
      const lost = methods.filter((method) => !current.methods.includes(method));
      if (lost.length) result.problems.push({ place: current.place, text: `API route ${url} no longer handles ${lost.join(', ')}` });
    }
  }
  for (const [key, problem] of now.problems) {
    if (before.problems.has(key)) result.older += 1;
    else if (key.includes('\0request ') && (handlersUnknown || explained.has(problem.place!))) continue;
    else result.problems.push(problem);
  }
  for (const [url, routes] of now.pages) if (!before.pages.has(url)) result.notes.push(`new page ${url}${routes[0]!.dataFetching ? `, ${routes[0]!.dataFetching.renderMode}` : ''}`);
  for (const url of now.handlers.keys()) if (!before.handlers.has(url)) result.notes.push(`new API route ${url}`);
  for (const [file, side] of now.sides) {
    const old = before.sides.get(file);
    if (old && old !== side && (!broken.length || result.changed.includes(file))) result.notes.push(`${file} now runs ${side === 'client' ? 'in the browser' : 'on the server'}`);
  }
  return result;
}

function listed(places: readonly string[]): string {
  return `${places.slice(0, 5).join(', ')}${places.length > 5 ? ` and ${places.length - 5} more` : ''}`;
}

/** The declaration around a `file:line`. */
function placeAround(file: IndexedFile, place: string): SymbolPlace | undefined {
  const line = Number(/\d+$/.exec(place)?.[0]);
  const token = file.tokens.find((item) => file.lineAt(item.start) === line);
  const definition = token && ownerOf(file)(token.start);
  return definition && { file, definition };
}

/** Strings that still hold the path of a page that is gone, such as the `href` of a link. */
function linksTo(index: CodeIndex, url: string): string[] {
  const pages = index.snapshot.routes.filter((route) => route.kind === 'page');
  const found: string[] = [];
  for (const file of index.files.values()) {
    for (const token of file.tokens) {
      if (token.role !== 'string' || !token.name.startsWith('/') || token.name === '/') continue;
      const segments = readRequestPath(token.name)?.segments;
      if (segments && fitRoute(url, segments) !== undefined && !pages.some((page) => fitRoute(page.path, segments) !== undefined)) found.push(`${file.path}:${file.lineAt(token.start)}`);
    }
  }
  return [...new Set(found)];
}

/** Problems in one file, with a key that stays the same when lines move. */
function findProblems(index: CodeIndex, file: IndexedFile): [string, Problem][] {
  const found: [string, Problem][] = [];
  const add = (start: number, key: string, text: string) => {
    found.push([`${file.path}\0${key}`, { place: `${file.path}:${file.lineAt(start)}`, text }]);
  };
  if (file.syntaxError) {
    add(file.syntaxError.start, 'syntax', `syntax error, so results for this file are not reliable: ${file.syntaxError.message}`);
  }
  for (const site of file.facts) {
    if (site.kind === 'env') {
      const { name } = site;
      if (name.startsWith('NEXT_PUBLIC_') && SECRET_NAME.test(name)) {
        add(site.start, `public ${name}`, `${name} is sent to the browser because of its NEXT_PUBLIC_ prefix, and its name sounds secret`);
      }
      if (OPEN_ENV.test(name)) continue;
      if (file.side === 'client') {
        add(site.start, `client ${name}`, `${name} is read in browser code. It is undefined there, or public if next.config lists it under env`);
      } else if (reachesMarkup(file, site.start, site.scope?.kind === 'element')) {
        add(site.start, `markup ${name} ${site.scope!.name}`, `${name} is written into <${site.scope!.name}>, so its value can reach the browser`);
      }
    } else if (site.kind === 'fetch' && site.url && !site.forwards) {
      const request = readRequestPath(site.url, index.snapshot.nextConfig?.basePath);
      if (request?.host || request?.segments[0] !== 'api') continue;
      const handler = handlerPlace(index, site);
      const around = functionName(site.scope);
      const label = `${factLabel(site).replace(/^request /, '')}${around ? ` in ${around}` : ''}`;
      if (!handlersFor(index, request).length) add(site.start, `request ${label}`, `${label} has no handler in this app. A rewrite or another service may answer it`);
      else if (handler?.endsWith(' handler')) add(site.start, `request ${label}`, `${label} → ${handler}`);
    }
  }
  return found;
}

/** An env read whose value goes straight into an element of a server component, as a prop or as text. */
function reachesMarkup(file: IndexedFile, start: number, inElement: boolean): boolean {
  if (!inElement) return false;
  const before = /^([^]*?)process\s*\??\.\s*env\s*(?:\??\.\s*|(?:\?\.)?\[\s*['"`])$/.exec(file.source.slice(Math.max(0, start - 80), start))?.[1];
  const after = /^\w+(?:['"`]\s*\])?([^]*)$/.exec(file.source.slice(start, start + 120))?.[1];
  return before !== undefined && after !== undefined && VALUE_BEFORE.test(before) && !TEST_AFTER.test(after);
}
