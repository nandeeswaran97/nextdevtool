import { createEffect, createSignal, type Accessor } from 'solid-js';
import { createStore, reconcile } from 'solid-js/store';
import type { CheckedNote, NoteKind } from '../types.js';

export interface NoteDraft { text: string; kind: NoteKind; route?: string; file?: string; name?: string }

export interface NotesState {
  notes: CheckedNote[];
  loaded: Accessor<boolean>;
  error: Accessor<string | null>;
  add: (draft: NoteDraft) => Promise<void>;
  edit: (id: string, version: number, change: { text?: string; kind?: NoteKind; pinned?: boolean; confirm?: true }) => Promise<void>;
  remove: (id: string, version: number) => Promise<void>;
}

/** The project's notes. They are read again each time `revision` changes. */
export function createNotes(revision: Accessor<unknown>): NotesState {
  const [state, setState] = createStore<{ notes: CheckedNote[] }>({ notes: [] });
  const [loaded, setLoaded] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  let latest = 0;

  const call = async (path: string, method: string, body?: object) => {
    const response = await fetch(`/api/notes${path}`, { method, ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}) });
    const data = await response.json() as { error?: string; notes?: CheckedNote[] };
    if (!response.ok) throw new Error(data.error ?? `The request failed: ${response.status}`);
    return data;
  };
  const load = async () => {
    const own = latest += 1;
    try {
      const { notes } = await call('', 'GET');
      if (own !== latest) return;
      // Unchanged notes keep their identity, so a form that is open in the list stays open.
      setState('notes', reconcile(notes ?? [], { key: 'id' }));
      setError(null);
    } catch (reason) {
      if (own === latest) setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setLoaded(true);
    }
  };
  const change = async (path: string, method: string, body: object) => {
    try {
      await call(path, method, body);
    } finally {
      await load();
    }
  };

  createEffect(() => {
    revision();
    void load();
  });

  return {
    get notes() { return state.notes; },
    loaded,
    error,
    add: (draft) => change('', 'POST', draft),
    edit: (id, version, fields) => change(`/${encodeURIComponent(id)}`, 'PATCH', { version, ...fields }),
    remove: (id, version) => change(`/${encodeURIComponent(id)}`, 'DELETE', { version }),
  };
}
