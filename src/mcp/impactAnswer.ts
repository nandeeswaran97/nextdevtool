import path from 'node:path';
import { findChangedCode } from '../search/changedCode.js';
import type { CodeIndex } from '../search/codeIndex.js';
import type { Definition } from '../search/fileIndex.js';
import { changedFiles } from '../search/gitBaseline.js';
import { findImpact, ownerOf, type Dependent, type Impact } from '../search/impact.js';
import { linkProcedures } from '../search/procedures.js';
import { findDefinitions, findFile, SearchError, traceApi, type SymbolPlace } from '../search/search.js';
import { count, pageNote, placeOf, some, type Paging } from './format.js';
import { earlierState, generatedFiles, type EarlierState, type Project } from './project.js';
import { IMPACT_LISTS } from './tools.js';

export interface ImpactArguments extends Paging { name?: string; file?: string; against?: string; list?: typeof IMPACT_LISTS[number] }

const MAX_ROWS = 25;
const MAX_LIST = 50;

export function impactAnswer(project: Project, session: string, args: ImpactArguments): Promise<string> | string {
  if (!args.list && (args.limit !== undefined || args.offset)) throw new SearchError(`Pass list together with limit or offset: ${IMPACT_LISTS.join(', ')}.`);
  return args.name || args.file ? namedImpact(project.index, args) : changesImpact(project, session, args);
}

/** What the changes since an earlier state reach. */
async function changesImpact(project: Project, session: string, args: ImpactArguments): Promise<string> {
  const earlier = await earlierState(project, session, args.against?.trim());
  const answer = await impactSince(project, earlier, args);
  return earlier.missing ? `${earlier.missing} Compared with ${earlier.name} instead.\n\n${answer}` : answer;
}

async function impactSince({ index }: Project, { state: before, name, commit }: EarlierState, args: ImpactArguments): Promise<string> {
  const { places, changed, added, removed, gone, unfollowed } = findChangedCode(index, before.declarations, await generatedFiles(index, before));
  const scanned = new Set([...changed, ...added, ...removed]);
  const others = (commit ? await changedFiles(index.workspaceRoot, commit).catch(() => []) : [])
    .filter((file) => !index.files.has(file)).map((file) => path.relative(index.displayRoot, file).split(path.sep).join('/')).filter((file) => !scanned.has(file));
  const unsure = [
    ...(unfollowed.length ? [`${some(unfollowed, 5)} changed and declares nothing by name`] : []),
    ...(others.length ? [`the scan does not cover ${some(others, 5)}`] : []),
    ...(gone.length || removed.length ? [`uses of removed code (${some([...gone, ...removed], 5)}). The type check and the check tool find those`] : []),
  ];
  if (!scanned.size && !others.length) return `No code differs from ${name}. Comments and formatting around declarations are left out.`;
  const names = places.map(({ definition }) => definition.name);
  const heading = [
    `Compared with ${name}: ${count(changed.length + added.length + removed.length, 'source file')} changed.`,
    ...(names.length ? [`Changed or new: ${some(names, 15)}`] : []),
  ].join('\n');
  if (!names.length) return [heading, '', 'No changed declaration to follow.', ...unsure.map((text) => `Not followed: ${text}.`)].join('\n');
  return printImpact(index, places, heading, args, unsure);
}

function namedImpact(index: CodeIndex, args: ImpactArguments): string {
  const { name, file } = args;
  if (args.against) throw new SearchError('"against" covers everything that changed, so leave out name and file.');
  if (!name) {
    const found = findFile(index, file!);
    const places = found.definitions.filter((definition) => definition.topLevel).map((definition) => ({ file: found, definition }));
    if (!places.length) return `${found.path} declares nothing by name${found.reExports.length ? '. It only passes on names from other files, so ask about one of those' : ''}.`;
    return printImpact(index, places, `${found.path}  declares ${some(places.map(({ definition }) => definition.name), 8)}`, args);
  }
  const places = findDefinitions(index, name, file);
  if (!places.length) throw new SearchError(`Nothing in the scanned files declares ${name}. Names are case-sensitive here.`);
  if (places.length > 1) {
    return [`${places.length} declarations are named ${name}. Pass file to pick one.`,
      ...places.slice(0, 15).map((place) => `${placeOf(place.file, place.definition.start)}  ${place.definition.kind}`),
      ...(places.length > 15 ? [`${places.length - 15} more are not shown.`] : [])].join('\n');
  }
  let [place] = places as [SymbolPlace];
  const { definition } = place;
  let heading = `${name}  ${placeOf(place.file, definition.start)}`;
  if (!definition.topLevel && !definition.procedure) {
    const outer = ownerOf(place.file)(definition.start);
    if (outer) {
      place = { file: place.file, definition: outer };
      heading += `\nIt is declared inside ${outer.name}, so this is what ${outer.name} reaches.`;
    }
  }
  return printImpact(index, [place], heading, args);
}

function printImpact(index: CodeIndex, places: SymbolPlace[], heading: string, { list, limit: size = MAX_LIST, offset: from = 0 }: ImpactArguments, known: readonly string[] = []): string {
  const impact = findImpact(index, places);
  const { pages, around, handlers, middleware, tests } = impact;
  const { components, other } = between(impact);
  const endpoints = [...new Map(handlers.map((item) => [item.endpoint.file, item])).values()];
  const several = places.length > 1;
  const row = (label: string, item: Dependent, extra = '') => `${label}  ${placeOf(item.file, item.start)}${extra}${throughNote(item)}${several ? sourceNote(item) : ''}`;
  const rows: Record<typeof IMPACT_LISTS[number], () => string[]> = {
    pages: () => pages.map(({ route, by }) => row(route.path, by)),
    layouts: () => around.map((item) => row(`${item.route.kind} ${item.route.path}`, item.by, `  ${count(item.pages.length, 'page')} below it`)),
    api: () => endpoints.map(({ endpoint, by }) => {
      if (by.through?.definition?.procedure || by.definition?.procedure) return row(endpoint.path, by, '  serves it over tRPC');
      const callers = traceApi(index, endpoint.path).callers.map(({ file, site }) => placeOf(file, site.start));
      return row(endpoint.path, by, callers.length ? `  requested from ${some(callers, 3)}` : '  no request to it found');
    }),
    components: () => components.map((item) => row(item.definition.name, item)),
    other: () => other.map((item) => row(`${item.definition.kind} ${item.definition.name}`, item)),
    tests: () => tests.map((file) => file.path),
  };
  if (list) {
    const all = rows[list]();
    const page = all.slice(from, from + size);
    return [heading, `${count(all.length, LIST_NAMES[list])}${pageNote(page.length, all.length, from)}`, ...(page.length ? ['', ...page] : [])].join('\n');
  }

  const unsure = [...known, ...impact.unsure];
  if (places.length === 1 && places[0]!.definition.procedure && !linkProcedures(index).uses.size) unsure.push('no tRPC client call in the scanned files matches a router, so pages may be missing');
  const ending = unsure.length ? [...unsure.slice(0, 5).map((text) => `Not followed: ${text}.`), ...(unsure.length > 5 ? [`${unsure.length - 5} more places were not followed.`] : [])]
    : ['Complete: every use in the scanned files was followed.'];
  if (!impact.dependents.length && !pages.length && !around.length && !endpoints.length && !middleware.length) {
    return [heading, 'Nothing else in the scanned files uses it.', ...ending].join('\n');
  }

  const below = new Set(around.flatMap((item) => item.pages));
  for (const { route } of pages) below.delete(route);
  const lines = [heading, `Reaches ${[
    count(pages.length, 'page'), ...(around.length ? [count(around.length, around.every(({ route }) => route.kind === 'layout') ? 'layout' : 'layout or similar file', around.every(({ route }) => route.kind === 'layout') ? 'layouts' : 'layouts and similar files')] : []),
    count(endpoints.length, 'API route'), count(tests.length, 'test'),
  ].join(', ')}.${below.size ? ` ${count(below.size, 'more page')} ${below.size === 1 ? 'sits' : 'sit'} below ${around.length === 1 ? 'that layout' : 'those layouts'}.` : ''}`];
  const section = (key: typeof IMPACT_LISTS[number], title: string, most = MAX_ROWS) => {
    const all = rows[key]();
    if (!all.length) return;
    lines.push('', title, ...all.slice(0, most));
    if (all.length > most) lines.push(`${all.length - most} more. Pass "list": "${key}" with offset ${most}.`);
  };
  section('pages', 'Pages');
  section('layouts', 'Layouts');
  section('api', 'API routes');
  if (middleware.length) lines.push('', 'Runs before requests', ...middleware.map(({ file, by }) => row(file, by)));
  const reached = pages.length + around.length + endpoints.length + middleware.length > 0;
  if (!reached && components.length + other.length) {
    // Without a route, what uses the code directly is the answer.
    section('components', 'Used by components, which no page reaches', 10);
    section('other', 'Used by other code, which no page reaches', 10);
  }
  lines.push('');
  if (tests.length) lines.push(`Run: ${some(tests.map((file) => file.path), 10)}`);
  const middle = [...(components.length ? [count(components.length, 'component')] : []), ...(other.length ? [count(other.length, 'other declaration')] : [])];
  if (reached && middle.length) {
    lines.push(`${middle.join(' and ')} in between. Pass "list": ${[...(components.length ? ['"components"'] : []), ...(other.length ? ['"other"'] : [])].join(' or ')} to see them.`);
  }
  return [...lines, ...ending].join('\n');
}

const LIST_NAMES = { pages: 'page', layouts: 'layout', api: 'API route', components: 'component', other: 'other declaration', tests: 'test' };

type Named = Dependent & { definition: Definition };

/** What is used on the way to the routes. The declarations of a route file are listed as the route. */
function between({ dependents, pages, around, handlers, tests }: Impact): { components: Named[]; other: Named[] } {
  const skip = new Set(tests);
  const routeFiles = new Set([...[...pages, ...around].map(({ route }) => route.file), ...handlers.map(({ endpoint }) => endpoint.file)]);
  const inside = dependents.filter((item): item is Named => item.definition !== undefined && !skip.has(item.file) && !routeFiles.has(item.file.appPath));
  return { components: inside.filter(({ definition }) => definition.kind === 'component'), other: inside.filter(({ definition }) => definition.kind !== 'component') };
}

/** The names between a dependent and the edited code. A direct use has none. */
function throughNote(item: Dependent): string {
  const names: string[] = [];
  for (let step = item.through; step?.through; step = step.through) names.push(step.definition?.name ?? path.posix.basename(step.file.path));
  if (!names.length) return '';
  return `  via ${names.length > 3 ? `${names[0]} > … > ${names.at(-1)}` : names.join(' > ')}`;
}

/** With several edits, the one that a dependent is reached from. */
function sourceNote(item: Dependent): string {
  if (!item.through) return '  changed itself';
  let source = item.through;
  while (source.through) source = source.through;
  return `  uses ${source.definition?.name ?? source.file.path}`;
}
