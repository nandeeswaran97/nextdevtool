import { batch, createMemo, createSignal, For, Show } from 'solid-js';
import type { CheckedNote, NoteKind, RouteInfo } from '../../types.js';
import { componentPage, ROWS_PER_PAGE } from '../../ui/componentViews.js';
import { linkLabel, MAX_NOTE_TEXT, NOTE_KINDS, searchNotes, stateLabel } from '../../ui/notes.js';
import { ComponentPager } from '../components/ComponentPager';
import { Chip, EmptyState, fieldClass, Panel, SearchField, type ChipTone } from '../components/ui';
import type { NotesState } from '../notes';

const KIND_TONE: Record<NoteKind, ChipTone> = { decision: 'blue', warning: 'red', todo: 'violet', remark: 'neutral' };
const KIND_LABEL: Record<NoteKind, string> = { decision: 'Decision', warning: 'Warning', todo: 'To do', remark: 'Remark' };
const buttonClass = 'rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50';
const mainButtonClass = 'rounded-lg border border-slate-900 bg-slate-900 px-3 py-1.5 text-sm font-medium text-white hover:bg-slate-700 disabled:opacity-50';
const linkButtonClass = 'text-xs font-medium text-slate-600 hover:text-slate-900 hover:underline disabled:opacity-50';

function KindSelect(props: { value: NoteKind; onChange: (kind: NoteKind) => void }) {
  return (
    <select class={fieldClass} aria-label="Kind of note" value={props.value} onChange={(event) => props.onChange(event.currentTarget.value as NoteKind)}>
      <For each={NOTE_KINDS}>{(kind) => <option value={kind}>{KIND_LABEL[kind]}</option>}</For>
    </select>
  );
}

export function NotesPanel(props: { state: NotesState; routes: RouteInfo[] }) {
  const [query, setQuery] = createSignal('');
  const [kind, setKind] = createSignal<NoteKind | 'stale' | ''>('');
  const [page, setPage] = createSignal(1);
  const [failure, setFailure] = createSignal<string | null>(null);
  const [busy, setBusy] = createSignal(false);
  const [adding, setAdding] = createSignal(false);
  const [draft, setDraft] = createSignal({ text: '', kind: 'remark' as NoteKind, route: '', file: '', name: '' });
  // The version is the one the edit started from, so a change made meanwhile is not lost.
  const [editing, setEditing] = createSignal<{ id: string; version: number; text: string; kind: NoteKind } | null>(null);
  const [deleting, setDeleting] = createSignal<string | null>(null);

  const filtered = createMemo(() => searchNotes(props.state.notes, query()).filter((note) => !kind() || (kind() === 'stale' ? note.stale : note.kind === kind())));
  const view = createMemo(() => componentPage(filtered(), page(), ROWS_PER_PAGE));
  const staleCount = createMemo(() => props.state.notes.filter((note) => note.stale).length);
  const routePaths = createMemo(() => [...new Set(props.routes.filter((route) => route.kind === 'page' || route.kind === 'route' || route.kind === 'api').map((route) => route.path))].sort());

  const run = async (action: () => Promise<void>, done?: () => void) => {
    setBusy(true);
    setFailure(null);
    try {
      await action();
      done?.();
    } catch (reason) {
      setFailure(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  };
  const add = (event: SubmitEvent) => {
    event.preventDefault();
    void run(() => props.state.add(draft()), () => batch(() => {
      setAdding(false);
      setDraft({ text: '', kind: 'remark', route: '', file: '', name: '' });
    }));
  };
  const save = (event: SubmitEvent) => {
    event.preventDefault();
    const { id, version, text, kind } = editing()!;
    void run(() => props.state.edit(id, version, { text, kind }), () => setEditing(null));
  };
  const field = (key: 'route' | 'file' | 'name', label: string, placeholder: string) => (
    <label class="flex min-w-0 flex-1 flex-col gap-1 text-xs font-medium text-slate-600">
      {label}
      <input class={fieldClass} placeholder={placeholder} list={key === 'route' ? 'note-routes' : undefined} value={draft()[key]} onInput={(event) => setDraft({ ...draft(), [key]: event.currentTarget.value })} />
    </label>
  );

  return (
    <Panel
      title="Agent memory"
      description="Notes that coding agents save and read through the nextdevtool MCP server. Your changes here reach every agent. When linked code changes, its notes are marked to check again."
      count={filtered().length}
      controls={
        <>
          <SearchField label="Search notes" placeholder="Text, route or file" value={query()} onSearch={(value) => batch(() => { setQuery(value); setPage(1); })} />
          <select class={fieldClass} aria-label="Show notes" value={kind()} onChange={(event) => batch(() => { setKind(event.currentTarget.value as NoteKind | 'stale' | ''); setPage(1); })}>
            <option value="">All notes</option>
            <option value="stale">Check again ({staleCount()})</option>
            <For each={NOTE_KINDS}>{(item) => <option value={item}>{KIND_LABEL[item]}</option>}</For>
          </select>
          <button type="button" class={mainButtonClass} aria-expanded={adding()} onClick={() => setAdding(!adding())}>Add note</button>
        </>
      }
    >
      <Show when={failure() ?? props.state.error()}>
        <p role="alert" class="whitespace-pre-wrap rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{failure() ?? props.state.error()}</p>
      </Show>
      <Show when={adding()}>
        <form class="flex flex-col gap-3 rounded-xl border border-slate-200 bg-slate-50 p-4" aria-label="New note" onSubmit={add}>
          <textarea class={`${fieldClass} min-h-20`} aria-label="Note" required maxlength={MAX_NOTE_TEXT} placeholder="What should every agent know?" value={draft().text} onInput={(event) => setDraft({ ...draft(), text: event.currentTarget.value })} />
          <div class="flex flex-wrap gap-3">
            {field('route', 'Route (optional)', '/checkout')}
            {field('file', 'File (optional)', 'app/actions.ts')}
            {field('name', 'Name in that file (optional)', 'placeOrder')}
            <datalist id="note-routes"><For each={routePaths()}>{(route) => <option value={route} />}</For></datalist>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <KindSelect value={draft().kind} onChange={(value) => setDraft({ ...draft(), kind: value })} />
            <button type="submit" class={mainButtonClass} disabled={busy()}>Save note</button>
            <button type="button" class={buttonClass} onClick={() => setAdding(false)}>Cancel</button>
          </div>
        </form>
      </Show>
      <Show when={props.state.loaded()} fallback={<EmptyState>Loading notes…</EmptyState>}>
        <Show when={props.state.notes.length > 0} fallback={<Show when={!props.state.error()}><EmptyState>No notes yet. Agents connected with "nextdevtool mcp" save them here, or add one yourself.</EmptyState></Show>}>
          <Show when={filtered().length > 0} fallback={<EmptyState>No notes match these filters.</EmptyState>}>
            <ul class="flex flex-col gap-3" aria-label="Notes">
              <For each={view().items}>
                {(note: CheckedNote) => (
                  <li class={`flex flex-col gap-2 rounded-xl border bg-white px-4 py-3 shadow-sm ${note.stale ? 'border-orange-300' : 'border-slate-200'}`}>
                    <div class="flex flex-wrap items-center gap-2">
                      <Chip tone={KIND_TONE[note.kind]}>{KIND_LABEL[note.kind]}</Chip>
                      <Show when={note.pinned}><Chip>Pinned</Chip></Show>
                      <Show when={note.stale}><Chip tone="amber">Check again</Chip></Show>
                      <span class="ml-auto text-xs text-slate-500">{note.author} · {new Date(note.updatedAt).toLocaleString()}</span>
                    </div>
                    <Show
                      when={editing()?.id === note.id}
                      fallback={<p class="whitespace-pre-wrap break-words text-sm text-slate-900">{note.text}</p>}
                    >
                      <form class="flex flex-col gap-2" aria-label="Edit note" onSubmit={save}>
                        <textarea class={`${fieldClass} min-h-20`} aria-label="Note" required maxlength={MAX_NOTE_TEXT} value={editing()?.text ?? ''} onInput={(event) => setEditing({ ...editing()!, text: event.currentTarget.value })} />
                        <div class="flex flex-wrap gap-2">
                          <KindSelect value={editing()?.kind ?? note.kind} onChange={(value) => setEditing({ ...editing()!, kind: value })} />
                          <button type="submit" class={mainButtonClass} disabled={busy()}>Save</button>
                          <button type="button" class={buttonClass} onClick={() => setEditing(null)}>Cancel</button>
                        </div>
                      </form>
                    </Show>
                    <div class="flex flex-wrap items-center gap-2">
                      <For each={note.links} fallback={<span class="text-xs text-slate-500">Whole project</span>}>
                        {(link) => (
                          <code class={`break-all rounded border px-2 py-0.5 text-xs ${link.state === 'same' ? 'border-slate-200 bg-slate-50 text-slate-600' : 'border-orange-200 bg-orange-50 text-orange-800'}`}>
                            {linkLabel(link)}{link.state === 'same' ? '' : ` · ${stateLabel(link.state)}`}
                          </code>
                        )}
                      </For>
                      <span class="ml-auto flex items-center gap-3">
                        <Show when={note.stale}>
                          <button type="button" class={linkButtonClass} disabled={busy()} onClick={() => void run(() => props.state.edit(note.id, note.version, { confirm: true }))}>Still true</button>
                        </Show>
                        <button type="button" class={linkButtonClass} disabled={busy()} onClick={() => void run(() => props.state.edit(note.id, note.version, { pinned: !note.pinned }))}>{note.pinned ? 'Unpin' : 'Pin'}</button>
                        <button type="button" class={linkButtonClass} onClick={() => setEditing({ id: note.id, version: note.version, text: note.text, kind: note.kind })}>Edit</button>
                        <Show
                          when={deleting() === note.id}
                          fallback={<button type="button" class={linkButtonClass} onClick={() => setDeleting(note.id)}>Delete</button>}
                        >
                          <button type="button" class="text-xs font-semibold text-red-700 hover:underline" disabled={busy()} onClick={() => void run(() => props.state.remove(note.id, note.version), () => setDeleting(null))}>Delete for good</button>
                          <button type="button" class={linkButtonClass} onClick={() => setDeleting(null)}>Keep</button>
                        </Show>
                      </span>
                    </div>
                  </li>
                )}
              </For>
            </ul>
            <ComponentPager view={view()} label="Note pages" onPage={setPage} />
          </Show>
        </Show>
      </Show>
    </Panel>
  );
}
