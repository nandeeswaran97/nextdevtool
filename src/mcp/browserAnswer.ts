import path from 'node:path';
import { TEST_FILE } from '../analyzer/clientModules.js';
import type { CodeIndex, IndexedFile } from '../search/codeIndex.js';
import { decodeEntities, type Token } from '../search/fileIndex.js';
import { findImpact, ownerOf, type Dependent, type Impact } from '../search/impact.js';
import { findMessageUses } from '../search/messageUses.js';
import { CLOSENESS, fitText, isInside, readScreenQuery, type Fit, type ScreenQuery } from '../search/screenText.js';
import { dynamicMatchNote, routeFiles, SearchError } from '../search/search.js';
import { findMessages, lineOfKey, type Message } from '../search/translations.js';
import type { RouteInfo } from '../types.js';
import { count, lineText, placeOf, some } from './format.js';

export interface BrowserArguments { text?: string; env?: boolean; route?: string }

const MAX_TEXTS = 10;
const MAX_PLACES = 8;
const MAX_PAGES = 5;
const MAX_READS = 10;

export function browserAnswer(index: CodeIndex, folders: readonly string[], { text, env, route }: BrowserArguments): Promise<string> | string {
  if (env && (text !== undefined || route !== undefined)) throw new SearchError('Pass "env" alone, or "text" with an optional "route".');
  if (env) return envAnswer(index);
  const query = readScreenQuery(text ?? '');
  if (query.text.length < 2 || !query.word) throw new SearchError('Pass "text" with words as they are seen on screen, or "env": true.');
  return textAnswer(index, folders, query, route);
}

/** Where one text is written, with the places that show it. */
interface Shown {
  title: string;
  fit: Fit;
  message?: Message;
  places: Place[];
}

interface Place { file: IndexedFile; start: number; unsure?: true }

async function textAnswer(index: CodeIndex, folders: readonly string[], query: ScreenQuery, route: string | undefined): Promise<string> {
  const wanted = route === undefined ? undefined : routeFiles(index, route);
  const messages = await findMessages(folders, query);
  const all = [...messageTexts(index, messages), ...codeTexts(index, query, messages)];
  const best = CLOSENESS.find((fit) => all.some((item) => item.fit === fit));
  let found = all.filter((item) => item.fit === best);
  if (!found.length) {
    return 'No text in the source or its translation files fits. It may come from a database, a CMS or a package, or be put together at runtime. Try a shorter part of it, without names, numbers and dates.';
  }
  const pagesOf = findPages(index);
  let elsewhere = 0;
  if (wanted) {
    const kept = found.map((item) => ({ ...item, places: item.places.filter((place) => {
      const { pages, around } = pagesOf(place).rendered;
      return [...pages, ...around].some((item) => wanted.has(item.route));
    }) }));
    elsewhere = found.reduce((sum, item) => sum + item.places.length, 0) - kept.reduce((sum, item) => sum + item.places.length, 0);
    found = kept.filter((item) => item.places.length);
    const warning = dynamicMatchNote(index, route!);
    if (!found.length) {
      return elsewhere ? `${warning ? `${warning}\n` : ''}The text is not on ${route} as far as the source shows. It is written in ${count(elsewhere, 'other place')}, so leave out "route" to see ${elsewhere === 1 ? 'it' : 'them'}.`
        : 'The text is in a translation file, but no code that shows it was found. Leave out "route" to see its key.';
    }
  }
  // Texts that are shown somewhere come first.
  const weight = (item: Shown) => item.places.some((place) => !place.unsure) ? 0 : item.places.length ? 1 : 2;
  found.sort((a, b) => weight(a) - weight(b) || a.title.length - b.title.length);
  const lines: string[] = [];
  if (best === 'filled') lines.push('Fits once the placeholders are filled in.');
  if (best === 'part') lines.push('No text is exactly this. These contain it:');
  if (best === 'inside') lines.push('No text has all of this. These are a part of it:');
  for (const item of found.slice(0, MAX_TEXTS)) {
    if (lines.length) lines.push('');
    lines.push(`${item.title}${item.message ? await keyNote(index, item.message) : ''}`, ...placeRows(item, pagesOf));
  }
  if (found.length > MAX_TEXTS) lines.push('', `${count(found.length - MAX_TEXTS, 'more text')}. Pass more of the text${route ? '' : ', or the route that shows it'}.`);
  if (elsewhere) lines.push('', `Also written in ${count(elsewhere, 'place')} that ${route} does not show.`);
  return lines.join('\n');
}

const quote = (text: string) => `"${text.length > 100 ? `${text.slice(0, 100)}…` : text}"`;

const keyName = ({ namespace, key }: Message) => `${namespace ?? ''}\0${key}`;

function messageTexts(index: CodeIndex, messages: readonly Message[]): Shown[] {
  // One key can have the same text in several languages.
  const byKey = new Map<string, Message>();
  for (const message of messages) if (!byKey.has(keyName(message))) byKey.set(keyName(message), message);
  const uses = findMessageUses(index, [...byKey.values()]);
  return [...uses].map(([message, places]) => ({ title: quote(message.value), fit: message.fit, message, places }));
}

async function keyNote(index: CodeIndex, message: Message): Promise<string> {
  const line = await lineOfKey(message);
  return `  key ${message.key}  ${path.relative(index.displayRoot, message.file).split(path.sep).join('/')}${line ? `:${line}` : ''}`;
}

/** Strings that style, name or load something. */
const HIDDEN = /^(?:type|key|==|(?:class|className|id|href|src|name|key|ref|htmlFor|role|rel|target|variant|data-.*)=|(?:className|id|href|type|kind|name|path|url|value):|(?:[\w$.]+\.)?(?:cn|clsx|cva|classNames|twMerge|require|querySelector|querySelectorAll|getElementById|getItem|setItem|includes|startsWith|endsWith|indexOf|split|debug|log|warn)\()$/;

/** Texts that are written in the code itself. */
function codeTexts(index: CodeIndex, query: ScreenQuery, messages: readonly Message[]): Shown[] {
  const translated = new Set(messages.map((message) => message.file));
  const search = (fitOf: (value: string) => Fit | undefined): Shown[] => {
    const found = new Map<string, Shown>();
    for (const file of index.files.values()) {
      if (TEST_FILE.test(file.appPath) || translated.has(file.absolutePath)) continue;
      for (const token of file.tokens) {
        if (token.role !== 'string' || HIDDEN.test(token.detail ?? '')) continue;
        const value = token.detail?.endsWith('=') ? decodeEntities(token.name) : token.name;
        const fit = fitOf(value);
        if (!fit || !isWritten(token, value, query, fit)) continue;
        const text = value.replace(/\s+/g, ' ').trim();
        const known = found.get(text) ?? { title: quote(text), fit, places: [] };
        found.set(text, known);
        known.places.push({ file, start: token.start });
      }
    }
    return [...found.values()];
  };
  const found = search((value) => fitText(query, value));
  return found.length || messages.some((message) => message.fit !== 'inside') ? found : search((value) => isInside(query, value) ? 'inside' : undefined);
}

/** A single lower-case word in code, such as `'save'`, is mostly a name. As a sentence or between tags it is text. */
function isWritten(token: Token, value: string, query: ScreenQuery, fit: Fit): boolean {
  if (token.detail === 'text') return true;
  const text = value.trim();
  if (/\s/.test(text)) return !/^(?:https?:|\/|import )|^[a-z-]+(?::[\w-]+)?(?:\s+[a-z\d:[\]./-]*-[a-z\d:[\]./-]*)+$/.test(text);
  return fit !== 'inside' && !/[/_{}]/.test(text) && (/^\p{Lu}/u.test(text) || !/^[\w$.-]+$/.test(text) || /^(?:title|label|placeholder|alt|aria-label|description|children|text)[=:]$/.test(token.detail ?? '')) && query.text.length > 1;
}

interface Reached { owner?: Dependent; rendered: Pick<Impact, 'pages' | 'around' | 'dependents'>; requested: RouteInfo[] }

/** The routes that show a place, looked up once for each declaration. */
function findPages(index: CodeIndex): (place: Place) => Reached {
  const known = new Map<string, Reached>();
  return ({ file, start }) => {
    const definition = ownerOf(file)(start);
    const key = `${file.absolutePath}\0${definition?.from}`;
    let reached = known.get(key);
    if (!reached) {
      // Code outside every declaration runs when the file is loaded.
      const places = definition ? [{ file, definition }] : file.definitions.filter((item) => item.topLevel).map((item) => ({ file, definition: item }));
      const rendered = findImpact(index, places, false);
      const requested = rendered.pages.length || rendered.around.length ? [] : findImpact(index, places).pages.map(({ route }) => route);
      reached = { rendered, requested, ...(definition ? { owner: { file, definition, start } } : {}) };
      known.set(key, reached);
    }
    return reached;
  };
}

function placeRows({ message, places }: Shown, pagesOf: (place: Place) => Reached): string[] {
  if (!places.length) return ['  No code that shows it was found. The key may be put together at runtime, or no longer in use.'];
  const sure = places.filter((place) => !place.unsure);
  // Only when nothing else shows the text are the places worth more than a line that may show it.
  const main = sure.length ? sure : places;
  const isShown = (place: Place) => pagesOf(place).rendered.pages.length ? 0 : 1;
  const rows = [...main].sort((a, b) => isShown(a) - isShown(b)).slice(0, MAX_PLACES).flatMap((place) => {
    const reached = pagesOf(place);
    const { definition } = reached.owner ?? {};
    const component = definition?.kind === 'component' ? undefined : reached.rendered.dependents.find((item) => item.definition?.kind === 'component');
    return [
      `  ${placeOf(place.file, place.start)}  ${definition ? `in ${definition.name}  ` : ''}${lineText(place.file, place.start)}${place.unsure ? '  (may be this text)' : ''}`,
      ...(component ? [`    shown by ${component.definition!.name}  ${placeOf(component.file, component.definition!.start)}`] : []),
      `    ${pagesNote(reached)}`,
    ];
  });
  if (main.length > MAX_PLACES) rows.push(`  ${count(main.length - MAX_PLACES, 'more place')}. Pass the route that shows it to narrow this down.`);
  if (message && sure.length && places.length > sure.length) {
    rows.push(`  The key may also be used in ${some(places.filter((place) => place.unsure).map((place) => placeOf(place.file, place.start)), 5)}`);
  }
  return rows;
}

function pagesNote({ rendered: { pages, around }, requested }: Reached): string {
  const depth = (item: Dependent | undefined): number => item ? 1 + depth(item.through) : 0;
  const near = [...pages].sort((a, b) => depth(a.by) - depth(b.by)).map(({ route }) => route.path);
  const layouts = around.map(({ route, pages: below }) => `${route.kind} ${route.path}${below.length ? ` around ${count(below.length, 'page')}` : ''}`);
  if (near.length || layouts.length) {
    return [...(near.length ? [`on ${near.length > MAX_PAGES ? `${near.length} pages, such as ` : ''}${near.slice(0, MAX_PAGES).join(', ')}`] : []), ...(layouts.length ? [`in ${some(layouts, 3)}`] : [])].join(', and ');
  }
  return requested.length ? `not part of a page. ${some(requested.map((route) => route.path), MAX_PAGES)} can get it through a request` : 'no page that shows it was found';
}

/** Replaced or set by Next.js in browser code. */
const BUILT_IN = /^(?:NODE_ENV|NEXT_RUNTIME|__NEXT_\w+)$/;
const USE_CLIENT = /^(?:\s|\/\/.*|\/\*[^]*?\*\/)*['"]use client['"]/;
const USE_SERVER = /^(?:\s|\/\/.*|\/\*[^]*?\*\/)*['"]use server['"]/;

function envAnswer(index: CodeIndex): string {
  const lists = { hidden: new Map<string, string[]>(), shared: new Map<string, string[]>(), open: new Map<string, string[]>() };
  const add = (list: Map<string, string[]>, name: string, row: string) => {
    const rows = list.get(name) ?? [];
    if (!rows.includes(row)) list.set(name, [...rows, row]);
  };
  const client = new Map<string, IndexedFile | undefined>();
  for (const file of index.files.values()) {
    if (TEST_FILE.test(file.appPath)) continue;
    for (const { kind, name, start } of file.facts) {
      if (kind !== 'env' || BUILT_IN.test(name)) continue;
      const open = name.startsWith('NEXT_PUBLIC_');
      if (file.side === 'client') {
        add(open ? lists.open : lists.hidden, name, open ? placeOf(file, start) : `  ${placeOf(file, start)}  ${lineText(file, start)}${USE_CLIENT.test(file.source) ? '  "use client"' : ''}`);
      } else if (!open) {
        const definition = ownerOf(file)(start);
        if (!definition) continue;
        const key = `${file.absolutePath}\0${definition.from}`;
        if (!client.has(key)) client.set(key, clientUser(index, file, definition));
        const user = client.get(key);
        if (user) add(lists.shared, name, `  ${placeOf(file, start)}  in ${definition.name}  used by ${user.path}`);
      }
    }
  }
  const { hidden, shared, open } = lists;
  if (!hidden.size && !shared.size && !open.size) return 'Browser code reads no env variables.';
  const names = (list: Map<string, string[]>) => [...list].sort(([a], [b]) => a < b ? -1 : 1);
  const lines: string[] = [];
  const section = (title: string, list: Map<string, string[]>) => {
    if (!list.size) return;
    lines.push(...(lines.length ? [''] : []), title);
    for (const [name, rows] of names(list)) lines.push(name, ...rows.slice(0, MAX_READS), ...(rows.length > MAX_READS ? [`  ${rows.length - MAX_READS} more.`] : []));
  };
  if (hidden.size) section(`Read in browser code without the NEXT_PUBLIC_ prefix: ${hidden.size}. Each is undefined in the browser, unless next.config lists it under env`, hidden);
  else lines.push('No variable without the NEXT_PUBLIC_ prefix is read in a file that only the browser code uses.');
  section(`Read in code that the server and the browser share: ${shared.size}. Undefined when it runs in the browser`, shared);
  if (open.size) lines.push('', `Public: ${open.size}`, ...names(open).map(([name, places]) => `${name}  ${some(places, 3)}`));
  return [...lines, '', 'Reads behind a check such as typeof window are listed too. NODE_ENV is left out.'].join('\n');
}

/** A browser file that runs a declaration. Server actions run on the server, whoever calls them. */
function clientUser(index: CodeIndex, file: IndexedFile, definition: NonNullable<Dependent['definition']>): IndexedFile | undefined {
  const onServer = (item: Dependent | undefined): boolean => item !== undefined && (USE_SERVER.test(item.file.source) || onServer(item.through));
  return findImpact(index, [{ file, definition }], false).dependents
    .find((item) => item.file.side === 'client' && !TEST_FILE.test(item.file.appPath) && !onServer(item))?.file;
}
