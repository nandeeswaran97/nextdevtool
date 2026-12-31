import { TEST_FILE } from '../analyzer/clientModules.js';
import type { CodeIndex, IndexedFile } from './codeIndex.js';
import type { Token } from './fileIndex.js';
import type { Message } from './translations.js';

export interface MessageUse {
  start: number;
  file: IndexedFile;
  /** The key is written in a place that may hand it to a translation, or is put together at runtime. */
  unsure?: true;
}

/** `const t = useTranslations('settings')` and `const { t } = useTranslation('common')`. */
const TRANSLATOR = /(?:const|let|var)\s+([\w$]+|\{[^}=]*\})\s*=\s*(?:await\s+)?(?:[\w$]+\.)?(useTranslations?|getTranslations?|useScopedI18n|getScopedI18n|getFixedT|useI18n|getI18n)\s*(?:<[^>()]*>)?\(([^)]*)\)/g;
/** Functions that take a key and return its text. */
const TRANSLATES = /^(?:t|\$t|_|__|translate|formatMessage)$/;
/** Names that a project gives to the object with its texts, or to the text functions that are made from it. */
const DICTIONARY = /^(?:dict\w*|messages|translations?|i18n|strings)$/i;
/** Short names count only when they are imported from the texts, as in `import { m } from './paraglide/messages'`. */
const MESSAGE_MODULE = /paraglide|messages|i18n|locales?|translations?/i;
/** Values that are never a key to translate. */
const NOT_A_KEY = /^(?:key|type|==|className=|class=|id=|href=|src=|name=|value=|key=|htmlFor=|data-.*)$/;
/** Properties that often hold a key, as in `{ name: 'bookings', href: '/bookings' }` with `t(item.name)` elsewhere. */
const LABEL = /^(?:name|label|title|text|heading|description|\w+Key):$/;
const PLURAL = /_(?:zero|one|two|few|many|other)$/;

interface Translator { name: string; start: number; prefix?: string }

/** Where the code shows each message. */
export function findMessageUses(index: CodeIndex, messages: readonly Message[]): Map<Message, MessageUse[]> {
  const found = new Map<Message, MessageUse[]>(messages.map((message) => [message, []]));
  const wanted = new Map<string, { message: Message; key: string }[]>();
  const keys: { message: Message; key: string }[] = [];
  for (const message of messages) {
    // i18next picks the plural form of `day` from `day_one` and `day_other`.
    for (const key of new Set([message.key, message.key.replace(PLURAL, '')])) {
      keys.push({ message, key });
      const parts = key.split('.');
      const names = new Set([key, ...parts.map((_, at) => parts.slice(at).join('.')), ...(message.namespace ? [`${message.namespace}:${key}`, `${message.namespace}.${key}`] : [])]);
      for (const name of names) wanted.set(name, [...wanted.get(name) ?? [], { message, key }]);
    }
  }
  const add = (message: Message, use: MessageUse) => {
    const list = found.get(message)!;
    const known = list.find((item) => item.file === use.file && item.start === use.start);
    if (!known) list.push(use);
    else if (!use.unsure) delete known.unsure;
  };
  for (const file of index.files.values()) {
    if (TEST_FILE.test(file.appPath)) continue;
    let translators: Translator[] | undefined;
    for (const token of file.tokens) {
      if (token.role === 'string') {
        const candidates = wanted.get(token.name);
        if (candidates) {
          translators ??= findTranslators(file);
          for (const item of candidates) {
            const use = readUse(file, token, item.message, item.key, translators);
            if (use) add(item.message, { file, start: token.start, ...(use === 'unsure' ? { unsure: true } : {}) });
          }
        } else if (token.name.includes('{') && token.detail?.endsWith('(')) {
          translators ??= findTranslators(file);
          const translator = translatorOf(token, translators);
          if (!translator) continue;
          const fits = keyPattern(translator.prefix ? `${translator.prefix}.${token.name}` : token.name);
          if (fits) for (const { message, key } of keys) if (fits.test(key)) add(message, { file, start: token.start, unsure: true });
        }
      } else if (token.role === 'usage' && token.binding === 'member') {
        for (const { message, key } of wanted.get(token.name) ?? []) if (readsMessage(file, token, message, key)) add(message, { file, start: token.start });
      }
    }
  }
  return found;
}

function findTranslators(file: IndexedFile): Translator[] {
  return [...file.source.matchAll(TRANSLATOR)].flatMap(([, names, hook, args], at, all) => {
    const start = all[at]!.index;
    const named = /\b(?:namespace|keyPrefix)\s*:\s*['"`]([^'"`]+)['"`]/.exec(args!)?.[1];
    const first = /^\s*['"`]([^'"`]+)['"`]/.exec(args!)?.[1];
    // useTranslation() of i18next takes the name of a file, the others the start of the key.
    const prefix = named ?? (/^(?:useTranslation|getFixedT)$/.test(hook!) ? undefined : first);
    const list = names!.startsWith('{') ? names!.slice(1, -1).split(',').map((item) => item.split(':').pop()!.trim()) : [names!];
    return list.filter((name) => name).map((name) => ({ name, start, ...(prefix ? { prefix } : {}) }));
  });
}

/** The translation function that a string is passed to. */
function translatorOf(token: Token, translators: readonly Translator[]): { prefix?: string } | undefined {
  const parts = token.detail!.slice(0, -1).split('.');
  const declared = translators.filter((item) => item.name === parts[0] && item.start < token.start).at(-1);
  if (declared) return declared;
  return TRANSLATES.test(parts.at(-1)!) || TRANSLATES.test(parts[0]!) ? {} : undefined;
}

function readUse(file: IndexedFile, token: Token, message: Message, key: string, translators: readonly Translator[]): 'sure' | 'unsure' | undefined {
  const { name, detail = '' } = token;
  const full = message.namespace ? [key, `${message.namespace}:${key}`, `${message.namespace}.${key}`] : [key];
  if (detail.endsWith('(')) {
    const translator = translatorOf(token, translators);
    if (translator?.prefix) return full.includes(`${translator.prefix}.${name}`) ? 'sure' : undefined;
    // `t` can come from a parent that has picked a part of the messages.
    if (translator) return full.includes(name) ? 'sure' : 'unsure';
  }
  if (!full.includes(name)) return undefined;
  if (detail === 'i18nKey=' || (detail === 'id=' && /^Formatted/.test(token.scope?.name ?? '')) || (detail === 'id:' && /formatMessage\(\s*\{[^}]*$/.test(before(file, token)))) return 'sure';
  // A word such as `name` is written for many reasons. `danger_zone` is not.
  return LABEL.test(detail) || (!NOT_A_KEY.test(detail) && /[\s._:-]|[a-z][A-Z]/.test(name)) ? 'unsure' : undefined;
}

/** `dict.settings.save`, where `dict` is an object with the texts. */
function readsMessage(file: IndexedFile, token: Token, message: Message, key: string): boolean {
  const chain = /([\w$]+(?:\s*\??\.\s*[\w$]+)*)\s*\??\.\s*$/.exec(before(file, token))?.[1]?.split(/[\s?.]+/);
  if (!chain) return false;
  const imported = file.imports.some((item) => item.local === chain[0] && MESSAGE_MODULE.test(item.specifier));
  const root = imported ? 0 : chain.findIndex((name) => DICTIONARY.test(name));
  if (root === -1) return false;
  const rest = [...chain.slice(root + 1), token.name].join('.');
  return rest === key || rest === `${message.namespace}.${key}` || (chain.length > root + 1 && key.endsWith(`.${rest}`)) || (/^dict/i.test(chain[root]!) && key.endsWith(`.${rest}`));
}

const before = (file: IndexedFile, token: Token) => file.source.slice(Math.max(0, token.start - 160), token.start);

/** `{name}_placeholder` as a test for the keys it can become. */
function keyPattern(name: string): RegExp | undefined {
  const pieces = name.split(/\{[^{}]*\}/);
  if (pieces.join('').replace(/[^\p{L}\p{N}]/gu, '').length < 4) return undefined;
  return new RegExp(`^${pieces.map((piece) => piece.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.+')}$`, 'u');
}
