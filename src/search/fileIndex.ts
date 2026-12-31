import { visitorKeys, type ParseResult } from 'oxc-parser';
import type { SourceFacts } from '../analyzer/sourceFacts.js';
import { indexSourceLines, type LineLookup } from '../analyzer/sourceLines.js';

/** What a place in the source is. Each match has exactly one role. */
export type Role = 'usage' | 'import' | 'type' | 'string';

export type DefinitionKind = 'component' | 'hook' | 'function' | 'class' | 'method' | 'variable' | 'type';

/** A named function, a call that receives a function, or a JSX element. */
export interface CodeScope {
  kind: 'function' | 'call' | 'element';
  name: string;
  start: number;
  end: number;
  parent?: CodeScope;
}

export interface Token {
  role: Role;
  /** Identifier, or the value of a string. */
  name: string;
  start: number;
  scope?: CodeScope;
  /** `<Card>`, `call`, `prop` and similar. For a string, where it is written, such as `t(` or `title=`. */
  detail?: string;
  /**
   * `module` refers to a top-level or imported name, `member` follows a dot or names
   * a property, `local` is declared inside a function.
   */
  binding?: 'module' | 'local' | 'member' | 'global';
  /** `ns` in `ns.Card`, when `ns` is itself a module-level name. */
  object?: string;
  /** Export of another module that is loaded with `import()` or `require()`, as in `(await import('./x')).save`. `*` is all of them. */
  loads?: ModuleExport;
}

export interface ModuleExport {
  specifier: string;
  imported: string;
}

export interface Definition {
  kind: DefinitionKind;
  name: string;
  /** Start of the name, or of the statement for an unnamed default export. */
  start: number;
  /** The whole statement, `export` included. */
  from: number;
  end: number;
  topLevel: boolean;
  /** A class member, object key or enum member, which is reached with a dot. */
  member?: true;
  /** A default export with no name. `name` comes from the file name. */
  unnamed?: true;
  /** Set on a tRPC procedure: the router in this file that holds it. */
  procedure?: string;
  scope?: CodeScope;
}

export interface ImportBinding {
  local: string;
  specifier: string;
  /** Exported name in the other module, `default`, or `*`. */
  imported: string;
  start: number;
  typeOnly: boolean;
}

export interface ReExport {
  /** `*` with no `exported` is `export * from`. */
  imported: string;
  exported?: string;
  specifier: string;
  start: number;
}

export type FactKind = 'fetch' | 'env' | 'cache';

/** A data call, env read or cached function, with the code around it. */
export interface FactSite {
  kind: FactKind;
  name: string;
  start: number;
  scope?: CodeScope;
  method?: string;
  /** Request path with `{expression}` for each part built at runtime. */
  url?: string;
  /** The URL comes from a parameter, so the calls to this function are the real requests. */
  forwards?: true;
}

/** A name reached from the top level of a file: `api` and `users.get` for `api.users.get`. */
export interface NameRef {
  root: string;
  path: string;
}

export interface CallArgument {
  /** String or template, with `{expression}` for each part built at runtime. */
  text?: string;
  /** Strings in an object argument that can hold a URL or a method. */
  keys?: Record<string, string>;
  /** The parameter of an enclosing function that the text is built from. */
  param?: { owner: string; param: string; index: number; key?: string };
}

/** A call that receives a string, which can be a request through the project's own client. */
export interface CallSite {
  start: number;
  name: string;
  callee?: NameRef;
  args: CallArgument[];
  scope?: CodeScope;
}

/** `router({ list: procedure.query(...), users: usersRouter })` of tRPC. */
export interface RouterSite {
  /** Name in this file. A router written inside another one is `outer.key`. */
  name: string;
  entries: RouterEntry[];
}

export interface RouterEntry {
  /** Missing when all entries of another router are merged in. */
  key?: string;
  /** Another router, or a procedure, by its name in this file. Missing for a procedure written here. */
  ref?: string;
  /** A router that is loaded on its first use. */
  loads?: ModuleExport;
}

/** A call through a chain of names, such as `trpc.users.list.useQuery()`, that can reach a tRPC procedure. */
export interface ProcedureCall {
  /** The names between the client and the call. */
  path: string[];
  /** The whole chain, as shown to the reader. */
  name: string;
  start: number;
  scope?: CodeScope;
}

export interface FileIndex {
  source: string;
  lineAt: LineLookup;
  tokens: Token[];
  definitions: Definition[];
  imports: ImportBinding[];
  reExports: ReExport[];
  /** Exported name to the local name behind it. */
  exports: Map<string, string>;
  facts: FactSite[];
  calls: CallSite[];
  /** Every function with a name, as `Container.name` inside a class, object or function. */
  functions: Set<string>;
  /** Names made by calling something, as in `const api = new Client()`. */
  instances: Map<string, NameRef>;
  /** Base URL of each `axios.create()` and `ky.create()` client. */
  clients: Map<string, string>;
  /** Top-level string constants. */
  strings: Map<string, string>;
  /** Class name to the class it extends. */
  parents: Map<string, string>;
  routers: RouterSite[];
  procedureCalls: ProcedureCall[];
  /** Each `import()` of a path that is built at runtime, with the part of the path that is written out. */
  runtimeImports: { prefix: string; start: number }[];
  /** First error of a file that does not parse. */
  syntaxError?: { message: string; start: number };
}

/** Local name of a default export that has no name of its own. */
export const UNNAMED_DEFAULT = '*default*';

interface AstNode {
  type: string;
  start: number;
  end: number;
  [key: string]: unknown;
}

interface Bindings {
  names: Set<string>;
  /** What a local name stands for, filled in as declarations are visited. */
  values?: Map<string, { ref?: NameRef; init?: AstNode; inner?: true; param?: NonNullable<CallArgument['param']>; module?: string }>;
  parent?: Bindings;
}

interface Position {
  scope?: CodeScope;
  bindings: Bindings;
  /** Inside a type annotation, an interface or a type alias. */
  inType: boolean;
  /** Dotted name of the class, object or function around this place. */
  container?: string;
  /** Where the value at this place goes: `t(` into a call, `title=` into an attribute, `label:` into a property, `==` into a comparison. */
  slot?: string;
  /** What `this` is, inside a class or an object. */
  self?: string;
}

const FUNCTIONS = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);
const TYPE_KEYS = new Set(['typeAnnotation', 'typeParameters', 'returnType', 'typeArguments', 'superTypeArguments', 'implements']);
const VALUE_TS = new Set(['TSAsExpression', 'TSSatisfiesExpression', 'TSNonNullExpression', 'TSInstantiationExpression', 'TSTypeAssertion',
  'TSEnumDeclaration', 'TSEnumBody', 'TSEnumMember', 'TSModuleDeclaration', 'TSModuleBlock', 'TSExportAssignment', 'TSParameterProperty']);
/** Hooks of React Query and of the clients built on it, such as tRPC. */
const QUERY_HOOK = /^use\w*(?:Query|Queries|Mutation)$/;
/** What tRPC clients call at the end of a chain to run a procedure. */
const PROCEDURE_CALL = /^(?:use(?:Suspense|Prefetch)?(?:Infinite)?Query|useMutation|useSubscription|(?:infiniteQ|q)ueryOptions|(?:mutation|subscription)Options|query|mutate|subscribe|prefetch(?:Infinite)?|fetch(?:Infinite)?|ensure(?:Infinite)?(?:Query)?Data)$/;
/** Names of server callers, which run a procedure without a method at the end. */
const CALLER_NAME = /trpc|caller|^(?:api|client|server|t|q)$/i;
/** Requests of Playwright tests, as in `page.request.get('/api/users')`. */
const TEST_REQUEST = /(?:^|\.)request\.(get|post|put|patch|delete|head|fetch)$/;

/** Nodes that hand on one of the values in them. */
const PASSES_VALUE = new Set(['Literal', 'TemplateLiteral', 'ConditionalExpression', 'LogicalExpression', 'ArrayExpression', 'ParenthesizedExpression',
  'TSAsExpression', 'TSSatisfiesExpression', 'TSNonNullExpression', 'JSXExpressionContainer']);
/** Elements that mark up a part of a sentence. */
const INLINE_ELEMENT = /^(?:a|abbr|b|br|code|em|i|kbd|mark|s|small|span|strong|sub|sup|u|wbr|Link|NextLink)$/;
const ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', copy: '©', reg: '®', trade: '™', hellip: '…', mdash: '—', ndash: '–',
  lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', laquo: '«', raquo: '»', middot: '·', bull: '•', times: '×', rarr: '→', larr: '←',
};

export function decodeEntities(text: string): string {
  return text.replace(/&(?:#x([\da-f]{1,6})|#(\d{1,7})|(\w+));/gi, (all, hex?: string, decimal?: string, name?: string) => {
    if (name) return ENTITIES[name] ?? all;
    const code = hex ? parseInt(hex, 16) : Number(decimal);
    return code <= 0x10ffff ? String.fromCodePoint(code) : all;
  });
}

/** The sentence that JSX children show, with `{}` for each value or component in it. Undefined when no text is written there. */
function writtenText(nodes: readonly AstNode[]): string | undefined {
  let written = false;
  const parts = nodes.map((node): string => {
    if (node.type === 'JSXText') {
      const text = decodeEntities(typeof node.value === 'string' ? node.value : '');
      if (text.trim()) written = true;
      return text;
    }
    if (node.type === 'JSXExpressionContainer') {
      const expression = child(node, 'expression');
      return expression?.type === 'JSXEmptyExpression' ? '' : stringValue(unwrap(expression)) ?? '{}';
    }
    const name = node.type === 'JSXElement' ? dottedName(child(child(node, 'openingElement'), 'name')) : undefined;
    if (!name || !INLINE_ELEMENT.test(name)) return '{}';
    return writtenText(children(node, 'children')) ?? (children(node, 'children').length ? '{}' : ' ');
  });
  return written ? parts.join('').replace(/\s+/g, ' ').trim() : undefined;
}

function isNode(value: unknown): value is AstNode {
  return Boolean(value) && typeof value === 'object' && typeof (value as AstNode).type === 'string';
}

function child(node: AstNode | undefined, key: string): AstNode | undefined {
  const value = node?.[key];
  return isNode(value) ? value : undefined;
}

function children(node: AstNode | undefined, key: string): AstNode[] {
  const value = node?.[key];
  return Array.isArray(value) ? value.filter(isNode) : [];
}

function unwrap(node: AstNode | undefined): AstNode | undefined {
  let current = node;
  while (current && /^(?:TS(?:As|Satisfies|NonNull|Instantiation)Expression|TSTypeAssertion|ParenthesizedExpression|ChainExpression)$/.test(current.type)) {
    current = child(current, 'expression');
  }
  return current;
}

function identifier(node: AstNode | undefined): string | undefined {
  return (node?.type === 'Identifier' || node?.type === 'JSXIdentifier' || node?.type === 'PrivateIdentifier') && typeof node.name === 'string'
    ? node.name : undefined;
}

function stringValue(node: AstNode | undefined): string | undefined {
  return node?.type === 'Literal' && typeof node.value === 'string' ? node.value : undefined;
}

/** `toast.error` for a member callee, `t` for a plain one. Other shapes have no name. */
function dottedName(value: AstNode | undefined): string | undefined {
  const node = unwrap(value);
  const own = identifier(node);
  if (own) return own;
  if (node?.type !== 'MemberExpression' && node?.type !== 'JSXMemberExpression') return undefined;
  if (node.computed === true) return undefined;
  const property = identifier(child(node, 'property'));
  if (!property) return undefined;
  const object = dottedName(child(node, 'object'));
  return object ? `${object}.${property}` : property;
}

/** The function in `useCallback(() => {})`, `memo(function Card() {})` or `cache(async () => {})`. */
function functionBehind(value: AstNode | undefined): AstNode | undefined {
  let node = unwrap(value);
  for (let depth = 0; node && depth < 4; depth += 1) {
    if (FUNCTIONS.has(node.type)) return node;
    if (node.type !== 'CallExpression') return undefined;
    node = unwrap(children(node, 'arguments')[0]);
  }
  return undefined;
}

function patternNames(node: AstNode | undefined, into: AstNode[]): AstNode[] {
  if (!node) return into;
  if (node.type === 'Identifier') into.push(node);
  else if (node.type === 'ObjectPattern') {
    for (const item of children(node, 'properties')) patternNames(child(item, item.type === 'RestElement' ? 'argument' : 'value'), into);
  } else if (node.type === 'ArrayPattern') for (const item of children(node, 'elements')) patternNames(item, into);
  else if (node.type === 'AssignmentPattern') patternNames(child(node, 'left'), into);
  else if (node.type === 'RestElement') patternNames(child(node, 'argument'), into);
  else if (node.type === 'TSParameterProperty') patternNames(child(node, 'parameter'), into);
  return into;
}

function declaredNames(statements: readonly AstNode[]): Set<string> {
  const names = new Set<string>();
  for (const statement of statements) {
    const declaration = /^Export(?:Named|Default)Declaration$/.test(statement.type) ? child(statement, 'declaration') : statement;
    if (!declaration) continue;
    if (declaration.type === 'VariableDeclaration') {
      for (const item of children(declaration, 'declarations')) {
        for (const name of patternNames(child(item, 'id'), [])) names.add(name.name as string);
      }
      continue;
    }
    const name = /Declaration$/.test(declaration.type) ? identifier(child(declaration, 'id')) : undefined;
    if (name) names.add(name);
  }
  return names;
}

/** Text of a string or template, with `{expression}` where a value is filled in. Undefined for other nodes. */
function template(value: AstNode | undefined, source: string): string | undefined {
  const node = unwrap(value);
  const literal = stringValue(node);
  if (literal !== undefined) return literal;
  if (node?.type === 'TemplateLiteral') {
    const parts = children(node, 'quasis').map((quasi) => {
      const text = quasi.value as { cooked?: string | null; raw?: string } | undefined;
      return text?.cooked ?? text?.raw ?? '';
    });
    const expressions = children(node, 'expressions');
    return parts.map((part, index) => part + (index < expressions.length ? placeholder(expressions[index]!, source) : '')).join('');
  }
  if (node?.type === 'BinaryExpression' && node.operator === '+') {
    const left = child(node, 'left');
    const right = child(node, 'right');
    const [a, b] = [template(left, source), template(right, source)];
    if (a === undefined && b === undefined) return undefined;
    return (a ?? placeholder(left!, source)) + (b ?? placeholder(right!, source));
  }
  return undefined;
}

function placeholder(node: AstNode, source: string): string {
  const text = source.slice(node.start, node.end).replace(/[\s{}/?#]+/g, '');
  return `{${text.length > 40 ? '…' : text}}`;
}

const looksLikeUrl = (value: string) => /^(?:https?:\/\/|\/|\{[^}]*\}\/)/.test(value);

/** The first URL in a call argument: a string, either side of a condition, a SWR key array or key function, or a request object. */
function findUrl(value: AstNode | undefined, source: string, depth = 0): string | undefined {
  const node = unwrap(value);
  if (!node || depth > 6) return undefined;
  const text = template(node, source);
  if (text !== undefined) return looksLikeUrl(text) ? text : undefined;
  const next = (item: AstNode | undefined) => findUrl(item, source, depth + 1);
  const first = (items: readonly (AstNode | undefined)[]) => {
    for (const item of items) {
      const found = next(item);
      if (found !== undefined) return found;
    }
    return undefined;
  };
  switch (node.type) {
    case 'ConditionalExpression': return first([child(node, 'consequent'), child(node, 'alternate')]);
    case 'LogicalExpression': return first([child(node, 'right'), child(node, 'left')]);
    case 'ArrayExpression': return first(children(node, 'elements'));
    case 'ArrowFunctionExpression':
    case 'FunctionExpression': return next(child(node, 'body'));
    case 'BlockStatement': return first(children(node, 'body').filter((item) => item.type === 'ReturnStatement').map((item) => child(item, 'argument')));
    case 'NewExpression': return first(children(node, 'arguments'));
    case 'ObjectExpression': return first(children(node, 'properties')
      .filter((item) => identifier(child(item, 'key')) === 'url').map((item) => child(item, 'value')));
    default: return undefined;
  }
}

/** The values a condition can have. */
function eitherSide(value: AstNode | undefined): AstNode[] {
  const node = unwrap(value);
  return node?.type === 'ConditionalExpression' ? [...eitherSide(child(node, 'consequent')), ...eitherSide(child(node, 'alternate'))]
    // Without a value, as in `id ? '/api/users' : null`, no request is sent.
    : !node || identifier(node) === 'undefined' || (node.type === 'Literal' && node.value === null) ? [] : [node];
}

/** What a function can return, without looking inside the functions in it. */
function returned(value: AstNode | undefined): AstNode[] {
  if (!value) return [];
  switch (value.type) {
    case 'BlockStatement': return children(value, 'body').flatMap(returned);
    case 'IfStatement': return [...returned(child(value, 'consequent')), ...returned(child(value, 'alternate'))];
    case 'SwitchStatement': return children(value, 'cases').flatMap((item) => children(item, 'consequent').flatMap(returned));
    case 'ReturnStatement': return returned(child(value, 'argument'));
    default: return /(?:Statement|Declaration)$/.test(value.type) ? [] : [value];
  }
}

/** The objects a value can be: either side of a condition, or what `useMemo(() => ({ ... }))` returns. */
function possibleObjects(value: AstNode | undefined, depth = 0): AstNode[] {
  const node = unwrap(value);
  if (!node || depth > 6) return [];
  const all = (items: readonly (AstNode | undefined)[]) => items.flatMap((item) => possibleObjects(item, depth + 1));
  if (node.type === 'ObjectExpression') return [node];
  if (node.type === 'ConditionalExpression') return all([child(node, 'consequent'), child(node, 'alternate')]);
  if (node.type === 'LogicalExpression') return all([child(node, 'left'), child(node, 'right')]);
  if (node.type === 'CallExpression' && /^(?:React\.)?useMemo$/.test(dottedName(child(node, 'callee')) ?? '')) {
    return all(returned(child(functionBehind(children(node, 'arguments')[0]), 'body')));
  }
  return [];
}

function propertyOf(object: AstNode | undefined, name: string): AstNode | undefined {
  return child(children(object, 'properties').find((item) => identifier(child(item, 'key')) === name), 'value');
}

/** Target of `dynamic(() => import('./Chart'))` and `lazy(() => import('./x').then((m) => m.Chart))`. */
function lazyImport(value: AstNode | undefined): { specifier: string; imported: string; start: number } | undefined {
  // `.then((m) => m.Chart)` around the import names the export.
  const call = unwrap(value);
  if (call?.type !== 'CallExpression') return undefined;
  const callee = dottedName(child(call, 'callee'))?.split('.').pop();
  if (callee !== 'dynamic' && callee !== 'lazy') return undefined;
  const fn = unwrap(children(call, 'arguments')[0]);
  let body = fn && FUNCTIONS.has(fn.type) ? child(fn, 'body') : fn;
  if (body?.type === 'BlockStatement') body = child(children(body, 'body').find((item) => item.type === 'ReturnStatement'), 'argument');
  body = unwrap(body);
  let imported = 'default';
  const member = unwrap(child(body, 'callee'));
  if (body?.type === 'CallExpression' && member?.type === 'MemberExpression' && identifier(child(member, 'property')) === 'then') {
    let picked = unwrap(child(unwrap(children(body, 'arguments')[0]), 'body'));
    if (picked?.type === 'ObjectExpression') {
      picked = unwrap(child(children(picked, 'properties').find((item) => identifier(child(item, 'key')) === 'default'), 'value'));
    }
    const name = picked?.type === 'MemberExpression' ? identifier(child(picked, 'property')) : undefined;
    if (name) imported = name;
    body = unwrap(child(member, 'object'));
  }
  if (body?.type !== 'ImportExpression') return undefined;
  const specifier = stringValue(child(body, 'source'));
  return specifier ? { specifier, imported, start: body.start } : undefined;
}

/** The `import('./x')` or `require('./x')` whose module an expression stands for. */
function loadedModule(value: AstNode | undefined): AstNode | undefined {
  let node = unwrap(value);
  if (node?.type === 'AwaitExpression') {
    node = unwrap(child(node, 'argument'));
    return node?.type === 'ImportExpression' ? node : undefined;
  }
  return node?.type === 'CallExpression' && identifier(child(node, 'callee')) === 'require' && children(node, 'arguments').length === 1 ? node : undefined;
}

function specifierOf(load: AstNode | undefined): string | undefined {
  return stringValue(load?.type === 'ImportExpression' ? child(load, 'source') : children(load, 'arguments')[0]);
}

/** Read every name and string in one file, with its role and the code around it. */
export function indexFile(source: string, result: ParseResult, facts: SourceFacts, defaultName: string): FileIndex {
  const program = result.program as unknown as AstNode;
  const index: FileIndex = {
    source,
    lineAt: indexSourceLines(source),
    tokens: [],
    definitions: [],
    imports: [],
    reExports: [],
    exports: new Map(),
    facts: [],
    calls: [],
    functions: new Set(),
    instances: new Map(),
    clients: new Map(),
    strings: new Map(),
    parents: new Map(),
    routers: [],
    procedureCalls: [],
    runtimeImports: [],
  };
  const { tokens, definitions } = index;

  /** Functions that receive a loaded module, as in `import('./x').then((mod) => mod.save)`. */
  const moduleParams = new Map<AstNode, string>();
  const procedures: { router: string; key: AstNode; name: string; whole: AstNode }[] = [];
  const factsAt = new Map<number, FactSite[]>();
  const addFact = (site: FactSite) => {
    index.facts.push(site);
    const list = factsAt.get(site.start);
    if (list) list.push(site);
    else factsAt.set(site.start, [site]);
  };
  for (const call of facts.dataCalls) {
    // cookies(), headers() and draftMode() are on the list because they are request data. They send no request.
    if (call.label.endsWith('()')) continue;
    addFact({
      kind: 'fetch',
      name: call.label,
      start: call.start,
      ...(call.method ? { method: call.method } : {}),
      ...(call.url ? { url: call.url } : {}),
    });
  }
  for (const read of facts.envReads) addFact({ kind: 'env', name: read.name, start: read.start });
  for (const cached of facts.cacheFunctions) {
    const detail = [cached.directive, ...cached.cacheLife.map((life) => `cacheLife(${life})`), ...cached.cacheTag.map((tag) => `cacheTag(${tag})`)];
    addFact({ kind: 'cache', name: [cached.name, ...detail].filter(Boolean).join(' '), start: cached.start });
  }

  for (const entry of result.module.staticImports) {
    for (const item of entry.entries) {
      const kind = item.importName.kind;
      const imported = kind === 'Default' ? 'default' : kind === 'NamespaceObject' ? '*' : item.importName.name ?? '';
      const binding = { local: item.localName.value, specifier: entry.moduleRequest.value, imported, start: item.localName.start, typeOnly: item.isType };
      index.imports.push(binding);
      const renamed = imported !== 'default' && imported !== '*' && imported !== binding.local;
      if (renamed && item.importName.start !== null) {
        tokens.push({ role: 'import', name: imported, start: item.importName.start, detail: `from ${binding.specifier} as ${binding.local}` });
      }
      tokens.push({ role: 'import', name: binding.local, start: binding.start, detail: `from ${binding.specifier}` });
    }
  }
  for (const statement of result.module.staticExports) {
    for (const entry of statement.entries) {
      const exported = entry.exportName.kind === 'Default' ? 'default' : entry.exportName.name ?? undefined;
      const specifier = entry.moduleRequest?.value;
      if (specifier) {
        const imported = entry.importName.kind === 'Name' ? entry.importName.name ?? '*' : '*';
        const start = entry.importName.start ?? entry.exportName.start ?? entry.start;
        index.reExports.push({ imported, specifier, start, ...(exported ? { exported } : {}) });
        for (const name of new Set([imported, exported])) {
          if (name && name !== '*') tokens.push({ role: 'import', name, start, detail: `re-exported from ${specifier}` });
        }
      } else if (exported && entry.localName.name) {
        index.exports.set(exported, entry.localName.name);
      }
    }
  }

  const topLevel = declaredNames(children(program, 'body'));
  for (const binding of index.imports) topLevel.add(binding.local);
  const moduleBindings: Bindings = { names: topLevel };

  const bindingOf = (name: string, from: Bindings): 'module' | 'local' | 'global' => {
    for (let current: Bindings | undefined = from; current; current = current.parent) {
      if (current.names.has(name)) return current === moduleBindings ? 'module' : 'local';
    }
    return 'global';
  };

  const reference = (node: AstNode, at: Position, detail?: string) => {
    const name = node.name as string;
    tokens.push({
      role: at.inType ? 'type' : 'usage',
      name,
      start: node.start,
      binding: bindingOf(name, at.bindings),
      ...(at.scope ? { scope: at.scope } : {}),
      ...(detail ? { detail } : {}),
    });
  };

  const member = (node: AstNode, at: Position, detail: string, object?: AstNode) => {
    const owner = identifier(unwrap(object));
    tokens.push({
      role: at.inType ? 'type' : 'usage',
      name: node.name as string,
      start: node.start,
      binding: 'member',
      detail,
      ...(owner && bindingOf(owner, at.bindings) === 'module' ? { object: owner } : {}),
      ...(at.scope ? { scope: at.scope } : {}),
    });
  };

  /** Imports whose exports in use are known, so the module as a whole is not. */
  const read = new Set<number>();
  const load = (node: { start: number }, specifier: string, imported: string, at: Position, detail: string) => {
    tokens.push({
      role: at.inType ? 'type' : 'usage', name: imported, start: node.start, binding: 'member', detail, loads: { specifier, imported },
      ...(at.scope ? { scope: at.scope } : {}),
    });
  };

  /** `{ save, remove: drop }` taken out of a loaded module. */
  const loadPattern = (pattern: AstNode, specifier: string, at: Position) => {
    for (const item of children(pattern, 'properties')) {
      const key = child(item, 'key');
      const name = item.computed === true ? undefined : identifier(key) ?? stringValue(key);
      if (key && name) load(key, specifier, name, at, 'property');
      else load(item, specifier, '*', at, 'import()');
    }
  };

  const string = (node: AstNode, value: string, at: Position) => {
    const slot = at.inType ? 'type' : at.slot;
    if (value) tokens.push({ role: 'string', name: value, start: node.start, ...(slot ? { detail: slot } : {}), ...(at.scope ? { scope: at.scope } : {}) });
  };

  /** Text between tags. It starts at its first letter. */
  const markupText = (nodes: readonly AstNode[], at: Position) => {
    const text = writtenText(nodes);
    const first = nodes.find((node) => node.type === 'JSXText' && source.slice(node.start, node.end).trim());
    if (!text || !first) return;
    const start = first.start + source.slice(first.start, first.end).search(/\S/);
    tokens.push({ role: 'string', name: text, start, detail: 'text', ...(at.scope ? { scope: at.scope } : {}) });
  };

  const into = (at: Position, slot: string | undefined): Position => {
    if (at.slot === slot) return at;
    const next = { ...at };
    if (slot === undefined) delete next.slot;
    else next.slot = slot;
    return next;
  };

  const define = (kind: DefinitionKind, id: AstNode, whole: AstNode, at: Position, extra: Partial<Definition> = {}) => {
    definitions.push({
      kind,
      name: id.name as string,
      start: id.start,
      from: whole.start,
      end: whole.end,
      topLevel: at.bindings === moduleBindings && !extra.member,
      ...(at.scope ? { scope: at.scope } : {}),
      ...extra,
    });
  };

  const functionKind = (name: string, fn: AstNode): DefinitionKind => {
    if (/^use[A-Z]/.test(name)) return 'hook';
    if (/^[A-Z]/.test(name) && (facts.components.names.includes(name) || containsJsx(fn))) return 'component';
    return 'function';
  };

  const walkList = (nodes: readonly AstNode[], at: Position) => {
    for (const node of nodes) walk(node, at);
  };

  const valueOf = (name: string, from: Bindings) => {
    for (let current: Bindings | undefined = from; current && current !== moduleBindings; current = current.parent) {
      if (current.names.has(name)) return current.values?.get(name) ?? {};
    }
    return undefined;
  };

  const inContainer = (container: string | undefined, name: string) => container ? `${container}.${name}` : name;

  /** Name a callee from the top level of the file. Undefined for a parameter or a computed member. */
  const nameRef = (node: AstNode | undefined, at: Position): NameRef | undefined => {
    const target = unwrap(node);
    if (target?.type === 'ThisExpression') return at.self ? splitRef(at.self) : undefined;
    const own = identifier(target);
    if (own && target?.type === 'Identifier') {
      const value = valueOf(own, at.bindings);
      return value ? value.ref : { root: own, path: '' };
    }
    if (target?.type !== 'MemberExpression' || target.computed === true) return undefined;
    const property = identifier(child(target, 'property'));
    const object = property ? nameRef(child(target, 'object'), at) : undefined;
    return object && { root: object.root, path: inContainer(object.path, property!) };
  };

  /** `new Client()` and `useApi()` stand for what they are called on. */
  const instanceRef = (value: AstNode | undefined, at: Position): NameRef | undefined => {
    let node = unwrap(value);
    if (node?.type === 'AwaitExpression') node = unwrap(child(node, 'argument'));
    return node?.type === 'CallExpression' || node?.type === 'NewExpression' ? nameRef(child(node, 'callee'), at) : undefined;
  };

  /** Read a string argument. A local constant is followed to the value it was given. */
  const readArgument = (value: AstNode | undefined, at: Position, depth = 0): CallArgument => {
    const node = unwrap(value);
    if (!node || depth > 4) return {};
    const name = node.type === 'Identifier' ? identifier(node) : undefined;
    if (name) {
      const known = valueOf(name, at.bindings);
      if (known?.param) return { text: `{${name}}`, param: known.param };
      if (known?.init) return readArgument(known.init, at, depth + 1);
      return known ? {} : { text: `{${name}}` };
    }
    if (node.type === 'NewExpression' && /^(?:URL|Request)$/.test(identifier(child(node, 'callee')) ?? '')) return readArgument(children(node, 'arguments')[0], at, depth + 1);
    if (node.type === 'ConditionalExpression') {
      const first = readArgument(child(node, 'consequent'), at, depth + 1);
      return first.text !== undefined ? first : readArgument(child(node, 'alternate'), at, depth + 1);
    }
    const text = template(node, source);
    if (text === undefined) return {};
    const parts = [...text.matchAll(/\{([\w$]+)\}/g)];
    // In `(base) => (path) => fetch(base + path)` the path goes to a function with no name to follow.
    if (parts.some(([, part]) => valueOf(part!, at.bindings)?.inner)) return { text };
    for (const [, part] of parts) {
      const param = valueOf(part!, at.bindings)?.param;
      // The path comes first. A later parameter is an id or a query.
      if (param && /^(?:[^{]|\{[^}]*(?:url|base|host|origin|api)[^}]*\})*$/i.test(text.slice(0, text.indexOf(`{${part}}`)))) return { text, param };
      if (param) break;
    }
    return { text };
  };

  /** Text of a URL, with the local constants in it filled in. */
  const filledUrl = (value: AstNode | undefined, at: Position): string | undefined => {
    const text = template(value, source)?.replace(/\{([\w$]+)\}/g, (all, name: string) => stringValue(unwrap(valueOf(name, at.bindings)?.init)) ?? all);
    return text !== undefined && looksLikeUrl(text) ? text : undefined;
  };

  /**
   * Requests such as `fetch(url)` and `fetch(endpoint.url, { method: endpoint.method })`, where a local constant
   * holds one value or one of several. Each URL it can hold is a request of its own.
   */
  const readStoredUrl = (site: FactSite, node: AstNode, at: Position) => {
    const [address] = children(node, 'arguments').map(unwrap);
    const held = address?.type === 'Identifier' ? valueOf(address.name as string, at.bindings)?.init : address;
    const urls = eitherSide(held).map((value) => filledUrl(value, at));
    // One that cannot be read leaves the whole request unread, so that nothing is left out in silence.
    if (urls.length && !urls.includes(undefined)) {
      const [first, ...others] = [...new Set(urls as string[])];
      site.url = first!;
      index.facts.push(...others.map((url) => ({ ...site, url })));
      return;
    }
    const [target, options] = children(node, 'arguments').map(unwrap);
    const stored = (value: AstNode | undefined) => {
      const node = unwrap(value);
      const [holder, key, ...rest] = node?.type === 'MemberExpression' ? dottedName(node)?.split('.') ?? [] : [];
      return holder && key && !rest.length && child(node, 'object')?.type === 'Identifier' ? { holder, key } : undefined;
    };
    const url = stored(target);
    if (!url) return;
    const method = stored(propertyOf(options, 'method'));
    const found = new Map<string, Pick<FactSite, 'url' | 'method'>>();
    for (const object of possibleObjects(valueOf(url.holder, at.bindings)?.init)) {
      const text = findUrl(propertyOf(object, url.key), source);
      if (text === undefined) continue;
      const verb = method?.holder === url.holder ? stringValue(unwrap(propertyOf(object, method.key)))?.toUpperCase() : undefined;
      found.set(`${verb} ${text}`, { url: text, ...(verb ? { method: verb } : {}) });
    }
    const [first, ...others] = [...found.values()].map((request) => ({
      ...site, ...request,
      ...(request.method && !site.method ? { name: `${site.name} ${request.method}` } : {}),
    }));
    if (!first) return;
    Object.assign(site, first);
    index.facts.push(...others);
  };

  const noteCallSite = (node: AstNode, at: Position) => {
    const callee = child(node, 'callee');
    const name = dottedName(callee);
    if (!name) return;
    const args = children(node, 'arguments').slice(0, 4).map((item): CallArgument => {
      const written = unwrap(item);
      const held = written?.type === 'Identifier' ? unwrap(valueOf(written.name as string, at.bindings)?.init) : undefined;
      const object = held?.type === 'ObjectExpression' ? held : written;
      if (object?.type !== 'ObjectExpression') return readArgument(item, at);
      const keys: Record<string, string> = {};
      let param: CallArgument['param'];
      for (const property of children(object, 'properties')) {
        const key = identifier(child(property, 'key'));
        if (!key || !/^(?:url|path|endpoint|route|uri|href|pathname|method)$/.test(key)) continue;
        const read = readArgument(child(property, 'value'), at);
        if (read.text !== undefined) keys[key] = read.text;
        if (key !== 'method') param ??= read.param;
      }
      return { ...(Object.keys(keys).length ? { keys } : {}), ...(param ? { param } : {}) };
    });
    if (!args.some((item) => item.text !== undefined || item.keys)) return;
    const ref = nameRef(callee, at);
    index.calls.push({ start: node.start, name, args, ...(ref ? { callee: ref } : {}), ...(at.scope ? { scope: at.scope } : {}) });
  };

  /** Remember what a declared name stands for, so a call through it can be followed. */
  const noteValue = (name: string, init: AstNode | undefined, at: Position, top: boolean) => {
    const full = top ? name : inContainer(at.container, name);
    const value = unwrap(init);
    const made = dottedName(child(value, 'callee'));
    const library = made && /^([\w$]+)\.(?:create|extend)$/.exec(made)?.[1];
    if (library && index.imports.some((item) => item.local === library && /^(?:axios|ky)$/.test(item.specifier))) {
      const settings = unwrap(children(value, 'arguments')[0]);
      const base = children(settings, 'properties').find((item) => /^(?:baseURL|prefixUrl|prefix)$/.test(identifier(child(item, 'key')) ?? ''));
      const url = unwrap(child(base, 'value'));
      index.clients.set(full, findUrl(url, source) ?? (url && identifier(url) ? `{${identifier(url)}}` : base ? '{base}' : ''));
    } else {
      const ref = returnsFunction(value) ? undefined : instanceRef(init, at);
      if (ref) index.instances.set(full, ref);
    }
    if (top) {
      const text = findUrl(value, source);
      if (text !== undefined) index.strings.set(name, text);
    }
  };

  /** Visit a function: `name` is the binding that holds it, when it has no name itself. */
  const walkFunction = (node: AstNode, at: Position, name?: string) => {
    const id = child(node, 'id');
    const own = identifier(id) ?? name;
    const scope: CodeScope | undefined = own
      ? { kind: 'function', name: own, start: node.start, end: node.end, ...(at.scope ? { parent: at.scope } : {}) }
      : at.scope;
    const params = children(node, 'params');
    const names = new Set(params.flatMap((param) => patternNames(param, [])).map((item) => item.name as string));
    if (node.type === 'FunctionExpression' && identifier(id)) names.add(identifier(id)!);
    // A call such as useCallback() has already opened the scope that names this function.
    let opened = at.scope;
    while (opened?.kind === 'call') opened = opened.parent;
    const known = own ?? (opened?.start === node.start ? opened.name : undefined);
    const owner = known ? inContainer(at.container, known) : undefined;
    const values: NonNullable<Bindings['values']> = new Map();
    if (!owner) for (const name of names) values.set(name, { inner: true });
    else {
      index.functions.add(owner);
      params.forEach((param, position) => {
        const pattern = param.type === 'AssignmentPattern' ? child(param, 'left') : param;
        const simple = identifier(pattern);
        if (simple) values.set(simple, { param: { owner, param: simple, index: position } });
        if (pattern?.type !== 'ObjectPattern') return;
        for (const item of children(pattern, 'properties')) {
          const key = identifier(child(item, 'key'));
          const [target] = patternNames(child(item, 'value'), []);
          if (key && target) values.set(target.name as string, { param: { owner, param: target.name as string, index: position, key } });
        }
      });
    }
    const module = moduleParams.get(node);
    const [first] = params;
    if (module !== undefined && first?.type === 'Identifier') values.set(first.name as string, { module });
    const inside: Position = {
      inType: at.inType,
      bindings: { names, values, parent: at.bindings },
      ...(scope ? { scope } : {}),
      ...(owner ?? at.container ? { container: owner ?? at.container! } : {}),
      ...(at.self ? { self: at.self } : {}),
    };
    for (const key of ['typeParameters', 'returnType']) walk(child(node, key), { ...inside, inType: true });
    if (module !== undefined && first?.type === 'ObjectPattern') loadPattern(first, module, inside);
    // The parameter that holds a loaded module names it, and is not a use of all of it.
    const holder = module !== undefined && first?.type === 'Identifier';
    if (holder) walk(child(first, 'typeAnnotation'), { ...inside, inType: true });
    walkList(holder ? params.slice(1) : params, inside);
    walk(child(node, 'body'), inside);
  };

  /** Requests in tests, and calls that can reach a tRPC procedure. */
  const noteRemoteCall = (node: AstNode, at: Position) => {
    const names: string[] = [];
    let base = unwrap(child(node, 'callee'));
    while (base?.type === 'MemberExpression' && base.computed !== true) {
      const name = identifier(child(base, 'property'));
      if (!name) return;
      names.unshift(name);
      base = unwrap(child(base, 'object'));
    }
    if (names.length < 2) return;
    const root = identifier(base) ?? (base?.type === 'CallExpression' ? dottedName(child(base, 'callee')) : undefined);
    if (!root) return;
    const name = [identifier(base) ?? `${root}()`, ...names].join('.');
    const scope = at.scope ? { scope: at.scope } : {};
    const verb = TEST_REQUEST.exec(name)?.[1];
    if (verb && !factsAt.has(node.start)) {
      const url = findUrl(children(node, 'arguments')[0], source);
      if (url !== undefined) index.facts.push({ kind: 'fetch', name, start: node.start, url, ...(verb === 'fetch' ? {} : { method: verb.toUpperCase() }), ...scope });
    }
    if (PROCEDURE_CALL.test(names.at(-1)!)) index.procedureCalls.push({ path: names.slice(0, -1), name, start: node.start, ...scope });
    else if (CALLER_NAME.test(root.split('.').pop()!)) index.procedureCalls.push({ path: names, name, start: node.start, ...scope });
  };

  /** Routers of tRPC. Each procedure in one can be followed on its own. */
  const noteRouter = (value: AstNode | undefined, name: string): boolean => {
    const node = unwrap(value);
    const callee = node?.type === 'CallExpression' ? dottedName(child(node, 'callee'))?.split('.').pop() : undefined;
    const args = children(node, 'arguments');
    const entries: RouterEntry[] = [];
    if (callee && /^mergeRouters$/.test(callee)) {
      for (const [position, item] of args.entries()) {
        const ref = identifier(unwrap(item)) ?? (noteRouter(item, `${name}.${position}`) ? `${name}.${position}` : undefined);
        if (ref) entries.push({ ref });
      }
    } else {
      const object = node?.type === 'ObjectExpression' ? node : callee && /router$/i.test(callee) ? unwrap(args[0]) : undefined;
      if (object?.type !== 'ObjectExpression') return false;
      for (const item of children(object, 'properties')) {
        if (item.type === 'SpreadElement') {
          const ref = identifier(unwrap(child(item, 'argument')));
          if (ref) entries.push({ ref });
          continue;
        }
        const key = child(item, 'key');
        const own = identifier(key) ?? stringValue(key);
        const inner = unwrap(child(item, 'value'));
        if (!key || own === undefined || item.computed === true) continue;
        const member = unwrap(child(inner, 'callee'));
        const lazy = lazyImport(inner);
        const ref = identifier(inner);
        // A plain object is a router only when the source says that it holds procedures.
        if (inner?.type === 'CallExpression' && member?.type === 'MemberExpression' && /^(?:query|mutation|subscription)$/.test(identifier(child(member, 'property')) ?? '') &&
          (node !== object || /procedure/i.test(source.slice(inner.start, member.end)))) {
          procedures.push({ router: name, key, name: own, whole: item });
          entries.push({ key: own });
        } else if (ref) entries.push({ key: own, ref });
        else if (lazy) entries.push({ key: own, loads: { specifier: lazy.specifier, imported: lazy.imported } });
        else if (inner && noteRouter(inner, `${name}.${own}`)) entries.push({ key: own, ref: `${name}.${own}` });
      }
      if (node === object && !entries.some((entry) => !entry.ref && !entry.loads)) return false;
    }
    if (!entries.length) return false;
    index.routers.push({ name, entries });
    return true;
  };

  const walkElementName = (node: AstNode | undefined, at: Position) => {
    if (!node) return;
    if (node.type === 'JSXMemberExpression') {
      const object = child(node, 'object');
      // Before a dot, a lowercase name is a variable and not an HTML element, as in `<parts.Header />`.
      if (object && object.type !== 'JSXMemberExpression' && identifier(object) && identifier(object) !== 'this') reference(object, at, 'element');
      else walkElementName(object, at);
      const property = child(node, 'property');
      const module = identifier(object) ? valueOf(identifier(object)!, at.bindings)?.module : undefined;
      if (property && module !== undefined) load(property, module, property.name as string, at, 'element');
      else if (property) {
        const owner = identifier(object);
        tokens.push({
          role: 'usage', name: property.name as string, start: property.start, binding: 'member', detail: 'element',
          ...(owner && bindingOf(owner, at.bindings) === 'module' ? { object: owner } : {}),
          ...(at.scope ? { scope: at.scope } : {}),
        });
      }
    } else if (identifier(node) && /^[A-Z_$]/.test(identifier(node)!)) {
      reference(node, at, 'element');
    }
  };

  const walk = (node: AstNode | undefined, from: Position, parent?: AstNode): void => {
    if (!node) return;
    const at = from.slot === undefined || PASSES_VALUE.has(node.type) ? from : into(from, undefined);
    if (node.type === 'MemberExpression' && at.scope) {
      // An env read is placed at the variable's name.
      for (const site of factsAt.get(child(node, 'property')?.start ?? -1) ?? []) if (site.kind === 'env') site.scope ??= at.scope;
    }
    const sites = factsAt.get(node.start);
    if (sites && (node.type === 'CallExpression' || node.type === 'NewExpression' || node.type === 'MemberExpression' || FUNCTIONS.has(node.type) || node.type === 'VariableDeclarator' || node.type === 'Property')) {
      for (const site of sites) {
        if (site.kind === 'fetch' && node.type === 'CallExpression' && !site.url && QUERY_HOOK.test(site.name)) {
          // `trpc.user.list.useQuery()` has no URL. The path to the hook says what it asks for.
          const called = dottedName(child(node, 'callee'));
          if (called?.endsWith(`.${site.name}`)) site.name = called;
        }
        if (at.scope && !site.scope) site.scope = at.scope;
        // In `fetch(a).then(b)` both calls start at the same place. Only the inner one is the request.
        const chained = unwrap(child(unwrap(child(node, 'callee')), 'object'))?.type === 'CallExpression';
        if (site.kind === 'fetch' && !site.url && !chained && (node.type === 'CallExpression' || node.type === 'NewExpression')) {
          for (const argument of children(node, 'arguments').slice(0, 2)) {
            const url = findUrl(argument, source);
            if (url === undefined) continue;
            site.url = url;
            break;
          }
          if (!site.url) readStoredUrl(site, node, at);
        }
      }
    }

    switch (node.type) {
      case 'ImportDeclaration':
      case 'ExportAllDeclaration':
        return;
      case 'ExportNamedDeclaration': {
        if (child(node, 'source')) return;
        const declaration = child(node, 'declaration');
        if (declaration) walkDeclaration(declaration, node, at);
        for (const item of children(node, 'specifiers')) {
          const local = child(item, 'local');
          if (local && identifier(local)) reference(local, at, 'export');
        }
        return;
      }
      case 'ExportDefaultDeclaration': {
        const declaration = child(node, 'declaration');
        walkDefault(declaration, node, at);
        return;
      }
      case 'VariableDeclaration':
      case 'FunctionDeclaration':
      case 'ClassDeclaration':
      case 'TSInterfaceDeclaration':
      case 'TSTypeAliasDeclaration':
      case 'TSEnumDeclaration':
        walkDeclaration(node, node, at);
        return;
      case 'FunctionExpression':
      case 'ArrowFunctionExpression':
        walkFunction(node, at);
        return;
      case 'BlockStatement':
      case 'StaticBlock':
      case 'TSModuleBlock':
        walkList(children(node, 'body'), { ...at, bindings: { names: declaredNames(children(node, 'body')), parent: at.bindings } });
        return;
      case 'ForStatement':
      case 'ForInStatement':
      case 'ForOfStatement': {
        const head = child(node, node.type === 'ForStatement' ? 'init' : 'left');
        const inside: Position = { ...at, bindings: { names: declaredNames(head ? [head] : []), parent: at.bindings } };
        for (const key of ['init', 'left', 'right', 'test', 'update', 'body']) walk(child(node, key), inside);
        return;
      }
      case 'SwitchStatement': {
        walk(child(node, 'discriminant'), at);
        const cases = children(node, 'cases');
        const names = declaredNames(cases.flatMap((item) => children(item, 'consequent')));
        walkList(cases, { ...at, bindings: { names, parent: at.bindings } });
        return;
      }
      case 'CatchClause': {
        const param = child(node, 'param');
        const names = new Set(patternNames(param, []).map((item) => item.name as string));
        const inside: Position = { ...at, bindings: { names, parent: at.bindings } };
        walk(param, inside);
        walk(child(node, 'body'), inside);
        return;
      }
      case 'Identifier': {
        const module = parent?.type === 'MemberExpression' ? undefined : valueOf(node.name as string, at.bindings)?.module;
        if (module !== undefined) load(node, module, '*', at, 'import()');
        reference(node, at, parent?.type === 'CallExpression' && child(parent, 'callee') === node ? 'call' : undefined);
        walk(child(node, 'typeAnnotation'), { ...at, inType: true });
        return;
      }
      case 'ImportExpression': {
        const specifier = specifierOf(node);
        if (specifier === undefined) index.runtimeImports.push({ prefix: template(child(node, 'source'), source)?.split('{')[0] ?? '', start: node.start });
        else if (!read.has(node.start)) load(node, specifier, '*', at, 'import()');
        walk(child(node, 'source'), at);
        return;
      }
      case 'MemberExpression': {
        const object = child(node, 'object');
        const property = child(node, 'property');
        const named = node.computed !== true && property ? identifier(property) : undefined;
        const loaded = named ? loadedModule(object) : undefined;
        const holder = named ? identifier(unwrap(object)) : undefined;
        const module = specifierOf(loaded) ?? (holder ? valueOf(holder, at.bindings)?.module : undefined);
        if (loaded) read.add(loaded.start);
        walk(object, at, named ? node : undefined);
        if (named && module !== undefined) {
          load(property!, module, named, at, parent?.type === 'CallExpression' && child(parent, 'callee') === node ? 'call' : 'property');
          return;
        }
        if (node.computed === true || !property || !identifier(property)) walk(property, at);
        else member(property, at, parent?.type === 'CallExpression' && child(parent, 'callee') === node ? 'call' : 'property', object);
        return;
      }
      case 'TSQualifiedName': {
        const left = child(node, 'left');
        walk(left, at);
        const right = child(node, 'right');
        if (right && identifier(right)) member(right, at, 'type', left);
        return;
      }
      case 'Property': {
        const key = child(node, 'key');
        const value = child(node, 'value');
        const name = identifier(key);
        const pattern = parent?.type === 'ObjectPattern';
        if (node.computed === true) walk(key, at);
        else if (key && name && node.shorthand !== true) member(key, at, 'property');
        else if (key && stringValue(key) !== undefined) string(key, stringValue(key)!, into(at, 'key'));
        const fn = pattern ? undefined : functionBehind(value);
        if (fn && key && name && node.shorthand !== true) {
          define('method', key, node, at, { member: true });
          if (fn === unwrap(value)) walkFunction(fn, at, name);
          else walkNamedCall(value, fn, name, at);
          return;
        }
        walk(value, !pattern && name && unwrap(value)?.type === 'ObjectExpression' && at.container ? { ...at, container: `${at.container}.${name}`, self: `${at.container}.${name}` } : pattern ? at : into(at, `${name ?? stringValue(key) ?? ''}:`), node);
        return;
      }
      case 'MethodDefinition':
      case 'PropertyDefinition': {
        const key = child(node, 'key');
        const name = identifier(key);
        const value = child(node, 'value');
        const fn = functionBehind(value);
        walkList(children(node, 'decorators'), at);
        if (node.computed === true) walk(key, at);
        else if (key && name) define(fn ? 'method' : 'variable', key, node, at, { member: true });
        walk(child(node, 'typeAnnotation'), { ...at, inType: true });
        if (name && !fn) noteValue(name, value, at, false);
        if (fn && fn === unwrap(value)) walkFunction(fn, at, name);
        else walk(value, at);
        return;
      }
      case 'AssignmentExpression': {
        const left = child(node, 'left');
        const name = child(left, 'object')?.type === 'ThisExpression' ? identifier(child(left, 'property')) : undefined;
        if (name && at.self) noteValue(name, child(node, 'right'), { ...at, container: at.self }, false);
        walkChildren(node, at);
        return;
      }
      case 'CallExpression':
      case 'NewExpression': {
        const callee = child(node, 'callee');
        if (node.type === 'CallExpression') {
          noteCallSite(node, at);
          noteRemoteCall(node, at);
          const required = loadedModule(node);
          if (required && specifierOf(required) !== undefined && !read.has(node.start)) load(node, specifierOf(required)!, '*', at, 'import()');
          const lazy = lazyImport(node);
          if (lazy && lazy.imported === 'default' && !read.has(lazy.start)) {
            read.add(lazy.start);
            load(lazy, lazy.specifier, 'default', at, 'import()');
          }
          const target = unwrap(child(unwrap(callee), 'object'));
          const [then] = children(node, 'arguments').map(unwrap);
          if (target?.type === 'ImportExpression' && identifier(child(unwrap(callee), 'property')) === 'then' && then && FUNCTIONS.has(then.type) && !read.has(target.start)) {
            const specifier = specifierOf(target);
            if (specifier !== undefined) {
              read.add(target.start);
              moduleParams.set(then, specifier);
            }
          }
        }
        walk(callee, at, node);
        walk(child(node, 'typeArguments'), { ...at, inType: true });
        const args = children(node, 'arguments');
        const name = args.some((item) => FUNCTIONS.has(unwrap(item)?.type ?? '')) ? dottedName(callee) : undefined;
        const inside: Position = name
          ? { ...at, scope: { kind: 'call', name, start: node.start, end: node.end, ...(at.scope ? { parent: at.scope } : {}) } }
          : at;
        const called = args.length ? dottedName(callee) : undefined;
        for (const item of args) walk(item, called ? into(inside, `${called}(`) : inside, node);
        return;
      }
      case 'JSXElement': {
        const opening = child(node, 'openingElement');
        const tag = child(opening, 'name');
        walkElementName(tag, at);
        walk(child(opening, 'typeArguments'), { ...at, inType: true });
        const name = dottedName(tag);
        const scope: CodeScope | undefined = name
          ? { kind: 'element', name, start: node.start, end: node.end, ...(at.scope ? { parent: at.scope } : {}) }
          : at.scope;
        const inside: Position = { ...at, ...(scope ? { scope } : {}) };
        walkList(children(opening, 'attributes'), inside);
        markupText(children(node, 'children'), inside);
        walkList(children(node, 'children'), inside);
        return;
      }
      case 'JSXFragment':
        markupText(children(node, 'children'), at);
        walkList(children(node, 'children'), at);
        return;
      case 'JSXSpreadAttribute':
        tokens.push({ role: 'usage', name: '...', start: node.start, binding: 'member', detail: 'prop', ...(at.scope ? { scope: at.scope } : {}) });
        walkChildren(node, at);
        return;
      case 'JSXAttribute': {
        const key = child(node, 'name');
        const name = identifier(key);
        if (key && name && !name.includes('-')) member(key, at, 'prop');
        const value = child(node, 'value');
        const content = value?.type === 'JSXExpressionContainer' ? child(value, 'expression') : value;
        if (name && functionBehind(content) === unwrap(content) && content) walkFunction(unwrap(content)!, at);
        else walk(content, name ? into(at, `${name}=`) : at);
        return;
      }
      case 'BinaryExpression': {
        const inside = typeof node.operator === 'string' && /^[=!]==?$/.test(node.operator) ? into(at, '==') : at;
        walk(child(node, 'left'), inside, node);
        walk(child(node, 'right'), inside, node);
        return;
      }
      case 'ConditionalExpression':
        walk(child(node, 'test'), into(at, undefined), node);
        walk(child(node, 'consequent'), at, node);
        walk(child(node, 'alternate'), at, node);
        return;
      case 'SwitchCase':
        walk(child(node, 'test'), into(at, '=='), node);
        walkList(children(node, 'consequent'), at);
        return;
      case 'Literal': {
        const value = stringValue(node);
        if (value !== undefined) string(node, value, at);
        return;
      }
      case 'TemplateLiteral': {
        const value = template(node, source);
        if (value !== undefined) string(node, value, at);
        for (const key of ['expressions', 'types']) walkList(children(node, key), at);
        return;
      }
      case 'TSPropertySignature':
      case 'TSMethodSignature': {
        const key = child(node, 'key');
        if (key && identifier(key) && node.computed !== true) member(key, { ...at, inType: true }, 'type member');
        for (const name of ['typeParameters', 'typeAnnotation', 'returnType']) walk(child(node, name), { ...at, inType: true });
        walkList(children(node, 'params'), { ...at, inType: true });
        return;
      }
      case 'TSEnumMember': {
        const id = child(node, 'id');
        if (id && identifier(id)) define('variable', id, node, at, { member: true });
        walk(child(node, 'initializer'), at);
        return;
      }
      case 'TSTypeParameter':
        for (const key of ['constraint', 'default']) walk(child(node, key), { ...at, inType: true });
        return;
      case 'LabeledStatement':
        walk(child(node, 'body'), at);
        return;
      case 'BreakStatement':
      case 'ContinueStatement':
        return;
      default:
        walkChildren(node, at);
    }
  };

  const walkChildren = (node: AstNode, at: Position) => {
    const typeNode = node.type.startsWith('TS') && !VALUE_TS.has(node.type);
    for (const key of visitorKeys[node.type] ?? []) {
      const inside = !at.inType && (typeNode || TYPE_KEYS.has(key)) ? { ...at, inType: true } : at;
      const value = node[key];
      if (Array.isArray(value)) for (const item of value) walk(isNode(item) ? item : undefined, inside, node);
      else if (isNode(value)) walk(value, inside, node);
    }
  };

  /** `const save = useCallback(() => {}, [])`: the call is kept, and its function gets the variable's name. */
  const walkNamedCall = (value: AstNode | undefined, fn: AstNode, name: string, at: Position) => {
    const scope: CodeScope = { kind: 'function', name, start: fn.start, end: fn.end, ...(at.scope ? { parent: at.scope } : {}) };
    walk(value, { ...at, scope });
  };

  const walkDeclaration = (node: AstNode, whole: AstNode, at: Position) => {
    if (node.type === 'VariableDeclaration') {
      const declarations = children(node, 'declarations');
      for (const item of declarations) {
        const id = child(item, 'id');
        const init = child(item, 'init');
        const name = identifier(id);
        const range = declarations.length === 1 ? whole : item;
        const fn = functionBehind(init);
        const wrapped = fn !== undefined && fn !== unwrap(init);
        for (const target of patternNames(id, [])) {
          const lazy = target === id ? lazyImport(init) : undefined;
          if (lazy && at.bindings === moduleBindings) {
            read.add(lazy.start);
            index.imports.push({ local: name!, typeOnly: false, ...lazy });
            if (lazy.imported !== 'default') tokens.push({ role: 'import', name: lazy.imported, start: lazy.start, detail: `from ${lazy.specifier} as ${name}` });
          }
          const kind = target !== id ? 'variable'
            : lazy || (name && /^[A-Z]/.test(name) && at.bindings === moduleBindings && facts.components.names.includes(name)) ? 'component'
              : !fn ? (unwrap(init)?.type === 'ClassExpression' ? 'class' : 'variable')
                // `const total = items.map(...)` holds a value. A wrapper such as cache() or useCallback() returns a function.
                : wrapped && !returnsFunction(init) ? 'variable' : functionKind(name!, fn);
          define(kind, target, range, at);
        }
        walk(child(id, 'typeAnnotation'), { ...at, inType: true });
        if (id && !name) walkPattern(id, at);
        const top = at.bindings === moduleBindings;
        const loaded = loadedModule(init);
        const holder = identifier(unwrap(init));
        const module = specifierOf(loaded) ?? (holder ? valueOf(holder, at.bindings)?.module : undefined);
        if (module !== undefined && id?.type === 'ObjectPattern') loadPattern(id, module, at);
        if (loaded && module !== undefined && (name || id?.type === 'ObjectPattern')) {
          read.add(loaded.start);
          if (name && top) index.imports.push({ local: name, specifier: module, imported: '*', start: loaded.start, typeOnly: false });
        }
        if (name && top) noteRouter(init, name);
        const called = returnsFunction(init) ? undefined : instanceRef(init, at);
        if (name && top) noteValue(name, init, at, true);
        else if (!top) {
          at.bindings.values ??= new Map();
          if (name) {
            const ref = fn && (!wrapped || returnsFunction(init)) ? splitRef(inContainer(at.container, name)) : called;
            at.bindings.values.set(name, { ...(module !== undefined ? { module } : {}), ...(ref ? { ref } : {}), ...(init && node.kind === 'const' ? { init } : {}) });
            if (called) noteValue(name, init, at, false);
          }
        }
        if (called && id?.type === 'ObjectPattern') {
          for (const item of children(id, 'properties')) {
            const key = identifier(child(item, 'key'));
            const [target] = patternNames(child(item, 'value'), []);
            if (!key || !target) continue;
            const ref = { root: called.root, path: inContainer(called.path, key) };
            if (top) index.instances.set(target.name as string, ref);
            else at.bindings.values!.set(target.name as string, { ref });
          }
        }
        // The wrapper sits at the declarator's start, so facts there keep the outer scope.
        const sites = factsAt.get(item.start);
        if (sites) for (const site of sites) if (at.scope) site.scope ??= at.scope;
        if (fn && name && !wrapped) walkFunction(fn, at, name);
        else if (fn && name && returnsFunction(init)) walkNamedCall(init, fn, name, at);
        else if (name && unwrap(init)?.type === 'ObjectExpression') {
          const container = inContainer(at.container, name);
          walk(init, { ...at, container, self: container });
        } else walk(init, at);
      }
      return;
    }
    const id = child(node, 'id');
    const name = identifier(id);
    if (node.type === 'FunctionDeclaration') {
      if (id && name) define(functionKind(name, node), id, whole, at);
      if (name && at.bindings !== moduleBindings) (at.bindings.values ??= new Map()).set(name, { ref: splitRef(inContainer(at.container, name)) });
      const sites = factsAt.get(node.start);
      if (sites) for (const site of sites) if (at.scope) site.scope ??= at.scope;
      walkFunction(node, at);
    } else if (node.type === 'ClassDeclaration') {
      if (id && name) define(facts.components.names.includes(name) ? 'component' : 'class', id, whole, at);
      const scope: CodeScope | undefined = name
        ? { kind: 'function', name, start: node.start, end: node.end, ...(at.scope ? { parent: at.scope } : {}) } : at.scope;
      const inside: Position = { ...at, ...(scope ? { scope } : {}), ...(name ? { container: name, self: name } : {}) };
      const parent = identifier(unwrap(child(node, 'superClass')));
      if (name && parent) index.parents.set(name, parent);
      for (const key of ['superClass', 'body']) walk(child(node, key), inside);
      for (const key of ['typeParameters', 'superTypeArguments']) walk(child(node, key), { ...inside, inType: true });
      walkList([...children(node, 'implements')], { ...inside, inType: true });
      walkList(children(node, 'decorators'), at);
    } else if (node.type === 'TSInterfaceDeclaration' || node.type === 'TSTypeAliasDeclaration') {
      if (id && name) define('type', id, whole, at);
      for (const key of ['typeParameters', 'typeAnnotation', 'body']) walk(child(node, key), { ...at, inType: true });
      walkList(children(node, 'extends'), { ...at, inType: true });
    } else if (node.type === 'TSEnumDeclaration') {
      if (id && name) define('type', id, whole, at);
      walk(child(node, 'body'), at);
    } else {
      walk(node, at);
    }
  };

  /** Defaults and nested keys inside a destructuring pattern. The names it declares are already recorded. */
  const walkPattern = (node: AstNode | undefined, at: Position) => {
    if (!node) return;
    if (node.type === 'ObjectPattern') {
      for (const item of children(node, 'properties')) {
        const key = child(item, 'key');
        if (item.computed === true) walk(key, at);
        else if (key && identifier(key) && item.shorthand !== true) member(key, at, 'property');
        walkPattern(child(item, 'value'), at);
      }
    } else if (node.type === 'ArrayPattern') for (const item of children(node, 'elements')) walkPattern(item, at);
    else if (node.type === 'AssignmentPattern') {
      walkPattern(child(node, 'left'), at);
      walk(child(node, 'right'), at);
    }
  };

  const walkDefault = (node: AstNode | undefined, whole: AstNode, at: Position) => {
    if (!node) return;
    const id = child(node, 'id');
    if ((node.type === 'FunctionDeclaration' || node.type === 'ClassDeclaration') && id) {
      index.exports.set('default', id.name as string);
      walkDeclaration(node, whole, at);
      return;
    }
    const direct = unwrap(node);
    const local = identifier(direct) ?? wrappedLocal(direct, topLevel);
    if (local) {
      index.exports.set('default', local);
      walk(node, at);
      return;
    }
    const fn = functionBehind(node);
    const own = identifier(child(fn, 'id')) ?? defaultName;
    noteRouter(node, UNNAMED_DEFAULT);
    index.exports.set('default', UNNAMED_DEFAULT);
    define(fn ? functionKind(own, fn) : 'variable', whole, whole, at, { name: own, unnamed: true });
    if (fn && fn === direct) walkFunction(fn, at, own);
    else if (fn) walkNamedCall(node, fn, own, at);
    else if (direct?.type === 'ObjectExpression') walk(node, { ...at, container: UNNAMED_DEFAULT, self: UNNAMED_DEFAULT });
    else {
      noteValue(UNNAMED_DEFAULT, node, at, true);
      walk(node, at);
    }
  };

  walkList(children(program, 'body'), { bindings: moduleBindings, inType: false });

  for (const { router, key, name, whole } of procedures) {
    const known = definitions.find((item) => item.start === key.start);
    if (known) known.procedure = router;
    else definitions.push({ kind: 'method', name, start: key.start, from: whole.start, end: whole.end, topLevel: false, member: true, procedure: router });
  }

  tokens.sort((a, b) => a.start - b.start);
  return index;
}

/** `Card` in `export default memo(Card)` and `export default connect(map)(Card)`. */
function wrappedLocal(node: AstNode | undefined, topLevel: ReadonlySet<string>): string | undefined {
  if (node?.type !== 'CallExpression') return undefined;
  for (const argument of children(node, 'arguments')) {
    const item = unwrap(argument);
    const name = identifier(item) ?? wrappedLocal(item, topLevel);
    if (name && /^[A-Z]/.test(name) && topLevel.has(name)) return name;
  }
  return undefined;
}

/** `Client.users.get` as a top-level name and the path under it. */
function splitRef(name: string): NameRef {
  const at = name.indexOf('.');
  return at === -1 ? { root: name, path: '' } : { root: name.slice(0, at), path: name.slice(at + 1) };
}

/** Wrappers whose result is called like the function they receive. */
function returnsFunction(value: AstNode | undefined): boolean {
  const name = dottedName(child(unwrap(value), 'callee'))?.split('.').pop();
  return name !== undefined && /^(?:memo|forwardRef|observer|cache|unstable_cache|useCallback|useEffectEvent|debounce|throttle|useDebouncedCallback|with[A-Z]\w*)$/.test(name);
}

function containsJsx(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(containsJsx);
  if (!isNode(value)) return false;
  if (value.type === 'JSXElement' || value.type === 'JSXFragment') return true;
  return (visitorKeys[value.type] ?? []).some((key) => containsJsx(value[key]));
}
