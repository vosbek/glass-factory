// Routes over the History API. They replace Codex's hash routes, and its runUrl, atlasUrl, compareUrl and sourceUrl
// become the path builders below. A selection lives in the query (`?node=`, `?run=`, `?status=`), so any view can be
// copied as a link.
// @anchor support: the surface app's History API routes, path builders and route listeners
export interface Route {
  /** The matched pattern, such as `/runs/:id`; empty when nothing matched. */
  path: string;
  params: Record<string, string>;
  query: URLSearchParams;
}

export const FACTORY_VIEWS = ['walkthrough', 'blueprint', 'source'] as const;
export const ARCHITECTURE_VIEWS = ['maps', 'outline', 'conformance', 'versions'] as const;

/** Each pattern, with the values a parameter may take where they are fixed. */
const PATTERNS: { path: string; only?: Record<string, readonly string[] | RegExp> }[] = [
  { path: '/room' },
  { path: '/runs' },
  { path: '/runs/:id' },
  { path: '/runs/:id/:seq', only: { seq: /^[1-9]\d{0,9}$/ } },
  { path: '/factory' },
  { path: '/factory/:tree' },
  { path: '/factory/:tree/:view', only: { view: FACTORY_VIEWS } },
  { path: '/architecture' },
  { path: '/architecture/:view', only: { view: ARCHITECTURE_VIEWS } },
  { path: '/guide' },
  { path: '/guide/:doc', only: { doc: /^[a-z][a-z0-9-]{0,63}$/ } },
  { path: '/join/:token' },
];

/** The route of a pathname and search string. */
export function parse(pathname: string, search = ''): Route {
  const query = new URLSearchParams(search);
  const parts = pathname.split('/').slice(1);
  if (parts.at(-1) === '' && parts.length > 1) parts.pop();
  for (const p of PATTERNS) {
    const want = p.path.split('/').slice(1);
    if (want.length !== parts.length) continue;
    const params: Record<string, string> = {};
    let ok = true;
    for (let i = 0; i < want.length && ok; i++) {
      const w = want[i]!;
      let got: string;
      try {
        got = decodeURIComponent(parts[i]!);
      } catch {
        ok = false;
        break;
      }
      if (w.startsWith(':')) {
        const name = w.slice(1);
        const only = p.only?.[name];
        ok = got !== '' && (only === undefined || (only instanceof RegExp ? only.test(got) : only.includes(got)));
        params[name] = got;
      } else ok = w === got;
    }
    if (ok) return { path: p.path, params, query };
  }
  return { path: '', params: {}, query };
}

/** The route now. `/` is replaced by `/room`, keeping the query. */
export function route(): Route {
  if (location.pathname === '/' || location.pathname === '') history.replaceState(history.state, '', `/room${location.search}${location.hash}`);
  return parse(location.pathname, location.search);
}

const listeners = new Set<(r: Route) => void>();
let listening = false;

function notify(): void {
  const r = route();
  for (const fn of [...listeners]) fn(r);
}

/** Goes to an in-app path (pushed, or replacing this entry) and tells every listener. */
export function go(path: string, opts: { replace?: boolean } = {}): void {
  if (!path.startsWith('/') || path.startsWith('//')) throw new Error('go takes an in-app path');
  if (opts.replace) history.replaceState(null, '', path);
  else history.pushState(null, '', path);
  notify();
}

/** Calls `fn` on every route change, from go() or from the back and forward buttons. */
export function onRoute(fn: (r: Route) => void): () => void {
  if (!listening) {
    listening = true;
    window.addEventListener('popstate', notify);
  }
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

const enc = encodeURIComponent;
const withQuery = (path: string, query: Record<string, string | number | undefined>) => {
  const q = Object.entries(query)
    .filter((e): e is [string, string | number] => e[1] !== undefined && e[1] !== '')
    .map(([k, v]) => `${k}=${enc(String(v))}`)
    .join('&');
  return q ? `${path}?${q}` : path;
};

/** A run, or one of its events. Replaces Codex's `runUrl`. */
export const runPath = (id: string, seq?: number): string => `/runs/${enc(id)}${seq ? `/${seq}` : ''}`;
/** A node of the spec or runtime graph on the paired maps, with a definition and member of its class. Replaces `compareUrl`. */
export const nodePath = (id: string, definition?: string, member?: string): string => withQuery('/architecture/maps', { node: id, definition, member });
/** What the Spec & app view shows: a selection, a member of its class, a preferred rule, a guided step, a run and a tree. */
export interface MapsQuery {
  node?: string;
  definition?: string;
  member?: string;
  /** The linked rule to show the selection's evidence by, when it has several. */
  via?: string;
  step?: string;
  run?: string;
  tree?: string;
}
const MAPS_KEYS = ['node', 'definition', 'member', 'via', 'step', 'run', 'tree'] as const;
/** The paired maps (or, with `outline`, the full outline) with a selection. Replaces Codex's `#compare/…` hashes. */
export const mapsPath = (q: MapsQuery = {}, outline = false): string =>
  withQuery(outline ? '/architecture/outline' : '/architecture/maps', Object.fromEntries(MAPS_KEYS.map((k) => [k, q[k]])));
/** The query of the Spec & app view, as a MapsQuery. */
export const mapsQuery = (search: URLSearchParams): MapsQuery =>
  Object.fromEntries(MAPS_KEYS.flatMap((k) => (search.get(k) ? [[k, search.get(k)!]] : []))) as MapsQuery;
/** A file of a loaded tree in the Source view, at a line. Replaces Codex's `fileUrl`. */
export const filePath = (tree: string, file: string, line?: number): string => withQuery(`/factory/${enc(tree)}/source`, { file, line });
/** The Architecture tab with an example run selected. Replaces `atlasUrl`. */
export const architecturePath = (run?: string): string => withQuery('/architecture', { run });
/** The text of a source snapshot file, as the API serves it. Replaces `sourceUrl`. */
export const sourcePath = (file: string, read = false): string => (read ? `/api/source?read=1&file=${enc(file)}` : `/api/source?file=${enc(file)}`);
