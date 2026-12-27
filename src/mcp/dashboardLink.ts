import { randomUUID } from 'node:crypto';
import type { CodeTools } from './codeTools.js';
import { isObject } from './protocol.js';

/** The dashboard takes the next free port when its own is busy, so a few after it are tried too. */
const PORTS_TRIED = 10;
const PROBE_TIMEOUT_MS = 500;

/** The part of a project that a dashboard serves. Answers are the same only when all of it is. */
export interface Served {
  version: string;
  projectRoot: string;
  /** Folder that paths in answers start from. */
  displayRoot: string;
}

/** Address of the running dashboard that serves this project, if there is one. */
export async function findDashboard(served: Served, firstPort: number): Promise<string | undefined> {
  const found = await Promise.all(Array.from({ length: PORTS_TRIED }, async (_, index) => {
    const origin = `http://127.0.0.1:${firstPort + index}`;
    try {
      const response = await fetch(`${origin}/api/about`, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS), redirect: 'error' });
      const about: unknown = response.ok ? await response.json() : undefined;
      const same = isObject(about) && about.name === 'nextdevtool' && (Object.keys(served) as (keyof Served)[]).every((key) => about[key] === served[key]);
      return same ? origin : undefined;
    } catch {
      return undefined;
    }
  }));
  return found.find((origin) => origin !== undefined);
}

/**
 * Answers through the running dashboard, so that agents share its index, and from an index of its own
 * when there is no dashboard. It looks for one before the first scan, and stays with its own index after that.
 */
export class SharedTools {
  private readonly session = randomUUID();
  private readonly links = new Map<string, Promise<string | undefined>>();
  private readonly own = new Set<string>();
  private next = 0;

  constructor(private readonly tools: CodeTools, private readonly served: Omit<Served, 'projectRoot'>, private readonly firstPort: number) {}

  /** Scan ahead of the first question, unless a dashboard answers it. */
  async warmUp(): Promise<void> {
    if (!await this.link(await this.tools.directoryOf(undefined))) await this.tools.warmUp();
  }

  async call(name: string, args: Record<string, unknown>, client?: string): Promise<string> {
    const { app, ...rest } = args;
    // A wrong `app` gets its message from the tools themselves.
    const directory = app === undefined || typeof app === 'string' ? await this.tools.directoryOf(app).catch(() => undefined) : undefined;
    const origin = directory && await this.link(directory);
    if (origin) {
      const answer = await this.ask(origin, name, rest, client);
      if (answer) {
        if (answer.isError) throw new Error(answer.text);
        return answer.text;
      }
      this.own.add(directory);
    }
    return this.tools.call(name, args, client);
  }

  private async link(directory: string): Promise<string | undefined> {
    if (this.own.has(directory)) return undefined;
    let link = this.links.get(directory);
    if (!link) {
      link = findDashboard({ ...this.served, projectRoot: directory }, this.firstPort).then((origin) => {
        if (!origin) this.own.add(directory);
        return origin;
      });
      this.links.set(directory, link);
    }
    return link;
  }

  /** Undefined when the dashboard was closed or does not answer as expected. */
  private async ask(origin: string, name: string, args: Record<string, unknown>, client: string | undefined): Promise<{ text: string; isError: boolean } | undefined> {
    try {
      this.next += 1;
      const response = await fetch(`${origin}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-session-id': this.session },
        body: JSON.stringify({
          jsonrpc: '2.0', id: this.next, method: 'tools/call',
          params: { name, arguments: args, ...(client ? { _meta: { 'io.modelcontextprotocol/clientInfo': { name: client } } } : {}) },
        }),
      });
      const message: unknown = response.ok ? await response.json() : undefined;
      const result = isObject(message) && isObject(message.result) ? message.result : undefined;
      const text = Array.isArray(result?.content) && isObject(result.content[0]) ? result.content[0].text : undefined;
      return typeof text === 'string' ? { text, isError: result?.isError === true } : undefined;
    } catch {
      return undefined;
    }
  }
}
