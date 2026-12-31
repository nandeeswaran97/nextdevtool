import { findChangedCode } from '../search/changedCode.js';
import { checkEdit } from '../search/editCheck.js';
import { findImpact } from '../search/impact.js';
import { count, pageNote, some, type Paging } from './format.js';
import { earlierState, generatedFiles, keepCheckpoint, type Project } from './project.js';

export interface CheckArguments extends Paging { against?: string; checkpoint?: boolean }

const MAX_NOTES = 15;
const MAX_PAGES = 12;
const MAX_TESTS = 10;

export async function checkAnswer(project: Project, session: string, { against, checkpoint = false, limit: size = 25, offset: from = 0 }: CheckArguments): Promise<string> {
  const { index } = project;
  const { state: before, name, missing } = await earlierState(project, session, against?.trim());
  const skip = await generatedFiles(index, before);
  const { changed, added, removed, problems, notes, older, callers, tests: broken } = checkEdit(index, before, skip);
  const { places } = findChangedCode(index, before.declarations, skip);
  if (checkpoint) keepCheckpoint(project, session);
  const again = checkpoint ? ['', 'Checkpoint set. Later checks compare with the project as it is now, until this server restarts.'] : [];
  const first = missing ? [`${missing} Compared with ${name} instead.`, ''] : [];
  const files = [...changed, ...added, ...removed];
  if (!files.length && !problems.length && !notes.length) return [...first, `No scanned source file differs from ${name}.`, ...again].join('\n');

  const page = problems.slice(from, from + size);
  // Code that calls something the edit removed is broken too, although nobody edited it.
  const { pages, around, tests } = findImpact(index, [...places, ...callers]);
  const run = [...new Set([...broken, ...tests.map((file) => file.path)])];
  const look = [...new Set([
    ...pages.map(({ route }) => route.path),
    ...around.filter((item) => item.pages.length).map(({ route, pages: below }) => `${count(below.length, 'page')} below the ${route.kind} at ${route.path}`),
  ])];
  return [
    ...first,
    problems.length ? `${count(problems.length, 'problem')} from your edit${pageNote(page.length, problems.length, from)}` : 'No problems found in your edit.',
    ...page.map(({ place, text }, at) => `${from + at + 1}. ${place ? `${place}  ` : ''}${text.replaceAll('\n', '\n   ')}`),
    ...(notes.length ? ['', 'Also changed', ...notes.slice(0, MAX_NOTES), ...(notes.length > MAX_NOTES ? [`${notes.length - MAX_NOTES} more.`] : [])] : []),
    '',
    ...(look.length ? [`Look at: ${some(look, MAX_PAGES)}${look.length > MAX_PAGES ? '. impact lists them all' : ''}`] : []),
    ...(run.length ? [`Run: ${some(run, MAX_TESTS)}`] : []),
    'Not checked: types. Run the type check too.',
    `Compared with ${name}: ${[
      ...(changed.length ? [`changed ${some(changed, 5)}`] : []), ...(added.length ? [`added ${some(added, 5)}`] : []), ...(removed.length ? [`removed ${some(removed, 5)}`] : []),
    ].join('; ') || 'no scanned file differs'}.`,
    ...(older ? [`${count(older, 'similar problem')} ${older === 1 ? 'was' : 'were'} there before your edit.`] : []),
    ...again,
  ].join('\n');
}
