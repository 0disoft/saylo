import { lstat, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { RouteCatalogEntries } from './route-catalog-analysis.js';

const routeFile = /^\+(page|layout)(@[^/]*)?(?:\.svelte|(?:\.server)?\.[jt]s)$/;
async function sharedHooks(src: string) {
  const files = await readdir(src, { withFileTypes: true });
  const hooks: string[] = [];
  for (const stem of ['hooks', 'hooks.server', 'hooks.client']) {
    const directory = files.find(file => file.name === stem);
    if (directory && !directory.isDirectory()) throw new Error('Expected a local hook directory: src/' + stem);
    const index = directory ? await readdir(path.join(src, stem), { withFileTypes: true }) : [];
    const indexes = index.filter(file => /^index\.[jt]s$/.test(file.name));
    const candidates = indexes.length ? indexes : files.filter(file => file.name === stem + '.js' || file.name === stem + '.ts');
    if (candidates.length > 1) throw new Error('Ambiguous SvelteKit hook: src/' + stem);
    const entry = candidates[0];
    if (!entry) continue;
    if (!entry.isFile()) throw new Error('Expected a regular hook file: ' + entry.name);
    hooks.push(indexes.length ? 'src/' + stem + '/' + entry.name : 'src/' + entry.name);
  }
  return hooks;
}

function compareEntries(previous: RouteCatalogEntries, current: RouteCatalogEntries) {
  const added: string[] = [];
  const removed: string[] = [];
  const changed: string[] = [];
  const effective = (entries: RouteCatalogEntries, id: string) =>
    new Set([...(entries.shared ?? []), ...entries.routes[id]!].map(file => path.normalize(file)));
  for (const id of Object.keys(current.routes)) {
    if (!Object.hasOwn(previous.routes, id)) {
      added.push(id);
      continue;
    }
    const before = effective(previous, id);
    const after = effective(current, id);
    if (before.size !== after.size || [...after].some(file => !before.has(file))) changed.push(id);
  }
  for (const id of Object.keys(previous.routes)) if (!Object.hasOwn(current.routes, id)) removed.push(id);
  return { added: added.sort(), removed: removed.sort(), changed: changed.sort() };
}

/** Discover standard SvelteKit page entries without importing the app or its config. */
export async function discoverSvelteKitRoutes(root: string, previous?: RouteCatalogEntries) {
  const routes = new Map<string, string[]>();
  const review: { routeId: string; files: string[] }[] = [];
  const src = path.join(root, 'src');
  if (!(await lstat(src)).isDirectory()) throw new Error('Expected a local src directory.');
  const shared = await sharedHooks(src);

  async function visit(id: string, inherited: string[], warnings: string[]) {
    const directory = 'src/routes' + (id === '/' ? '' : id);
    const files = await readdir(path.join(root, directory), { withFileTypes: true });
    const layouts = [...inherited];
    const pages: string[] = [];
    const layoutWarnings = [...warnings];
    const pageWarnings: string[] = [];
    const children: string[] = [];
    const roles = new Set<string>();
    for (const file of files) {
      const name = file.name;
      const relative = directory + '/' + name;
      if (file.isSymbolicLink()) throw new Error('Route symlinks are not supported: ' + relative);
      if (file.isDirectory()) {
        children.push(name);
        continue;
      }
      const match = routeFile.exec(name);
      if (!file.isFile() || !match || /\.(?:spec|test|stories)\./.test(name)) continue;
      const layout = match[1] === 'layout';
      const role = match[1] + (name.endsWith('.svelte') ? ' component' : name.includes('.server.') ? ' server' : ' universal');
      if (match[2] !== undefined || roles.has(role)) (layout ? layoutWarnings : pageWarnings).push(relative);
      roles.add(role);
      if (!layout) pages.push(relative);
      else if (id === '/') shared.push(relative);
      else layouts.push(relative);
    }
    if (pages.length) {
      routes.set(id, [...layouts, ...pages].sort());
      const issues = [...layoutWarnings, ...pageWarnings].sort();
      if (issues.length) review.push({ routeId: id, files: issues });
    }
    for (const child of children.sort()) await visit(path.posix.join(id, child), layouts, layoutWarnings);
  }

  if (!(await lstat(path.join(src, 'routes'))).isDirectory()) throw new Error('Expected a local src/routes directory.');
  await visit('/', [], []);
  const entries: RouteCatalogEntries = { format: 'saylo-route-catalog-entries/v1',
    shared: shared.sort(), routes: Object.fromEntries(routes) };
  const changes = previous && compareEntries(previous, entries);
  const drift = changes !== undefined && Object.values(changes).some(ids => ids.length > 0);
  const blocked = !routes.size || review.length > 0 || drift;
  return { format: 'saylo-route-discovery/v1', framework: 'sveltekit', blocked, entries, review,
    ...(changes ? { changes } : {}) };
}

/** Discover Astro source templates without evaluating frontmatter or generating URLs. */
export async function discoverAstroRoutes(root: string, previous?: RouteCatalogEntries) {
  const routes = new Map<string, string[]>();
  const review: { routeId: string; files: string[] }[] = [];
  for (const dir of ['src', 'src/pages'])
    if (!(await lstat(path.join(root, dir))).isDirectory()) throw new Error('Expected a local ' + dir + ' directory.');
  async function visit(dir: string) {
    const files = await readdir(path.join(root, 'src/pages', dir), { withFileTypes: true });
    for (const file of files.sort((a,b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
      if (/^[_.]/.test(file.name)) continue;
      const relative = path.posix.join(dir, file.name);
      if (file.isSymbolicLink()) throw new Error('Unexpected link in Astro pages: ' + relative);
      if (file.isDirectory()) { await visit(relative); continue; }
      if (!file.isFile() || !relative.endsWith('.astro')) continue;
      const routeId = ('/' + relative.slice(0, -6)).replace(/\/index$/, '') || '/';
      if (routes.has(routeId)) throw new Error('Ambiguous Astro page: ' + routeId);
      const source = 'src/pages/' + relative;
      routes.set(routeId, [source]);
      if (routeId.includes('[') || /\bgetStaticPaths\b/.test(await readFile(path.join(root, source), 'utf8')))
        review.push({ routeId, files: [source] });
    }
  }
  await visit('');
  const entries: RouteCatalogEntries = { format: 'saylo-route-catalog-entries/v1', routes: Object.fromEntries(routes) };
  const changes = previous && compareEntries(previous, entries);
  return { format: 'saylo-route-discovery/v1', framework: 'astro', entries, review,
    blocked: !routes.size || review.length > 0 || !!changes && Object.values(changes).some(ids => ids.length > 0),
    ...(changes ? { changes } : {}) };
}
