#!/usr/bin/env node

import path from 'node:path';
import { Command } from 'commander';
import nextEnv from '@next/env';
import { offerConnection } from './connect.js';
import { pathExists, readJson } from './files.js';
import { discoverWorkspace, selectWorkspaceApp } from './analyzer/workspace.js';
import { diffSnapshots } from './analyzer/snapshotDiff.js';
import { generateSnapshot } from './analyzer/projectIndex.js';
import { normalizePath } from './analyzer/importResolver.js';
import { hasInstalledNext } from './analyzer/projectScanner.js';
import { CodeTools, chooseDisplayRoot, INSTRUCTIONS, TOOLS } from './mcp/codeTools.js';
import { mapAnswer, type MapOptions } from './mcp/mapAnswer.js';
import { SharedTools } from './mcp/dashboardLink.js';
import { serveStdio } from './mcp/stdio.js';
import { redactSnapshotEnv } from './ui/env.js';
import { startVisualizerServer } from './server/index.js';
import { CodeIndex } from './search/codeIndex.js';
import { keepHeapSmall } from './search/memory.js';
import { isLoopbackTarget, normalizeTargetUrl } from './server/resolveTarget.js';
import type { VisualizerOptions, VisualizerServer } from './types.js';

const DEFAULT_PORT = 4747;

interface CliOptions {
  port?: string;
  host?: string;
  authenticatedProxyOrigin?: string;
  open?: boolean;
  connect?: boolean;
  target?: string;
  allowRemoteTarget?: boolean;
  app?: string;
  listApps?: boolean;
  json?: boolean;
  diff?: string;
  sourceOnly?: boolean;
  evaluateConfig?: boolean;
}

function parsePort(value: string): number {
  if (!/^\d+$/.test(value)) {
    throw new Error('Invalid port provided.');
  }
  const port = Number(value);
  if (port < 1 || port > 65535) {
    throw new Error('Invalid port provided.');
  }
  return port;
}

async function resolvePackageVersion(): Promise<string> {
  try {
    const pkgPath = path.resolve(import.meta.dirname, '..', 'package.json');
    const pkg = (await readJson(pkgPath)) as { version?: string };
    return pkg.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/** Prints the message alone. Set NEXTDEVTOOL_DEBUG=1 to include the stack for a bug report. */
function reportError(error: unknown): void {
  const debug = Boolean(process.env.NEXTDEVTOOL_DEBUG);
  const text = error instanceof Error ? (debug ? error.stack : undefined) ?? error.message : String(error);
  console.error(`\n✖ ${text}\n`);
}

function describeTarget(server: VisualizerServer): string {
  if (!server.target) {
    return '   Next dev server: none found on ports 3000-3010. Showing the static scan.\n   If yours uses another port, pass --target http://localhost:<port>.';
  }
  const how = server.target.source === 'flag' ? 'from --target' : 'found automatically';
  if (!server.target.reachable) {
    return `   Next dev server: ${server.target.url} is not answering. Showing the static scan until it starts.`;
  }
  const mcp = server.target.mcpReachable ? 'MCP reachable' : 'MCP unavailable';
  return `   Next dev server: ${server.target.url} (${how}; ${mcp})`;
}

async function readSnapshotFile(file: string): Promise<unknown> {
  const resolved = path.resolve(file);
  if (!(await pathExists(resolved))) throw new Error(`Snapshot file not found: ${resolved}`);
  try {
    return await readJson(resolved) as unknown;
  } catch {
    throw new Error(`${resolved} is not valid JSON. Create it with nextdevtool --json.`);
  }
}

/** Serve the code search to a coding agent. Stdout carries only protocol messages. */
async function runMcp(directory: string, app: string | undefined, target: string | undefined, version: string): Promise<void> {
  if (target !== undefined && !isLoopbackTarget(normalizeTargetUrl(target))) {
    throw new Error(`${normalizeTargetUrl(target)} is not on this computer. The errors tool only reads a dev server that runs here.`);
  }
  console.log = console.error;
  keepHeapSmall();
  const requested = normalizePath(directory);
  const displayRoot = chooseDisplayRoot(normalizePath(process.cwd()), requested);
  const own = new CodeTools({
    directory: requested,
    displayRoot,
    ...(app !== undefined ? { app } : {}),
    ...(target !== undefined ? { target } : {}),
  });
  // A dashboard may read another dev server than the one named here.
  const tools = target === undefined ? new SharedTools(own, { version, displayRoot }, DEFAULT_PORT) : own;
  process.stdout.on('error', () => process.exit());
  // Scan ahead of the first question. A folder that cannot be scanned is reported
  // by each tool call too, because agents often hide what a server prints.
  tools.warmUp().catch(reportError);
  await serveStdio({
    name: 'nextdevtool',
    version,
    tools: TOOLS,
    instructions: INSTRUCTIONS,
    callTool: (name, args) => tools.call(name, args),
  }, process.stdin, process.stdout);
  // Every call is answered, so a first scan that is still running has no reader. The callback waits for the last answer.
  process.stdout.write('', () => process.exit());
}

/** Print the map to stdout, for agents without MCP. */
async function runMap(directory: string, app: string | undefined, options: MapOptions): Promise<void> {
  const requested = normalizePath(directory);
  const workspace = await discoverWorkspace(requested);
  const selected = selectWorkspaceApp(workspace, requested, app);
  const index = new CodeIndex(selected.directory, workspace, chooseDisplayRoot(normalizePath(process.cwd()), requested));
  await index.refresh();
  // `nextdevtool map | head` closes the pipe early.
  process.stdout.on('error', () => process.exit());
  console.log(mapAnswer(index, selected.name, options));
}

async function main() {
  const program = new Command();
  const version = await resolvePackageVersion();

  program
    .name('nextdevtool')
    .description('A local dashboard for your Next.js project, and smart search over it for coding agents')
    .version(version)
    // Options after `mcp` belong to it, although the dashboard has some with the same name.
    .enablePositionalOptions();

  program
    .command('mcp')
    .description('Started by coding agents, not by you: answers them over stdio, through the running dashboard when there is one')
    .argument('[projectRoot]', 'Path to the Next.js project', process.cwd())
    .option('--app <name-or-path>', 'Select a Next.js app by package name or workspace-relative path')
    .option('--target <url>', 'Address of the Next.js dev server on this computer, for the errors tool')
    .action((projectRoot: string, options: { app?: string; target?: string }) =>
      runMcp(path.resolve(projectRoot), options.app ?? program.opts<CliOptions>().app, options.target, version));

  program
    .command('map')
    .description('Print a compact map of the routes and components, for coding agents that do not use MCP')
    .argument('[projectRoot]', 'Path to the Next.js project', process.cwd())
    .option('--app <name-or-path>', 'Select a Next.js app by package name or workspace-relative path')
    .option('--under <route>', 'Only routes at or below this path, such as /settings, and the components on their pages')
    .option('--all', 'List every component of a large app instead of a summary of each folder')
    .action((projectRoot: string, { app, ...options }: { app?: string; under?: string; all?: boolean }) =>
      runMap(path.resolve(projectRoot), app ?? program.opts<CliOptions>().app, options));

  program
    .argument('[projectRoot]', 'Path to the Next.js project', process.cwd())
    .option('-p, --port <number>', 'Port to run the visualizer on. If it is busy, the next free port is used', String(DEFAULT_PORT))
    .option('-H, --host <host>', 'Host to bind the server to', '127.0.0.1')
    .option('--authenticated-proxy-origin <url>', 'HTTPS origin of an authenticated reverse proxy in front of the dashboard')
    .option('-o, --open', 'Open the visualizer in your default browser', false)
    .option('--connect', 'Ask again which coding agents to connect to this project')
    .option('-t, --target <url>', 'Next.js dev server URL. When omitted, the project\'s running dev server and ports 3000-3010 are tried')
    .option('--allow-remote-target', 'Accept a --target on another machine. The API explorer sends requests to it')
    .option('--list-apps', 'List Next.js apps in the workspace')
    .option('--app <name-or-path>', 'Select a Next.js app by package name or workspace-relative path')
    .option('--json', 'Write a source-only snapshot to stdout without starting the dashboard')
    .option('--diff <snapshot>', 'Compare a saved JSON snapshot with the current source scan')
    .option('--source-only', 'Inspect source without evaluating config or loading environment files (default)')
    .option('--evaluate-config', 'Evaluate Next.js config and load environment files for a trusted project')
    .action(async (projectRootArg: string, options: CliOptions) => {
      const requested = path.resolve(projectRootArg);
      const workspace = await discoverWorkspace(requested);
      if (options.listApps) {
        if (options.diff) throw new Error('--list-apps and --diff cannot be combined.');
        if (options.json) {
          console.log(JSON.stringify(workspace.apps.map(({ name, relativePath }) => ({ name, path: relativePath })), null, 2));
        } else if (!workspace.apps.length) {
          console.log('No Next.js apps detected.');
        } else {
          for (const app of workspace.apps) console.log(`${app.relativePath}\t${app.name}`);
        }
        return;
      }

      const selected = selectWorkspaceApp(workspace, requested, options.app);
      const projectRoot = selected.directory;
      if (!selected.hasRouter) {
        console.error(`\n⚠ No app/ or pages/ folder in ${projectRoot}, so no routes will be listed.`);
      }
      if (options.evaluateConfig && (options.sourceOnly || options.json || options.diff)) {
        throw new Error('--evaluate-config is only available for dashboard scans of trusted projects.');
      }
      if (options.json || options.diff) {
        const previous = options.diff ? await readSnapshotFile(options.diff) : undefined;
        const snapshot = redactSnapshotEnv(await generateSnapshot(projectRoot, { workspace, evaluateConfig: false }));
        console.log(JSON.stringify(options.diff ? diffSnapshots(previous, snapshot) : snapshot, null, 2));
        return;
      }

      if (options.evaluateConfig) {
        if (!hasInstalledNext(projectRoot)) {
          console.error('\n⚠ Next.js is not installed in this project, so --evaluate-config cannot run next.config. Install the project\'s packages first. Reading the file as text for now.');
        }
        nextEnv.loadEnvConfig(projectRoot);
      }

      let port: number;
      try {
        port = parsePort(options.port ?? String(DEFAULT_PORT));
      } catch (error) {
        console.error(`\n✖ ${error instanceof Error ? error.message : error}\n`);
        process.exitCode = 1;
        return;
      }

      const host = options.host ?? '127.0.0.1';
      const serverOptions: VisualizerOptions = {
        projectRoot,
        workspace,
        evaluateConfig: options.evaluateConfig === true,
        port,
        host,
        ...(options.authenticatedProxyOrigin ? { authenticatedProxyOrigin: options.authenticatedProxyOrigin } : {}),
        openBrowser: Boolean(options.open),
        agents: { version },
      };
      if (options.target !== undefined) {
        serverOptions.targetUrl = options.target;
        serverOptions.allowRemoteTarget = options.allowRemoteTarget === true;
      }

      let server: VisualizerServer | null = null;

      async function cleanup() {
        if (server) {
          await server.close().catch((error: unknown) => {
            console.error('Error while shutting down server', error);
          });
          server = null;
        }
      }

      process.on('SIGINT', () => {
        void cleanup().finally(() => process.exit());
      });

      process.on('SIGTERM', () => {
        void cleanup().finally(() => process.exit());
      });

      try {
        server = await startVisualizerServer(serverOptions);
        const url = options.authenticatedProxyOrigin ?? `http://${host.includes(':') ? `[${host}]` : host}:${server.port}`;
        if (server.port !== port) {
          console.log(`\nPort ${port} is busy. nextdevtool is using ${server.port} instead.`);
        }
        console.log(`\n🚀 Next.js Dev Tool running at ${url}`);
        console.log(`   Watching project: ${projectRoot}`);
        console.log(describeTarget(server));
        if (!options.authenticatedProxyOrigin) console.log(`   Coding agents (MCP): ${url}/mcp`);
        console.log('');
      } catch (error) {
        reportError(error);
        await cleanup();
        process.exitCode = 1;
        return;
      }

      const interactive = process.stdin.isTTY && process.stdout.isTTY && !process.env.CI;
      if (interactive && !options.authenticatedProxyOrigin) {
        await offerConnection({
          folder: workspace.root,
          ...(workspace.apps.length > 1 ? { app: selected.relativePath } : {}),
          input: process.stdin,
          output: process.stdout,
          again: options.connect === true,
        }).catch(reportError);
      } else if (options.connect) {
        console.error('--connect asks a question, so run it in a terminal. The README shows how to connect an agent by hand.');
      }
    });

  program.parseAsync(process.argv).catch((error: unknown) => {
    reportError(error);
    process.exitCode = 1;
  });
}

void main();
