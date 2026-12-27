import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { createResponder, failure, isObject, type JsonObject, type McpConnection, type McpServerOptions } from './protocol.js';

/**
 * Serve tools over stdio, one JSON-RPC message per line.
 * Resolves when the client closes stdin and the calls in progress are answered.
 */
export async function serveStdio(options: McpServerOptions, input: Readable, output: Writable): Promise<void> {
  const respond = createResponder(options);
  const connection: McpConnection = { id: randomUUID() };
  const running = new Map<string | number, Promise<void>>();
  const cancelled = new Set<string | number>();
  const send = (message: JsonObject) => output.write(`${JSON.stringify(message)}\n`);

  const answer = async (id: string | number, method: string, params: JsonObject) => {
    const message = await respond(id, method, params, connection);
    if (!cancelled.has(id)) send(message);
    running.delete(id);
    cancelled.delete(id);
  };

  for await (const line of createInterface({ input, crlfDelay: Infinity })) {
    if (!line.trim()) continue;
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      send(failure(null, -32700, 'Parse error'));
      continue;
    }
    if (!isObject(message) || typeof message.method !== 'string') {
      // A response has no method, and this server sends no requests that could have one.
      if (!isObject(message) || !('result' in message || 'error' in message)) send(failure(null, -32600, 'Invalid request'));
      continue;
    }
    const params = isObject(message.params) ? message.params : {};
    const { id } = message;
    if (typeof id !== 'string' && typeof id !== 'number') {
      const target = params.requestId;
      if (message.method === 'notifications/cancelled' && (typeof target === 'string' || typeof target === 'number') && running.has(target)) cancelled.add(target);
      continue;
    }
    running.set(id, answer(id, message.method, params));
  }
  await Promise.all(running.values());
}
