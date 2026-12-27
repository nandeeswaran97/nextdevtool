import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { normalizePath } from '../analyzer/importResolver.js';
import { chooseDisplayRoot, CodeTools, INSTRUCTIONS, TOOLS } from '../mcp/codeTools.js';
import { createResponder, failure, isObject, VERSION_KEY, type McpConnection } from '../mcp/protocol.js';
import { keepHeapSmall } from '../search/memory.js';
import { readBoundedText } from './security.js';

const MAX_REQUEST = 1024 * 1024;
const MAX_CONNECTIONS = 200;
const SESSION_HEADER = 'mcp-session-id';

export interface AgentServerOptions {
  projectRoot: string;
  version: string;
  /** Next.js dev server on this computer, when the user named one. */
  target?: string;
}

/**
 * The tools for coding agents at one address of the dashboard, as MCP over Streamable HTTP.
 * Each request gets one JSON answer. The project is indexed for search when the first agent connects.
 * The origin checks of the dashboard apply here too.
 */
export function agentRoutes({ projectRoot, version, target }: AgentServerOptions): Hono {
  const app = new Hono();
  const root = normalizePath(projectRoot);
  const displayRoot = chooseDisplayRoot(normalizePath(process.cwd()), root);
  let shared: CodeTools | undefined;
  const tools = () => {
    if (!shared) {
      keepHeapSmall();
      shared = new CodeTools({ directory: root, displayRoot, ...(target !== undefined ? { target } : {}) });
      // Scan ahead of the first question. Each call reports a scan that failed.
      shared.warmUp().catch(() => undefined);
    }
    return shared;
  };
  const respond = createResponder({
    name: 'nextdevtool',
    version,
    instructions: INSTRUCTIONS,
    tools: TOOLS,
    callTool: (name, args, { id, client }) => tools().call(name, args, client, id),
  });
  const connections = new Map<string, McpConnection>();

  const connect = (id: string): McpConnection => {
    const known = connections.get(id) ?? { id };
    // The connection used longest ago makes room.
    connections.delete(id);
    if (connections.size >= MAX_CONNECTIONS) connections.delete(connections.keys().next().value!);
    connections.set(id, known);
    return known;
  };

  /** Lets `nextdevtool mcp` find the dashboard of its project. */
  app.get('/api/about', (c) => c.json({ name: 'nextdevtool', version, projectRoot: root, displayRoot }));

  app.post('/mcp', async (c) => {
    // A page of another origin cannot send this type without a preflight request, which is refused.
    if (c.req.header('content-type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') return c.json(failure(null, -32600, 'Send JSON.'), 415);
    const { text, truncated } = await readBoundedText(c.req.raw.body, MAX_REQUEST);
    if (truncated) return c.json(failure(null, -32600, 'The request is too large.'), 413);
    let message: unknown;
    try {
      message = JSON.parse(text);
    } catch {
      return c.json(failure(null, -32700, 'Parse error'), 400);
    }
    if (!isObject(message)) return c.json(failure(null, -32600, 'Send one JSON-RPC message.'), 400);
    const { id, method } = message;
    // Notifications, and responses that older clients may send, need no answer.
    if (typeof id !== 'string' && typeof id !== 'number' || typeof method !== 'string') {
      return typeof method === 'string' || 'result' in message || 'error' in message ? c.body(null, 202) : c.json(failure(null, -32600, 'Invalid request'), 400);
    }
    const params = isObject(message.params) ? message.params : {};
    const asked = isObject(params._meta) ? params._meta[VERSION_KEY] : undefined;
    if (asked !== undefined) {
      const headers: [string, unknown][] = [['mcp-protocol-version', asked], ['mcp-method', method], ...(method === 'tools/call' ? [['mcp-name', params.name] as [string, unknown]] : [])];
      const wrong = headers.find(([name, value]) => c.req.header(name) !== value);
      if (wrong) return c.json(failure(id, -32020, `Header mismatch: ${wrong[0]} does not match the request body.`), 400);
    }
    if (method === 'initialize' || method === 'server/discover') tools();

    // The current revision has no sessions, so agents with the same name share a checkpoint there.
    const session = asked !== undefined ? 'current' : method === 'initialize' ? randomUUID() : c.req.header(SESSION_HEADER) ?? 'unnamed';
    const answer = await respond(id, method, params, connect(session));
    if (method === 'initialize') c.header(SESSION_HEADER, session);
    const code = asked !== undefined && isObject(answer.error) ? answer.error.code : undefined;
    return c.json(answer, code === -32601 ? 404 : code === -32022 ? 400 : 200);
  });

  // The server sends nothing on its own, so there is no stream to open.
  app.all('/mcp', (c) => {
    c.header('Allow', 'POST');
    return c.text('This is the MCP address of nextdevtool, for coding agents. Agents send POST requests here.', 405);
  });

  return app;
}
