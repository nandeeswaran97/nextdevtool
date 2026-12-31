import type { ApiEndpointInfo } from '../types.js';
import type { CodeIndex, IndexedFile, Origin } from '../search/codeIndex.js';
import type { FactSite } from '../search/fileIndex.js';
import { countUsingFiles } from '../search/impact.js';
import { keyOf, linkProcedures } from '../search/procedures.js';
import { describeRoute, type RouteContext, type RouteUse } from '../search/routeContext.js';
import { describeEndpointPlace, dynamicMatchNote, factLabel, functionName, handlerPlace, originOf, traceApi } from '../search/search.js';
import { readRequestPath } from '../search/urls.js';
import { count, lineText, methodsOf, placeOf, some } from './format.js';

const MAX_COMPONENTS = 25;
const MAX_ROWS = 25;
/** Requests of an API route that are listed. They say little about who calls it. */
const MAX_OWN_REQUESTS = 10;
const MAX_UNREAD = 5;
const MAX_HOSTS = 4;
/** A component that this many files use is a building block, and says little about one page. */
const SHARED_FROM = 12;
const UI_FOLDER = /(?:^|[/-])(?:ui|icons?)(?:\/|\.[jt]sx?$)/;

export function explainAnswer(index: CodeIndex, { route }: { route: string }): string {
  const context = describeRoute(index, route);
  const warning = dynamicMatchNote(index, route);
  const pages = context.main.filter((item) => item.kind === 'page');
  const handlers = context.main.filter((item) => item.kind !== 'page');
  const lines: string[] = warning ? [warning, ''] : [];
  const section = (title: string, rows: string[], most = MAX_ROWS) => {
    if (rows.length) lines.push('', title, ...rows.slice(0, most), ...(rows.length > most ? [`${rows.length - most} more.`] : []));
  };
  for (const item of pages) {
    const data = item.dataFetching;
    lines.push(`${item.path}  ${data?.renderMode ? `${data.renderMode}${data.revalidate ? `, revalidate ${data.revalidate}` : ''}  ` : ''}${index.shownPath(item.file)}`, ...(data?.reason ? [data.reason] : []));
  }
  const around = context.around.filter((item) => item.kind === 'layout');
  const extra = context.around.filter((item) => item.kind !== 'layout');
  if (around.length) lines.push(`Layouts: ${around.map((item) => index.shownPath(item.file)).join(' > ')}`);
  if (extra.length) lines.push(`Also around it: ${some(extra.map((item) => index.shownPath(item.file)), 8)}`);
  if (pages.length) section('Main components', componentTree(index, context.own), Infinity);

  for (const item of handlers) {
    const endpoints = index.snapshot.apiEndpoints.filter((endpoint) => endpoint.file === item.file && endpoint.path);
    if (!endpoints.length) lines.push(`${item.path}  ${methodsOf(index, item)}  ${index.shownPath(item.file)}`);
    for (const endpoint of endpoints) {
      const inputs = endpoint.request.map((input) => `${input.source} ${input.name}`);
      lines.push(`${endpoint.path}  ${endpoint.methods.join(', ') || 'any method'}  ${describeEndpointPlace(index, endpoint)}${inputs.length ? `  reads ${inputs.join(', ')}` : ''}`);
    }
    const served = servedProcedures(index, context);
    if (served.length) section(`Serves ${count(served.length, 'tRPC procedure')}`, served, 40);
    else callersOf(index, handlers.length === 1 ? route : item.path, section, lines);
  }

  const order = [...new Set(context.own.facts.map(({ file }) => file))];
  const requests = context.own.facts.filter(({ site }) => site.kind === 'fetch' && !site.forwards && !isProcedureHook(context.own, site))
    .sort((a, b) => order.indexOf(a.file) - order.indexOf(b.file) || a.site.start - b.site.start);
  // The code an API route imports can send a hundred requests to other services. Its own and those to this app say more.
  const near = pages.length ? requests : requests.filter(({ file, site }) => handlers.some((item) => item.file === file.appPath) || handlerPlace(index, site)).slice(0, MAX_OWN_REQUESTS);
  section(pages.length ? 'Requests' : 'Requests it sends', near.map(({ file, site }) => {
    const handler = handlerPlace(index, site);
    return `${placeOf(file, site.start)}  ${factLabel(site).replace(/^request /, '')}${handler ? `  handled in ${handler}` : ''}`;
  }));
  const far = requests.filter((item) => !near.includes(item));
  if (far.length) {
    const hosts = [...new Set(far.map(({ site }) => /^https?:\/\/([^/{?#]+)(?=[/?#]|$)/.exec(site.url ?? '')?.[1]).filter((host) => host !== undefined))];
    lines.push('', `Not listed: ${count(far.length, 'request')} in code that it imports${hosts.length ? `, to ${some(hosts, MAX_HOSTS)}` : ''}.`);
  }
  section('tRPC calls', context.own.procedures.map(({ file, call }) => {
    const places = linkProcedures(index).behind(call).map((origin) => procedureHandler(index, origin));
    return `${placeOf(file, call.start)}  ${call.name}()  handled in ${places.join(', ')}`;
  }));
  section('Server actions', context.own.actions.map((item) => `${describeEndpointPlace(index, item)}  ${item.action}`));
  section('Cached functions', context.own.facts.filter(({ site }) => site.kind === 'cache').map(({ file, site }) => `${placeOf(file, site.start)}  ${site.name}`));
  // Libraries in the workspace read many variables that say nothing about this route.
  const env = [...new Set(context.own.facts.filter(({ file, site }) => site.kind === 'env' && !file.appPath.startsWith('../')).map(({ site }) => site.name))].sort();
  if (env.length) lines.push('', `Env variables: ${some(env, 20)}`);

  const shared = context.shared;
  const byLayouts = [
    ...shared.components.filter((item) => item.parent === undefined && !isSharedPart(index, item)).map(({ definition }) => definition.name),
    ...shared.procedures.map(({ call }) => `${call.name}()`),
    ...shared.facts.filter(({ site }) => site.kind === 'fetch' && site.url && !site.forwards).map(({ site }) => site.url!),
  ];
  if (byLayouts.length) lines.push('', `From the layouts: ${some([...new Set(byLayouts)], 12)}`);
  return lines.join('\n').trimStart();
}

const isProcedureHook = (own: RouteUse, site: FactSite) => own.procedures.some(({ call }) => call.name === site.name);

/** A building block such as a button, which says little about one page. */
export function isSharedPart(index: CodeIndex, place: RouteUse['components'][number]): boolean {
  return UI_FOLDER.test(place.file.appPath) || countUsingFiles(index, keyOf(originOf(place))) >= SHARED_FROM;
}

/** The components nearest to the page, each under the one that shows it. */
function componentTree(index: CodeIndex, { components }: RouteUse): string[] {
  const parts = components.filter((item) => isSharedPart(index, item));
  const main = components.filter((item) => !parts.includes(item));
  const shown = main.slice(0, MAX_COMPONENTS);
  const known = new Map(shown.map((item) => [keyOf(originOf(item)), item]));
  const parents = new Map(components.map((item) => [keyOf(originOf(item)), item.parent]));
  const below = new Map<string | undefined, typeof shown>();
  for (const item of shown) {
    let parent = item.parent;
    // Shared parts are left out, so what they show moves up.
    while (parent && !known.has(parent)) parent = parents.get(parent);
    below.set(parent, [...below.get(parent) ?? [], item]);
  }
  const rows: string[] = [];
  const print = (parent: string | undefined, depth: number) => {
    for (const { file, definition, ...item } of below.get(parent) ?? []) {
      rows.push(`${'  '.repeat(depth)}${definition.name}  ${placeOf(file, definition.start)}${file.side === 'client' && !depth ? '  client' : ''}`);
      print(keyOf(originOf({ file, definition, ...item })), depth + 1);
    }
  };
  print(undefined, 0);
  const left = [
    ...(main.length > shown.length ? [`${main.length - shown.length} deeper components`] : []),
    ...(parts.length ? [`${count(parts.length, 'shared part')} such as ${parts.slice(0, 3).map(({ definition }) => definition.name).join(', ')}`] : []),
  ];
  return left.length ? [...rows, `Left out: ${left.join(' and ')}.`] : rows;
}

function callersOf(index: CodeIndex, url: string, section: (title: string, rows: string[]) => void, lines: string[]): void {
  const { handlers, callers, unread, elsewhere } = traceApi(index, url);
  section(`Called from ${count(callers.length, 'place')}`, callers.map(({ file, site, missingMethod }) => {
    const around = functionName(site.scope);
    return `${placeOf(file, site.start)}  ${around ? `in ${around}  ` : ''}${lineText(file, site.start)}${missingMethod ? `\n  ! there is no ${site.method} handler at this path` : ''}`;
  }));
  if (!callers.length) {
    lines.push('', 'No request in the scanned files goes to this path.');
    const written = pathMentions(index, url, handlers);
    if (written.length) lines.push(`The path is written here, in code that was not followed as a request: ${some(written, MAX_UNREAD)}`);
  }
  if (elsewhere) lines.push(`${count(elsewhere, 'more request')} ${elsewhere === 1 ? 'reaches' : 'reach'} the same handler under another path.`);
  if (unread.length) {
    lines.push('', `Not followed: ${count(unread.length, 'browser request')} with a URL built at runtime, which may call this too: ${some(unread.map(({ file, start }) => placeOf(file, start)), MAX_UNREAD)}`);
  }
}

/** Strings that hold the path of an API route, apart from those in its own file. */
function pathMentions(index: CodeIndex, url: string, handlers: readonly ApiEndpointInfo[]): string[] {
  const basePath = index.snapshot.nextConfig?.basePath;
  const wanted = readRequestPath(url, basePath)?.segments.join('/');
  const own = new Set(handlers.map((item) => item.file));
  return [...index.files.values()].filter((file) => !own.has(file.appPath)).flatMap((file) => [...new Set(file.tokens
    .filter((token) => token.role === 'string' && token.name.startsWith('/') && readRequestPath(token.name, basePath)?.segments.join('/') === wanted)
    .map((token) => placeOf(file, token.start)))]);
}

/** The procedures of the routers that a tRPC route handler names. */
function servedProcedures(index: CodeIndex, { main }: RouteContext): string[] {
  const { inside } = linkProcedures(index);
  const found = new Map<string, Origin>();
  for (const route of main) {
    const file = index.byAppPath(route.file);
    for (const token of file?.tokens ?? []) {
      if (token.role !== 'usage' || token.binding !== 'module') continue;
      const origin = index.originOfLocal(file!.absolutePath, token.name);
      for (const procedure of origin ? inside.get(keyOf(origin)) ?? [] : []) found.set(keyOf(procedure), procedure);
    }
  }
  return [...found.values()].map((origin) => `${origin.local.split('.').pop()}  ${procedureHandler(index, origin)}`);
}

/** Where a procedure does its work: the handler that it loads or calls, or its own code. */
function procedureHandler(index: CodeIndex, origin: Origin): string {
  const place = index.definitionOf(origin);
  if (!place) return shownFile(index.files.get(origin.file));
  const { file, definition } = place;
  const inside = file.tokens.filter((token) => token.role === 'usage' && token.start >= definition.from && token.start < definition.end);
  const target = inside.find((token) => token.loads && token.loads.imported !== '*') ?? inside.find((token) => token.binding === 'module' && token.detail === 'call' && /handler/i.test(token.name));
  const [handler] = target ? index.originsOf(file, target) : [];
  const found = handler && index.definitionOf(handler);
  return found ? placeOf(found.file, found.definition.start) : placeOf(file, definition.start);
}

const shownFile = (file: IndexedFile | undefined) => file?.path ?? 'a file outside the scan';
