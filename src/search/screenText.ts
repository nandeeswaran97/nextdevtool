/** A text as it is seen on screen, ready to be compared with the texts in the source. */
export interface ScreenQuery {
  text: string;
  /** Longest run of letters or digits, which any text that contains the query holds. */
  word: string;
}

/**
 * `whole`: the same text. `filled`: the same once its placeholders have a value. `part`: the text contains
 * the query. `inside`: the query contains the text, as when a sentence is put together from pieces.
 */
export type Fit = 'whole' | 'filled' | 'part' | 'inside';
/** The closest fit first. */
export const CLOSENESS: readonly Fit[] = ['whole', 'filled', 'part', 'inside'];

const GAP = '\0';
const PLACEHOLDER = /\{\{[^{}]*\}\}|\$t\([^()]*\)|\{[^{}]*\}|%\{\w+\}|%(?:\d+\$)?[sd]/g;
const TAG = /<\/?[\w-]+(?:\s[^<>]*)?\/?>/g;
/** Letters that stand between spaces, unlike those of Chinese, Japanese or Thai. */
const SPACED = /[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}\p{N}]/u;

function plain(value: string): string {
  return value.replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\u2026/g, '...').replace(/\s+/g, ' ').trim().toLowerCase();
}

/** Punctuation at the end is often added next to a text, as in `{t('email')}:`. */
const withoutEnd = (text: string) => text.replace(/[\s:.!?*]+$/, '') || text;

export function readScreenQuery(value: string): ScreenQuery {
  const text = plain(value);
  const words = text.match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
  return { text, word: words.reduce((longest, word) => word.length > longest.length ? word : longest, '') };
}

/** Compare a text from the source, which can hold placeholders and tags, with the query. */
export function fitText(query: ScreenQuery, value: string): Fit | undefined {
  const gaps = /[{%$]/.test(value);
  if (!gaps && !value.toLowerCase().includes(query.word)) return undefined;
  const text = withGaps(value, gaps);
  if (withoutEnd(text) === withoutEnd(query.text)) return 'whole';
  if (text.includes(GAP) && fills(text, query.text)) return 'filled';
  return holds(text, query.text) ? 'part' : undefined;
}

/** The texts that the query contains. They are looked for only when nothing else fits. */
export function isInside(query: ScreenQuery, value: string): boolean {
  if (value.length > query.text.length * 2) return false;
  const text = withoutEnd(withGaps(value, /[{%$]/.test(value)).replaceAll(GAP, ' ').replace(/\s+/g, ' ').trim());
  return text.length >= 8 && text.length * 3 >= query.text.length && /\S\s+\S/.test(text) && holds(query.text, text);
}

function withGaps(value: string, gaps: boolean): string {
  let text = value;
  if (gaps) {
    // `{count, plural, one {# day} other {# days}}` is read from the inside out.
    for (let before = ''; before !== text;) {
      before = text;
      text = text.replace(PLACEHOLDER, GAP);
    }
  }
  return plain(text.includes('<') ? text.replace(TAG, '') : text);
}

/** True when the query is the text with something written in each gap. */
function fills(text: string, query: string): boolean {
  const pieces = withoutEnd(text).split(GAP);
  const letters = pieces.join('').replace(/[^\p{L}\p{N}]/gu, '').length;
  // `{first} {last}` fits everything.
  if (letters < 3 || letters * 3 < query.replace(/[^\p{L}\p{N}]/gu, '').length) return false;
  const source = pieces.map((piece) => piece.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*?');
  return new RegExp(`^${source}[\\s:.!?*]*$`, 'su').test(query);
}

/** True when `part` stands in the text as whole words. */
function holds(text: string, part: string): boolean {
  if (!part) return false;
  for (let at = text.indexOf(part); at !== -1; at = text.indexOf(part, at + 1)) {
    const joined = (a: string | undefined, b: string | undefined) => a !== undefined && b !== undefined && SPACED.test(a) && SPACED.test(b);
    if (!joined(text[at - 1], part[0]) && !joined(part.at(-1), text[at + part.length])) return true;
  }
  return false;
}
