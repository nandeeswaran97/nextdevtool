import { TEST_FILE } from '../analyzer/clientModules.js';
import type { CodeIndex, IndexedFile, Reference } from '../search/codeIndex.js';
import type { Definition, Token } from '../search/fileIndex.js';
import { ownerOf } from '../search/impact.js';
import { keyOf, linkProcedures } from '../search/procedures.js';
import { findDefinitions, functionName, originOf, packageReferences, referencesTo, SearchError } from '../search/search.js';
import { count, lineText, pageNote, placeOf, some, type Paging } from './format.js';

export interface FindArguments extends Paging { name: string; file?: string }

const MAX_USES = 50;
const MOCK_FILE = /(?:^|[/._-])mocks?(?:[/._-]|$)|(?:^|\/)tests?\//i;

export function findAnswer(index: CodeIndex, args: FindArguments): string {
  const places = findDefinitions(index, args.name, args.file);
  if (!places.length) return packageUses(index, args);
  // A mock in a test or a key of an object is rarely what is meant when files import the name from a package.
  const minor = places.every(({ file, definition }) => !definition.topLevel || TEST_FILE.test(file.appPath) || MOCK_FILE.test(file.appPath));
  if (minor && !args.file && packageReferences(index, args.name).size) {
    return `${packageUses(index, args)}\n\nAlso declared in tests, mocks or inside other code: ${some([...new Set(places.map(({ file }) => file.path))], 5)}. Pass file for the uses of one.`;
  }
  if (places.length > 1) {
    const rows = places.slice(0, 15).map((place) =>
      `${placeOf(place.file, place.definition.start)}  ${place.definition.kind}  ${count(referencesTo(index, place).filter(({ token }) => token.role !== 'import').length, 'use')}`);
    const sameFile = places.every((place) => place.file === places[0]!.file);
    return [
      `${places.length} declarations are named ${args.name}. ${sameFile ? 'They are in one file, so read them there.' : 'Pass file for the uses of one.'}`,
      ...rows,
      ...(places.length > rows.length ? [`${places.length - rows.length} more are not shown.`] : []),
    ].join('\n');
  }
  const place = places[0]!;
  const { definition, file } = place;
  const found = referencesTo(index, place);
  const heading = `${args.name}  ${definition.kind}  ${placeOf(file, definition.start)}`;
  return [
    printUses(heading, found, args),
    ...(definition.member && !definition.procedure ? ['', 'Uses are matched by member name, so another object with the same key can appear.'] : []),
    ...procedureUses(index, found),
  ].join('\n');
}

/** Client calls to the tRPC procedures that use a handler. */
function procedureUses(index: CodeIndex, found: readonly Reference[]): string[] {
  const { uses } = linkProcedures(index);
  const lines: string[] = [];
  const seen = new Set<Definition>();
  for (const { file, token } of found) {
    const owner = ownerOf(file)(token.start);
    if (!owner?.procedure || seen.has(owner)) continue;
    seen.add(owner);
    const calls = uses.get(keyOf(originOf({ file, definition: owner }))) ?? [];
    lines.push('', `It runs in the tRPC procedure ${owner.name}, ${calls.length ? `called from ${count(calls.length, 'place')}` : 'and no client call to that was found'}`,
      ...calls.slice(0, 15).map(({ file: caller, call }) => `${placeOf(caller, call.start)}  ${call.name}()`), ...(calls.length > 15 ? [`${calls.length - 15} more.`] : []));
  }
  return lines;
}

function packageUses(index: CodeIndex, args: FindArguments): string {
  if (args.file) throw new SearchError(`${args.name} is not declared in ${args.file}.`);
  const packages = packageReferences(index, args.name);
  if (!packages.size) throw new SearchError(`Nothing in the scanned files declares or imports ${args.name}. Names are case-sensitive here.`);
  const names = [...packages.keys()].sort();
  return printUses(`${args.name}  from ${names.join(', ')}`, names.flatMap((name) => packages.get(name)!), args);
}

function printUses(heading: string, found: readonly Reference[], { limit = MAX_USES, offset: from = 0 }: Paging): string {
  const uses = found.filter(({ token }) => token.role !== 'import')
    .sort((a, b) => Number(a.token.role === 'type') - Number(b.token.role === 'type') || (a.file.path < b.file.path ? -1 : a.file.path > b.file.path ? 1 : a.token.start - b.token.start));
  const byFile = new Map<IndexedFile, Token[]>();
  for (const { file, token } of uses) if (TEST_FILE.test(file.appPath)) byFile.set(file, [...byFile.get(file) ?? [], token]);
  const inTests = [...byFile.values()].reduce((sum, tokens) => sum + tokens.length, 0);
  const code = uses.filter(({ file }) => !byFile.has(file));
  const page = code.slice(from, from + limit);
  const files = new Set(uses.map(({ file }) => file));
  const passed = [...new Set(found.filter(({ file, token }) => token.role === 'import' && !files.has(file)).map(({ file }) => file.path))];
  const lines = [heading, uses.length ? `${count(uses.length, 'use')} in ${count(files.size, 'file')}${inTests ? `, ${inTests === uses.length ? 'all' : inTests} of them in ${count(byFile.size, 'test')}` : ''}.${code.length === page.length ? '' : `${pageNote(page.length, code.length, from).slice(1)}.`}` : 'No uses found.'];
  if (page.length) {
    lines.push('', ...page.map(({ file, token }) => {
      const around = functionName(token.scope);
      return `${placeOf(file, token.start)}  ${around ? `in ${around}  ` : ''}${token.role === 'type' ? 'type  ' : ''}${element(file, token) ?? lineText(file, token.start)}`;
    }));
  }
  if (inTests) {
    lines.push('', 'Tests', ...[...byFile].slice(0, MAX_USES).map(([file, tokens]) => `${file.path}:${[...new Set(tokens.map((token) => file.lineAt(token.start)))].join(', ')}`));
    if (byFile.size > MAX_USES) lines.push(`${byFile.size - MAX_USES} more tests.`);
  }
  if (passed.length) lines.push('', `Imported or passed on without another use in: ${some(passed, 10)}`);
  return lines.join('\n');
}

/** `<TopBanner text actions variant>`: an element with the names of its props. */
function element(file: IndexedFile, token: Token): string | undefined {
  if (token.detail !== 'element') return undefined;
  const open = file.source.lastIndexOf('<', token.start);
  const props = file.tokens.filter((item) => item.detail === 'prop' && item.scope?.kind === 'element' && item.scope.start === open).map((item) => item.name);
  const name = /^[\w$.]+/.exec(file.source.slice(open + 1))?.[0] ?? token.name;
  return `<${[name, ...props].join(' ')}>`;
}
