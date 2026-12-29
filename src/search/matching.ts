/** `userCard2` and `user-card` as lower-case words. */
export function splitWords(value: string): string[] {
  return value
    .replace(/([a-z\d])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^\p{L}\p{N}$]+/u)
    .filter(Boolean);
}

/** A path filter: `*` and `**` as in a glob, otherwise any part of the path. */
export function pathFilter(pattern: string): (file: string) => boolean {
  const wanted = pattern.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!wanted.includes('*')) return (file) => file.toLowerCase().includes(wanted.toLowerCase());
  const source = wanted.split(/(\*\*\/|\*\*|\*)/).map((part) =>
    part === '**/' ? '(?:.*/)?' : part === '**' ? '.*' : part === '*' ? '[^/]*' : part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('');
  const expression = new RegExp(`(?:^|/)${source}$`, 'i');
  return (file) => expression.test(file);
}

/** Letters to add, remove or change to turn one text into the other. */
export function editDistance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const next = [i];
    for (let j = 1; j <= b.length; j += 1) {
      next.push(Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1)));
    }
    row = next;
  }
  return row[b.length]!;
}
