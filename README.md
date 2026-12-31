# Next.js Dev Tool

[![npm version](https://img.shields.io/npm/v/nextdevtool.svg?style=flat)](https://www.npmjs.com/package/nextdevtool)

A local dashboard for Next.js projects. It reads your source and shows the routes, components, data calls, packages and environment variables in it. The same command tells your coding agent what an edit reaches and what it broke.

## ✨ Features

- **Route Visualization** - Interactive map of your app's routing structure
- **Render modes** - See which pages are static, ISR or dynamic, and which file decides it
- **Components** - See which components run on the client or the server, and which files import each other
- **Hooks and data fetching** - Search every hook call, data call and cached function
- **API Explorer** - List route handlers and server actions, and send requests to your dev server
- **Packages** - See declared versions and the files that import each package
- **Environment variables** - See names and where they are read. Values are never shown.
- **Assets** - Find files in `public/` that no source file or stylesheet names
- **Tools for coding agents** - An MCP server that shows an agent which pages, API routes and tests a change reaches, what an edit broke, how the app is built and what the dev server reports
- **Map for agents without MCP** - `nextdevtool map` prints the routes and components as short text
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

### Give a coding agent the same view (MCP)

`npx nextdevtool` is for you and for your coding agents. While the dashboard runs, agents get 7 tools that read the project from its syntax trees, for questions that a text search answers badly: what does this change reach, and what did my edit break? They need no dev server. When `next dev` runs with Next.js 16 or later, the `errors` tool also reads its compile errors, page errors and log through the MCP endpoint built into Next.js.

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

You never start a second server. With that setting, the agent looks for the running dashboard of the project on ports 4747 to 4756 and uses it, so several agents share one index. When the dashboard is closed, on another port, of another version or started in another folder, the agent starts its own copy in the background.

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
| `impact` | Before an edit, lists the pages, layouts, API routes and tests that a component, function or file reaches, each with the path to it. With neither name nor file, it covers everything changed since the last git commit | `{ "name": "UserCard" }` |
| `check` | After an edit, lists what it broke: API routes and pages that are gone but still in use, requests without a handler, pages that became dynamic, env variables that can reach the browser, and syntax errors. Then the pages to look at and the tests to run | `{}` |
| `list_routes` | Maps the app: every page with how it renders and every API route with its methods. A large app comes back as sections to open | `{ "under": "/settings" }` |
| `explain` | Describes one page or API route: layouts, main components, requests and tRPC calls with their handlers, server actions and, for an API route, its callers | `{ "route": "/dashboard" }` |
| `find` | Lists every real use of a component, function, hook or type, also under another import name, with the props that each use passes | `{ "name": "UserCard" }` |
| `in_browser` | Goes from text seen on screen, in any language, to its translation key or place in the code, the component that shows it and the pages it is on. With `env`, lists the env variables that browser code reads | `{ "text": "Danger zone" }` |
| `errors` | Asks the running dev server for compile errors, errors in open pages and errors in its log, and names the other pages that use the same code | `{}` |

`impact`, `find` and `explain` follow imports through index files and new names, `import()`, `require()` and `next/dynamic`, requests to your API routes, and tRPC calls to the procedures behind them. When something could not be followed, such as a URL built at runtime, the answer says so and names the place.

Requests made through your own API client are linked to their handlers too. A function counts as a client when it puts one of its parameters in a request URL, so `request('/users')`, `api.get('/users')`, an `axios.create()` instance and a hook that returns such a function all work, also across files. A URL that is kept in an object, such as `fetch(endpoint.url)`, or in a constant or a `new Request()` is followed as well.

`check` compares the source with the last git commit, so uncommitted work from before the session counts too. Pass `{ "against": "main" }` for another commit or branch. To see only what the agent changes, set a checkpoint first with `{ "checkpoint": true }`. A checkpoint is kept until the server stops, apart for each agent session. When it is gone, `{ "against": "checkpoint" }` says so and compares with the last commit. Every answer says what it was compared with. It reports an env variable when browser code reads it, or when a server component writes `process.env.NAME` straight into an element. A value that first goes through a variable or a helper such as `env.NAME` is not followed. `check` does not check types, so keep running your type check, tests and build.

For the current git changes, `impact` compares each function, component, type and variable with the last commit and follows only those that differ. Changes to comments around them are left out. Removed code, stylesheets and other files that are not source are named in the answer but not followed.

`errors` finds the dev server of your project by itself on ports 3000 to 3010, or on the port that Next.js notes in its build folder, and ignores servers of other projects. For another port, start the server with `nextdevtool mcp --target http://localhost:4000`; only addresses on your own computer are accepted. Errors in pages are known only while a page is open in a browser, and compile errors only with Turbopack. Pass `{ "logs": 50 }` for the last log lines of every kind.

`in_browser` reads translation files in JSON, TypeScript or JavaScript that are named after their language, in a folder such as `messages`, `locales`, `i18n` or `dictionaries` of the app or a shared package. It follows keys passed to `t()` and similar functions, `<Trans i18nKey>`, and dictionaries such as `dict.cart.add`. Text with a value filled in is found too: "You have 14 days left" leads to "You have {{days}} days left". For a short text that is in many places, add the page: `{ "text": "Save", "route": "/settings/profile" }`. A key that is put together at runtime is marked as one that may be the text. `{ "env": true }` lists the variables without the `NEXT_PUBLIC_` prefix first, because they are undefined in the browser, and those in code that the server and the browser share.

Long lists can be paged with `limit` and `offset`; `impact` also takes `list`, such as `{ "name": "Button", "list": "pages", "offset": 25 }`. An answer stops at 30,000 characters. Values that look like credentials written in the source, such as `process.env.KEY ?? "sk-..."`, are shown as `[masked]`. This catches common formats, not every secret.

To start faster, the tools keep what they read from each source file in your user cache folder: `~/Library/Caches/nextdevtool` on macOS, `%LOCALAPPDATA%\nextdevtool\Cache` on Windows and `~/.cache/nextdevtool` on Linux. A file is read again when its text changes. The saved index holds names and strings from your source, so only your user account can open it on macOS and Linux. It takes about 40 MB for an app with 3,500 files, and is deleted after 14 days without use. Set `NEXTDEVTOOL_CACHE=off` to turn it off, or `NEXTDEVTOOL_CACHE_DIR` to use another folder. You can delete the folder at any time.

The tools never write in your project. `check` and `impact` write the committed source to a temporary folder to compare with it, scan it and delete it. The server covers the app and the workspace packages the app imports, and picks up saved files on the next call. It does not run your code or read `.env` files.

### Print a map for agents without MCP

```bash
nextdevtool map
nextdevtool map ./checkout --app apps/web --under /settings
```

`map` prints every page with how it renders and its main components, every API route with its methods, and the components by folder with the number of pages that use each. It is Markdown on stdout, and nothing is written in your project. An app with more than 300 components gets one line for each folder; `--under` opens one part of the app, and `--all` lists everything.

To let an agent use it, add a line such as "Run `npx nextdevtool map` to see the routes and components" to your `AGENTS.md`. That stays right as the code changes, unlike a saved copy.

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

### From 2.3

The tools for coding agents have new names, and agents pick them up at their next start. The setting in the agent stays the same. If your own rules or prompts name a tool, change the name:

| Before | Now |
| --- | --- |
| `change_impact` | `impact` |
| `check_edit` | `check` |
| `route_context`, `trace_api` | `explain` |
| `find_references` | `find` |
| `dev_server` | `errors` |
| `search_code`, `read_symbol` | Removed. Agents search text and read files with their own tools |
| `list_notes`, `add_note`, `edit_note`, `delete_note` | Removed with the agent memory |

The agent memory and its dashboard page are gone. Saved notes stay in `.nextdevtool/memory.json`, which nextdevtool no longer reads. Keep what you need, then delete the folder.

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
