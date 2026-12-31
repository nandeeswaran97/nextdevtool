import path from 'node:path';
import type { ApiEndpointInfo, RouteInfo } from '../types.js';
import type { CodeIndex, IndexedFile, Origin, Reference } from './codeIndex.js';
import { UNNAMED_DEFAULT, type CodeScope, type Definition, type FactSite } from './fileIndex.js';
import { editDistance, pathFilter, splitWords } from './matching.js';
import { keyOf, linkProcedures } from './procedures.js';
import { canReach, fitPath, fitRoute, readRequestPath, readRoutePattern, sameRoute, type RequestPath } from './urls.js';

/** A request the caller can fix, such as a filter with no match. The message is shown as it is. */
export class SearchError extends Error {}

export function factLabel(site: FactSite): string {
  return `request ${site.name}${site.url ? ` ${site.url}` : site.name.includes('Query') || site.name.includes('Mutation') ? '' : ' (URL built at runtime)'}`;
}

/** Nearest named function around a place. */
export function functionName(scope: CodeScope | undefined): string | undefined {
  for (let current = scope; current; current = current.parent) if (current.kind === 'function') return current.name;
  return undefined;
}

type UrlTest = (url: string) => number;

/** Pages, layouts and handlers. The scan keeps API routes of the Pages Router apart from its routes. */
export function allRoutes(index: CodeIndex): RouteInfo[] {
  const { routes, apiEndpoints } = index.snapshot;
  const known = new Set(routes.map((route) => route.file));
  const others = apiEndpoints.filter((endpoint) => endpoint.path && endpoint.source === 'pages-api' && !known.has(endpoint.file));
  return [...routes, ...[...new Map(others.map((endpoint) => [endpoint.file, endpoint])).values()]
    .map((endpoint): RouteInfo => ({ id: endpoint.file, path: endpoint.path, file: endpoint.file, kind: 'api', segmentType: 'pages' }))];
}

/** The page or handler at a path, with the layouts and other files that wrap it. */
export function routeFiles(index: CodeIndex, wanted: string): Set<RouteInfo> {
  const routes = allRoutes(index);
  const pattern = readRoutePattern(wanted);
  const main = routes.filter((route) => route.kind === 'page' || route.kind === 'route' || route.kind === 'api');
  let found = main.filter((route) => sameRoute(readRoutePattern(route.path), pattern));
  if (!found.length) {
    const fits = main.map((route) => ({ route, fit: fitRoute(route.path, pattern) })).filter((item) => item.fit !== undefined);
    const best = Math.max(...fits.map((item) => item.fit!));
    found = fits.filter((item) => item.fit === best).map((item) => item.route);
  }
  if (!found.length) {
    const words = splitWords(wanted);
    const near = [...new Set(main.map((route) => route.path))]
      .map((route) => ({ route, hits: words.filter((word) => route.toLowerCase().includes(word)).length }))
      .filter((item) => item.hits).sort((a, b) => b.hits - a.hits || a.route.length - b.route.length).slice(0, 8);
    throw new SearchError(`No route matches ${wanted}.${near.length ? ` Similar routes:\n${near.map((item) => `  ${item.route}`).join('\n')}` : ' Call list_routes to see them.'}`);
  }
  const result = new Set(found);
  for (const page of found) {
    if (page.segmentType !== 'app' || page.kind !== 'page') continue;
    for (const route of routes) {
      if (route.segmentType !== 'app' || route.kind === 'page' || route.kind === 'route') continue;
      const folder = path.posix.dirname(route.file);
      if (page.file.startsWith(`${folder}/`)) result.add(route);
    }
  }
  return result;
}

/** Says so when a path is no route of its own and only fills in a parameter, which a mistyped path does too. */
export function dynamicMatchNote(index: CodeIndex, wanted: string): string | undefined {
  const main = [...routeFiles(index, wanted)].filter((route) => route.kind === 'page' || route.kind === 'route' || route.kind === 'api');
  const pattern = readRoutePattern(wanted);
  if (!main.length || main.some((route) => sameRoute(readRoutePattern(route.path), pattern))) return undefined;
  const text = `/${pattern.join('/')}`;
  const near = [...new Set(allRoutes(index).filter((route) => route.kind === 'page' || route.kind === 'route' || route.kind === 'api').map((route) => route.path))]
    .map((route) => ({ route, distance: editDistance(text.toLowerCase(), route.toLowerCase()) }))
    .filter((item) => item.distance <= Math.max(1, Math.min(3, Math.floor(text.length / 4))))
    .sort((a, b) => a.distance - b.distance).slice(0, 5);
  return `! No route is written as ${text}. It only matches ${[...new Set(main.map((route) => route.path))].join(', ')} through a parameter.${near.length ? ` Did you mean ${near.map((item) => item.route).join(', ')}?` : ''}`;
}

/** 0 when a URL does not fall under the wanted path. */
function urlFilter(index: CodeIndex, wanted: string): UrlTest {
  const basePath = index.snapshot.nextConfig?.basePath;
  const target = wanted.startsWith('/') || wanted.includes('://') ? readRequestPath(wanted, basePath) : undefined;
  const text = wanted.toLowerCase();
  if (!target) return (url) => url.toLowerCase().includes(text) ? 65 : 0;
  const segments = readRoutePattern(`/${target.segments.join('/')}`);
  return (url) => {
    const own = readRequestPath(url, basePath);
    if (!own || own.host !== target.host) return 0;
    const fit = fitPath(segments, own.segments);
    // `/` names one page. Everything is below it.
    if (!segments.length && fit === 'below') return 0;
    return fit === 'exact' ? 90 : fit === 'below' ? 60 : 0;
  };
}

/** Handlers in this app that would answer a request. */
export function handlersFor(index: CodeIndex, request: RequestPath | undefined): ApiEndpointInfo[] {
  if (!request || request.host) return [];
  let best = -1;
  let found: ApiEndpointInfo[] = [];
  for (const endpoint of index.snapshot.apiEndpoints) {
    if (!endpoint.path) continue;
    const fit = fitRoute(endpoint.path, request.segments);
    if (fit === undefined || fit < best) continue;
    if (fit > best) found = [];
    best = fit;
    found.push(endpoint);
  }
  return found;
}

/** The handler behind a request, as `file:line`, or undefined when none in this app answers it. */
export function handlerPlace(index: CodeIndex, site: FactSite): string | undefined {
  if (!site.url) return undefined;
  const handlers = handlersFor(index, readRequestPath(site.url, index.snapshot.nextConfig?.basePath));
  if (!handlers.length) return undefined;
  // SWR reads data, so a request without a method is a GET when the route has one.
  const reads = !site.method && site.name.startsWith('useSWR') && handlers.some((item) => item.methods.includes('GET'));
  const method = reads ? 'GET' : site.method;
  const own = handlers.filter((item) => !method || !item.methods.length || item.methods.some((name) => name === method));
  const shown = own.length ? own : handlers.slice(0, 1);
  return `${shown.map((item) => describeEndpointPlace(index, item)).join(', ')}${own.length ? '' : ` has no ${site.method} handler`}`;
}

export function describeEndpointPlace(index: CodeIndex, endpoint: ApiEndpointInfo): string {
  const file = index.byAppPath(endpoint.requestSource?.file ?? endpoint.file);
  return `${file?.path ?? endpoint.file}:${endpoint.requestSource?.line ?? endpoint.line ?? 1}`;
}

export interface ApiTrace {
  handlers: ApiEndpointInfo[];
  callers: { file: IndexedFile; site: FactSite; missingMethod: boolean }[];
  /** Requests to the same handlers under a path other than the one asked for. */
  elsewhere: number;
  /** Requests of browser code whose URL the source does not show, so each may be a caller. */
  unread: { file: IndexedFile; start: number }[];
}

/** Handlers at an API path, and every request in the app that reaches them. */
export function traceApi(index: CodeIndex, url: string): ApiTrace {
  const basePath = index.snapshot.nextConfig?.basePath;
  const request = readRequestPath(url, basePath);
  if (!request || !request.segments.length) throw new SearchError('Pass a path that starts with "/", such as /api/users or /api/users/[id].');
  const pattern = readRoutePattern(`/${request.segments.join('/')}`);
  let handlers = index.snapshot.apiEndpoints.filter((item) => item.path && sameRoute(readRoutePattern(item.path), pattern));
  if (!handlers.length) handlers = handlersFor(index, request);
  const paths = new Set(handlers.map((item) => item.path));
  const fits = handlers.length ? undefined : urlFilter(index, url);
  const callers: ApiTrace['callers'] = [];
  const unread: ApiTrace['unread'] = [];
  let elsewhere = 0;
  for (const file of index.files.values()) {
    for (const site of file.facts) {
      if (site.kind !== 'fetch') continue;
      if (!site.url) {
        // Requests of server code mostly go to other services, and a query hook names what it asks for.
        if (file.side === 'client' && !site.forwards && !/Quer(?:y|ies)|Mutation/.test(site.name)) unread.push({ file, start: site.start });
        continue;
      }
      const reached = handlersFor(index, readRequestPath(site.url, basePath));
      if (fits ? !fits(site.url) : !reached.some((item) => paths.has(item.path))) continue;
      if (!fits && !canReach(pattern, readRequestPath(site.url, basePath)!.segments)) {
        elsewhere += 1;
        continue;
      }
      const missingMethod = Boolean(site.method) && handlers.length > 0 &&
        handlers.every((item) => item.methods.length > 0 && !item.methods.some((method) => method === site.method));
      // `fetch(full ? '/api/users?full=1' : '/api/users')` is one place.
      if (callers.some((item) => item.file === file && item.site.start === site.start && item.site.method === site.method)) continue;
      callers.push({ file, site, missingMethod });
    }
  }
  callers.sort((a, b) => a.file.path < b.file.path ? -1 : a.file.path > b.file.path ? 1 : a.site.start - b.site.start);
  return { handlers, callers, elsewhere, unread };
}

export interface SymbolPlace {
  file: IndexedFile;
  definition: Definition;
}

/** The one scanned file at a path, or at the end of a path. */
export function findFile(index: CodeIndex, name: string): IndexedFile {
  const wanted = name.replace(/\\/g, '/').replace(/^\.\//, '');
  const all = [...index.files.values()];
  const matches = all.filter((file) => file.path === wanted || file.appPath === wanted || file.absolutePath === name);
  const found = matches.length ? matches : all.filter((file) => file.path.endsWith(`/${wanted}`));
  if (!found.length) throw new SearchError(`No scanned file is at ${name}.`);
  if (found.length > 1) throw new SearchError(`More than one file ends in ${name}:\n${found.slice(0, 10).map((file) => `  ${file.path}`).join('\n')}`);
  return found[0]!;
}

/** Declarations with exactly this name. Top-level ones win over names declared inside functions. */
export function findDefinitions(index: CodeIndex, name: string, file?: string): SymbolPlace[] {
  const test = file ? pathFilter(file) : undefined;
  const files = [...index.files.values()].filter((item) => !test || item.absolutePath === file || test(item.path) || test(item.appPath));
  if (file && !files.length) throw new SearchError(`No scanned file matches ${file}.`);
  const exact = files.filter((item) => item.path === file || item.appPath === file || item.absolutePath === file);
  const all = (exact.length ? exact : files).flatMap((item) => item.definitions.filter((definition) => definition.name === name && !isLazyAlias(index, item, definition)).map((definition) => ({ file: item, definition })));
  const top = all.filter((item) => item.definition.topLevel);
  return (top.length ? top : all).sort((a, b) => a.file.path < b.file.path ? -1 : a.file.path > b.file.path ? 1 : a.definition.start - b.definition.start);
}

/** `const Chart = dynamic(() => import('./chart'))` is another name for the component in that file. */
function isLazyAlias(index: CodeIndex, file: IndexedFile, definition: Definition): boolean {
  if (!definition.topLevel) return false;
  const binding = file.imports.find((item) => item.local === definition.name);
  return binding !== undefined && index.target(file.absolutePath, binding.specifier) !== undefined;
}

export function originOf({ file, definition }: SymbolPlace): Origin {
  return { file: file.absolutePath, local: definition.procedure ? `${definition.procedure}.${definition.name}` : definition.unnamed ? UNNAMED_DEFAULT : definition.name };
}

/** Uses of a declaration. A name declared inside a function is only looked up inside that function. */
export function referencesTo(index: CodeIndex, place: SymbolPlace): Reference[] {
  const { file, definition } = place;
  if (definition.procedure) {
    return (linkProcedures(index).uses.get(keyOf(originOf(place))) ?? []).map(({ file: caller, call }) =>
      ({ file: caller, token: { role: 'usage', name: definition.name, start: call.start, detail: 'call', ...(call.scope ? { scope: call.scope } : {}) } }));
  }
  if (definition.topLevel) return index.references(originOf(place));
  if (definition.member) {
    return [...index.files.values()].flatMap((item) => item.tokens
      .filter((token) => token.binding === 'member' && token.name === definition.name && !(item === file && token.start === definition.start))
      .map((token) => ({ file: item, token })));
  }
  const around = definition.scope;
  return file.tokens
    .filter((token) => token.binding === 'local' && token.name === definition.name && token.start !== definition.start &&
      (!around || (token.start >= around.start && token.start < around.end)))
    .map((token) => ({ file, token }));
}

/** Uses of a name that comes from a package, by the package it is imported from. */
export function packageReferences(index: CodeIndex, name: string): Map<string, Reference[]> {
  const found = new Map<string, Reference[]>();
  for (const file of index.files.values()) {
    for (const binding of file.imports) {
      if (binding.imported !== name && !(binding.local === name && (binding.imported === 'default' || binding.imported === '*'))) continue;
      if (index.target(file.absolutePath, binding.specifier)) continue;
      const list = found.get(binding.specifier) ?? [];
      for (const token of file.tokens) {
        if (token.role === 'import' ? token.start === binding.start : token.binding === 'module' && token.name === binding.local) list.push({ file, token });
      }
      found.set(binding.specifier, list);
    }
  }
  return found;
}
