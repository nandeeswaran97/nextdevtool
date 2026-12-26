import type { CheckedNote, NoteKind, NoteLink, NoteLinkState } from '../types.js';

export const NOTE_KINDS: readonly NoteKind[] = ['decision', 'warning', 'todo', 'remark'];
export const MAX_NOTE_TEXT = 2_000;

/** `route /checkout`, `placeOrder in app/actions.ts` or a file path. */
export function linkLabel(link: Pick<NoteLink, 'type' | 'name' | 'files'>, showFile: (file: string) => string = (file) => file): string {
  if (link.type === 'route') return `route ${link.name}`;
  return link.type === 'symbol' ? `${link.name} in ${showFile(link.files[0]!)}` : showFile(link.files[0]!);
}

export function stateLabel(state: NoteLinkState): string {
  return state === 'changed' ? 'changed since this note' : state === 'missing' ? 'no longer found' : 'unchanged';
}

/** Notes with at least half of the words, best match first. */
export function searchNotes(notes: readonly CheckedNote[], query: string): CheckedNote[] {
  const words = [...new Set(query.toLowerCase().split(/\s+/).filter(Boolean))];
  if (!words.length) return [...notes];
  return notes.map((note) => {
    const text = [note.text, note.kind, note.author, note.id, ...note.links.flatMap((link) => [link.name ?? '', ...link.files])].join('\n').toLowerCase();
    return { note, hits: words.filter((word) => text.includes(word)).length };
  }).filter(({ hits }) => hits * 2 >= words.length && hits > 0).sort((a, b) => b.hits - a.hits).map(({ note }) => note);
}
