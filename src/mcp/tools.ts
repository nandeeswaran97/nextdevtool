import { SearchError } from '../search/search.js';
import type { McpTool } from './protocol.js';

/** Routes that list_routes returns, one line each. */
export const MAX_ROUTES = 200;
export const IMPACT_LISTS = ['pages', 'layouts', 'api', 'components', 'other', 'tests'] as const;

const limit = { type: 'integer', minimum: 1, maximum: 200 };
const offset = { type: 'integer', minimum: 0, description: 'Results to skip, to read the next page.' };
const app = { type: 'string', description: 'Next.js app to use, by package name or folder such as apps/web. Needed only when the workspace has several.' };

export const INSTRUCTIONS =
  'These tools read this Next.js app by meaning, from a syntax tree of every file. Before you change a component, function or file, call impact: it follows re-exports, dynamic imports, API requests and tRPC calls to the pages and tests that a text search misses. ' +
  'After you edit, call check. In an unknown app, start with list_routes, then explain for one page or API route. Use find for the real uses of one name, and errors for what the running dev server reports. ' +
  'To go from text seen on screen to its translation key, component and page, or to list the env variables that browser code reads, call in_browser. For any other string, use your own text search. ' +
  'The tools cover the app and the workspace packages it imports, not node_modules, and see files saved on disk at the next call. Only errors needs a running dev server. ' +
  '[masked] stands for a credential written in the source, so read the file itself before you edit that line.';

const APP_TOOLS: readonly McpTool[] = [
  {
    name: 'impact',
    title: 'See what a change reaches',
    upfront: true,
    description: 'Before an edit, or to answer where something is shown or used: the pages, layouts, API routes and tests that a component, function, hook, type or file reaches, directly or through other code, each with the path to it. ' +
      'Says when a use could not be followed. Pass a name, a file, or both. For text seen on screen, call in_browser. {} covers everything changed since the last git commit.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Exact name.' },
        file: { type: 'string', description: 'File that declares it. Alone, it covers everything the file declares.' },
        against: { type: 'string', description: 'Without name and file: cover what changed since this git commit or branch, such as main, or since "checkpoint". Default as in check.' },
        list: { type: 'string', enum: [...IMPACT_LISTS], description: 'Return only this list, whole, to page through with limit and offset.' },
        limit: { ...limit, description: 'Rows to return from the list. Default 50.' },
        offset: { ...offset, description: 'Rows of the list to skip.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'check',
    title: 'Check an edit',
    upfront: true,
    description: 'After an edit, call it with {}: compares the source with the last git commit and lists what the edit broke, then the pages to look at and the tests to run. ' +
      'Finds API routes and pages that are gone but still in use, requests without a handler, static pages that became dynamic, server env variables that reach the browser, and syntax errors. It does not check types.',
    inputSchema: {
      type: 'object',
      properties: {
        against: { type: 'string', description: 'What to compare with: a git commit or branch such as HEAD~1 or main, or "checkpoint". Default: the last checkpoint you set, or else HEAD. Outside git, the state when this server started.' },
        checkpoint: { type: 'boolean', description: 'After this check, remember the project as it is now and compare later edits with it. Set one before you start when there is uncommitted work that is not yours. It is lost when the server restarts.' },
        limit: { ...limit, description: 'Problems to return. Default 25.' },
        offset: { ...offset, description: 'Problems to skip.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'list_routes',
    title: 'List all routes',
    description: 'Map the app: every page with how it renders and every API route with its methods, each with its file. A large app comes back as sections with a count. Pass "under" to open one. Use it first in an unknown project.',
    inputSchema: {
      type: 'object',
      properties: {
        under: { type: 'string', description: 'Only routes at or below this path, such as /settings or /api/users.' },
        kind: { type: 'string', enum: ['page', 'api'], description: 'Only pages, or only API routes.' },
        limit: { ...limit, maximum: MAX_ROUTES, description: `Routes to return, each on its own line. Default ${MAX_ROUTES}.` },
        offset,
      },
      additionalProperties: false,
    },
  },
  {
    name: 'explain',
    title: 'Explain a page or API route',
    description: 'What one page or API route is made of, in one short answer. For a page: its file, layouts, main components as a tree, requests and tRPC calls with the handler behind each, and server actions. For an API route: its handler, inputs and every place that calls it. Use it before you change a page or an endpoint.',
    inputSchema: {
      type: 'object',
      properties: {
        route: { type: 'string', description: 'A path such as /dashboard, /users/[id] or /api/users.' },
      },
      required: ['route'],
      additionalProperties: false,
    },
  },
  {
    name: 'find',
    title: 'Find real uses',
    description: 'Every real use of one component, function, hook, type or variable, tests included. Follows imports, so uses under another name, through index files, dynamic imports and tRPC are found, and other things with the same name are left out. Shows the props that each JSX use passes. Also works for names from packages, such as useRouter. Use it before a rename or a change of props.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Exact name.' },
        file: { type: 'string', description: 'File that declares it. Needed when more than one file declares the name.' },
        limit: { ...limit, description: 'Uses outside tests to return. Default 50.' },
        offset,
      },
      required: ['name'],
      additionalProperties: false,
    },
  },
  {
    name: 'in_browser',
    title: 'Find screen text and browser env variables',
    description: 'From what a browser gets to the code behind it. Pass "text" as it is seen on screen, in any language: returns its translation key or the place in the code, the component that shows it and the pages it is on. Text with a name or number filled in is found too. ' +
      'Or pass "env": true for every env variable that browser code reads, those that are undefined there first. Not a general text search: ids, comments and other strings are left out.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Text on screen, such as a heading, button or message.' },
        route: { type: 'string', description: 'With text: only places that this page shows, such as /settings/profile. For short texts such as Save.' },
        env: { type: 'boolean', description: 'List the env variables read in browser code instead.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'errors',
    title: 'Read errors from the running app',
    description: 'Ask the running "next dev" of this app (Next.js 16 or later) for compile errors in all routes, runtime errors in the pages open in a browser and errors in its log. Each runtime error comes with the line in your code, the other pages that use that code, and whether the file was edited since the last commit. The first call can take a while on a large app.',
    inputSchema: {
      type: 'object',
      properties: {
        logs: { type: 'integer', minimum: 0, maximum: 200, description: 'Also return this many of the last log lines of every kind.' },
        query: { type: 'string', description: 'Only log lines that contain this text.' },
      },
      additionalProperties: false,
    },
  },
];

export const TOOLS: readonly McpTool[] = APP_TOOLS.map((tool) => {
  const schema = tool.inputSchema as { properties: object };
  return { ...tool, inputSchema: { ...schema, properties: { ...schema.properties, app } } };
});

interface PropertySchema { type: string; enum?: string[]; minimum?: number; maximum?: number }

/** Check a call against the tool's own schema, so the agent gets a message it can act on. */
export function checkArguments(name: string, args: Record<string, unknown>): void {
  const schema = TOOLS.find((tool) => tool.name === name)!.inputSchema as { properties: Record<string, PropertySchema>; required?: string[] };
  for (const [key, value] of Object.entries(args)) {
    const property = Object.hasOwn(schema.properties, key) ? schema.properties[key] : undefined;
    if (!property) throw new SearchError(`Unknown argument "${key}". ${name} takes ${Object.keys(schema.properties).join(', ')}.`);
    if (value === undefined || value === null) {
      delete args[key];
      continue;
    }
    if (property.type === 'integer') {
      const { minimum = -Infinity, maximum = Infinity } = property;
      if (!Number.isInteger(value) || (value as number) < minimum || (value as number) > maximum) {
        throw new SearchError(`"${key}" must be a whole number${maximum === Infinity ? ` of at least ${minimum}` : ` from ${minimum} to ${maximum}`}.`);
      }
    } else if (property.type === 'boolean') {
      if (typeof value !== 'boolean') throw new SearchError(`"${key}" must be true or false.`);
    } else if (typeof value !== 'string') throw new SearchError(`"${key}" must be a string.`);
    else if (property.enum && !property.enum.includes(value)) throw new SearchError(`"${key}" must be one of ${property.enum.join(', ')}.`);
  }
  for (const key of schema.required ?? []) {
    if (args[key] === undefined || (typeof args[key] === 'string' && !args[key].trim())) throw new SearchError(`"${key}" is required.`);
  }
}
