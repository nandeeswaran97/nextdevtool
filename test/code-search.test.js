import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CodeTools, chooseDisplayRoot } from '../dist/mcp/codeTools.js';
import { maskSecrets } from '../dist/mcp/secrets.js';
import { fitRoute, readRequestPath } from '../dist/search/urls.js';

async function write(root, file, content) {
  const absolute = path.join(root, file);
  await mkdir(path.dirname(absolute), { recursive: true });
  await writeFile(absolute, content);
}

const FILES = {
  'package.json': JSON.stringify({ name: 'shop', dependencies: { next: '16.0.1' } }),
  'tsconfig.json': JSON.stringify({ compilerOptions: { paths: { '@/*': ['./*'] } } }),
  'app/layout.tsx': "import { Shell } from '@/components/shell';\nexport default function RootLayout({ children }) { return <Shell>{children}</Shell>; }",
  'app/dashboard/page.tsx': [
    "import dynamic from 'next/dynamic';",
    "import { Card as Tile } from '@/components';",
    "import type { User } from '@/lib/types';",
    "const Chart = dynamic(() => import('@/components/chart').then((mod) => mod.Chart));",
    'export default function DashboardPage({ user }: { user: User }) {',
    '  return <main><h1>Your team&apos;s\n    numbers</h1><Tile user={user} /><Chart /></main>;',
    '}',
  ].join('\n'),
  'app/users/page.tsx': "import * as UI from '@/components';\nexport default function UsersPage() { return <UI.Card user={null} />; }",
  'app/api/users/route.ts': 'export async function GET() { return Response.json([]); }\nexport async function POST() { return Response.json({}); }',
  'app/api/users/[id]/route.ts': 'export async function GET() { return Response.json(process.env.API_SECRET); }',
  'components/index.ts': "export { default as Card } from './user-card';\nexport * from './save-button';",
  'components/shell.tsx': "export function Shell({ children }) { return <div title=\"Main area\">{children}</div>; }",
  'components/chart.tsx': "'use client';\nexport function Chart() { return <svg />; }",
  'components/user-card.tsx': [
    "'use client';",
    "import { memo, useEffect, useState } from 'react';",
    "import type { User } from '../lib/types';",
    '/** Shows one person. */',
    'function UserCard({ user }: { user: User }) {',
    '  const [name, setName] = useState(user.name);',
    '  useEffect(() => {',
    '    fetch(`/api/users/${user.id}?full=1`).then((res) => res.json()).then((data) => setName(data.name));',
    '  }, [user.id]);',
    "  const remove = async () => { await fetch(`/api/users/${user.id}`, { method: 'DELETE' }); };",
    '  return <button onClick={remove}>{name}</button>;',
    '}',
    'export default memo(UserCard);',
  ].join('\n'),
  'components/save-button.tsx': [
    "'use client';",
    "import useSWR from 'swr';",
    "import { useTranslations } from 'next-intl';",
    'export function SaveButton({ query }) {',
    "  const t = useTranslations('settings');",
    '  const { data } = useSWR(query ? `/api/users${query}` : null);',
    "  return <button placeholder=\"Pick a user\">{t('save')}{data ? 'All done' : null}</button>;",
    '}',
  ].join('\n'),
  // A different Card, which must not be mixed up with the one above.
  'components/other/card.tsx': 'export function Card() { return <i>Other card</i>; }\nexport const Pair = () => <Card />;',
  // No directive, and a server page imports this file for its constant.
  'lib/use-orders.ts': "import useSWR from 'swr';\nexport const PAGE_SIZE = 20;\nexport function useOrders() { return useSWR('/api/orders'); }",
  'app/orders/page.tsx': "import { PAGE_SIZE } from '@/lib/use-orders';\nexport default function OrdersPage() { return <p>{PAGE_SIZE}</p>; }",
  'lib/types.ts': 'export interface User { id: string; name: string }',
  'lib/server.ts': [
    'export const api = { async loadUsers() { return fetch("https://api.example.com/v1/users"); } };',
    'export function shadow(api: string) { return api; }',
    "export const total = [1, 2].reduce((sum, item) => sum + item, 0);",
  ].join('\n'),
  'messages/en.json': JSON.stringify({ settings: { save: 'Save changes' }, profile: { save: 'Store profile' } }),
};

async function setup(t, extra = {}) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'nextdevtool-search-')));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  await Promise.all(Object.entries({ ...FILES, ...extra }).map(([file, content]) => write(root, file, content)));
  const tools = new CodeTools({ directory: root, displayRoot: root });
  /** Result lines that start with a file and line. */
  const places = (text) => text.split('\n').filter((line) => /^\S+:\d+ {2}/.test(line));
  /** Paths in the list of pages that a change reaches. */
  const pages = async (args) => (await tools.call('impact', { ...args, list: 'pages' })).split('\n').filter((line) => line.startsWith('/')).map((line) => line.split(' ')[0]);
  return { root, call: (name, args = {}) => tools.call(name, args), places, pages };
}

test('find follows renames, barrels, namespaces and next/dynamic', async (t) => {
  const { call, places } = await setup(t);
  const card = await call('find', { name: 'UserCard' });
  assert.match(card, /^UserCard {2}component {2}components\/user-card\.tsx:5\n3 uses in 3 files\.\n/);
  assert.deepEqual(places(card), [
    'app/dashboard/page.tsx:7  in DashboardPage  <Tile user>',
    'app/users/page.tsx:2  in UsersPage  <UI.Card user>',
    'components/user-card.tsx:13  export default memo(UserCard);',
  ]);
  assert.match(await call('find', { name: 'Chart' }), /app\/dashboard\/page\.tsx:7 {2}in DashboardPage {2}<Chart>/);
  const other = await call('find', { name: 'Card', file: 'components/other/card.tsx' });
  assert.deepEqual(places(other).map((line) => line.split(' ')[0]), ['components/other/card.tsx:2']);
  // The parameter `api` hides the exported `api`.
  assert.match(await call('find', { name: 'api', file: 'lib/server.ts' }), /No uses found/);
  assert.match(await call('find', { name: 'User' }), /lib\/types\.ts:1/);
  assert.match(await call('find', { name: 'useEffect' }), /^useEffect {2}from react\n1 use in 1 file\./);
  await assert.rejects(call('find', { name: 'Nope' }), /Nothing in the scanned files declares or imports Nope/);
  await assert.rejects(call('find', { name: 'Card', file: '../../etc/passwd' }), /No scanned file/);
});

test('find counts uses in tests apart, and pages through the rest', async (t) => {
  const { call, places } = await setup(t, {
    'lib/tag.ts': 'export const tag = (name) => name;',
    'lib/many.ts': `import { tag } from './tag';\n${Array.from({ length: 5 }, (_, at) => `tag('${at}');`).join('\n')}`,
    'lib/tag.test.ts': "import { tag } from './tag';\ntag('a');\ntag('b');",
  });
  const first = await call('find', { name: 'tag', limit: 3 });
  assert.match(first, /\n7 uses in 2 files, 2 of them in 1 test\. Showing 1 to 3\. Pass offset 3 for more\.\n/);
  assert.match(first, /\nTests\nlib\/tag\.test\.ts:2, 3$/);
  assert.deepEqual(places(await call('find', { name: 'tag', limit: 3, offset: 3 })).slice(0, 2), ["lib/many.ts:5  tag('3');", "lib/many.ts:6  tag('4');"]);
});

test('code that is loaded while the app runs counts as used', async (t) => {
  const work = (name) => `export const ${name} = () => 1;`;
  const { call, pages } = await setup(t, {
    'lib/work.ts': ['member', 'taken', 'after', 'kept', 'required', 'idle'].map(work).join('\n'),
    'lib/whole.ts': work('anything'),
    'app/one/page.tsx': "export default async function One() { (await import('@/lib/work')).member(); return null; }",
    'app/two/page.tsx': "export default async function Two() { const { taken } = await import('@/lib/work'); taken(); return null; }",
    'app/three/page.tsx': "export default function Three() { import('@/lib/work').then((mod) => mod.after()); return null; }",
    'app/four/page.tsx': "export default async function Four() { const mod = await import('@/lib/work'); mod.kept(); return null; }",
    'app/five/page.tsx': "export default function Five() { const { required } = require('@/lib/work'); required(); return null; }",
    'app/six/page.tsx': "export default async function Six({ run }) { run(await import('@/lib/whole')); return null; }",
  });
  assert.deepEqual(await pages({ name: 'member' }), ['/one']);
  assert.deepEqual(await pages({ name: 'taken' }), ['/two']);
  assert.deepEqual(await pages({ name: 'after' }), ['/three']);
  assert.deepEqual(await pages({ name: 'kept' }), ['/four']);
  assert.deepEqual(await pages({ name: 'required' }), ['/five']);
  // The whole module is handed on, so any part of it may be used.
  assert.deepEqual(await pages({ name: 'anything' }), ['/six']);
  assert.match(await call('impact', { name: 'idle' }), /Nothing else in the scanned files uses it/);
});

test('tRPC calls lead from a handler to its pages and back', async (t) => {
  const { root, call, pages } = await setup(t, {
    'server/trpc.ts': "import { initTRPC } from '@trpc/server';\nconst t = initTRPC.create();\nexport const router = t.router;\nexport const publicProcedure = t.procedure;",
    'server/posts.ts': [
      "import { publicProcedure, router } from './trpc';",
      'export const postsRouter = router({',
      '  list: publicProcedure.query(async () => (await import("./list.handler")).listHandler()),',
      '  remove: publicProcedure.mutation(async () => { const { removeHandler } = await import("./remove.handler"); return removeHandler(); }),',
      '  idle: publicProcedure.query(async () => (await import("./idle.handler")).idleHandler()),',
      '});',
    ].join('\n'),
    'server/list.handler.ts': 'export const listHandler = async () => [];',
    'server/remove.handler.ts': 'export const removeHandler = async () => 1;',
    'server/idle.handler.ts': 'export const idleHandler = async () => 1;',
    'server/root.ts': "import { router } from './trpc';\nimport { postsRouter } from './posts';\nexport const appRouter = router({ posts: postsRouter });\nexport type AppRouter = typeof appRouter;",
    'lib/trpc.ts': "import { createTRPCReact } from '@trpc/react-query';\nimport type { AppRouter } from '@/server/root';\nexport const trpc = createTRPCReact<AppRouter>();",
    'app/api/trpc/[trpc]/route.ts': "import { fetchRequestHandler } from '@trpc/server/adapters/fetch';\nimport { appRouter } from '@/server/root';\nconst handler = (req) => fetchRequestHandler({ endpoint: '/api/trpc', req, router: appRouter });\nexport { handler as GET, handler as POST };",
    'app/posts/page.tsx': "'use client';\nimport { trpc } from '@/lib/trpc';\nexport default function Posts() { const { data } = trpc.posts.list.useQuery(); return <p>{data}</p>; }",
    'app/admin/page.tsx': "'use client';\nimport { trpc } from '@/lib/trpc';\nexport default function Admin() { trpc.posts.remove.useMutation(); return <p />; }",
  });
  assert.deepEqual(await pages({ name: 'listHandler' }), ['/posts']);
  assert.deepEqual(await pages({ name: 'removeHandler' }), ['/admin']);
  assert.match(await call('impact', { name: 'listHandler' }), /API routes\n\/api\/trpc\/:trpc {2}app\/api\/trpc\/\[trpc\]\/route\.ts:\d+ {2}serves it over tRPC/);
  assert.deepEqual(await pages({ name: 'idleHandler' }), []);
  assert.match(await call('find', { name: 'listHandler' }), /It runs in the tRPC procedure list, called from 1 place\napp\/posts\/page\.tsx:3 {2}trpc\.posts\.list\.useQuery\(\)/);
  assert.match(await call('explain', { route: '/posts' }), /tRPC calls\napp\/posts\/page\.tsx:3 {2}trpc\.posts\.list\.useQuery\(\) {2}handled in server\/list\.handler\.ts:1/);
  assert.match(await call('explain', { route: '/api/trpc/[trpc]' }), /Serves 3 tRPC procedures\nlist {2}server\/list\.handler\.ts:1\nremove {2}server\/remove\.handler\.ts:1/);

  // An edit of one procedure does not reach the pages that call the others.
  await call('check', { checkpoint: true });
  const file = path.join(root, 'server/posts.ts');
  await write(root, 'server/posts.ts', (await readFile(file, 'utf8')).replace('return removeHandler()', 'return await removeHandler()'));
  assert.deepEqual(await pages({}), ['/admin']);
});

test('explain joins an API route with its callers', async (t) => {
  const { call, places } = await setup(t);
  const result = await call('explain', { route: '/api/users/[id]' });
  assert.match(result, /^\/api\/users\/:id {2}GET {2}app\/api\/users\/\[id\]\/route\.ts:1/);
  assert.match(result, /Called from 2 places\n/);
  assert.match(result, /user-card\.tsx:10 [^\n]*\n {2}! there is no DELETE handler at this path/);
  assert.equal(places(await call('explain', { route: '/api/users' })).length, 1);
});

test('requests of Playwright tests are callers too', async (t) => {
  const { call } = await setup(t, {
    'e2e/users.spec.ts': "import { test } from '@playwright/test';\ntest('users', async ({ page, request }) => {\n  await page.request.get('/api/users');\n  await request.post('/api/users');\n});",
  });
  const result = await call('explain', { route: '/api/users' });
  assert.match(result, /e2e\/users\.spec\.ts:3 /);
  assert.match(await call('impact', { file: 'app/api/users/route.ts' }), /Run: e2e\/users\.spec\.ts/);
});

test('files that change on disk are read on the next call', async (t) => {
  const { root, call } = await setup(t);
  await call('find', { name: 'UserCard' });
  await write(root, 'components/badge.tsx', 'export function Badge() { return <b>New badge</b>; }');
  assert.match(await call('find', { name: 'Badge' }), /component {2}components\/badge\.tsx:1/);
  await write(root, 'components/badge.tsx', '\nexport function Medal() { return <b>New medal</b>; }');
  assert.match(await call('find', { name: 'Medal' }), /component {2}components\/badge\.tsx:2/);
  await assert.rejects(call('find', { name: 'Badge' }), /Nothing in the scanned files/);
  await rm(path.join(root, 'components/badge.tsx'));
  await assert.rejects(call('find', { name: 'Medal' }), /Nothing in the scanned files/);
});

test('bad arguments and unknown routes give a message the agent can act on', async (t) => {
  const { call } = await setup(t);
  await assert.rejects(call('find', {}), /"name" is required/);
  await assert.rejects(call('list_routes', { kind: 'nope' }), /"kind" must be one of page, api/);
  await assert.rejects(call('find', { name: 'x', limit: 0 }), /whole number from 1 to 200/);
  await assert.rejects(call('find', { q: 'x' }), /Unknown argument "q"/);
  await assert.rejects(call('explain', { route: '/dashbord/users' }), /No route matches \/dashbord\/users\. Similar routes:\n {2}\/users/);
  await assert.rejects(call('impact', { name: 'UserCard', offset: 5 }), /Pass list together with/);
  await assert.rejects(call('impact', { name: 'nope' }), /Nothing in the scanned files declares nope/);
});

test('requests through an API client reach their handlers', async (t) => {
  const { call } = await setup(t, {
    'lib/config.ts': "export const API_BASE = process.env.NEXT_PUBLIC_API ?? '/api';",
    'lib/request.ts': [
      "import { API_BASE } from './config';",
      'export async function request(path, options = {}) { const url = `${API_BASE}${path}`; return fetch(url, options); }',
      "export const rest = { get: (path) => request(path), users: { remove: (path) => request(path, { method: 'DELETE' }) } };",
      'export const getUser = (id) => request(`/users/${id}`);',
    ].join('\n'),
    'lib/client.ts': [
      "class Base { base = ''; async send(method, path) { return fetch(this.base + '/api' + path, { method }); } }",
      "class Client extends Base { get(path) { return this.send('GET', path); } }",
      'export const client = new Client();',
    ].join('\n'),
    'lib/http.ts': "import axios from 'axios';\nconst http = axios.create({ baseURL: '/api' });\nexport default http;",
    'lib/hook.ts': [
      "import { useCallback } from 'react';",
      'export function useApi() { const send = useCallback(async ({ url, method }) => fetch(url, { method }), []); return { send }; }',
      'export const make = (base) => (path) => fetch(base + path);',
    ].join('\n'),
    'app/clients/page.tsx': [
      "import { rest as api, getUser, request } from '@/lib/request';",
      "import { client } from '@/lib/client';",
      "import http from '@/lib/http';",
      "import { useApi, make } from '@/lib/hook';",
      "const other = make('/api');",
      'export default function ClientsPage({ id }) {',
      '  const { send: go } = useApi();',
      "  api.get('/users');",
      '  api.users.remove(`/users/${id}`);',
      '  client.get(`/users/${id}`);',
      '  http.delete(`/users/${id}`);',
      "  go({ url: '/api/users', method: 'POST' });",
      "  request('/users', { method: 'POST' });",
      "  getUser('abc');",
      "  other('/users');",
      "  id.get('/users');",
      '}',
    ].join('\n'),
  });
  const found = (await call('explain', { route: '/clients' })).split('\n').filter((line) => line.startsWith('app/clients/page.tsx:'));
  // getUser takes an id, other() has no name to follow, and `id` is a parameter: none of them is listed.
  assert.deepEqual(found.map((line) => line.replace(/^\S+:(\d+) {2}(.*?)(?: {2}handled .*)?$/, '$1 $2')), [
    '8 api.get() GET /api/users',
    '9 api.users.remove() DELETE /api/users/{id}',
    '10 client.get() GET {this.base}/api/users/{id}',
    '11 http.delete() DELETE /api/users/{id}',
    '12 go() POST /api/users',
    '13 request() POST /api/users',
  ]);
  const traced = await call('explain', { route: '/api/users/[id]' });
  assert.match(traced, /lib\/request\.ts:4 {2}in getUser/);
  assert.match(traced, /app\/clients\/page\.tsx:10/);
});

test('requests through new Request() and constants reach their handlers', async (t) => {
  const { call } = await setup(t, {
    'lib/fetch-wrapper.ts': [
      'async function http<T>(path: string, config: RequestInit): Promise<T> {',
      '  const request = new Request(path, config);',
      '  const response = await fetch(request);',
      '  return response.json();',
      '}',
      'export async function post<T, U>(path: string, body: T, config?: RequestInit): Promise<U> {',
      "  const init = { method: 'POST', body: JSON.stringify(body), ...config };",
      '  return await http<U>(path, init);',
      '}',
      'export async function remove<U>(path: string, config?: RequestInit): Promise<U> {',
      "  const init = { method: 'DELETE', ...config };",
      '  return await http<U>(path, init);',
      '}',
    ].join('\n'),
    'lib/paths.ts': "export const USERS = '/api/users';",
    'components/people.tsx': [
      "'use client';",
      "import { post, remove } from '@/lib/fetch-wrapper';",
      "import { USERS } from '@/lib/paths';",
      'export function People({ id, full }) {',
      "  const add = () => post<Body, User>('/api/users', { id });",
      '  const drop = () => remove(`/api/users/${id}`);',
      '  const list = () => fetch(USERS);',
      "  const some = () => { const url = full ? `/api/users?full=${full}` : '/api/users'; return fetch(url); };",
      "  const inline = () => fetch(new Request('/api/users', { method: 'POST' }));",
      "  const joined = () => { const end = '/api/users'; return fetch(`${process.env.NEXT_PUBLIC_URL}${end}`); };",
      "  const either = () => { const url = full ? full() : '/api/users'; return fetch(url); };",
      '  return <button onClick={add} />;',
      '}',
    ].join('\n'),
  });
  const users = await call('explain', { route: '/api/users' });
  const lines = users.split('\n').filter((line) => line.startsWith('components/people.tsx:')).map((line) => Number(/:(\d+)/.exec(line)[1]));
  assert.deepEqual(lines, [5, 7, 8, 9, 10]);
  assert.doesNotMatch(users, /there is no \w+ handler/);
  // One of its two URLs is unknown, so it is named and not guessed.
  assert.match(users, /Not followed: 1 browser request [^\n]*: components\/people\.tsx:11$/m);
  assert.match(await call('explain', { route: '/api/users/[id]' }), /people\.tsx:6 [^\n]*\n {2}! there is no DELETE handler/);
});

test('explain of an API route is about its callers, and sums up what its imports request', async (t) => {
  const { call } = await setup(t, {
    'lib/mail.ts': "export const send = () => fetch('https://mail.example.com/send');\nexport const log = (area) => fetch(`https://log.${area}/add`);",
    'app/api/mail/route.ts': "import { log, send } from '@/lib/mail';\nexport async function POST() { await send(); await log('eu'); await fetch('https://own.example.com/x'); return fetch('/api/users'); }",
    'lib/queue.ts': "import { enqueue } from 'queue';\nexport const later = () => enqueue('/api/mail');",
    'app/queue/page.tsx': "import { later } from '@/lib/queue';\nexport default function Page() { later(); return null; }",
  });
  const mail = await call('explain', { route: '/api/mail' });
  assert.match(mail, /No request in the scanned files goes to this path\.\nThe path is written here, in code that was not followed as a request: lib\/queue\.ts:2\n/);
  assert.match(mail, /\nRequests it sends\napp\/api\/mail\/route\.ts:2 [^\n]*own\.example\.com[^\n]*\napp\/api\/mail\/route\.ts:2 [^\n]*handled in app\/api\/users\/route\.ts:1\n/);
  assert.match(mail, /\nNot listed: 2 requests in code that it imports, to mail\.example\.com\.$/m);
});

test('a constant in another file completes a URL, and follows its edits', async (t) => {
  const { root, call } = await setup(t, {
    'lib/base.ts': "export const BASE = '/api';",
    'lib/list.ts': "import { BASE } from './base';\nexport const list = () => fetch(`${BASE}/users`);",
  });
  assert.match(await call('explain', { route: '/api/users' }), /lib\/list\.ts:2/);
  await write(root, 'lib/base.ts', "export const BASE = '/other/api';");
  assert.doesNotMatch(await call('explain', { route: '/api/users' }), /lib\/list\.ts/);
});

test('explain lists what a page uses, apart from its layouts', async (t) => {
  const { call } = await setup(t, {
    'lib/many.ts': 'export const used = () => fetch("/api/users");\nexport const unused = () => fetch("/api/never");',
    'app/actions.ts': "'use server';\nexport async function save() { return process.env.ACTION_KEY; }",
    'app/report/page.tsx': [
      "import { Card } from '@/components';",
      "import { used } from '@/lib/many';",
      "import { save } from '../actions';",
      'export default async function ReportPage() { await used(); return <form action={save}>{process.env.REPORT_KEY}<Card user={null} /></form>; }',
    ].join('\n'),
  });
  const page = await call('explain', { route: '/report' });
  assert.match(page, /^\/report {2}\S+ {2}app\/report\/page\.tsx\n/);
  assert.match(page, /\nLayouts: app\/layout\.tsx\n/);
  assert.match(page, /\nMain components\nUserCard {2}components\/user-card\.tsx:5 {2}client\n/);
  assert.match(page, /\nRequests\nlib\/many\.ts:1 {2}fetch GET \/api\/users {2}handled in app\/api\/users\/route\.ts:1\n/);
  assert.match(page, /\nServer actions\napp\/actions\.ts:2 {2}save/);
  // The action runs in its own request, and nothing here calls the other function in lib/many.ts.
  assert.match(page, /\nEnv variables: REPORT_KEY\n/);
  assert.doesNotMatch(page, /never|ACTION_KEY|SaveButton/);
  assert.match(page, /\nFrom the layouts: Shell$/);
  assert.match(await call('explain', { route: '/api/users/[id]' }), /^\/api\/users\/:id {2}GET [^]*Env variables: API_SECRET/);
  await assert.rejects(call('explain', { route: '/nope' }), /No route matches/);
});

test('impact follows uses to pages, layouts, API routes and tests', async (t) => {
  const { call } = await setup(t, {
    'lib/format.ts': 'export const money = (value) => value.toFixed(2);\nexport const lonely = () => 1;',
    'lib/price.ts': "import { money } from './format';\nexport function price(item) { return money(item.cost); }\nexport const other = 1;",
    'components/nav.tsx': "import { price } from '@/lib/price';\nexport function Nav() { return <nav>{price({ cost: 1 })}</nav>; }",
    'app/shop/layout.tsx': "import { Nav } from '@/components/nav';\nexport default function ShopLayout({ children }) { return <><Nav />{children}</>; }",
    'app/shop/page.tsx': 'export default function ShopPage() { return <p>Shop</p>; }',
    'app/shop/view.tsx': "import { money } from '@/lib/format';\nexport default function View() { return <b>{money(2)}</b>; }",
    'app/shop/again/page.tsx': "export { default } from '../view';",
    'app/plain/page.tsx': "import { other } from '@/lib/price';\nexport default function PlainPage() { return <p>{other}</p>; }",
    'app/api/total/route.ts': "import { money } from '@/lib/format';\nexport async function GET() { return Response.json(money(1)); }",
    'components/total.tsx': "'use client';\nexport function Total() { fetch('/api/total'); return null; }",
    'lib/format.test.ts': "import { money } from './format';\ntest('money', () => { money(1); });",
  });
  const result = await call('impact', { name: 'money' });
  assert.match(result, /^money {2}lib\/format\.ts:1\nReaches 1 page, 1 layout, 1 API route, 1 test\. 1 more page sits below that layout\.\n/);
  assert.match(result, /\nPages\n\/shop\/again {2}app\/shop\/view\.tsx:2\n/);
  assert.match(result, /\nLayouts\nlayout \/shop {2}app\/shop\/layout\.tsx:2 {2}2 pages below it {2}via Nav > price\n/);
  assert.match(result, /\nAPI routes\n\/api\/total {2}app\/api\/total\/route\.ts:2 {2}requested from components\/total\.tsx:2\n/);
  assert.match(result, /\nRun: lib\/format\.test\.ts\n/);
  assert.match(result, /\nComplete: every use in the scanned files was followed\.$/);
  assert.match(await call('impact', { name: 'money', list: 'components' }), /\nNav {2}components\/nav\.tsx:2 {2}via price/);
  // This page imports the same file, but not the code that changes.
  assert.doesNotMatch(result, /\/plain/);

  assert.match(await call('impact', { file: 'lib/price.ts' }), /^lib\/price\.ts {2}declares price, other\n[^]*\/plain {2}app\/plain\/page\.tsx:2 {2}uses other/);
  assert.match(await call('impact', { name: 'lonely' }), /Nothing else in the scanned files uses it/);
  assert.match(await call('impact', { name: 'User', file: 'lib/types.ts' }), /\/dashboard/);
});

test('check warns about what an edit broke, and only that', async (t) => {
  const { root, call } = await setup(t, {
    'app/api/tags/count/route.ts': 'export async function GET() { return Response.json(1); }',
    'app/api/tags/[id]/route.ts': 'export async function DELETE() { return Response.json(1); }',
    'lib/tags.ts': "import useSWR from 'swr';\nexport const useTagCount = () => useSWR('/api/tags/count');",
    'app/old/page.tsx': 'export default function OldPage() { return <p>Old</p>; }',
    'app/news/page.tsx': 'export default function NewsPage() { return <p>News</p>; }',
    'app/links/page.tsx': "import Link from 'next/link'; export default function LinksPage() { return <Link href='/old'>Old</Link>; }",
    'components/legacy.tsx': "'use client';\nexport function Legacy() { fetch('/api/missing'); return <p>{process.env.LEGACY_KEY}</p>; }",
  });
  assert.match(await call('check'), /^No scanned source file differs/);

  await write(root, 'app/news/page.tsx', [
    "import { cookies } from 'next/headers';",
    "import { Card } from '@/components';",
    'export default async function NewsPage() {',
    '  await cookies();',
    "  const on = <Card user={process.env.FLAG_KEY === '1'} />;",
    '  return <div>{on}<Card user={process.env.STRIPE_KEY} />{process.env.NEXT_PUBLIC_NAME}{process.env.MODE_KEY ? <i /> : null}</div>;',
    '}',
  ].join('\n'));
  await write(root, 'components/shell.tsx', "'use client';\nexport function Shell({ children }) { return <div data-key={process.env.SHELL_KEY}>{children}</div>; }");
  await write(root, 'app/api/users/route.ts', 'export async function GET() { return Response.json([]); }');
  await write(root, 'components/broken.tsx', 'export function Broken() { return <p>; }');
  await write(root, 'app/added/page.tsx', "export default function AddedPage() { return <p>{'new'}</p>; }");
  await rm(path.join(root, 'app/old'), { recursive: true });
  await rm(path.join(root, 'app/api/tags/count'), { recursive: true });

  const result = await call('check', { checkpoint: true });
  assert.match(result, /^7 problems from your edit\n1\. /);
  assert.match(result, /changed [^;]*app\/news\/page\.tsx/);
  assert.match(result, /removed [^;]*app\/old\/page\.tsx/);
  assert.match(result, /page \/old is gone, but app\/links\/page\.tsx:1 still points to it/);
  assert.match(result, /[Pp]age \/news was static and now renders on each request/);
  assert.match(result, /app\/news\/page\.tsx:6 {2}STRIPE_KEY is written into <Card>/);
  assert.match(result, /components\/shell\.tsx:2 {2}SHELL_KEY is read in browser code/);
  assert.match(result, /API route \/api\/users no longer handles POST/);
  assert.match(result, /API route \/api\/tags\/count is gone, but lib\/tags\.ts:2 still sends a request to it/);
  assert.match(result, /components\/broken\.tsx:1 {2}syntax error/);
  assert.match(result, /new page \/added, static/);
  assert.match(result, /components\/shell\.tsx now runs in the browser/);
  // Compared, tested or public values are fine, and older problems are only counted.
  assert.doesNotMatch(result, /FLAG_KEY|MODE_KEY|NEXT_PUBLIC_NAME|LEGACY_KEY|\/api\/missing/);
  assert.match(result, /\d similar problems? (?:was|were) there before/);

  assert.match(await call('check'), /^No scanned source file differs/);
  await assert.rejects(call('check', { checkpoint: 'yes' }), /must be true or false/);
});

test('a file saved during the first scan and then deleted is noticed', async (t) => {
  const { root, call } = await setup(t, { 'app/brief/page.tsx': 'export default function BriefPage() { return <p>Brief</p>; }' });
  const file = path.join(root, 'app/brief/page.tsx');
  const later = new Date(Date.now() + 60_000);
  await utimes(file, later, later);
  assert.match(await call('list_routes'), /\/brief/);
  await rm(file);
  assert.doesNotMatch(await call('list_routes'), /\/brief/);
});

test('check compares with git, so earlier edits and a restart do not hide anything', async (t) => {
  const { root, call } = await setup(t, {
    '.gitignore': 'generated/\n',
    'app/news/page.tsx': 'export default function NewsPage() { return <p>News</p>; }\n',
    'components/legacy.tsx': "'use client';\nexport function Legacy() { return <p>{process.env.LEGACY_KEY}</p>; }",
  });
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: root, stdio: 'pipe' });
  assert.match(await call('check'), /because git has no commit to compare with here/);
  git('init', '-q');
  git('add', '.');
  git('commit', '-qm', 'first');
  await write(root, 'app/news/page.tsx', "import { cookies } from 'next/headers';\nexport default async function NewsPage() { await cookies(); return <p>News</p>; }\n");
  await write(root, 'generated/client.tsx', "'use client';\nexport function Made() { return <p>{process.env.MADE_KEY}</p>; }");
  await write(root, 'components/fresh.tsx', 'export function Fresh() { return <p />; }');
  const status = git('status', '--porcelain').toString();

  // A server that starts now has never seen the page as it was.
  const restarted = new CodeTools({ directory: root, displayRoot: root });
  const result = await restarted.call('check', {});
  assert.match(result, /\nCompared with the last commit \([0-9a-f]{7}\): changed app\/news\/page\.tsx; added components\/fresh\.tsx\./);
  assert.match(result, /page \/news was static and now renders on each request/);
  assert.doesNotMatch(result, /MADE_KEY|generated/);
  // Files outside the scan are named, and git itself is left as it was.
  await write(root, 'notes.css', 'a {}');
  assert.match(await call('impact'), /Not followed: the scan does not cover notes\.css\./);
  await rm(path.join(root, 'notes.css'));
  assert.equal(git('status', '--porcelain').toString(), status);

  await restarted.call('check', { checkpoint: true });
  assert.match(await restarted.call('check', {}), /^No scanned source file differs from the checkpoint/);
  assert.match(await restarted.call('check', { against: 'HEAD' }), /^1 problem from your edit\n/);
  await assert.rejects(call('check', { against: '--all' }), /Git finds no commit named "--all"/);
});

test('check says so when the process that scans a commit cannot start', async (t) => {
  const { root, call } = await setup(t);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: root, stdio: 'pipe' });
  git('init', '-q');
  git('add', '.');
  git('commit', '-qm', 'first');
  const { execPath } = process;
  t.after(() => { process.execPath = execPath; });
  process.execPath = path.join(root, 'no-such-node');
  // Without an edit the project itself is the last commit, and no process is needed.
  const unedited = new CodeTools({ directory: root, displayRoot: root });
  assert.match(await unedited.call('check', {}), /^No scanned source file differs from the last commit/);
  await write(root, 'lib/types.ts', 'export interface User { id: number; name: string }');
  await assert.rejects(call('check'), /The project could not be scanned as it was in HEAD: the separate process for it could not start: .*ENOENT/);
  // The failure is not kept.
  process.execPath = execPath;
  assert.match(await call('check'), /\nCompared with the last commit \([0-9a-f]{7}\): changed lib\/types\.ts\./);
});

test('a project without edits stands for the last commit, apart from generated files', async (t) => {
  const { root, call } = await setup(t, { '.gitignore': 'generated/\n', 'generated/client.ts': 'export const made = 1;' });
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: root, stdio: 'pipe' });
  git('init', '-q');
  git('add', '.');
  git('commit', '-qm', 'first');
  assert.match(await call('check'), /^No scanned source file differs from the last commit/);
  await write(root, 'generated/client.ts', 'export const made = 22;');
  assert.match(await call('check'), /^No scanned source file differs from the last commit/);
  await write(root, 'components/chart.tsx', "'use client';\nexport function Chart() { return <p>{process.env.CHART_KEY}</p>; }");
  assert.match(await call('check'), /^1 problem from your edit\n1\. components\/chart\.tsx:2 [^]*: changed components\/chart\.tsx\./);
  // The next commit becomes the one to compare with.
  git('commit', '-qam', 'second');
  assert.match(await call('check'), /^No scanned source file differs from the last commit/);
});

test('a checkpoint that is not there is reported', async (t) => {
  const { root, call } = await setup(t);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: root, stdio: 'pipe' });
  assert.match(await call('check', { against: 'checkpoint' }), /^You have no checkpoint: [^\n]* Compared with the state when this server first scanned the app/);
  git('init', '-q');
  git('add', '.');
  git('commit', '-qm', 'first');
  await write(root, 'components/chart.tsx', "'use client';\nexport function Chart() { return <p />; }");
  for (const tool of ['check', 'impact']) {
    assert.match(await call(tool, { against: 'checkpoint' }), /^You have no checkpoint: none was set, or the server restarted since, which clears them\. Compared with the last commit \([0-9a-f]{7}\) instead\.\n\n[^]*(?:chart\.tsx|Chart)/);
  }
  await call('check', { checkpoint: true });
  assert.match(await call('check', { against: 'checkpoint' }), /^No scanned source file differs from the checkpoint/);
});

test('long answers can be paged and are capped', async (t) => {
  const { call } = await setup(t, {
    'lib/shared.ts': 'export const shared = () => 1;',
    ...Object.fromEntries(Array.from({ length: 30 }, (_, at) => [`app/p${String(at).padStart(2, '0')}/page.tsx`, "import { shared } from '@/lib/shared';\nexport default function Page() { return <p>{shared()}</p>; }"])),
    'lib/minified.ts': `const packed = (text) => text;packed("${'ab '.repeat(5000)}");`,
    'lib/long.ts': 'export const long = (text) => text;',
    [`lib/${'deep/'.repeat(12)}uses.ts`]: `import { long } from '@/lib/long';\n${`long("${'x y '.repeat(60)}");\n`.repeat(200)}`,
  });
  assert.match(await call('impact', { name: 'shared' }), /5 more\. Pass "list": "pages" with offset 25\./);
  const page = await call('impact', { name: 'shared', list: 'pages', offset: 25 });
  assert.match(page, /\n30 pages\. Showing 26 to 30\n/);
  assert.equal(page.match(/page\.tsx:2/g).length, 5);
  assert.ok((await call('find', { name: 'packed' })).length < 300);
  const long = await call('find', { name: 'long', limit: 200 });
  assert.ok(long.length < 30_300);
  assert.match(long, /The answer was cut at 30,000 of/);
});

test('credentials written in the source are masked, and ordinary code is not', async (t) => {
  const key = ['sk', 'proj', 'a1B2c3D4e5F6g7H8i9J0'].join('-');
  const { call } = await setup(t, { 'lib/ai.ts': `const connect = (key) => key;\nexport const client = connect(process.env.AI_KEY ?? "${key}");` });
  assert.match(await call('find', { name: 'connect' }), /process\.env\.AI_KEY \?\? "sk-proj-\[masked\]"/);

  assert.equal(maskSecrets("process.env.DB_PASSWORD || 'hunter2hunter2'"), "process.env.DB_PASSWORD || '[masked]'");
  assert.equal(maskSecrets('process.env.TOKEN_SECRET || "default-secret-change-me"'), 'process.env.TOKEN_SECRET || "[masked]"');
  assert.equal(maskSecrets('process.env.TOKEN_URL || "https://example.com/token"'), 'process.env.TOKEN_URL || "https://example.com/token"');
  assert.equal(maskSecrets('postgres://app:s3cretpw@db/main'), 'postgres://app:[masked]@db/main');
  assert.equal(maskSecrets(`a\n-----BEGIN PRIVATE KEY-----\n${'Q'.repeat(64)}\n-----END PRIVATE KEY-----`), 'a\n-----BEGIN PRIVATE KEY-----\n[masked]\n-----END PRIVATE KEY-----');
  for (const plain of ["tokenUrl: 'https://auth.example.com/oauth2/token'", "token: 'refresh_token_grant'", "apiKey = `${prefix}_v1_key_2`", "passwordPath: '/reset/v2/password'", 'const token = tokens[index1].value;', 'sk-loading-container']) {
    assert.equal(maskSecrets(plain), plain);
  }
});

test('a mistyped route that only fits a parameter comes with a warning', async (t) => {
  const { call } = await setup(t, { 'app/[user]/page.tsx': "import { useState } from 'react';\nexport default function UserPage() { useState(); return <p>User</p>; }" });
  const typo = /^! No route is written as \/dashbord\. It only matches \/:user through a parameter\. Did you mean \/dashboard\?$/m;
  assert.match(await call('explain', { route: '/dashbord' }), typo);
  for (const route of ['/dashboard', '/[user]', '/:user', '/[name]']) assert.doesNotMatch(await call('explain', { route }), /^!/);
});

test('explain keeps the callers of other paths under a catch-all apart', async (t) => {
  const { call } = await setup(t, {
    'app/api/apps/[...args]/route.ts': 'export async function POST() { return Response.json({}); }',
    'lib/apps.ts': [
      "export const one = () => fetch('/api/apps/zoom/add', { method: 'POST' });",
      "export const two = () => fetch('/api/apps/giphy/add', { method: 'POST' });",
      "export const any = (type) => fetch(`/api/apps/${type}/add`, { method: 'POST' });",
      "export const rest = (path) => fetch(`/api/apps/${path}`, { method: 'POST' });",
    ].join('\n'),
  });
  const zoom = await call('explain', { route: '/api/apps/zoom/add' });
  assert.match(zoom, /Called from 3 places\n/);
  assert.doesNotMatch(zoom, /giphy/);
  assert.match(zoom, /1 more request reaches the same handler under another path/);
  assert.match(await call('explain', { route: '/api/apps/[...args]' }), /Called from 4 places\n/);
});

test('names from packages win over test mocks', async (t) => {
  const { call } = await setup(t, {
    'components/go.tsx': "'use client';\nimport { useRouter } from 'next/navigation';\nexport function Go() { useRouter(); return null; }",
    'components/go.test.tsx': "vi.mock('next/navigation', () => ({ useRouter: () => ({ push() {} }) }));",
  });
  const router = await call('find', { name: 'useRouter' });
  assert.match(router, /^useRouter {2}from next\/navigation\n1 use in 1 file\./);
  assert.match(router, /Also declared in tests, mocks or inside other code: components\/go\.test\.tsx/);
});

test('check does not guess about routes from a file that does not parse', async (t) => {
  const { root, call } = await setup(t, {
    'app/live/page.tsx': "import { cookies } from 'next/headers';\nexport default async function LivePage() { await cookies(); return <p>Live</p>; }",
  });
  await call('check');
  await write(root, 'app/live/page.tsx', "import { cookies } from 'next/headers';\nexport default async function LivePage() { await cookies(); return <p>Live</p>;");
  await write(root, 'app/api/users/route.ts', 'export async function GET() { return Response.json([]);');
  const result = await call('check');
  assert.match(result, /^2 problems from your edit\n[^]*syntax error[^]*syntax error/);
  assert.doesNotMatch(result, /is now static|no longer handles|is gone|now runs/);
});

test('list_routes maps every page and API route', async (t) => {
  const { call } = await setup(t, {
    'app/[user]/page.tsx': 'export default function UserPage() { return <p>User</p>; }',
    'pages/api/legacy.ts': 'export default function handler(req, res) { res.end(); }',
  });
  const all = await call('list_routes');
  assert.match(all, /^\d+ pages, \d+ API routes\n\nPages\n\/:user {2}\S+ {2}app\/\[user\]\/page\.tsx\n/);
  assert.match(all, /\nAPI routes\n[^]*\/api\/users {2}GET, POST {2}app\/api\/users\/route\.ts/);
  assert.match(all, /\n\/api\/legacy {2}any method {2}pages\/api\/legacy\.ts/);
  const pages = await call('list_routes', { kind: 'page', limit: 1 });
  assert.match(pages, /Showing 1 to 1\. Pass offset 1 for more/);
  assert.doesNotMatch(pages, /API route/);
  const users = await call('list_routes', { under: '/api/users' });
  assert.match(users, /\/api\/users\/:id/);
  assert.doesNotMatch(users, /\/:user |\/dashboard/);
  assert.equal(await call('list_routes', { under: '/nowhere' }), 'No route is at or below /nowhere.');
  assert.match(await call('explain', { route: '/api/legacy' }), /^\/api\/legacy {2}any method {2}pages\/api\/legacy\.ts/);
});

test('list_routes shows a large app as sections', async (t) => {
  const { call } = await setup(t, Object.fromEntries(Array.from({ length: 70 }, (_, at) => [`app/settings/s${at}/page.tsx`, 'export default function Page() { return <p />; }'])));
  const all = await call('list_routes');
  assert.match(all, /^73 pages, 2 API routes\. Pass "under" to open a section\.\n\nPages\n\/settings {2}70 pages\n\/dashboard {2}/);
  assert.match(all, /\nAPI routes\n\/api\/users {2}2 API routes$/);
  assert.equal((await call('list_routes', { under: '/settings' })).match(/page\.tsx/g).length, 70);
});

test('components kept in an object lead to the pages that render them', async (t) => {
  const { call, pages } = await setup(t, {
    'components/switch.tsx': 'export function Switch() { return <i />; }',
    'components/parts.tsx': [
      "import { Switch } from './switch';",
      'export const parts = { Settings() { return <Switch />; }, inner: { Row: () => <b /> } };',
      'export const unused = { Settings() { return <Switch />; } };',
    ].join('\n'),
    'components/tab.tsx': "import { parts } from './parts';\nexport const Tab = () => <parts.Settings />;\nexport const Deep = () => <parts.inner.Row />;",
    'components/local.tsx': "import { Switch } from './switch';\nconst own = { Settings() { return <Switch />; } };\nexport const Local = () => <own.Settings />;\nexport const Shadow = ({ own }) => <own.Settings />;",
    'app/tab/page.tsx': "import { Tab } from '@/components/tab';\nexport default function TabPage() { return <Tab />; }",
    'app/deep/page.tsx': "import { Deep } from '@/components/tab';\nexport default function DeepPage() { return <Deep />; }",
    'app/local/page.tsx': "import { Local } from '@/components/local';\nexport default function LocalPage() { return <Local />; }",
    'app/shadow/page.tsx': "import { Shadow } from '@/components/local';\nexport default function ShadowPage() { return <Shadow />; }",
  });
  // A parameter with the same name hides the object, so /shadow is not one of them.
  assert.deepEqual(await pages({ name: 'Switch' }), ['/deep', '/local', '/tab']);
  assert.match(await call('find', { name: 'parts' }), /components\/tab\.tsx:2 [^\n]*<parts\.Settings>\n[^]*components\/tab\.tsx:3 [^\n]*<parts\.inner\.Row>/);
});

test('impact without a name covers what changed', async (t) => {
  const { root, call } = await setup(t, {
    'lib/price.ts': "import { round } from './round';\n// Prices\nexport function price() { return round(1); }\nexport function other() { return 2; }\nexport function old() { return 3; }",
    'lib/round.ts': 'export const round = (value: number) => value;',
    'lib/floor.ts': 'export const round = (value: number) => Math.floor(value);',
    'app/price/page.tsx': "import { price } from '@/lib/price';\nexport default function PricePage() { return <p>{price()}</p>; }",
    'app/other/page.tsx': "import { other } from '@/lib/price';\nexport default function OtherPage() { return <p>{other()}</p>; }",
  });
  assert.match(await call('impact'), /^No code differs/);
  const text = await readFile(path.join(root, 'lib/price.ts'), 'utf8');
  await write(root, 'lib/price.ts', text.replace('// Prices', '// All prices'));
  assert.match(await call('impact'), /^No code differs/);

  // Only the import differs, which changes what price() does.
  await write(root, 'lib/price.ts', text.replace('./round', './floor').replace(/\nexport function old.*/, ''));
  const result = await call('impact');
  assert.match(result, /^Compared with [^\n]*: 1 source file changed\.\nChanged or new: price\n/);
  assert.match(result, /\nPages\n\/price {2}app\/price\/page\.tsx:2\n/);
  assert.match(result, /\nNot followed: uses of removed code \(old/);
  assert.doesNotMatch(result, /\/other/);

  // A directive changes the whole file.
  await write(root, 'lib/price.ts', `'use client';\n${text}`);
  const whole = await call('impact', { list: 'pages' });
  assert.match(whole, /Changed or new: price, other, old\n2 pages\n\n\/other .*uses other\n\/price .*uses price/);
  await assert.rejects(call('impact', { name: 'price', against: 'HEAD' }), /leave out name and file/);
});

test('request paths match routes in the order Next.js picks them', () => {
  const fit = (route, url) => fitRoute(route, readRequestPath(url).segments);
  assert.ok(fit('/api/users/me', '/api/users/me') > fit('/api/users/:id', '/api/users/me'));
  assert.ok(fit('/api/users/:id', '/api/users/me') > fit('/api/*rest', '/api/users/me'));
  assert.equal(fit('/api/users/me', '/api/users/{id}'), undefined);
  assert.notEqual(fit('/api/docs/*slug?', '/api/docs'), undefined);
  assert.equal(fit('/api/docs/*slug', '/api/docs'), undefined);
  assert.deepEqual(readRequestPath('{origin}/api/users?x=1'), { segments: ['api', 'users'] });
  assert.equal(readRequestPath('https://api.example.com/v1').host, 'api.example.com');
  assert.deepEqual(readRequestPath('/base/api/users', '/base').segments, ['api', 'users']);
});

test('result paths start where the agent works', () => {
  const root = path.resolve('/work/repo');
  assert.equal(chooseDisplayRoot(root, path.join(root, 'apps/web')), root);
  assert.equal(chooseDisplayRoot(path.join(root, 'apps/web'), root), path.join(root, 'apps/web'));
  assert.equal(chooseDisplayRoot(path.resolve('/elsewhere'), root), root);
});

test('explain follows a URL kept in an object, and names the requests it cannot read', async (t) => {
  const { call } = await setup(t, {
    'components/edit-user.tsx': [
      "'use client';",
      "import { useMemo } from 'react';",
      'export function EditUser({ id, target }) {',
      '  const endpoint = useMemo(() => id',
      "    ? { method: 'PATCH', url: `/api/users/${id}` }",
      "    : { method: 'POST', url: '/api/users' }, [id]);",
      '  const save = () => fetch(endpoint.url, { method: endpoint.method });',
      '  const remove = () => fetch(endpoint.url, { method: "DELETE" });',
      '  const other = () => fetch(target.url);',
      '  return <button onClick={save} />;',
      '}',
    ].join('\n'),
  });
  const one = await call('explain', { route: '/api/users/[id]' });
  assert.match(one, /edit-user\.tsx:7 [^\n]*\n {2}! there is no PATCH handler at this path/);
  assert.match(one, /edit-user\.tsx:8 [^\n]*\n {2}! there is no DELETE handler at this path/);
  assert.match(one, /Not followed: 1 browser request with a URL built at runtime, which may call this too: components\/edit-user\.tsx:9/);
  assert.match(await call('explain', { route: '/api/users' }), /edit-user\.tsx:7 /);
});
