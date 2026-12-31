import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, truncate, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { discoverWorkspace } from '../dist/analyzer/workspace.js';
import { CodeTools } from '../dist/mcp/codeTools.js';
import { CodeIndex } from '../dist/search/codeIndex.js';
import { SavedIndex } from '../dist/search/savedIndex.js';

const write = async (root, file, content) => {
  await mkdir(path.dirname(path.join(root, file)), { recursive: true });
  await writeFile(path.join(root, file), content);
};

const FILES = {
  'package.json': JSON.stringify({ name: 'shop', dependencies: { next: '16.0.1' } }),
  'tsconfig.json': JSON.stringify({ compilerOptions: { paths: { '@/*': ['./*'] } } }),
  'app/page.tsx': "import { Card } from '@/components/card';\nexport default function Home() { return <Card title=\"Hello\" />; }",
  'app/users/page.tsx': "import * as UI from '@/components/card';\nconst Late = () => import('@/lib/late').then((mod) => mod.late);\nexport default function Users() { return <UI.Card title={Late} />; }",
  'app/api/users/route.ts': 'export async function GET() { return Response.json(process.env.SECRET_KEY); }',
  'components/card/index.tsx': "'use client';\nexport function Card({ title }) { fetch('/api/users', { method: 'GET' }); return <h1>{title}</h1>; }",
  'components/old/card.tsx': "export function Card() { return null; }",
  'lib/late.ts': 'export const late = 1;',
  'lib/late.test.ts': "import { late } from './late';\nlate.toFixed();",
  'lib/broken.ts': 'export const = 1;',
};

async function setUp(t) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'nextdevtool-saved-')));
  const project = path.join(root, 'project');
  const cache = path.join(root, 'cache');
  const before = { cache: process.env.NEXTDEVTOOL_CACHE, directory: process.env.NEXTDEVTOOL_CACHE_DIR };
  process.env.NEXTDEVTOOL_CACHE = 'on';
  process.env.NEXTDEVTOOL_CACHE_DIR = cache;
  t.after(async () => {
    process.env.NEXTDEVTOOL_CACHE = before.cache ?? 'off';
    if (before.directory === undefined) delete process.env.NEXTDEVTOOL_CACHE_DIR;
    else process.env.NEXTDEVTOOL_CACHE_DIR = before.directory;
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  for (const [file, content] of Object.entries(FILES)) await write(project, file, content);
  return { project, cache };
}

const open = async (project) => {
  const index = new CodeIndex(project, await discoverWorkspace(project), project);
  await index.refresh();
  clearTimeout(index.saving);
  return index;
};
const save = (index) => index.saved.save([...index.files.keys()]);
const indexFiles = async (cache) => (await readdir(cache)).filter((name) => name.endsWith('.idx')).map((name) => path.join(cache, name));

/** Everything an answer is made from. `lineAt` is a function, so its result stands for it. */
const contentsOf = (index) => {
  const { scan: _scan, generatedAt: _at, ...snapshot } = index.snapshot;
  const files = [...index.files.values()].map(({ lineAt, ...file }) => ({
    ...file,
    lines: file.tokens.map((token) => lineAt(token.start)),
    targets: file.imports.map((item) => index.target(file.absolutePath, item.specifier)),
    routes: index.routesOf(file.absolutePath).map((route) => route.file),
  }));
  return { snapshot, files };
};

async function withoutCache(project) {
  process.env.NEXTDEVTOOL_CACHE = 'off';
  const index = await open(project);
  process.env.NEXTDEVTOOL_CACHE = 'on';
  return index;
}

/** How many of the files are taken from the saved index. */
async function reused(project) {
  const get = SavedIndex.prototype.get;
  let count = 0;
  SavedIndex.prototype.get = function counted(...args) {
    const found = get.apply(this, args);
    if (found) count += 1;
    return found;
  };
  try {
    return { index: await open(project), count };
  } finally {
    SavedIndex.prototype.get = get;
  }
}

test('a start from a saved index knows the same as a full scan, also after changes', async (t) => {
  const { project, cache } = await setUp(t);
  const first = await open(project);
  assert.equal(await save(first), true);
  const total = first.files.size;
  const [file] = await indexFiles(cache);
  if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600);

  const same = async (expected, step) => {
    const { index, count } = await reused(project);
    assert.equal(count, expected, `${step}: files reused`);
    assert.deepEqual(contentsOf(index), contentsOf(await withoutCache(project)), step);
  };
  await same(total, 'nothing changed');

  const card = path.join(project, 'components/card/index.tsx');
  const { atime, mtime } = await stat(card);
  await writeFile(card, FILES['components/card/index.tsx'].replace('<h1>{title}</h1>', '<h2>{title}</h2>'));
  await utimes(card, atime, mtime);
  await same(total - 1, 'an edit that keeps the size and time');

  await write(project, 'components/card.tsx', 'export const Card = () => null;');
  await same(total - 1, 'a new file that takes over an import');

  await write(project, 'tsconfig.json', JSON.stringify({ compilerOptions: { paths: { '@/components/*': ['./components/old/*'], '@/*': ['./*'] } } }));
  await same(total - 1, 'a changed path alias');

  await rm(path.join(project, 'lib/late.ts'));
  await same(total - 2, 'a deleted file');
});

test('a damaged or cut-off index is read again', async (t) => {
  const { project, cache } = await setUp(t);
  await save(await open(project));
  const full = contentsOf(await withoutCache(project));
  const [file] = await indexFiles(cache);
  const good = await readFile(file);

  const damaged = Buffer.from(good);
  damaged[100] ^= 0xff;
  await writeFile(file, damaged);
  const one = await reused(project);
  assert.equal(one.count, one.index.files.size - 1);
  assert.deepEqual(contentsOf(one.index), full);

  for (const length of [good.length - 10, 5, 0]) {
    await writeFile(file, good);
    await truncate(file, length);
    const { index, count } = await reused(project);
    assert.equal(count, 0);
    assert.deepEqual(contentsOf(index), full);
  }
  assert.equal(await save(await open(project)), true);
  assert.equal((await reused(project)).count, one.index.files.size);
});

test('the server saves after an answer, and not again for a small edit', async (t) => {
  const { project, cache } = await setUp(t);
  for (let at = 0; at < 30; at += 1) await write(project, `lib/more-${at}.ts`, `export const more${at} = ${at};`);
  const tools = new CodeTools({ directory: project, displayRoot: project });
  await tools.call('impact', { name: 'Card' });
  const deadline = Date.now() + 20_000;
  let files = [];
  while (!files.length && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    files = await indexFiles(cache).catch(() => []);
  }
  assert.equal(files.length, 1);
  assert.deepEqual((await readdir(project)).sort(), ['app', 'components', 'lib', 'package.json', 'tsconfig.json']);

  await write(project, 'lib/more-1.ts', 'export const more1 = "one";');
  const index = await open(project);
  assert.equal(await save(index), false);
  for (let at = 0; at < 5; at += 1) await write(project, `lib/more-${at}.ts`, `export const more${at} = "changed";`);
  await index.refresh();
  clearTimeout(index.saving);
  assert.equal(await save(index), true);
  assert.equal((await reused(project)).count, index.files.size);
});

test('indexes that are no longer used are deleted, and other files are kept', async (t) => {
  const { project, cache } = await setUp(t);
  await mkdir(cache, { recursive: true });
  const id = '0123456789abcdef';
  const old = new Date(Date.now() - 15 * 86_400_000);
  const names = { unused: `web-${id}-${id}.idx`, stopped: `web-${id}-${id}.idx.42`, other: 'notes.idx' };
  for (const name of Object.values(names)) {
    await writeFile(path.join(cache, name), '');
    await utimes(path.join(cache, name), old, old);
  }
  await writeFile(path.join(cache, `api-${id}-${id}.idx`), '');
  await save(await open(project));
  const left = await readdir(cache);
  assert.equal(left.includes(names.unused), false);
  assert.equal(left.includes(names.stopped), false);
  assert.equal(left.includes(names.other), true);
  assert.equal(left.includes(`api-${id}-${id}.idx`), true);
  assert.equal(left.length, 3);
});

test('nothing is saved when it is turned off, and a folder that cannot be written does no harm', async (t) => {
  const { project, cache } = await setUp(t);
  const index = await withoutCache(project);
  assert.equal(index.saved, undefined);
  await assert.rejects(access(cache));

  await writeFile(cache, 'a file, not a folder');
  const blocked = await open(project);
  await assert.rejects(save(blocked));
  assert.deepEqual(contentsOf(blocked), contentsOf(index));
});
