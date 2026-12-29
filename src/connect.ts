import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { pathExists } from './files.js';
import { isObject } from './mcp/protocol.js';

const NAME = 'nextdevtool';

/** The project that agents are connected to. */
export interface ConnectTarget {
  /** Folder that people open in their agent: the root of the workspace. */
  folder: string;
  /** Path of the Next.js app from there. Unset when it is the only one. */
  app?: string;
}

interface Agent {
  name: string;
  /** What connecting does, shown before the user picks it. */
  action: string;
  installed: (folder: string) => Promise<boolean>;
  /** Returns the line that tells what was done. */
  connect: (target: ConnectTarget) => Promise<string>;
}

const serverArguments = ({ app }: ConnectTarget): string[] => ['-y', NAME, 'mcp', ...(app !== undefined ? ['--app', app] : [])];

export const AGENTS: readonly Agent[] = [
  {
    name: 'Claude Code',
    action: 'runs "claude mcp add"',
    installed: () => onPath('claude'),
    connect: async (target) => {
      const { code, output } = await run('claude', ['mcp', 'add', NAME, '--', 'npx', ...serverArguments(target)], target.folder);
      if (code === 0) return 'added for you in this project';
      if (/already exists/i.test(output)) return 'was already connected';
      throw new Error(`"claude mcp add" failed: ${output.trim().split('\n')[0] || `exit code ${code}`}`);
    },
  },
  {
    name: 'Cursor',
    action: 'writes .cursor/mcp.json',
    installed: (folder) => anyExists(path.join(folder, '.cursor'), path.join(homedir(), '.cursor')),
    connect: (target) => addToJson(target.folder, '.cursor/mcp.json', 'mcpServers', {
      // Cursor can start a server in another folder than the project's.
      type: 'stdio', command: 'npx', args: [...serverArguments(target), '${workspaceFolder}'],
    }),
  },
  {
    name: 'Codex',
    action: 'writes .codex/config.toml',
    installed: (folder) => anyExists(path.join(folder, '.codex'), path.join(homedir(), '.codex')),
    connect: async (target) => {
      const name = '.codex/config.toml';
      const file = path.join(target.folder, name);
      const before = await readIfExists(file);
      if (new RegExp(`^\\s*\\[\\s*mcp_servers\\s*\\.\\s*["']?${NAME}["']?\\s*\\]`, 'm').test(before)) return `was already in ${name}`;
      // A table can be added at the end of any TOML file. JSON strings are valid TOML strings.
      const table = `[mcp_servers.${NAME}]\ncommand = "npx"\nargs = [${serverArguments(target).map((item) => JSON.stringify(item)).join(', ')}]\n`;
      await write(file, before ? `${before.replace(/\n*$/, '\n\n')}${table}` : table);
      return `added to ${name}. Codex reads it in projects that it trusts`;
    },
  },
  {
    name: 'VS Code',
    action: 'writes .vscode/mcp.json',
    installed: async (folder) => await anyExists(path.join(folder, '.vscode')) || onPath('code'),
    connect: (target) => addToJson(target.folder, '.vscode/mcp.json', 'servers', { type: 'stdio', command: 'npx', args: serverArguments(target) }),
  },
];

/** Add the server to an agent's JSON settings and keep everything else in them. */
async function addToJson(folder: string, name: string, key: string, entry: object): Promise<string> {
  const file = path.join(folder, name);
  const before = await readIfExists(file);
  const byHand = `Add this under "${key}" yourself:\n${JSON.stringify({ [NAME]: entry }, null, 2)}`;
  let settings: unknown = {};
  try {
    if (before.trim()) settings = JSON.parse(before.replace(/^\uFEFF/, ''));
  } catch {
    // Comments are allowed in some of these files, and writing it again would remove them.
    throw new Error(`${name} is not plain JSON, so it was left as it is. ${byHand}`);
  }
  const servers = isObject(settings) ? settings[key] ?? {} : undefined;
  if (!isObject(settings) || !isObject(servers)) throw new Error(`${name} has another structure than expected, so it was left as it is. ${byHand}`);
  if (Object.hasOwn(servers, NAME)) return `was already in ${name}`;
  await write(file, `${JSON.stringify({ ...settings, [key]: { ...servers, [NAME]: entry } }, null, 2)}\n`);
  return `added to ${name}`;
}

export interface ConnectOptions extends ConnectTarget {
  input: Readable;
  output: Writable;
  agents?: readonly Agent[];
  /** File that remembers which projects were asked about. */
  stateFile?: string;
  /** Ask again, also when the question was answered before. */
  again?: boolean;
}

/** Ask once per project which installed agents to connect. Nothing is changed for an agent the user does not pick. */
export async function offerConnection(options: ConnectOptions): Promise<void> {
  const { folder, input, output, agents = AGENTS, stateFile = path.join(homedir(), `.${NAME}`, 'asked.json'), again = false } = options;
  const say = (text: string) => output.write(`${text}\n`);
  const asked = await readAsked(stateFile);
  if (!again && asked.includes(folder)) return;
  const installed: Agent[] = [];
  for (const agent of agents) if (await agent.installed(folder)) installed.push(agent);
  if (!installed.length) {
    if (again) say(`No coding agent was found. nextdevtool can connect ${agents.map(({ name }) => name).join(', ')}. For others, see the README.`);
    return;
  }

  say('Connect a coding agent, so it can see what an edit reaches and check it through nextdevtool?');
  const width = Math.max(...installed.map(({ name }) => name.length));
  for (const [index, agent] of installed.entries()) say(`  ${index + 1}  ${agent.name.padEnd(width)}  ${agent.action}`);
  output.write('Type the numbers, such as 1 or 1 2, or press Enter to skip: ');
  const reply = await readReply(input);
  if (reply === undefined) return;
  await fs.mkdir(path.dirname(stateFile), { recursive: true })
    .then(() => fs.writeFile(stateFile, `${JSON.stringify([...new Set([...asked, folder])], null, 2)}\n`))
    // The question comes back next time.
    .catch(() => undefined);

  const picked = [...new Set(reply.split(/[\s,]+/).filter(Boolean))];
  const wrong = picked.filter((item) => !installed[Number(item) - 1]);
  if (wrong.length) say(`Not in the list: ${wrong.join(', ')}.`);
  const chosen = installed.filter((_, index) => picked.includes(String(index + 1)));
  for (const agent of chosen) {
    try {
      say(`✔ ${agent.name}: ${await agent.connect({ folder, ...(options.app !== undefined ? { app: options.app } : {}) })}.`);
    } catch (error) {
      say(`✖ ${agent.name}: ${error instanceof Error ? error.message : error}`);
    }
  }
  say(chosen.length ? `Start a new agent session in ${folder} to use it.` : 'Skipped. Run nextdevtool --connect to choose later.');
}

/** One line, or undefined when the input ends first. */
async function readReply(input: Readable): Promise<string | undefined> {
  // Without `terminal`, Ctrl+C still reaches the process and stops the dashboard.
  const lines = createInterface({ input, terminal: false });
  try {
    for await (const line of lines) return line.trim();
    return undefined;
  } finally {
    lines.close();
    input.pause();
  }
}

async function readAsked(file: string): Promise<string[]> {
  try {
    const asked: unknown = JSON.parse(await fs.readFile(file, 'utf8'));
    return Array.isArray(asked) ? asked.filter((item) => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

async function readIfExists(file: string): Promise<string> {
  return fs.readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
}

async function write(file: string, text: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text);
}

async function anyExists(...files: string[]): Promise<boolean> {
  return (await Promise.all(files.map(pathExists))).includes(true);
}

async function onPath(command: string): Promise<boolean> {
  const endings = process.platform === 'win32' ? (process.env.PATHEXT ?? '.EXE;.CMD').split(';') : [''];
  const folders = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  return anyExists(...folders.flatMap((folder) => endings.map((ending) => path.join(folder, `${command}${ending}`))));
}

function run(command: string, args: string[], cwd: string): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve, reject) => {
    // On Windows the command is a .cmd file, which only a shell can start.
    const shell = process.platform === 'win32';
    const child = spawn(command, shell ? args.map(quoteForCmd) : args, { cwd, shell, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', (chunk: string) => { output += chunk; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, output }));
  });
}

/** App paths are the only arguments that vary. Characters that cmd.exe acts on are refused, because quoting does not stop all of them. */
function quoteForCmd(value: string): string {
  if (/["%!^&|<>\r\n]/.test(value)) throw new Error(`The app path ${value} cannot be passed to a command on Windows. Run "claude mcp add" yourself, as the README shows.`);
  return /\s/.test(value) ? `"${value}"` : value;
}
