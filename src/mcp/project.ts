import type { CodeIndex, IndexedFile } from '../search/codeIndex.js';
import { takeBaseline, type Baseline } from '../search/editCheck.js';
import { findCommit, GitError, ignoredFiles } from '../search/gitBaseline.js';
import { ScanProcessError, scanCommitApart } from '../search/scanCommitProcess.js';
import { SearchError } from '../search/search.js';
import { count } from './format.js';

/** Checkpoints kept for the agents that share one server. */
const MAX_CHECKPOINTS = 20;

interface Checkpoint {
  state: Baseline;
  at: number;
}

export interface Project {
  index: CodeIndex;
  /** State from when the app was first scanned, which `check` can compare with. */
  first?: Checkpoint;
  /** States set by the agents, by session. */
  checkpoints: Map<string, Checkpoint>;
  /** The last commit that was scanned. */
  commit?: { id: string; state: Promise<Baseline> };
}

/** Remember the project as it is now for one agent. The checkpoint set longest ago makes room. */
export function keepCheckpoint({ index, checkpoints }: Project, session: string): void {
  checkpoints.delete(session);
  if (checkpoints.size >= MAX_CHECKPOINTS) checkpoints.delete(checkpoints.keys().next().value!);
  checkpoints.set(session, { state: takeBaseline(index), at: Date.now() });
}

/** The state that an edit is compared with, and what to call it. */
export async function earlierState(project: Project, session: string, against: string | undefined): Promise<{ state: Baseline; name: string; commit?: string }> {
  const { index } = project;
  const set = project.checkpoints.get(session);
  const { state, at } = set ?? project.first!;
  const minutes = Math.round((Date.now() - at) / 60_000);
  const ago = `${minutes < 1 ? 'less than a minute' : minutes < 120 ? count(minutes, 'minute') : `${Math.round(minutes / 60)} hours`} ago`;
  const kept = { state, name: set ? `the checkpoint from ${ago}` : `the state when this server first scanned the app, ${ago}` };
  if (against === 'checkpoint' || (!against && set)) return kept;
  const ref = against || 'HEAD';
  let id: string;
  try {
    id = await findCommit(index.projectRoot, ref);
  } catch (error) {
    if (!(error instanceof GitError)) throw error;
    if (against) throw new SearchError(`Git finds no commit named "${against}" here. Pass another one, or "checkpoint".`);
    return { ...kept, name: `${kept.name}, because git has no commit to compare with here` };
  }
  // Checks that arrive together share one scan.
  if (project.commit?.id !== id) project.commit = { id, state: scanCommitApart(index, id) };
  const scan = project.commit;
  let committed: Baseline;
  try {
    committed = await scan.state;
  } catch (error) {
    if (project.commit === scan) delete project.commit;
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
