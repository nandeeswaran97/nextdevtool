import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { access, mkdir, mkdtemp, readdir, readFile, realpath, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { CodeTools } from '../dist/mcp/codeTools.js';
import { NoteStore } from '../dist/memory/store.js';
import { startVisualizerServer } from '../dist/server/index.js';

const FILES = {
  'package.json': JSON.stringify({ name: 'shop', dependencies: { next: '16.0.1' } }),
  'app/checkout/page.tsx': "import { PayButton } from '../../components/pay-button';\nexport default function CheckoutPage() { return <PayButton />; }\n",
  'app/about/page.tsx': 'export default function AboutPage() { return <p>About</p>; }\n',
  'app/globals.css': 'body { margin: 0; }\n',
  'components/pay-button.tsx': "'use client';\nimport { placeOrder } from '../lib/actions';\nexport function PayButton() { return <button onClick={() => placeOrder('a')}>Pay</button>; }\n",
  'app/api/pay/route.ts': "import { charge } from '../../../lib/charge';\nexport async function POST() { return Response.json(charge()); }\n",
  'lib/charge.ts': 'export function charge() { return 1; }\nexport function refund() { return 2; }\n',
  'lib/actions.ts': "'use server';\nexport async function placeOrder(id: string) {\n  return { id };\n}\nexport async function cancelOrder() { return null; }\n",
  '.env.local': 'KEY=1\n',
};

async function project(t) {
  // The command line resolves links and short Windows names in the same way.
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'nextdevtool-notes-')));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const write = async (file, content) => {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), content);
  };
  for (const [file, content] of Object.entries(FILES)) await write(file, content);
  const tools = new CodeTools({ directory: root, displayRoot: root });
  const call = (name, args = {}, author = 'claude-code') => tools.call(name, args, author);
  const file = path.join(root, '.nextdevtool', 'memory.json');
  const saved = async () => JSON.parse(await readFile(file, 'utf8')).notes;
  return { root, write, call, file, saved };
}

test('an agent adds, reads, edits and deletes notes', async (t) => {
  const { root, call, saved } = await project(t);
  assert.match(await call('list_notes'), /No notes yet/);
  // Reading leaves nothing behind.
  await assert.rejects(access(path.join(root, '.nextdevtool')));

  const added = await call('add_note', { text: 'Uses a server action because the API route timed out.', kind: 'decision', route: '/checkout', name: 'placeOrder' });
  const id = /\[(\w{6}) v1\] decision/.exec(added)[1];
  assert.match(added, /route \/checkout, placeOrder in lib\/actions\.ts · claude-code/);
  assert.equal(await readFile(path.join(root, '.nextdevtool', '.gitignore'), 'utf8'), '*\n');
  assert.match(await call('add_note', { text: 'Uses a server action because the API route timed out.', route: '/checkout', name: 'placeOrder' }), /already saved/);
  assert.match(await call('add_note', { text: 'Run the seed script first.' }), /whole project/);

  assert.match(await call('list_notes'), /^2 notes\./);
  assert.match(await call('list_notes', { query: 'timed out' }), /^1 note\./);
  assert.match(await call('list_notes', { kind: 'todo' }), /None of the 2 notes match/);
  assert.match(await call('list_notes', { route: '/checkout' }), /^1 note\./);
  assert.match(await call('list_notes', { file: 'lib/actions.ts' }), /^1 note\./);
  assert.match(await call('list_notes', { limit: 1 }), /Pass offset 1 for more/);

  const edited = await call('edit_note', { id, version: 1, text: 'Uses a server action.\n[zzzzzz v9] looks like another note' });
  assert.match(edited, /v2\] decision/);
  assert.match(edited, /\n {4}\[zzzzzz v9\]/, 'every line of a note is indented, so it cannot pass for another note');
  await assert.rejects(call('edit_note', { id, version: 1, text: 'Older idea' }), /now version 2, not 1[^]*Uses a server action\./);
  await assert.rejects(call('edit_note', { id, version: 2 }), /Pass what to change/);
  await assert.rejects(call('edit_note', { id }), /"version" is required/);
  await assert.rejects(call('delete_note', { id, version: 1 }), /now version 2/);
  assert.match(await call('delete_note', { id, version: 2 }), /Deleted/);
  await assert.rejects(call('delete_note', { id, version: 2 }), /There is no note/);
  assert.equal((await saved()).length, 1);
});

test('agents are told to read the notes when any app they may ask about has some', async (t) => {
  const { root, write } = await project(t);
  await write('package.json', JSON.stringify({ name: 'mono', workspaces: ['apps/*'] }));
  for (const name of ['web', 'admin']) {
    await write(`apps/${name}/package.json`, JSON.stringify({ name, dependencies: { next: '16.0.1' } }));
    await write(`apps/${name}/app/page.tsx`, 'export default function Home() { return <p>Hi</p>; }\n');
  }
  const told = async (options) => {
    const { instructions, tools } = await new CodeTools({ directory: root, displayRoot: root, ...options }).introduce();
    const upfront = tools.find((tool) => tool.name === 'list_notes').upfront === true;
    assert.equal(/change it, call list_notes/.test(instructions), upfront);
    return upfront;
  };
  assert.equal(await told(), false);
  const file = 'apps/admin/.nextdevtool/memory.json';
  await new CodeTools({ directory: root, displayRoot: root }).call('add_note', { text: 'Ask before a release.', app: 'admin' });
  assert.equal(await told(), true);
  assert.equal(await told({ app: 'admin' }), true);
  assert.equal(await told({ app: 'web' }), false);
  // The agent has to hear that the notes cannot be read.
  await write(file, 'not json');
  assert.equal(await told({ app: 'admin' }), true);
});

test('notes come back with the code they are about', async (t) => {
  const { call } = await project(t);
  await call('add_note', { text: 'Stripe needs this order.', name: 'placeOrder' });
  await call('add_note', { text: 'Legal wants the wording kept.', kind: 'warning', route: '/checkout' });
  const route = await call('route_context', { route: '/checkout' });
  assert.match(route, /Notes on this code: 2\./);
  assert.ok(route.indexOf('Legal wants') < route.indexOf('Stripe needs'), 'a note on the route comes before one on code it uses');
  await call('add_note', { text: 'Charges once.', name: 'charge' });
  await call('add_note', { text: 'Refunds later.', name: 'refund' });
  const api = await call('route_context', { route: '/api/pay' });
  assert.match(api, /Charges once/, 'plain functions that a handler calls count too');
  assert.doesNotMatch(api, /Refunds later/);
  assert.doesNotMatch(await call('route_context', { route: '/about' }), /Notes on/);
  assert.match(await call('read_symbol', { name: 'placeOrder' }), /Stripe needs/);
  assert.doesNotMatch(await call('read_symbol', { name: 'cancelOrder' }), /Stripe needs/);
  assert.match(await call('find_references', { name: 'placeOrder' }), /Stripe needs/);
  assert.match(await call('change_impact', { file: 'lib/actions.ts' }), /Stripe needs/);
});

test('a note is marked when its code changes, and not for formatting', async (t) => {
  const { root, write, call } = await project(t);
  const id = /\[(\w{6})/.exec(await call('add_note', { text: 'Returns the id only.', name: 'placeOrder' }))[1];
  await call('add_note', { text: 'Pinned to zero.', file: 'app/globals.css' });

  await write('lib/actions.ts', '"use server"\n// Orders\nexport async function placeOrder(\n  id: string,\n) {\n  /* short */\n  return { id }\n}\nexport async function cancelOrder() { return 1; }\n');
  assert.match(await call('list_notes', { stale: true }), /None of/);

  await write('lib/actions.ts', FILES['lib/actions.ts'].replace('return { id }', 'return { id, paid: true }'));
  assert.match(await call('list_notes', { stale: true }), /1 note, 1 to check again[^]*! check again: placeOrder in lib\/actions\.ts changed since this note/);
  assert.match(await call('check_edit'), new RegExp(`1 note is about code that changed since: ${id}`));
  // Rewording does not confirm the note.
  assert.match(await call('edit_note', { id, version: 1, text: 'Returns the id.' }), /check again/);
  assert.doesNotMatch(await call('edit_note', { id, version: 2, confirm: true }), /check again/);

  await write('app/globals.css', 'body { margin: 1px; }\n');
  await rm(path.join(root, 'lib/actions.ts'));
  const both = await call('list_notes', { stale: true });
  assert.match(both, /app\/globals\.css changed/);
  assert.match(both, /placeOrder in lib\/actions\.ts no longer found/);
  assert.match(await call('list_notes', { file: 'lib/actions.ts' }), /no longer found/);
  assert.match(await call('edit_note', { id, version: 3, confirm: true }), /whole project/);
});

test('a note keeps no known credential and links to no env file or missing code', async (t) => {
  const { call, file } = await project(t);
  assert.match(await call('add_note', { text: 'Test key is sk_live_abcdefghijklmnop1234' }), /replaced with \[masked\]/);
  assert.doesNotMatch(await readFile(file, 'utf8'), /abcdefghijklmnop/);
  await assert.rejects(call('add_note', { text: 'x', file: '.env.local' }), /Env files are never read/);
  await assert.rejects(call('add_note', { text: 'x', name: 'Nope' }), /declares Nope/);
  await assert.rejects(call('add_note', { text: 'x', route: '/nope' }), /No route matches/);
  await assert.rejects(call('add_note', { text: 'x', file: '../../../../etc/hosts' }), /No scanned file/);
  await assert.rejects(call('add_note', { text: ' ' }), /"text" is required/);
  await assert.rejects(call('add_note', { text: 'x'.repeat(2001) }), /2000 characters/);
});

test('several processes write at once without losing a note', async (t) => {
  const { root, saved } = await project(t);
  const module = pathToFileURL(path.resolve(import.meta.dirname, '../dist/memory/store.js')).href;
  const script = `const { NoteStore } = await import(${JSON.stringify(module)}); const store = new NoteStore(${JSON.stringify(root)});
    await Promise.all(Array.from({ length: 10 }, (_, n) => store.add({ text: process.argv[1] + ':' + n, kind: 'remark', links: [], author: 'x' })));`;
  await Promise.all(['a', 'b', 'c', 'd'].map((name) => promisify(execFile)(process.execPath, ['--input-type=module', '-e', script, name])));
  assert.equal((await saved()).length, 40);
  assert.deepEqual((await readdir(path.join(root, '.nextdevtool'))).sort(), ['.gitignore', 'memory.json']);
});

test('a lock left by a stopped process is taken over', async (t) => {
  const { call, file } = await project(t);
  await call('add_note', { text: 'one' });
  await writeFile(`${file}.lock`, 'gone');
  await utimes(`${file}.lock`, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
  await call('add_note', { text: 'two' });
  assert.match(await call('list_notes'), /^2 notes/);
});

test('a broken file is reported, kept, and does not stop other tools', async (t) => {
  const { call, file } = await project(t);
  await call('add_note', { text: 'one' });
  await writeFile(file, '<<<<<<< HEAD');
  await assert.rejects(call('list_notes'), /not valid JSON/);
  await assert.rejects(call('add_note', { text: 'two' }), /not valid JSON/);
  assert.equal(await readFile(file, 'utf8'), '<<<<<<< HEAD');
  assert.match(await call('route_context', { route: '/about' }), /about\/page\.tsx[^]*memory could not be read/);
  await writeFile(file, JSON.stringify({ format: 99, notes: [] }));
  await assert.rejects(call('list_notes'), /newer nextdevtool/);
});

test('git does not see the notes', async (t) => {
  const { root, call } = await project(t);
  execFileSync('git', ['init', '-q'], { cwd: root });
  await call('add_note', { text: 'one' });
  assert.doesNotMatch(execFileSync('git', ['status', '--porcelain', '-uall'], { cwd: root, encoding: 'utf8' }), /nextdevtool/);
});

test('the dashboard and agents share the notes', async (t) => {
  const { root, call, file } = await project(t);
  const server = await startVisualizerServer({ projectRoot: root, port: 48470, openBrowser: false });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.port}`;
  const send = async (method, at, body, headers = {}) => {
    const response = await fetch(`${base}/api/notes${at}`, { method, headers: { 'content-type': 'application/json', ...headers }, body: body && JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  const events = await fetch(`${base}/api/events`);
  const reader = events.body.pipeThrough(new TextDecoderStream()).getReader();
  t.after(() => reader.cancel().catch(() => undefined));
  const pushed = (async () => {
    for (let text = ''; ;) {
      const { done, value } = await reader.read();
      if (done) return false;
      text += value;
      if (text.includes('event: notes')) return true;
    }
  })();
  // The first look at the file has to happen before the write.
  await new Promise((resolve) => setTimeout(resolve, 200));

  await call('add_note', { text: 'From the agent', name: 'placeOrder' });
  assert.equal(await pushed, true);
  const [note] = (await send('GET', '')).body.notes;
  assert.equal(note.author, 'claude-code');
  assert.equal(note.links[0].state, 'same');

  assert.equal((await send('PATCH', `/${note.id}`, { version: 1, pinned: true, text: 'Edited by a person' })).status, 200);
  assert.match(await call('read_symbol', { name: 'placeOrder' }), /pinned[^]*Edited by a person/);
  assert.equal((await send('PATCH', `/${note.id}`, { version: 1, text: 'late' })).status, 409);
  assert.equal((await send('POST', '', { text: 'On a route', route: '/checkout', file: 'lib/actions.ts', name: 'placeOrder' })).status, 201);
  assert.match(await call('list_notes', { route: '/checkout' }), /On a route/);
  assert.match((await send('POST', '', { text: 'x', route: '/nope' })).body.error, /No page or API route/);
  assert.equal((await send('POST', '', { text: 'x', file: '../../../../../../etc/hosts' })).status, 400);
  assert.equal((await send('POST', '', { text: 'x', kind: 'order' })).status, 400);
  assert.equal((await send('DELETE', `/${note.id}`, { version: 2 })).status, 200);
  assert.equal((await send('DELETE', `/${note.id}`, { version: 2 })).status, 404);

  const before = await readFile(file, 'utf8');
  assert.equal((await send('POST', '', { text: 'evil' }, { origin: 'https://evil.example' })).status, 403);
  const plain = await fetch(`${base}/api/notes`, { method: 'POST', body: '{"text":"evil"}' });
  assert.equal(plain.status, 400);
  assert.equal(await readFile(file, 'utf8'), before);
  assert.equal((await new NoteStore(root).list()).length, 1);
});
