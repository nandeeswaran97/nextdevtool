import path from 'node:path';
import { TEST_FILE } from '../analyzer/clientModules.js';
import type { CodeIndex } from '../search/codeIndex.js';
import { keyOf } from '../search/procedures.js';
import { describeRoute } from '../search/routeContext.js';
import { allRoutes, originOf, SearchError } from '../search/search.js';
import { readRoutePattern, sameRoute } from '../search/urls.js';
import type { RouteInfo } from '../types.js';
import { isSharedPart } from './explainAnswer.js';
import { count, methodsOf, some } from './format.js';

/** Components named after each page. */
const MAX_MAIN = 3;
/** With more components than this, each folder gets one line. */
const MAX_LISTED = 300;
const MAX_NAMES = 4;

export interface MapOptions {
  /** Only routes at or below this path, and the components on their pages. */
  under?: string | undefined;
  /** List every component, however many there are. */
  all?: boolean | undefined;
}

const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

const label = ({ name, pages }: { name: string; pages: number }) => `${name}${pages ? ` ${pages}` : ''}`;

/** A map of the routes and components of an app as Markdown, for agents that read a file or a command's output. */
export function mapAnswer(index: CodeIndex, name: string, { under, all }: MapOptions = {}): string {
  const wanted = readRoutePattern(under ?? '/');
  const routes = allRoutes(index).filter((route) => sameRoute(readRoutePattern(route.path).slice(0, wanted.length), wanted))
    .sort((a, b) => compare(a.path, b.path) || compare(a.file, b.file));
  const pages = routes.filter((route) => route.kind === 'page');
  const api = routes.filter((route) => route.kind === 'route' || route.kind === 'api');
  if (under && !pages.length && !api.length) throw new SearchError(`No route is at or below ${under}.`);

  const main = new Map<RouteInfo, string[]>();
  const pagesOf = new Map<string, Set<string>>();
  for (const page of pages) {
    const { components } = describeRoute(index, page.path).own;
    main.set(page, components.filter((item) => item.parent === undefined && !isSharedPart(index, item)).slice(0, MAX_MAIN).map(({ definition }) => definition.name));
    for (const item of components) {
      const key = keyOf(originOf(item));
      pagesOf.set(key, (pagesOf.get(key) ?? new Set()).add(page.path));
    }
  }

  const folders = new Map<string, { rows: string[]; components: { name: string; pages: number }[] }>();
  let total = 0;
  const routeFiles = new Set(allRoutes(index).map((route) => route.file));
  for (const file of [...index.files.values()].sort((a, b) => compare(a.path, b.path))) {
    if (TEST_FILE.test(file.appPath) || routeFiles.has(file.appPath)) continue;
    const found = file.definitions.filter((item) => item.topLevel && item.kind === 'component')
      .map((definition) => ({ name: definition.name, pages: pagesOf.get(keyOf(originOf({ file, definition })))?.size ?? 0 }))
      .filter((item) => !under || item.pages);
    if (!found.length) continue;
    total += found.length;
    const folder = path.posix.dirname(file.path);
    const known = folders.get(folder) ?? { rows: [], components: [] };
    folders.set(folder, known);
    known.components.push(...found);
    known.rows.push(`- ${path.posix.basename(file.path)}${file.side === 'client' ? ' (client)' : ''}: ${found.map(label).join(', ')}`);
  }

  const { middleware } = index.snapshot;
  const lines = [
    `# Map of ${name}${under ? `, ${under} and below` : ''}`,
    '',
    `${count(pages.length, 'page')}, ${count(api.length, 'API route')}, ${count(total, 'component')}. Made by \`nextdevtool map\` from the source, so run it again after changes.`,
  ];
  if (!under && middleware.items.length) lines.push('', `Runs before requests: ${middleware.items.map(({ file }) => index.shownPath(file)).join(', ')}`);
  if (pages.length) {
    lines.push('', '## Pages', '', 'Path, how it renders, file, main components', '', ...pages.map((page) => {
      const mode = page.dataFetching?.renderMode;
      const shown = main.get(page)!;
      return `- ${page.path}  ${mode ? `${mode}  ` : ''}${index.shownPath(page.file)}${shown.length ? `  ${shown.join(', ')}` : ''}`;
    }));
  }
  if (api.length) lines.push('', '## API routes', '', ...api.map((route) => `- ${route.path}  ${methodsOf(index, route)}  ${index.shownPath(route.file)}`));
  if (total) {
    const listed = all || total <= MAX_LISTED;
    lines.push('', '## Components', '', `By folder. The number after a name is on how many of these pages it is used. Without one, only a layout or nothing shows it.${listed ? ' "client" files run in the browser.'
      : ` Each folder shows its most used ones. For all of them, run \`nextdevtool map --under <route>\` for one part of the app, or \`nextdevtool map --all\`.`}`);
    if (!listed) lines.push('');
    for (const [folder, { rows, components }] of folders) {
      if (listed) lines.push('', `${folder}/`, ...rows);
      else lines.push(`- ${folder}/  ${some([...components].sort((a, b) => b.pages - a.pages).map(label), MAX_NAMES)}`);
    }
  }
  return lines.join('\n');
}
