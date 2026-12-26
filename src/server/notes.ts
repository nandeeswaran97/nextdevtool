import fs from 'node:fs/promises';
import { Hono, type Context } from 'hono';
import { NoteError, type NoteChange, type NoteStore } from '../memory/store.js';
import type { NoteKind, NoteLink, ProjectSnapshot } from '../types.js';
import { linkLabel, NOTE_KINDS } from '../ui/notes.js';
import { readBoundedText } from './security.js';

const MAX_REQUEST = 64 * 1024;
const WATCH_INTERVAL_MS = 1_500;
const STATUS = { invalid: 400, missing: 404, conflict: 409, unreadable: 500 } as const;

type Fields = Record<string, unknown>;

/** Read and change the notes from the dashboard. The origin checks of the dashboard apply to these paths too. */
export function noteRoutes(store: NoteStore, getSnapshot: () => ProjectSnapshot | null): Hono {
  const app = new Hono();

  app.onError((error, c) => {
    if (error instanceof NoteError) return c.json({ error: error.message }, STATUS[error.reason]);
    return c.json({ error: `The notes could not be saved: ${error.message}` }, 500);
  });

  app.get('/', async (c) => c.json({ notes: await store.list() }));

  app.post('/', async (c) => {
    const fields = await readFields(c);
    const links = await readLinks(fields, store, getSnapshot());
    const { note } = await store.add({ text: readString(fields, 'text') ?? '', kind: readKind(fields) ?? 'remark', links, author: 'dashboard' });
    return c.json({ note }, 201);
  });

  app.patch('/:id', async (c) => {
    const fields = await readFields(c);
    const text = readString(fields, 'text');
    const kind = readKind(fields);
    const change: NoteChange = {
      ...(text !== undefined ? { text } : {}),
      ...(kind ? { kind } : {}),
      ...(typeof fields.pinned === 'boolean' ? { pinned: fields.pinned } : {}),
      ...(fields.confirm === true ? { confirm: true } : {}),
    };
    return c.json({ note: await store.edit(c.req.param('id'), readVersion(fields), change) });
  });

  app.delete('/:id', async (c) => {
    await store.remove(c.req.param('id'), readVersion(await readFields(c)));
    return c.json({ deleted: true });
  });

  return app;
}

/** Calls back when an agent or another dashboard wrote the file. It is polled, because each write replaces it. */
export function watchNotes(file: string, onChange: () => void): () => void {
  let last: string | undefined;
  const look = async () => {
    const stat = await fs.stat(file).catch(() => null);
    const stamp = stat ? `${stat.mtimeMs}:${stat.size}` : '';
    if (last !== undefined && stamp !== last) onChange();
    last = stamp;
  };
  void look();
  const timer = setInterval(() => void look(), WATCH_INTERVAL_MS);
  timer.unref();
  return () => clearInterval(timer);
}

async function readFields(c: Context): Promise<Fields> {
  // A page of another origin cannot send this type without a preflight request, which is refused.
  if (c.req.header('content-type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') throw new NoteError('invalid', 'Send JSON.');
  const { text, truncated } = await readBoundedText(c.req.raw.body, MAX_REQUEST);
  if (truncated) throw new NoteError('invalid', 'The request is too large.');
  let fields: unknown;
  try {
    fields = JSON.parse(text);
  } catch {
    fields = undefined;
  }
  if (typeof fields !== 'object' || fields === null || Array.isArray(fields)) throw new NoteError('invalid', 'The request is not a JSON object.');
  return fields as Fields;
}

function readString(fields: Fields, key: string): string | undefined {
  const value = fields[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new NoteError('invalid', `"${key}" must be a string.`);
  return value;
}

function readKind(fields: Fields): NoteKind | undefined {
  const kind = readString(fields, 'kind');
  if (kind !== undefined && !NOTE_KINDS.includes(kind as NoteKind)) throw new NoteError('invalid', `"kind" must be one of ${NOTE_KINDS.join(', ')}.`);
  return kind as NoteKind | undefined;
}

function readVersion(fields: Fields): number {
  if (!Number.isInteger(fields.version)) throw new NoteError('invalid', '"version" must be a whole number.');
  return fields.version as number;
}

async function readLinks(fields: Fields, store: NoteStore, snapshot: ProjectSnapshot | null): Promise<NoteLink[]> {
  const route = readString(fields, 'route')?.trim();
  const file = readString(fields, 'file')?.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  const name = readString(fields, 'name')?.trim();
  const wanted: Omit<NoteLink, 'hash'>[] = [];
  if (route) {
    const files = (snapshot?.routes ?? []).filter((item) => item.path === route && (item.kind === 'page' || item.kind === 'route' || item.kind === 'api')).map((item) => item.file);
    if (!files.length) throw new NoteError('invalid', `No page or API route is at ${route}.`);
    wanted.push({ type: 'route', name: route, files: [...new Set(files)].sort() });
  }
  if (name && !file) throw new NoteError('invalid', `Add the file that declares ${name}.`);
  if (file) wanted.push(name ? { type: 'symbol', name, files: [file] } : { type: 'file', files: [file] });
  return Promise.all(wanted.map(async (link) => {
    const taken = await store.links.take(link);
    if (!taken) throw new NoteError('invalid', `Could not find ${linkLabel(link)}. File paths start from the app folder.`);
    return taken;
  }));
}
