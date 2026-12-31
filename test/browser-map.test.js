import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { CodeTools } from '../dist/mcp/codeTools.js';
import { fitText, isInside, readScreenQuery } from '../dist/search/screenText.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const run = promisify(execFile);

async function setup(t, files) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'nextdevtool-browser-')));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const all = { 'package.json': JSON.stringify({ name: 'shop', dependencies: { next: '16.0.1' } }), ...files };
  const write = async (file, content) => {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), content);
  };
  for (const [file, content] of Object.entries(all)) await write(file, content);
  const tools = new CodeTools({ directory: root, displayRoot: root });
  return { root, write, call: (args) => tools.call('in_browser', args) };
}

const page = (component, from) => `import { ${component} } from '${from}';\nexport default function Page() { return <${component} />; }`;

test('screen text fits placeholders, tags, quotes and whole words', () => {
  const fit = (query, value) => fitText(readScreenQuery(query), value);
  assert.equal(fit('Danger zone', 'danger  zone'), 'whole');
  assert.equal(fit("Don't stop", 'Don’t stop.'), 'whole');
  assert.equal(fit('Read the terms', 'Read <0>the terms</0>'), 'whole');
  assert.equal(fit('You have 14 days left', 'You have {{days}} days left'), 'filled');
  assert.equal(fit('You have 2 items', 'You have {count, plural, one {# item} other {# items}}'), 'filled');
  assert.equal(fit('Hello Sam', '{first} {last}'), undefined);
  assert.equal(fit('zone', 'Danger zone'), 'part');
  assert.equal(fit('zone', 'Two zones'), undefined);
  assert.equal(fit('削除', 'アカウントを削除する'), 'part');
  assert.ok(isInside(readScreenQuery('Welcome back, Sam'), 'Welcome back'));
  assert.ok(!isInside(readScreenQuery('Do you want to delete it?'), 'delete'));
});

test('in_browser goes from text to key, component and page', async (t) => {
  const { call } = await setup(t, {
    'messages/en.json': JSON.stringify({ profile: { danger: 'Danger zone', save: 'Save' }, team: { save: 'Save' }, day_one: '{{count}} day left', day_other: '{{count}} days left', old: 'Nobody shows this' }, null, 2),
    'messages/es.json': JSON.stringify({ profile: { danger: 'Zona de peligro', save: 'Guardar' } }),
    'app/profile/page.tsx': page('Profile', '../../components/profile'),
    'app/team/page.tsx': page('Team', '../../components/team'),
    'components/profile.tsx': "'use client';\nimport { useTranslations } from 'next-intl';\nexport function Profile() {\n  const t = useTranslations('profile');\n  return <section><h2>{t('danger')}</h2><button>{t(1 ? 'save' : 'danger')}</button></section>;\n}",
    'components/team.tsx': "'use client';\nimport { useTranslations } from 'next-intl';\nexport function Team() {\n  const t = useTranslations('team');\n  const { t: plural } = useTranslation();\n  return <button className=\"danger\">{t('save')}{plural('day', { count: 2 })}</button>;\n}",
    'components/team.test.tsx': "t('profile.danger');",
  });
  const danger = await call({ text: 'DANGER ZONE' });
  assert.match(danger, /^"Danger zone" {2}key profile\.danger {2}messages\/en\.json:3\n {2}components\/profile\.tsx:5 {2}in Profile {2}.*\n {4}on \/profile/);
  assert.doesNotMatch(danger, /team/);
  assert.match(await call({ text: 'zona de peligro' }), /key profile\.danger {2}messages\/es\.json:1\n {2}components\/profile\.tsx:5/);
  // The same word under two keys leads to a page each.
  const save = await call({ text: 'Save' });
  assert.match(save, /key profile\.save[^\n]*\n {2}components\/profile\.tsx:5[^\n]*\n {4}on \/profile/);
  assert.match(save, /key team\.save[^\n]*\n {2}components\/team\.tsx:6[^\n]*\n {4}on \/team/);
  const onTeam = await call({ text: 'Save', route: '/team' });
  assert.match(onTeam, /key team\.save/);
  assert.doesNotMatch(onTeam, /key profile\.save/);
  assert.match(onTeam, /Also written in 1 place that \/team does not show/);
  assert.match(await call({ text: '5 days left' }), /^Fits once the placeholders are filled in\.[^]*key day_other[^\n]*\n {2}components\/team\.tsx:6/);
  assert.match(await call({ text: 'Nobody shows this' }), /key old[^\n]*\n {2}No code that shows it was found/);
  assert.match(await call({ text: 'Something else entirely' }), /^No text in the source or its translation files fits/);
  await assert.rejects(call({ text: 'Save', env: true }), /Pass "env" alone/);
  await assert.rejects(call({}), /Pass "text"/);
  await assert.rejects(call({ text: 'Save', route: '/nope' }), /No route matches/);
});

test('in_browser finds text written in the code and leaves out names', async (t) => {
  const { call } = await setup(t, {
    'app/layout.tsx': "import { Bar } from '../components/bar';\nexport default function Layout({ children }) { return <html><body><Bar />{children}</body></html>; }",
    'app/page.tsx': page('Home', '../components/home'),
    'app/api/mail/route.ts': "import { subject } from '../../../lib/mail';\nexport async function POST() { return Response.json(subject); }",
    'components/bar.tsx': 'export function Bar() { return <nav>All your shops</nav>; }',
    'components/home.tsx': [
      "'use client';", "import { TITLE } from '../lib/title';",
      'export function Home({ user, status }) {',
      "  if (status === 'Archived') return null;",
      "  const send = () => fetch('/api/mail', { method: 'POST' });",
      '  return <main id="Archived"><h1>{TITLE}</h1><p>Welcome back, <b>{user.name}</b>!</p>',
      "    <input placeholder=\"Don&apos;t type\" /><button onClick={send}>{status ? 'Archived' : 'Open'}</button></main>;", '}',
    ].join('\n'),
    'lib/title.ts': "export const TITLE = 'Your numbers';",
    'lib/mail.ts': "export const subject = 'Your order is on its way';",
  });
  assert.match(await call({ text: 'Welcome back, Sam!' }), /"Welcome back, \{\}!"\n {2}components\/home\.tsx:6 {2}in Home[^\n]*\n {4}on \//);
  assert.match(await call({ text: "Don't type" }), /components\/home\.tsx:7/);
  const archived = await call({ text: 'Archived' });
  assert.match(archived, /components\/home\.tsx:7/);
  assert.doesNotMatch(archived, /home\.tsx:[46]/);
  assert.match(await call({ text: 'Your numbers' }), /lib\/title\.ts:1 {2}in TITLE[^\n]*\n {4}shown by Home {2}components\/home\.tsx:3\n {4}on \//);
  assert.match(await call({ text: 'All your shops' }), /in layout \/ around 1 page/);
  assert.match(await call({ text: 'Your order is on its way' }), /not part of a page\. \/ can get it through a request/);
});

test('in_browser reads dictionaries, message modules and a shared package', async (t) => {
  const { call, write } = await setup(t, {
    'package.json': JSON.stringify({ name: 'root', workspaces: ['apps/*', 'packages/*'] }),
    'apps/web/package.json': JSON.stringify({ name: 'web', dependencies: { next: '16.0.1' } }),
    'apps/web/app/page.tsx': "import { getDictionary } from '../dictionaries';\nexport default async function Page() { const dict = await getDictionary('en'); return <button>{dict.products.cart}</button>; }",
    'apps/web/app/nav/page.tsx': "const items = [{ name: 'orders', href: '/orders' }];\nexport default function Nav() { return items.map((item) => <a>{t(item.name)}</a>); }",
    'apps/web/app/about/page.tsx': 'export default function About() { return <Trans i18nKey="days" />; }',
    'apps/web/dictionaries/index.ts': "export const getDictionary = (locale) => import(`./${locale}.json`);",
    'apps/web/dictionaries/en.json': JSON.stringify({ products: { cart: 'Add to cart' } }),
    'packages/texts/package.json': JSON.stringify({ name: 'texts' }),
    'packages/texts/locales/en.ts': "export default {\n  orders: 'Your orders',\n  days: `Some days`,\n} as const;",
  });
  assert.match(await call({ text: 'Add to cart' }), /key products\.cart {2}apps\/web\/dictionaries\/en\.json:1\n {2}apps\/web\/app\/page\.tsx:2 {2}in Page[^\n]*\n {4}on \//);
  assert.match(await call({ text: 'Some days' }), /key days [^\n]*:3\n {2}apps\/web\/app\/about\/page\.tsx:1 {2}in About[^\n]*i18nKey="days" \/>; \}\n {4}on \/about/);
  assert.match(await call({ text: 'Your orders' }), /key orders {2}packages\/texts\/locales\/en\.ts:2\n {2}apps\/web\/app\/nav\/page\.tsx:1 [^\n]*\(may be this text\)/);
  await write('packages/texts/locales/en.ts', "export default { orders: 'All orders' };");
  assert.match(await call({ text: 'All orders' }), /key orders/);
});

test('in_browser lists env variables that browser code reads', async (t) => {
  const { call } = await setup(t, {
    'app/page.tsx': "import { Client } from '../components/client';\nexport default function Page() { return <Client token={process.env.SERVER_ONLY ? 1 : 0} />; }",
    'components/client.tsx': "'use client';\nimport { shared } from '../lib/shared';\nimport { save } from '../lib/actions';\nexport function Client() { save(); return <p>{process.env.VERCEL_URL}{process.env.NEXT_PUBLIC_NAME}{process.env.NODE_ENV}{shared()}</p>; }",
    'lib/shared.ts': 'export const shared = () => process.env.SHARED_KEY;',
    'lib/actions.ts': "'use server';\nimport { shared } from './shared';\nexport async function save() { return process.env.ACTION_KEY + shared(); }",
  });
  const text = await call({ env: true });
  assert.match(text, /^Read in browser code without the NEXT_PUBLIC_ prefix: 1\.[^\n]*\nVERCEL_URL\n {2}components\/client\.tsx:4 [^\n]*"use client"\n/);
  assert.match(text, /server and the browser share: 1\.[^\n]*\nSHARED_KEY\n {2}lib\/shared\.ts:1 {2}in shared {2}used by components\/client\.tsx/);
  assert.match(text, /Public: 1\nNEXT_PUBLIC_NAME {2}components\/client\.tsx:4/);
  assert.doesNotMatch(text, /SERVER_ONLY|ACTION_KEY/);
});

test('map prints routes and components', async (t) => {
  const { root } = await setup(t, {
    'app/page.tsx': page('Home', '../components/home'),
    'app/shop/page.tsx': page('Shop', '../../components/shop'),
    'app/api/items/route.ts': 'export async function GET() { return Response.json([]); }',
    'components/home.tsx': "import { Tile } from './tile';\nexport function Home() { return <Tile />; }",
    'components/shop.tsx': "'use client';\nimport { Tile } from './tile';\nexport function Shop() { return <Tile />; }",
    'components/tile.tsx': 'export function Tile() { return <i>x</i>; }',
  });
  const map = async (...args) => (await run(process.execPath, [cli, 'map', root, ...args], { cwd: root })).stdout;
  const [all, shop] = await Promise.all([map(), map('--under', '/shop')]);
  assert.match(all, /^# Map of shop\n\n2 pages, 1 API route, 3 components\./);
  assert.match(all, /\n- \/shop {2}static {2}app\/shop\/page\.tsx {2}Shop\n/);
  assert.match(all, /\n- \/api\/items {2}GET {2}app\/api\/items\/route\.ts\n/);
  assert.match(all, /\ncomponents\/\n- home\.tsx: Home 1\n- shop\.tsx \(client\): Shop 1\n- tile\.tsx: Tile 2\n$/);
  assert.doesNotMatch(shop, /home\.tsx|\/api\/items/);
  assert.match(shop, /Tile 1/);
  await assert.rejects(map('--under', '/nope'), /No route is at or below \/nope/);
});

test('map sums up the folders of a large app', async (t) => {
  const many = Object.fromEntries(Array.from({ length: 301 }, (_, at) => [`components/part${at}.tsx`, `export function Part${at}() { return <i />; }`]));
  many['app/page.tsx'] = Array.from({ length: 301 }, (_, at) => `import { Part${at} } from '../components/part${at}';`).join('\n') + '\nexport default function Page() { return <Part7 />; }';
  const { root } = await setup(t, many);
  const map = async (...args) => (await run(process.execPath, [cli, 'map', root, ...args], { cwd: root })).stdout;
  const [short, all] = await Promise.all([map(), map('--all')]);
  assert.match(short, /\n- components\/ {2}Part7 1, [^\n]* and 297 more\n$/);
  assert.match(all, /\n- part300\.tsx: Part300\n/);
});
