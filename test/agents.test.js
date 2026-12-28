import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { normalizePath } from '../dist/analyzer/importResolver.js';
import { AGENTS, offerConnection } from '../dist/connect.js';
import { CodeTools, chooseDisplayRoot } from '../dist/mcp/codeTools.js';
import { SharedTools } from '../dist/mcp/dashboardLink.js';
import { startVisualizerServer } from '../dist/server/index.js';

const MODERN = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };

async function project(t, files = {}) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'nextdevtool-agents-')));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const all = {
    'package.json': JSON.stringify({ name: 'app', dependencies: { next: '16.0.1' } }),
    'app/page.tsx': 'export default function Home() { return <p>Welcome home</p>; }',
    ...files,
  };
  for (const [file, content] of Object.entries(all)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), content);
  }
  return root;
}

let nextPort = 45_300;
async function dashboard(t, root, options = {}) {
  const server = await startVisualizerServer({ projectRoot: root, port: nextPort, openBrowser: false, agents: { version: '1.0.0' }, targetUrl: 'http://127.0.0.1:9', ...options });
  nextPort = server.port + 20;
  let open = true;
  const close = async () => {
    if (open) await server.close();
    open = false;
  };
  t.after(close);
  return { port: server.port, origin: `http://127.0.0.1:${server.port}`, close };
}

let nextId = 0;
async function post(origin, method, params = {}, headers = {}, raw) {
  const response = await fetch(`${origin}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: raw ?? JSON.stringify({ jsonrpc: '2.0', id: ++nextId, method, params }),
  });
  const text = await response.text();
  return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : undefined };
}
const textOf = ({ body }) => body.result.content[0].text;

test('the dashboard answers agents at /mcp', async (t) => {
  const { origin } = await dashboard(t, await project(t));
  const opened = await post(origin, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'one', version: '1' } });
  assert.equal(opened.body.result.serverInfo.name, 'nextdevtool');
  // Nobody is sent to an empty memory.
  assert.match(opened.body.result.instructions, /^This project has a memory[^.]*\. It is empty now, so do not call list_notes/);
  const session = opened.headers.get('mcp-session-id');
  assert.ok(session);
  assert.equal((await post(origin, '', {}, {}, JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }))).status, 202);

  const listTools = async () => (await post(origin, 'tools/list')).body.result.tools;
  const upfront = (list) => list.filter((tool) => tool._meta?.['anthropic/alwaysLoad']).map((tool) => tool.name);
  const tools = await listTools();
  assert.deepEqual(upfront(tools), ['change_impact']);
  assert.match(tools.find((tool) => tool.name === 'list_notes').description, /There were none when you connected/);
  assert.ok(tools.every((tool) => !('upfront' in tool)));
  assert.match(textOf(await post(origin, 'tools/call', { name: 'search_code', arguments: { query: 'welcome' } })), /app\/page\.tsx:1 {2}text/);

  // The dashboard shows the notes of agents, with the name each agent gave itself.
  await post(origin, 'tools/call', { name: 'add_note', arguments: { text: 'Keep it short.', name: 'Home' } }, { 'mcp-session-id': session });
  const { notes } = await (await fetch(`${origin}/api/notes`)).json();
  assert.deepEqual(notes.map(({ text, author }) => [text, author]), [['Keep it short.', 'one']]);

  // From the first note on, agents that connect are told to read it.
  const later = await post(origin, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'two', version: '1' } });
  assert.match(later.body.result.instructions, /^This project has a memory[^]*change it, call list_notes/);
  const toolsLater = await listTools();
  assert.deepEqual(upfront(toolsLater), ['change_impact', 'list_notes']);
  assert.match(toolsLater.find((tool) => tool.name === 'list_notes').description, /at the start of every task/);

  assert.equal((await fetch(`${origin}/mcp`)).status, 405);
  assert.equal((await post(origin, '', {}, {}, 'not json')).body.error.code, -32700);
  assert.equal((await post(origin, '', {}, {}, '[]')).status, 400);
});

test('/mcp follows the header rules of the 2026-07-28 revision', async (t) => {
  const { origin } = await dashboard(t, await project(t));
  const call = (method, params, headers) => post(origin, method, { ...params, _meta: MODERN }, { 'mcp-protocol-version': '2026-07-28', 'mcp-method': method, ...headers });
  const found = await call('tools/call', { name: 'search_code', arguments: { query: 'Home' } }, { 'mcp-name': 'search_code' });
  assert.equal(found.body.result.resultType, 'complete');
  assert.equal(found.headers.get('mcp-session-id'), null);
  const wrong = await call('tools/call', { name: 'search_code', arguments: { query: 'Home' } }, { 'mcp-name': 'other' });
  assert.deepEqual([wrong.status, wrong.body.error.code], [400, -32020]);
  const missing = await call('nope');
  assert.deepEqual([missing.status, missing.body.error.code], [404, -32601]);
  const future = await post(origin, 'tools/list', { _meta: { ...MODERN, 'io.modelcontextprotocol/protocolVersion': '1900-01-01' } }, { 'mcp-protocol-version': '1900-01-01', 'mcp-method': 'tools/list' });
  assert.deepEqual([future.status, future.body.error.code], [400, -32022]);
});

test('other websites cannot reach /mcp, and it is off behind a proxy', async (t) => {
  const root = await project(t);
  const { origin, port } = await dashboard(t, root);
  assert.equal((await post(origin, 'tools/list', {}, { origin: 'https://example.com' })).status, 403);
  assert.equal((await post(origin, 'tools/list', {}, { 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await post(origin, 'tools/list', {}, { 'content-type': 'text/plain' })).status, 415);
  assert.equal((await fetch(`${origin}/api/about`, { headers: { origin: 'https://example.com' } })).status, 403);
  const { request } = await import('node:http');
  const rebound = await new Promise((resolve, reject) => {
    const sent = request({ host: '127.0.0.1', port, path: '/mcp', method: 'POST', headers: { host: `evil.example:${port}`, 'content-type': 'application/json' } }, (response) => {
      response.resume();
      resolve(response.statusCode);
    });
    sent.on('error', reject);
    sent.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }));
  });
  assert.equal(rebound, 403);

  const proxied = await dashboard(t, root, { authenticatedProxyOrigin: 'https://inspector.example.com' });
  const status = await new Promise((resolve, reject) => {
    const sent = request({ host: '127.0.0.1', port: proxied.port, path: '/mcp', method: 'POST', headers: { host: 'inspector.example.com', 'content-type': 'application/json' } }, (response) => {
      response.resume();
      resolve(response.statusCode);
    });
    sent.on('error', reject);
    sent.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }));
  });
  assert.equal(status, 404);
});

test('agents that share the dashboard keep their own checkpoints', async (t) => {
  const root = await project(t);
  const { origin } = await dashboard(t, root);
  const check = async (session, args) => textOf(await post(origin, 'tools/call', { name: 'check_edit', arguments: args }, { 'mcp-session-id': session }));
  await check('a', { checkpoint: true });
  await writeFile(path.join(root, 'app/page.tsx'), 'export default function Home() { return <p>Changed text here</p>; }');
  await check('b', { checkpoint: true });
  assert.match(await check('a', {}), /^Compared with the checkpoint[^]*Changed: app\/page\.tsx/);
  assert.match(await check('b', {}), /^No scanned source file differs from the checkpoint/);
});

test('nextdevtool mcp answers through a running dashboard, and by itself once that is closed', async (t) => {
  const root = await project(t);
  const { port, close } = await dashboard(t, root);
  const displayRoot = chooseDisplayRoot(normalizePath(process.cwd()), normalizePath(root));
  const make = (version, directory = root) => {
    const own = new CodeTools({ directory: normalizePath(directory), displayRoot });
    let scans = 0;
    const call = own.call.bind(own);
    own.call = (...args) => { scans += 1; return call(...args); };
    return { tools: new SharedTools(own, { version, displayRoot }, port), scans: () => scans };
  };
  const linked = make('1.0.0');
  await linked.tools.warmUp();
  assert.match(await linked.tools.call('search_code', { query: 'welcome' }, 'agent one'), /app\/page\.tsx:1/);
  await linked.tools.call('add_note', { text: 'Through the dashboard.' }, 'agent one');
  await assert.rejects(linked.tools.call('search_code', {}, 'agent one'), /./);
  assert.equal(linked.scans(), 0);
  assert.equal(JSON.parse(await readFile(path.join(root, '.nextdevtool/memory.json'), 'utf8')).notes[0].author, 'agent one');

  // Another version can have other tools, and another project other code.
  const older = make('0.9.0');
  assert.match(await older.tools.call('search_code', { query: 'welcome' }), /app\/page\.tsx:1/);
  assert.equal(older.scans(), 1);
  const other = make('1.0.0', await project(t));
  await other.tools.call('search_code', { query: 'welcome' });
  assert.equal(other.scans(), 1);

  await close();
  assert.match(await linked.tools.call('list_notes', {}, 'agent one'), /Through the dashboard\./);
  assert.equal(linked.scans(), 1);
});

async function answer(folder, reply, options = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  let shown = '';
  output.setEncoding('utf8').on('data', (chunk) => { shown += chunk; });
  input.end(reply);
  await offerConnection({ folder, input, output, stateFile: path.join(folder, 'home', 'asked.json'), ...options });
  return shown;
}
const fileAgents = AGENTS.filter(({ name }) => name !== 'Claude Code').map((agent) => ({ ...agent, installed: async () => true }));

test('connecting an agent keeps its other settings and is asked once', async (t) => {
  const root = await project(t, {
    '.cursor/mcp.json': JSON.stringify({ mcpServers: { other: { command: 'x' } }, more: 1 }),
    '.codex/config.toml': 'model = "m"\n\n[mcp_servers.other]\ncommand = "x"',
    '.vscode/mcp.json': '{\n  // mine\n  "servers": {}\n}',
  });
  const shown = await answer(root, '1, 2 3 9\n', { agents: fileAgents, app: 'apps/web' });
  assert.match(shown, /1 {2}Cursor {3}writes \.cursor\/mcp\.json/);
  assert.match(shown, /Not in the list: 9\./);
  assert.deepEqual(JSON.parse(await readFile(path.join(root, '.cursor/mcp.json'), 'utf8')), {
    mcpServers: { other: { command: 'x' }, nextdevtool: { type: 'stdio', command: 'npx', args: ['-y', 'nextdevtool', 'mcp', '--app', 'apps/web', '${workspaceFolder}'] } },
    more: 1,
  });
  assert.equal(await readFile(path.join(root, '.codex/config.toml'), 'utf8'),
    'model = "m"\n\n[mcp_servers.other]\ncommand = "x"\n\n[mcp_servers.nextdevtool]\ncommand = "npx"\nargs = ["-y", "nextdevtool", "mcp", "--app", "apps/web"]\n');
  // A file with comments is left alone, and the reply says what to add.
  assert.match(shown, /✖ VS Code: \.vscode\/mcp\.json is not plain JSON[^]*"nextdevtool"/);
  assert.match(await readFile(path.join(root, '.vscode/mcp.json'), 'utf8'), /\/\/ mine/);

  assert.equal(await answer(root, '1\n', { agents: fileAgents }), '');
  assert.match(await answer(root, '1 2\n', { agents: fileAgents, again: true }), /Cursor: was already in[^]*Codex: was already in/);
});

test('skipping the question changes nothing, and closing the input asks again', async (t) => {
  const root = await project(t);
  assert.doesNotMatch(await answer(root, '', { agents: fileAgents }), /Skipped/);
  assert.match(await answer(root, '\n', { agents: fileAgents }), /Skipped\. Run nextdevtool --connect/);
  await assert.rejects(readFile(path.join(root, '.cursor/mcp.json')), { code: 'ENOENT' });
  assert.equal(await answer(root, '\n', { agents: fileAgents }), '');
});
