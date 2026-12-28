import { stat } from 'node:fs/promises';
import path from 'node:path';
import { isWithin } from '../analyzer/importResolver.js';
import type { NoteChange, NoteStore } from '../memory/store.js';
import type { CodeIndex } from '../search/codeIndex.js';
import { describeRoute } from '../search/routeContext.js';
import { findDefinitions, findFile, routeFiles, SearchError, traceApi } from '../search/search.js';
import type { CheckedNote, NoteKind, NoteLink, RouteInfo } from '../types.js';
import { linkLabel, MAX_NOTE_TEXT, NOTE_KINDS, searchNotes, stateLabel } from '../ui/notes.js';
import type { McpTool } from './protocol.js';

/** Notes that come with the answer of another tool. */
const MAX_ABOUT = 5;
/** Characters of each of them. */
const MAX_ABOUT_TEXT = 400;

const kind = {
  type: 'string', enum: [...NOTE_KINDS],
  description: 'decision: a choice and its reason. warning: a trap or something that must not change. todo: unfinished work. remark: anything else.',
};
const id = { type: 'string', description: 'Id of the note, as list_notes shows it.' };
const version = { type: 'integer', minimum: 1, description: 'Version of the note that you read, the number after "v". The call fails when someone changed the note since.' };
const about = {
  route: { type: 'string', description: 'Page or API route it is about, such as /checkout.' },
  name: { type: 'string', description: 'Exact name of the component, function, hook, type or variable it is about.' },
  file: { type: 'string', description: 'File that declares the name. Without a name, the note is about the whole file.' },
};

const LIST_PURPOSE = 'Read the notes that agents and people saved about this project: decisions, warnings, unfinished work and remarks. ';
/** Describes `list_notes` to an agent that connects before the first note is saved. */
export const LIST_EMPTY_NOTES = `${LIST_PURPOSE}There were none when you connected, so call it only when you need notes that were saved since.`;

export const NOTE_TOOLS: readonly McpTool[] = [
  {
    name: 'list_notes',
    title: 'Read the project memory',
    upfront: true,
    description: LIST_PURPOSE +
      'Call it without arguments at the start of every task, also when you are only asked whether a change is safe. The source does not show what these notes say. ' +
      'A note whose code changed since it was written is marked "check again".',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Words to look for in the notes.' },
        kind,
        route: { type: 'string', description: 'Only notes about this route or the code it uses.' },
        name: { type: 'string', description: 'Only notes about this exact name.' },
        file: { type: 'string', description: 'Only notes about this file or code in it.' },
        stale: { type: 'boolean', description: 'true: only notes to check again. false: only the others.' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'How many notes to return. Default 20.' },
        offset: { type: 'integer', minimum: 0, description: 'Notes to skip, to read the next page.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'add_note',
    title: 'Save a note',
    description: 'Save something that a later session needs and the code does not show, such as why a choice was made, what failed, or what is left to do. One fact per note. ' +
      'Link it to a route, name or file: it then comes back when that code is looked up, and is marked when that code changes. Without a link it is about the whole project. Never save passwords or keys.',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string', description: `The note, with the reason. Up to ${MAX_NOTE_TEXT} characters.` }, kind, ...about },
      required: ['text'],
      additionalProperties: false,
    },
    writes: 'adds',
  },
  {
    name: 'edit_note',
    title: 'Edit a note',
    description: 'Change a note that is wrong or incomplete, or confirm one that is marked "check again" and is still true. Arguments that are left out stay as they are.',
    inputSchema: {
      type: 'object',
      properties: {
        id, version,
        text: { type: 'string', description: 'New text, which replaces the old one.' },
        kind,
        ...about,
        confirm: { type: 'boolean', description: 'true: you checked the note against the code as it is now, and it holds. Removes the "check again" mark.' },
      },
      required: ['id', 'version'],
      additionalProperties: false,
    },
    writes: 'changes',
  },
  {
    name: 'delete_note',
    title: 'Delete a note',
    description: 'Delete a note that is no longer true or needed, such as a finished todo. This cannot be undone.',
    inputSchema: { type: 'object', properties: { id, version }, required: ['id', 'version'], additionalProperties: false },
    writes: 'changes',
  },
];

interface About { route?: string; name?: string; file?: string }
interface ListArguments extends About { query?: string; kind?: NoteKind; stale?: boolean; limit?: number; offset?: number }

export async function listNotes(index: CodeIndex, store: NoteStore, args: ListArguments): Promise<string> {
  const { query, kind: wanted, route, name, file, stale, limit = 20, offset = 0 } = args;
  const all = await store.list();
  if (!all.length) return 'No notes yet. Save what a later session needs to know with add_note.';
  let found = query ? searchNotes(all, query) : all;
  if (wanted) found = found.filter((note) => note.kind === wanted);
  if (stale !== undefined) found = found.filter((note) => note.stale === stale);
  if (route) {
    const places = placesOfRoute(index, route);
    found = found.filter((note) => isAbout(note, places));
  }
  if (name) found = found.filter((note) => note.links.some((link) => link.type === 'symbol' && link.name === name));
  if (file) {
    // The file may be gone, and its notes are then the ones to look at.
    const known = await linkedFile(index, file).catch(() => undefined);
    const text = file.replace(/\\/g, '/').replace(/^\.\//, '');
    found = found.filter((note) => note.links.some((link) => link.files.some((item) => item === known || item === text || item.endsWith(`/${text}`))));
  }
  if (!found.length) return `None of the ${all.length} notes match.`;
  const page = found.slice(offset, offset + limit);
  const marked = found.filter((note) => note.stale).length;
  return [
    `${found.length} ${found.length === 1 ? 'note' : 'notes'}${marked ? `, ${marked} to check again` : ''}.${page.length < found.length ? ` Showing ${page.length ? `${offset + 1} to ${offset + page.length}` : 'none'}.${offset + page.length < found.length ? ` Pass offset ${offset + page.length} for more.` : ''}` : ''}`,
    ...page.flatMap((note) => ['', printNote(index, note)]),
  ].join('\n');
}

export async function addNote(index: CodeIndex, store: NoteStore, args: About & { text?: string; kind?: NoteKind }, author: string): Promise<string> {
  const { note, existed } = await store.add({ text: args.text!, kind: args.kind ?? 'remark', links: await findLinks(index, store, args), author });
  return `${existed ? 'This note was already saved' : 'Saved'}${note.links.length ? '' : ', about the whole project'}.\n${printNote(index, note)}${maskNote(note, args.text)}`;
}

export async function editNote(index: CodeIndex, store: NoteStore, args: About & { id?: string; version?: number; text?: string; kind?: NoteKind; confirm?: boolean }): Promise<string> {
  const links = await findLinks(index, store, args);
  const change: NoteChange = {
    ...(args.text !== undefined ? { text: args.text } : {}),
    ...(args.kind ? { kind: args.kind } : {}),
    ...(links.length ? { links } : {}),
    ...(args.confirm ? { confirm: true } : {}),
  };
  if (!Object.keys(change).length) throw new SearchError('Pass what to change: text, kind, route, name, file or confirm.');
  const note = await store.edit(args.id!, args.version!, change);
  return `Changed.\n${printNote(index, note)}${maskNote(note, args.text)}`;
}

export async function deleteNote(store: NoteStore, args: { id?: string; version?: number }): Promise<string> {
  const note = await store.remove(args.id!, args.version!);
  return `Deleted note ${note.id}. It said:\n${indent(note.text)}`;
}

/** Notes about the code that another tool was asked for. */
export async function notesAbout(index: CodeIndex, store: NoteStore, tool: string, args: Record<string, unknown>): Promise<string> {
  const places = placesOf(index, tool, args as About & { url?: string; line?: number });
  if (!places.length) return '';
  let notes: CheckedNote[];
  try {
    notes = (await store.list()).filter((note) => isAbout(note, places));
  } catch (error) {
    return `The project memory could not be read. ${(error as Error).message}`;
  }
  if (!notes.length) return '';
  // Notes on the route itself come before those on a component it uses.
  const own = places[0]!.file;
  const near = (note: CheckedNote) => Number(note.links.some((link) => link.files.includes(own)));
  notes.sort((a, b) => Number(b.pinned) - Number(a.pinned) || near(b) - near(a));
  const rest = notes.length - MAX_ABOUT;
  return [
    `Notes on this code: ${notes.length}. Earlier sessions or people wrote them, so check them against the code.`,
    ...notes.slice(0, MAX_ABOUT).map((note) => printNote(index, note, MAX_ABOUT_TEXT)),
    ...(rest > 0 ? [`${rest} more. Use list_notes with the same route, name or file.`] : []),
  ].join('\n');
}

/** After an edit, says which notes may no longer be true. */
export async function staleNotice(store: NoteStore): Promise<string> {
  const stale = await store.list().then((notes) => notes.filter((note) => note.stale), () => []);
  if (!stale.length) return '';
  return `${stale.length === 1 ? '1 note is' : `${stale.length} notes are`} about code that changed since: ${stale.slice(0, 5).map((note) => note.id).join(', ')}${stale.length > 5 ? ', …' : ''}. Call list_notes with "stale": true, then edit, confirm or delete what it shows.`;
}

/** A file, or one name in it. */
interface Place { file: string; name?: string }

function isAbout(note: CheckedNote, places: readonly Place[]): boolean {
  return note.links.some((link) => places.some((place) => link.files.includes(place.file) && (link.type !== 'symbol' || place.name === undefined || place.name === link.name)));
}

const isMain = (route: RouteInfo) => route.kind === 'page' || route.kind === 'route' || route.kind === 'api';

function placesOfRoute(index: CodeIndex, route: string): Place[] {
  const { main, around, own } = describeRoute(index, route);
  return [
    ...[...main, ...around].map((item) => ({ file: item.file })),
    ...own.declarations.map(({ file, definition }) => ({ file: file.appPath, name: definition.name })),
    ...own.actions.map((item) => ({ file: item.file, name: item.action! })),
  ];
}

function placesOf(index: CodeIndex, tool: string, args: About & { url?: string; line?: number }): Place[] {
  if (tool === 'route_context') return placesOfRoute(index, args.route!);
  if (tool === 'trace_api') return traceApi(index, args.url!).handlers.map((item) => ({ file: item.file, ...(item.action ? { name: item.action } : {}) }));
  if (tool !== 'read_symbol' && tool !== 'find_references' && tool !== 'change_impact') return [];
  if (args.name) {
    const found = findDefinitions(index, args.name, args.file);
    // With several declarations the answer only asks which one is meant.
    return found.length === 1 ? [{ file: found[0]!.file.appPath, name: args.name }] : [];
  }
  return args.file ? [{ file: findFile(index, args.file).appPath }] : [];
}

/** What a note is about, with a hash of that code as it is now. */
async function findLinks(index: CodeIndex, store: NoteStore, { route, name, file }: About): Promise<NoteLink[]> {
  const wanted: Omit<NoteLink, 'hash'>[] = [];
  if (route) {
    const main = [...routeFiles(index, route)].filter(isMain);
    const { path: found } = main[0]!;
    wanted.push({ type: 'route', name: found, files: [...new Set(main.filter((item) => item.path === found).map((item) => item.file))].sort() });
  }
  if (name) {
    const places = findDefinitions(index, name, file);
    const files = [...new Set(places.map((place) => place.file))];
    if (!files.length) throw new SearchError(`Nothing in ${file ?? 'the scanned files'} declares ${name}. Names are case-sensitive here. search_code also finds partial names.`);
    if (files.length > 1) throw new SearchError(`${name} is declared in several files. Pass file to pick one:\n${files.slice(0, 15).map((item) => `  ${item.path}`).join('\n')}`);
    wanted.push({ type: 'symbol', name, files: [files[0]!.appPath] });
  } else if (file) wanted.push({ type: 'file', files: [await linkedFile(index, file)] });
  return Promise.all(wanted.map(async (link) => {
    const taken = await store.links.take(link);
    if (!taken) throw new SearchError(`A note cannot be linked to ${linkLabel(link)}.${link.files.some((item) => path.posix.basename(item).startsWith('.env')) ? ' Env files are never read.' : ''}`);
    return taken;
  }));
}

/** Path from the app folder of a scanned file, or of another file on disk such as a stylesheet. */
async function linkedFile(index: CodeIndex, file: string): Promise<string> {
  try {
    return findFile(index, file).appPath;
  } catch (error) {
    for (const root of [index.displayRoot, index.projectRoot]) {
      const absolute = path.resolve(root, file);
      if (!isWithin(index.workspaceRoot, absolute) || !await stat(absolute).then((item) => item.isFile(), () => false)) continue;
      return path.relative(index.projectRoot, absolute).split(path.sep).join('/');
    }
    throw error;
  }
}

function printNote(index: CodeIndex, note: CheckedNote, most = Infinity): string {
  const shown = (file: string) => path.relative(index.displayRoot, path.resolve(index.projectRoot, file)).split(path.sep).join('/');
  const stale = note.links.filter((link) => link.state !== 'same');
  const text = note.text.length > most ? `${note.text.slice(0, most)}… Read the rest with list_notes and "query": "${note.id}".` : note.text;
  return [
    [`[${note.id} v${note.version}] ${note.kind}`, ...(note.pinned ? ['pinned'] : []), note.links.map((link) => linkLabel(link, shown)).join(', ') || 'whole project', `${note.author}, ${note.updatedAt.slice(0, 10)}`].join(' · '),
    indent(text),
    ...(stale.length ? [`    ! check again: ${stale.map((link) => `${linkLabel(link, shown)} ${stateLabel(link.state)}`).join(', ')}`] : []),
  ].join('\n');
}

function indent(text: string): string {
  return text.split('\n').map((line) => `    ${line}`).join('\n');
}

function maskNote(note: CheckedNote, text: string | undefined): string {
  return note.text.includes('[masked]') && !text?.includes('[masked]') ? '\nA value that looks like a credential was replaced with [masked] before saving.' : '';
}
