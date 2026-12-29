import type { ProjectSnapshot } from '../types.js';
import type { CodeIndex, IndexedFile, Origin } from './codeIndex.js';
import type { ProcedureCall, RouterSite } from './fileIndex.js';

/** Key of a declaration. A procedure is `router.name` in its file. */
export const keyOf = (origin: Origin): string => `${origin.file}\0${origin.local}`;

export interface ProcedureUse {
  file: IndexedFile;
  call: ProcedureCall;
}

/** How the tRPC routers of a project, and the calls to their procedures, fit together. */
export interface ProcedureLinks {
  /** Keys of the declarations that are routers. */
  routers: ReadonlySet<string>;
  /** The procedures in each router, those of the routers in it included. */
  inside: ReadonlyMap<string, readonly Origin[]>;
  /** Calls through a client, by the key of the procedure they run. */
  uses: ReadonlyMap<string, readonly ProcedureUse[]>;
  /** The procedures that a call can run. */
  behind(call: ProcedureCall): readonly Origin[];
}

interface Procedure { path: string; origin: Origin }

const kept = new WeakMap<ProjectSnapshot, ProcedureLinks>();

/** Match calls such as `trpc.users.list.useQuery()` with `list` in the router that the app mounts as `users`. */
export function linkProcedures(index: CodeIndex): ProcedureLinks {
  const known = kept.get(index.snapshot);
  if (known) return known;

  const sites = new Map<string, { file: string; site: RouterSite }>();
  for (const file of index.files.values()) {
    for (const site of file.routers) sites.set(keyOf({ file: file.absolutePath, local: site.name }), { file: file.absolutePath, site });
  }
  const held = new Set<string>();
  const flat = new Map<string, Procedure[]>();
  const open = (key: string, around: ReadonlySet<string>): Procedure[] => {
    const done = flat.get(key);
    if (done) return done;
    const router = sites.get(key);
    if (!router || around.has(key)) return [];
    const { file, site } = router;
    const within = new Set([...around, key]);
    const list = site.entries.flatMap((entry): Procedure[] => {
      if (!entry.ref && !entry.loads) return [{ path: entry.key!, origin: { file, local: `${site.name}.${entry.key}` } }];
      let origin: Origin | undefined;
      if (entry.ref) origin = sites.has(keyOf({ file, local: entry.ref })) ? { file, local: entry.ref } : index.originOfLocal(file, entry.ref);
      else {
        [origin] = index.originsOfLoad(file, entry.loads!);
        // `lazy(() => import('./users'))` takes the only router of the file.
        if (!origin) {
          const routers = index.originsOfLoad(file, { ...entry.loads!, imported: '*' }).filter((item) => sites.has(keyOf(item)));
          if (routers.length === 1) [origin] = routers;
        }
      }
      if (!origin) return [];
      const inner = keyOf(origin);
      if (!sites.has(inner)) return entry.key ? [{ path: entry.key, origin }] : [];
      held.add(inner);
      return open(inner, within).map((item) => entry.key ? { ...item, path: `${entry.key}.${item.path}` } : item);
    });
    if (!around.size) flat.set(key, list);
    return list;
  };
  for (const key of sites.keys()) open(key, new Set());

  // A client starts at a router that no other router holds.
  const byPath = new Map<string, Map<string, Origin>>();
  for (const key of sites.keys()) {
    if (held.has(key)) continue;
    for (const { path, origin } of flat.get(key) ?? []) {
      const found = byPath.get(path) ?? new Map<string, Origin>();
      byPath.set(path, found.set(keyOf(origin), origin));
    }
  }
  const behind = (call: ProcedureCall): readonly Origin[] => {
    // `utils.client.users.list.query()` goes through the plain client of the hooks.
    const found = byPath.get(call.path.join('.')) ?? (call.path[0] === 'client' ? byPath.get(call.path.slice(1).join('.')) : undefined);
    return [...found?.values() ?? []];
  };
  const uses = new Map<string, ProcedureUse[]>();
  if (byPath.size) {
    for (const file of index.files.values()) {
      for (const call of file.procedureCalls) {
        for (const origin of behind(call)) uses.set(keyOf(origin), [...uses.get(keyOf(origin)) ?? [], { file, call }]);
      }
    }
  }
  const links: ProcedureLinks = {
    routers: new Set(sites.keys()),
    inside: new Map([...flat].map(([key, list]) => [key, [...new Map(list.map(({ origin }) => [keyOf(origin), origin])).values()]])),
    uses,
    behind,
  };
  kept.set(index.snapshot, links);
  return links;
}
