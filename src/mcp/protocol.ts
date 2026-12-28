/** MCP revision that carries its version on each request. */
const MODERN_VERSIONS = ['2026-07-28'];
/** Revisions that open with an `initialize` request, newest first. */
const LEGACY_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
export const VERSION_KEY = 'io.modelcontextprotocol/protocolVersion';
const CLIENT_KEY = 'io.modelcontextprotocol/clientInfo';
/** Short, because the first note that is saved changes what agents are told. */
const LIST_TTL_MS = 60_000;

export interface McpTool {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** Asks Claude Code to show the whole tool from the start. It shows only the names of the others until it searches for one. */
  upfront?: true;
  /** What a tool that writes does. Without it, the tool only reads. */
  writes?: 'adds' | 'changes';
}

/** One agent that talks to the server. */
export interface McpConnection {
  id: string;
  /** Name that the agent gave itself. */
  client?: string;
}

export interface Introduction {
  instructions: string;
  tools: readonly McpTool[];
}

export interface McpServerOptions {
  name: string;
  version: string;
  tools: readonly McpTool[];
  /** What an agent is told when it connects, and the tools as it sees them. Read each time, because it depends on the project. */
  introduce: () => Promise<Introduction>;
  /** Returns the text for the agent. A thrown error is reported as a failed tool call. */
  callTool: (name: string, args: Record<string, unknown>, connection: McpConnection) => Promise<string>;
}

export type JsonObject = Record<string, unknown>;

class RpcError extends Error {
  constructor(readonly code: number, message: string, readonly data?: unknown) {
    super(message);
  }
}

export const isObject = (value: unknown): value is JsonObject => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const clientName = (info: unknown) => isObject(info) && typeof info.name === 'string' ? info.name : undefined;

/**
 * The answers of an MCP server, apart from how messages travel. Speaks both the
 * current MCP revision and the earlier ones that start with `initialize`.
 */
export function createResponder(options: McpServerOptions): (id: string | number, method: string, params: JsonObject, connection: McpConnection) => Promise<JsonObject> {
  const { tools } = options;
  const serverInfo = { name: options.name, version: options.version };
  const capabilities = { tools: {} };
  const handle = async (method: string, params: JsonObject, connection: McpConnection): Promise<JsonObject> => {
    switch (method) {
      case 'initialize': {
        const asked = params.protocolVersion;
        const client = clientName(params.clientInfo);
        if (client) connection.client = client;
        return {
          protocolVersion: typeof asked === 'string' && LEGACY_VERSIONS.includes(asked) ? asked : LEGACY_VERSIONS[0]!,
          capabilities,
          serverInfo,
          instructions: (await options.introduce()).instructions,
        };
      }
      case 'ping':
        return {};
      case 'server/discover':
        return { supportedVersions: MODERN_VERSIONS, capabilities, instructions: (await options.introduce()).instructions, ttlMs: LIST_TTL_MS, cacheScope: 'public' };
      case 'tools/list':
        return {
          tools: (await options.introduce()).tools.map(({ writes, upfront, ...tool }) => ({
            ...tool,
            ...(upfront ? { _meta: { 'anthropic/alwaysLoad': true } } : {}),
            annotations: { readOnlyHint: !writes, ...(writes ? { destructiveHint: writes === 'changes' } : {}), openWorldHint: false },
          })),
          ttlMs: LIST_TTL_MS,
          cacheScope: 'public',
        };
      case 'tools/call': {
        const { name } = params;
        const tool = tools.find((item) => item.name === name);
        if (!tool) throw new RpcError(-32602, `Unknown tool: ${String(name)}`);
        const args = params.arguments ?? {};
        if (!isObject(args)) throw new RpcError(-32602, 'Tool arguments must be an object.');
        const meta = isObject(params._meta) ? params._meta : {};
        const client = clientName(meta[CLIENT_KEY]) ?? connection.client;
        try {
          return { content: [{ type: 'text', text: await options.callTool(tool.name, args, { id: connection.id, ...(client ? { client } : {}) }) }], isError: false };
        } catch (error) {
          return { content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], isError: true };
        }
      }
      default:
        throw new RpcError(-32601, `Method not found: ${method}`);
    }
  };

  return async (id, method, params, connection) => {
    try {
      const meta = isObject(params._meta) ? params._meta : {};
      const version = meta[VERSION_KEY];
      if (version !== undefined && !MODERN_VERSIONS.includes(String(version))) {
        throw new RpcError(-32022, 'Unsupported protocol version', { supported: MODERN_VERSIONS, requested: version });
      }
      const result = await handle(method, params, connection);
      const modern = version !== undefined || method === 'server/discover';
      return {
        jsonrpc: '2.0', id,
        result: modern ? { resultType: 'complete', ...result, _meta: { 'io.modelcontextprotocol/serverInfo': serverInfo } } : result,
      };
    } catch (error) {
      const known = error instanceof RpcError;
      return failure(id, known ? error.code : -32603, error instanceof Error ? error.message : String(error), known ? error.data : undefined);
    }
  };
}

export function failure(id: string | number | null, code: number, message: string, data?: unknown): JsonObject {
  return { jsonrpc: '2.0', id, error: { code, message, ...(data !== undefined ? { data } : {}) } };
}
