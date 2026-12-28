# Next.js Dev Tool

[![npm version](https://img.shields.io/npm/v/nextdevtool.svg?style=flat)](https://www.npmjs.com/package/nextdevtool)

A local dashboard for Next.js projects. It reads your source and shows the routes, components, data calls, packages and environment variables in it. The same command gives your coding agent smart search over the project.

## ✨ Features

- **Route Visualization** - Interactive map of your app's routing structure
- **Render modes** - See which pages are static, ISR or dynamic, and which file decides it
- **Components** - See which components run on the client or the server, and which files import each other
- **Hooks and data fetching** - Search every hook call, data call and cached function
- **API Explorer** - List route handlers and server actions, and send requests to your dev server
- **Packages** - See declared versions and the files that import each package
- **Environment variables** - See names and where they are read. Values are never shown.
- **Assets** - Find files in `public/` that no source file or stylesheet names
- **Code search for agents** - An MCP server that lets a coding agent find components, screen text, requests and API handlers by file and line
- **Agent memory** - Notes that coding agents save, share and find again next to the code they are about, with a page to manage them
- **Live** - Follow routes, errors and logs from a running Next.js 16 dev server

## 🚀 Quick Start

Requires Node.js 22.12 or later. Run it in the folder of a Next.js project. In any other kind of project it stops with a message that says so.

### One-Off Usage
```bash
npx nextdevtool
```

### Global Installation
```bash
npm install -g nextdevtool
nextdevtool
```

### Local Installation
```bash
npm install --save-dev nextdevtool
npx nextdevtool
```

The first time you run it in a project, it asks whether to connect the coding agents it finds: Claude Code, Cursor, Codex or VS Code. Pick them by number, or press Enter to skip.

### Options

### Specify custom port (default: 4747)

```bash
nextdevtool --port 3000
```

If that port is busy, nextdevtool uses the next free port.

### Point at a Next.js dev server

```bash
nextdevtool --target http://localhost:3000
```

When `--target` is omitted, nextdevtool looks for the dev server running in the project (Next.js 16) and then tries ports 3000–3010. Pass `--target` for a server it does not find.

The API explorer sends requests to the target, so a target on another machine needs `--allow-remote-target`. The dashboard still starts when that probe does not find a dev server, including when `/_next/mcp` is unavailable.

The API explorer keeps wrapped handlers in the inventory and marks unknown methods and request fields. Resolvable local re-exports show both the route file and its implementation. File links open in a local VS Code instance when it can access the checkout. The Try panel sends a request to the selected Next server when the source proves a method.

When the dev server exposes `/_next/mcp` (Next.js 16 and later), nextdevtool polls `get_routes`, `get_errors`, `get_logs`, and `get_compilation_issues`, tails the log file from `get_logs`, and pushes those updates over the dashboard event stream. `get_compilation_issues` is Turbopack only. A missing or failing compilation tool leaves the rest of the dashboard up. Next.js 14/15, a stopped dev server, and MCP errors keep the static scan on screen.

The Live panel compares source route templates with the route inventory reported by the dev server. Filter the comparison by confirmed, source only, or live only.

### Specify project directory (default: current directory)

```bash
nextdevtool ./path/to/nextjs-app
```

### Select an app in a monorepo

```bash
nextdevtool . --list-apps
nextdevtool . --app apps/web
nextdevtool . --app @workspace/web --target http://localhost:3000
```

Discovery reads `package.json` workspaces or `pnpm-workspace.yaml`. The scan follows the selected app’s imports into resolvable shared workspace packages and keeps sibling Next.js apps out of its route inventory. Restart the dashboard after changing workspace membership.

### Export JSON snapshots and compare revisions

```bash
nextdevtool ./checkout-before --app apps/web --json > before.json
nextdevtool ./checkout-after --app apps/web --diff before.json > changes.json
```

`--json` writes one snapshot to stdout. `--diff` reports added and removed route files, handler methods, and environment reads. Repeated environment reads are counted by variable name, file, and client/server side. Line moves alone produce no changes.

The dashboard and JSON commands inspect source by default. For a trusted project, start the dashboard with `--evaluate-config` to evaluate its Next.js config and load its environment files. This uses the Next.js version installed in the project, so install the project's packages first.

### Give a coding agent smart search (MCP)

`npx nextdevtool` is for you and for your coding agents. While the dashboard runs, agents get search tools that parse the project, so they tell a definition from a use, an import, a type, screen text or a comment, and return the file and line instead of whole files. They need no dev server. When `next dev` runs with Next.js 16 or later, the `dev_server` tool also reads its compile problems, page errors and log through the MCP endpoint built into Next.js.

Answer the question at the first start to connect an agent, or ask for it again:

```bash
npx nextdevtool --connect
```

This adds one setting to the agent, only for the agents you pick:

| Agent | What changes |
| --- | --- |
| Claude Code | Runs `claude mcp add` in the root of the project. The setting is private to you. |
| Cursor | Adds an entry to `.cursor/mcp.json` |
| Codex | Adds a table to `.codex/config.toml`. Codex reads it in projects that it trusts. |
| VS Code | Adds an entry to `.vscode/mcp.json` |

You never start a second server. With that setting, the agent looks for the running dashboard of the project on ports 4747 to 4756 and uses it, so several agents share one index. When the dashboard is closed, on another port, of another version or started in another folder, the agent starts its own copy in the background. The notes are the same either way.

To connect another agent, or to do it by hand, give it the command `npx -y nextdevtool mcp`. In JSON settings that looks like this:

```json
{
  "mcpServers": {
    "nextdevtool": { "type": "stdio", "command": "npx", "args": ["-y", "nextdevtool", "mcp"] }
  }
}
```

An agent that takes an address can use `http://127.0.0.1:4747/mcp`, which works only while the dashboard runs. A project folder can follow `mcp` in the command; without one, the current folder is used.

In a monorepo with several Next.js apps, the question connects the agent to the app that the dashboard shows. Without `--app` in the command, the agent gets the list of apps and passes the one it needs as `app`.

| Tool | What it does | Example |
| --- | --- | --- |
| `search_code` | Finds names, screen text, hooks, requests, handlers, env reads or any line. Filters combine. | `{ "kind": "fetch", "url": "/api/users", "in": "client" }` |
| `find_references` | Lists every use of a component, function, hook or type, also under another import name | `{ "name": "UserCard" }` |
| `trace_api` | Shows the handlers at an API path and the code that calls it | `{ "url": "/api/users/[id]" }` |
| `list_routes` | Lists every page with how it renders and every API route with its methods, each with its file | `{ "under": "/settings" }` |
| `route_context` | Describes one page or API route: files, components, requests with their handlers, server actions and env variables | `{ "route": "/dashboard" }` |
| `change_impact` | Before an edit, lists the pages, layouts, API routes, components and tests that depend on a name or file. With neither, it covers everything changed since the last git commit | `{ "against": "main" }` |
| `check_edit` | After an edit, warns about lost pages and API routes, pages that became dynamic, env variables that can reach the browser, requests without a handler and syntax errors | `{}` |
| `dev_server` | Asks the running dev server for compile problems, errors in open pages and the last log lines | `{ "logs": 50 }` |
| `read_symbol` | Returns one function or component instead of the whole file | `{ "name": "UserCard" }` |
| `list_notes` | Reads the project memory, all of it or by words, kind, route, name or file | `{ "route": "/checkout" }` |
| `add_note` | Saves a note, linked to a route, name or file, or about the whole project | `{ "text": "…", "kind": "decision", "name": "placeOrder" }` |
| `edit_note` | Changes a note, or confirms that it is still true | `{ "id": "k3f9a2", "version": 1, "confirm": true }` |
| `delete_note` | Deletes a note | `{ "id": "k3f9a2", "version": 1 }` |

`search_code` filters by `kind`, `in` (client or server), `route`, `url`, `inside` and `path`. `inside` takes the name of a function, call or element, so `{ "kind": "fetch", "inside": "useEffect" }` finds requests made in an effect. Shortened names work too: `usr card` finds `UserCard`. For text that comes from a JSON translation file, the result is the `t()` call that shows it.

Requests made through your own API client are linked to their handlers too. A function counts as a client when it puts one of its parameters in a request URL, so `request('/users')`, `api.get('/users')`, an `axios.create()` instance and a hook that returns such a function all work, also across files. `trace_api` also follows a URL that is kept in an object, such as `fetch(endpoint.url)`, and names the browser requests whose URL it could not read.

`check_edit` compares the source with the last git commit, so uncommitted work from before the session counts too. Pass `{ "against": "main" }` for another commit or branch. To see only what the agent changes, set a checkpoint first with `{ "checkpoint": true }`. A checkpoint is kept in memory until the server stops, apart for each agent session. Every answer says what it was compared with. It reports an env variable when browser code reads it, or when a server component writes `process.env.NAME` straight into an element. A value that first goes through a variable or a helper such as `env.NAME` is not followed, so keep running your type check, tests and build.

For the current git changes, `change_impact` compares each function, component, type and variable with the last commit and follows only those that differ. Changes to comments around them are left out. Removed code, stylesheets and other files that are not source are named in the answer but not followed.

`dev_server` finds the dev server of your project by itself on ports 3000 to 3010, or on the port that Next.js notes in its build folder, and ignores servers of other projects. For another port, start the server with `nextdevtool mcp --target http://localhost:4000`; only addresses on your own computer are accepted. Errors in pages are known only while a page is open in a browser, and compile problems only with Turbopack.

Long lists can be paged with `limit` and `offset`; `change_impact` also takes `list`, such as `{ "name": "Button", "list": "pages", "offset": 25 }`. An answer stops at 30,000 characters. Values that look like credentials written in the source, such as `process.env.KEY ?? "sk-..."`, are shown as `[masked]`. This catches common formats, not every secret.

The tools never change your source. The only thing they write in your project is the memory described below. `check_edit` writes the committed source to a temporary folder, scans it and deletes it. The server covers the app and the workspace packages the app imports, and picks up saved files on the next call. It does not run your code or read `.env` files.

### Agent memory

Agents forget what they learned when a session ends. With the note tools above they save decisions, warnings, unfinished work and remarks, and every agent that uses nextdevtool on the project can read the same notes. Once there is a note, agents that connect are told to read the notes first, but an agent can skip that, so ask it to check the project notes when it matters.

- **Notes come back with the code.** A note linked to a route, name or file is added to the answer when an agent looks up that code with `route_context`, `read_symbol`, `find_references`, `trace_api` or `change_impact`.
- **Old notes are marked.** When the linked code changes or is gone, the note says "check again" until someone confirms or edits it. Comments and formatting do not count. A note on a route follows the page or handler file itself, not everything it imports.
- **You stay in charge.** The Agent memory page of the dashboard shows all notes. Search, add, edit, pin or delete them there. Changes by agents appear while the page is open.
- **Nothing is overwritten.** Several agents and the dashboard can write at once. A change based on an older version of a note is refused.

The notes are in `.nextdevtool/memory.json` in the folder of the Next.js app. The folder is created with the first note and keeps itself out of git. To share the notes with your team, delete `.nextdevtool/.gitignore` and commit `memory.json`. Values that look like credentials are masked before saving, in common formats only, so read the file before you share it.

### Host the dashboard behind an authenticated proxy

The dashboard listens on loopback by default. For a protected remote preview, configure an authenticated HTTPS reverse proxy, preserve the public `Host` header, and make the dashboard port reachable only from that proxy.

```bash
nextdevtool ./apps/web --host 0.0.0.0 --authenticated-proxy-origin https://inspector.example.com
```

See [Security](SECURITY.md) for deployment boundaries, release checks, and reporting.

### Open the dashboard in a browser

```bash
nextdevtool --open
```

### Show the full error

A failed command prints one line. Set `NEXTDEVTOOL_DEBUG=1` to add the stack trace for a bug report.

### Show help

```bash
nextdevtool --help
```

## Upgrading

### From 2.0

- A `--target` that is not on your computer now needs `--allow-remote-target`.
- Components, and environment reads, in files that only client code imports are now labelled client. A `--diff` against a snapshot saved with 2.0 lists those environment reads as removed and added once.
- `routes` in the JSON output now includes `not-found`, `forbidden`, `unauthorized`, `global-error` and `global-not-found` files.

### From 1.x

- Node.js 22.12 or later is required.
- The default port is 4747. It was 8787.
- The browser opens only with `--open`. `--open false` is no longer accepted.
- `--target` is optional.
- A `--host` other than loopback needs `--authenticated-proxy-origin`.
- The Next.js config is read as text unless you pass `--evaluate-config`.

## Contributing

Bug reports and pull requests are welcome on [GitHub](https://github.com/nandeeswaran97/nextdevtool). Start with the [contributing guide](https://github.com/nandeeswaran97/nextdevtool/blob/main/CONTRIBUTING.md).

## License

[MIT](LICENSE)
