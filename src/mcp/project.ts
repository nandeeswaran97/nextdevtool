import type { CodeIndex, IndexedFile } from '../search/codeIndex.js';
import { takeBaseline, type Baseline } from '../search/editCheck.js';
import { findCommit, GitError, ignoredFiles, matchesCommit } from '../search/gitBaseline.js';
import { ScanProcessError, scanCommitApart } from '../search/scanCommitProcess.js';
import { SearchError } from '../search/search.js';
import { count } from './format.js';

/** Checkpoints kept for the agents that share one server. */
const MAX_CHECKPOINTS = 20;
/** The last commit, and one more such as main. */
const MAX_COMMITS = 2;

interface Checkpoint {
  state: Baseline;
  at: number;
}

export interface Project {
  index: CodeIndex;
  /** Folders that can hold the translation files of the app. */
  textFolders: string[];
  /** State from when the app was first scanned, which `check` can compare with. */
  first?: Checkpoint;
  /** States set by the agents, by session. */
  checkpoints: Map<string, Checkpoint>;
  /** State of the commits that were compared with, the one used longest ago first. */
  commits: Map<string, Promise<Baseline>>;
  /** The last commit that `prepareCheck` got ready. */
  prepared?: string;
}

/** The project as it is in a commit. Checks that arrive together share one scan, and one that failed is not kept. */
function stateOf(project: Project, id: string): Promise<Baseline> {
  const { index, commits } = project;
  const state = commits.get(id) ?? stateWithoutEdits(index, id).then((same) => same ?? scanCommitApart(index, id));
  commits.delete(id);
  if (commits.size >= MAX_COMMITS) commits.delete(commits.keys().next().value!);
  commits.set(id, state);
  state.catch(() => {
    if (commits.get(id) === state) commits.delete(id);
  });
  return state;
}

/** The state of a commit when no source file differs from it, which saves a second scan. */
async function stateWithoutEdits(index: CodeIndex, id: string): Promise<Baseline | undefined> {
  const same = () => matchesCommit(index.workspaceRoot, id).catch(() => false);
  if (!await same()) return undefined;
  await index.refresh();
  const files = [...index.files.values()];
  const ignored = await ignoredFiles(index.projectRoot, files.map((file) => file.absolutePath)).catch(() => undefined);
  const state = takeBaseline(index);
  // An edit made in the meantime may be in the index already.
  if (!ignored || !await same()) return undefined;
  // A commit has no generated files, so they are left out here too.
  for (const file of files) {
    if (!ignored.has(file.absolutePath)) continue;
    for (const list of [state.sources, state.declarations, state.sides]) list.delete(file.path);
    for (const list of [state.problems, state.requests]) for (const key of list.keys()) if (key.startsWith(`${file.path}\0`)) list.delete(key);
  }
  return state;
}

/**
 * Get the state of the last commit ready before `check` asks for it. Resolves when that has started.
 * Does nothing outside git. Without `scan` it stops at a project with uncommitted edits, which needs a second scan.
 */
export async function prepareCheck(project: Project, scan: boolean): Promise<void> {
  const { index } = project;
  const id = await findCommit(index.projectRoot, 'HEAD').catch(() => undefined);
  if (!id || project.prepared === id) return;
  if (!scan && !await matchesCommit(index.workspaceRoot, id).catch(() => false)) return;
  project.prepared = id;
  void stateOf(project, id);
}

/** Remember the project as it is now for one agent. The checkpoint set longest ago makes room. */
export function keepCheckpoint({ index, checkpoints }: Project, session: string): void {
  checkpoints.delete(session);
  if (checkpoints.size >= MAX_CHECKPOINTS) checkpoints.delete(checkpoints.keys().next().value!);
  checkpoints.set(session, { state: takeBaseline(index), at: Date.now() });
}

export interface EarlierState {
  state: Baseline;
  name: string;
  commit?: string;
  /** Set when there is no checkpoint to compare with, as was asked for. */
  missing?: string;
}

/** The state that an edit is compared with, and what to call it. */
export async function earlierState(project: Project, session: string, against: string | undefined): Promise<EarlierState> {
  const { index } = project;
  const set = project.checkpoints.get(session);
  if (against === 'checkpoint' && !set) {
    const found = await earlierState(project, session, undefined);
    return { ...found, missing: 'You have no checkpoint: none was set, or the server restarted since, which clears them.' };
  }
  const { state, at } = set ?? project.first!;
  const minutes = Math.round((Date.now() - at) / 60_000);
  const ago = `${minutes < 1 ? 'less than a minute' : minutes < 120 ? count(minutes, 'minute') : `${Math.round(minutes / 60)} hours`} ago`;
  const kept = { state, name: set ? `the checkpoint from ${ago}` : `the state when this server first scanned the app, ${ago}` };
  if (set && (!against || against === 'checkpoint')) return kept;
  const ref = against || 'HEAD';
  let id: string;
  try {
    id = await findCommit(index.projectRoot, ref);
  } catch (error) {
    if (!(error instanceof GitError)) throw error;
    if (against) throw new SearchError(`Git finds no commit named "${against}" here. Pass another one, or "checkpoint".`);
    return { ...kept, name: `${kept.name}, because git has no commit to compare with here` };
  }
  let committed: Baseline;
  try {
    committed = await stateOf(project, id);
  } catch (error) {
    const reason = error instanceof Error ? error.message.split('\n')[0] : String(error);
    // An older state would hide what changed before this server started.
    if (against || error instanceof ScanProcessError) throw new SearchError(`The project could not be scanned as it was in ${ref}: ${reason}.`);
    return { ...kept, name: `${kept.name}, because the last commit could not be scanned (${reason})` };
  }
  return { state: committed, commit: id, name: `${ref === 'HEAD' ? 'the last commit' : ref} (${id.slice(0, 7)})` };
}

/** New files that git ignores. A commit has no generated files, so the ones on disk would all look new. */
export async function generatedFiles(index: CodeIndex, before: Baseline): Promise<Set<string>> {
  const added: IndexedFile[] = [...index.files.values()].filter((file) => !before.sources.has(file.path));
  const ignored = await ignoredFiles(index.projectRoot, added.map((file) => file.absolutePath)).catch(() => new Set<string>());
  return new Set(added.filter((file) => ignored.has(file.absolutePath)).map((file) => file.path));
}
