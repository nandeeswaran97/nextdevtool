import fs from 'node:fs/promises';
import path from 'node:path';
import { glob } from 'glob';
import { parseSync } from 'oxc-parser';
import { indexSourceLines } from '../analyzer/sourceLines.js';
import { CLOSENESS, fitText, isInside, type Fit, type ScreenQuery } from './screenText.js';

/** A text in a translation file. */
export interface Message {
  file: string;
  /** Key path in the file, such as `settings.save`. */
  key: string;
  value: string;
  fit: Fit;
  /** File name that i18next uses as a namespace, unless the file is named after its language. */
  namespace?: string;
  locale: string;
}

const FOLDER = /^(?:messages|locales?|langs?|languages?|translations?|i18n|dictionaries|dictionary|intl)$/i;
const LOCALE = /^[a-z]{2,3}(?:[-_](?:[A-Za-z]{2,4}|\d{3}))*$/;
const MAX_FILE_SIZE = 5_000_000;
const AT_ONCE = 8;

const isEnglish = (locale: string) => /^en(?:[-_]|$)/i.test(locale);

interface TranslationFile { file: string; locale: string; namespace?: string }

/** Translation files in some folders: those under a folder such as `messages`, in a file or folder named after a language. */
async function listFiles(folders: readonly string[]): Promise<TranslationFile[]> {
  const listed = await Promise.all(folders.map((cwd) => glob('**/*.{json,ts,js,mjs}', {
    cwd, absolute: true, nodir: true, ignore: ['**/node_modules/**', '**/.*/**', '**/dist/**', '**/out/**', '**/coverage/**', '**/*.d.ts'],
  }).then((files) => files.map((file) => ({ file, parts: path.relative(cwd, file).split(path.sep) })))));
  const found = new Map<string, TranslationFile>();
  for (const { file, parts } of listed.flat()) {
    const folder = parts.findIndex((part) => FOLDER.test(part));
    if (folder === -1 || folder === parts.length - 1) continue;
    const base = parts.at(-1)!.replace(/\.\w+$/, '');
    const names = [...parts.slice(folder + 1, -1), ...base.split('.')];
    const locale = names.find((name) => LOCALE.test(name));
    if (!locale) continue;
    const namespace = [...parts.slice(folder + 1, -1), base].filter((name) => name !== locale).join('/').replace(`.${locale}`, '').replace(`${locale}.`, '');
    found.set(file, { file, locale, ...(namespace ? { namespace } : {}) });
  }
  // English first, because most projects are written in it.
  const rank = ({ locale }: TranslationFile) => isEnglish(locale) ? locale.length : 100;
  return [...found.values()].sort((a, b) => rank(a) - rank(b) || (a.file < b.file ? -1 : 1));
}

/**
 * Texts of the translation files that fit a query, the closest kind of fit only.
 * Other languages are left out when English fits as well: "Email" is also what Spanish shows for "Email address".
 * The files are read on each call and not kept: the texts of 40 languages would take more memory than the code.
 */
export async function findMessages(folders: readonly string[], query: ScreenQuery): Promise<Message[]> {
  const files = await listFiles(folders);
  const english = closest(await readMessages(files.filter(({ locale }) => isEnglish(locale)), query));
  if (english[0]?.fit === 'whole') return english;
  const others = closest(await readMessages(files.filter(({ locale }) => !isEnglish(locale)), query));
  return !others.length || (english.length && CLOSENESS.indexOf(english[0]!.fit) <= CLOSENESS.indexOf(others[0]!.fit)) ? english : others;
}

function closest(messages: readonly Message[]): Message[] {
  const best = CLOSENESS.find((fit) => messages.some((message) => message.fit === fit));
  return messages.filter((message) => message.fit === best);
}

async function readMessages(files: readonly TranslationFile[], query: ScreenQuery): Promise<Message[]> {
  const found: Message[] = [];
  for (let from = 0; from < files.length; from += AT_ONCE) {
    const batch = files.slice(from, from + AT_ONCE);
    const sources = await Promise.all(batch.map(({ file }) => readSmall(file)));
    for (const [at, item] of batch.entries()) {
      const source = sources[at];
      if (source === undefined) continue;
      for (const [key, value] of readEntries(item.file, source)) {
        const fit = fitText(query, value) ?? (isInside(query, value) ? 'inside' : undefined);
        if (fit) found.push({ ...item, key, value, fit });
      }
    }
  }
  return found;
}

/** Line of a key in its file. */
export async function lineOfKey({ file, key }: Message): Promise<number | undefined> {
  const source = await readSmall(file);
  const start = source === undefined ? undefined : parseEntries(file, source).find((entry) => entry.key === key)?.start;
  return start === undefined ? undefined : indexSourceLines(source!)(start);
}

async function readSmall(file: string): Promise<string | undefined> {
  const stat = await fs.stat(file).catch(() => null);
  if (!stat || stat.size > MAX_FILE_SIZE) return undefined;
  return (await fs.readFile(file, 'utf8').catch(() => undefined))?.replace(/^\uFEFF/, '');
}

function readEntries(file: string, source: string): [key: string, value: string][] {
  if (!file.endsWith('.json')) return parseEntries(file, source).map(({ key, value }) => [key, value]);
  const entries: [string, string][] = [];
  try {
    collect(JSON.parse(source), '', entries);
  } catch {
    // A file that is not valid JSON, such as one being saved, has no texts to offer.
  }
  return entries;
}

function collect(value: unknown, key: string, into: [string, string][]): void {
  if (typeof value === 'string') into.push([key, value]);
  else if (value && typeof value === 'object') {
    for (const [name, item] of Object.entries(value)) collect(item, key ? `${key}.${name}` : name, into);
  }
}

interface Entry { key: string; value: string; start: number }
type Node = { type: string; start: number; [key: string]: unknown };

/** Entries with their place, from the objects at the top of a file. */
function parseEntries(file: string, source: string): Entry[] {
  const json = file.endsWith('.json');
  const { program } = parseSync(json ? `${file}.js` : file, json ? `(${source}\n)` : source);
  const entries: Entry[] = [];
  const read = (value: unknown, key: string, start: number): void => {
    const node = value as Node | null | undefined;
    if (!node) return;
    if (node.type === 'ObjectExpression') {
      for (const item of node.properties as Node[]) {
        const name = item.type === 'Property' && !item.computed ? item.key as Node : undefined;
        if (name) read(item.value, `${key ? `${key}.` : ''}${String(name.name ?? name.value)}`, name.start);
      }
    } else if (node.type === 'ArrayExpression') (node.elements as Node[]).forEach((item, at) => read(item, `${key ? `${key}.` : ''}${at}`, item?.start));
    else if (node.type === 'Literal' && typeof node.value === 'string') entries.push({ key, value: node.value, start: json ? start - 1 : start });
    else if (node.type === 'TemplateLiteral') {
      const quasis = node.quasis as { value: { cooked?: string | null } }[];
      if (quasis.length === 1) entries.push({ key, value: quasis[0]!.value.cooked ?? '', start });
    } else if (/^(?:TS(?:As|Satisfies)Expression|ParenthesizedExpression)$/.test(node.type)) read(node.expression, key, start);
    // `defineLocale({ ... })`
    else if (node.type === 'CallExpression' && !key) read((node.arguments as Node[]).find((item) => item.type === 'ObjectExpression'), key, start);
  };
  for (const statement of program.body as unknown as Node[]) {
    const node = (/^Export/.test(statement.type) ? statement.declaration : statement) as Node | null | undefined;
    if (json && node?.type === 'ExpressionStatement') read(node.expression, '', node.start);
    else if (node?.type === 'VariableDeclaration') for (const item of node.declarations as Node[]) read(item.init, '', item.start);
    else if (statement.type === 'ExportDefaultDeclaration') read(node, '', statement.start);
  }
  return entries;
}
