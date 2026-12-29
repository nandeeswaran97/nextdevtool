import type { CodeIndex } from '../search/codeIndex.js';
import { allRoutes } from '../search/search.js';
import { readRoutePattern, sameRoute } from '../search/urls.js';
import type { RouteInfo } from '../types.js';
import { count, methodsOf, pageNote, type Paging } from './format.js';
import { MAX_ROUTES } from './tools.js';

export interface RoutesArguments extends Paging { kind?: 'page' | 'api'; under?: string }

/** With more routes than this, the first answer is a map of sections. */
const MAX_FLAT = 60;

const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

export function routesAnswer(index: CodeIndex, { kind, under, limit, offset: from = 0 }: RoutesArguments): string {
  const { middleware } = index.snapshot;
  const wanted = readRoutePattern(under ?? '/');
  const below = (route: string) => sameRoute(readRoutePattern(route).slice(0, wanted.length), wanted);
  const isPage = (route: RouteInfo) => route.kind === 'page';
  const found = allRoutes(index).filter((route) => (isPage(route) ? kind !== 'api' : (route.kind === 'route' || route.kind === 'api') && kind !== 'page') && below(route.path))
    .sort((a, b) => Number(!isPage(a)) - Number(!isPage(b)) || compare(a.path, b.path) || compare(a.file, b.file));
  if (!found.length) return under ? `No route is at or below ${under}.` : 'No routes found.';
  const pages = found.filter(isPage).length;
  const total = [...(pages ? [count(pages, 'page')] : []), ...(found.length > pages ? [count(found.length - pages, 'API route')] : [])].join(', ');
  const row = (route: RouteInfo) => {
    const label = isPage(route) ? route.dataFetching?.renderMode : methodsOf(index, route);
    return `${route.path}  ${label ? `${label}  ` : ''}${index.shownPath(route.file)}`;
  };
  const before = !under && !kind && !from && middleware.items.length ? ['', 'Runs before requests', ...middleware.items.map(({ file }) => index.shownPath(file))] : [];

  if (!under && limit === undefined && !from && found.length > MAX_FLAT) {
    const lines = [`${total}. Pass "under" to open a section.`];
    for (const [title, own] of [['Pages', found.filter(isPage)], ['API routes', found.filter((route) => !isPage(route))]] as const) {
      if (!own.length) continue;
      const sections = new Map<string, RouteInfo[]>();
      for (const route of own) {
        const parts = route.path.split('/').filter(Boolean);
        const name = `/${parts.slice(0, !isPage(route) && parts[0] === 'api' ? 2 : 1).join('/')}`;
        sections.set(name, [...sections.get(name) ?? [], route]);
      }
      const large = [...sections].filter(([, list]) => list.length > 1).sort((a, b) => b[1].length - a[1].length || compare(a[0], b[0]));
      const single = [...sections].filter(([, list]) => list.length === 1);
      lines.push('', title, ...large.map(([name, list]) => `${name}  ${count(list.length, isPage(list[0]!) ? 'page' : 'API route')}`), ...single.map(([, [route]]) => row(route!)));
    }
    return [...lines, ...before].join('\n');
  }

  const shown = found.slice(from, from + (limit ?? MAX_ROUTES));
  const lines = [`${total}${pageNote(shown.length, found.length, from)}`];
  for (const [at, route] of shown.entries()) {
    if (!at || isPage(route) !== isPage(shown[at - 1]!)) lines.push('', isPage(route) ? 'Pages' : 'API routes');
    lines.push(row(route));
  }
  return [...lines, ...before].join('\n');
}
