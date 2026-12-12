# @0disoft/saylo-vite

Vite 8 plugin and dev client for Saylo. Watches locale JSON files, pushes validated updates without replacing app modules, generates `AppSchema` types in the background, and supports selective production builds, lazy catalog chunks, SSR, and HTTP catalog releases.

## Installation

```sh
npm install @0disoft/saylo-core
npm install -D @0disoft/saylo-vite vite@8
```

Keep all `@0disoft/saylo-*` packages on matching versions. Requires Node.js 24.x and Vite 8.

Add `["vite/client", "@0disoft/saylo-vite/virtual"]` to `compilerOptions.types` in `tsconfig.json`.

> [!NOTE]
> The published tarball includes offline guides under `node_modules/@0disoft/saylo-vite/docs/` (index at `docs/README.md`).

## Configuration

```js
// vite.config.mjs
import { defineConfig } from 'vite';
import saylo from '@0disoft/saylo-vite';

export default defineConfig({
  plugins: [
    saylo({
      localesDir: 'locales',                  // Relative to Vite root
      baseLocale: 'en',
      initialNamespaces: ['demo'],            // Defaults to all base namespaces
      timeZone: 'UTC',
      typegen: { outFile: 'generated.d.ts' }, // Optional, relative to Vite root
    }),
  ],
});
```

Or load a CLI-compatible `saylo.config.json` with `loadProjectConfig()`:

```js
import { fileURLToPath } from 'node:url';
import saylo, { loadProjectConfig } from '@0disoft/saylo-vite';

const project = loadProjectConfig(fileURLToPath(new URL('./saylo.config.json', import.meta.url)));
export default { plugins: [saylo(project)] };
```

### Key plugin options

- `richText`: Allowlist of tag names per namespace and message ID (`{ demo: { terms: ['link', 'strong'] } }`). Invalid edits emit `INVALID_RICH_TEXT` and keep the last valid catalog in dev.
- `astRuntime` (default `true`): Replaces the ICU parser dependency in production bundles with `@formatjs/icu-messageformat-parser/no-parser.js` at Saylo AST boundaries (disable with `false` if your app calls `parseCatalog` in the browser).
- `compactCatalogs` (default `true`): Compresses production catalogs when size savings exceed the decoder threshold ([production catalog compaction](../../docs/production-catalogs.md)).
- `requireCompleteTranslations` (default `false`): Fails production builds (`MISSING_MESSAGE`, `MISSING_NAMESPACE`) if any locale folder or `initialLocale` is missing keys.
- `requireReviewedTranslations` (default `false`): Enforces `reviews` approval records during production builds.

## Virtual modules & dev client

- **`virtual:saylo`** (eager): Exports `initialCatalogs`, `baseLocale`, `initialLocale`, and `timeZone` for `createStore`.
- **`virtual:saylo/lazy`** (lazy): Exports `catalogSource`, `initialCatalogs`, `initialLocale`, `initialNamespaces`, and `timeZone` for `createI18n`.
- **`virtual:saylo/server`** (SSR): Exports `createRequestI18n` for per-request server instances. For browser hydration, use `createBootClient<AppSchema>(boot)` from `@0disoft/saylo-vite/client` and call `client.connect(...)` after mount.

```ts
// src/i18n.ts
import { createI18n } from '@0disoft/saylo-core';
import { connectDev } from '@0disoft/saylo-vite/client';
import type { AppSchema } from '../generated.js';
import { catalogSource, initialCatalogs, initialLocale, initialNamespaces, timeZone } from 'virtual:saylo/lazy';

export const i18n = createI18n<AppSchema>({
  catalogSource,
  locale: initialLocale,
  initialNamespaces,
  initialCatalogs,
  timeZone,
});
export const disconnect = connectDev(i18n, { catalogSource });
// On cleanup: disconnect(); i18n.dispose();
```

Pass `onSyncState`, `onDiagnostic`, or `createSupportRecorder()` to `connectDev` ([sync state](../../docs/dev-sync-state.md), [support reports](../../docs/support-report.md)). Eager stores can also opt into incremental updates with `{ eagerUpdates: 'delta-v1' }`.

## Selective builds (`includeKeys`) & key usage

Prune unused messages in production by specifying a manual key array or static source scan:

```js
// Manual allowlist
saylo({ localesDir: 'locales', baseLocale: 'en', includeKeys: ['demo:heading', 'demo:greeting'] });

// Static source analysis (.js, .ts, .jsx, .tsx, .vue, .svelte)
saylo({
  localesDir: 'locales',
  baseLocale: 'en',
  includeKeys: { from: ['src'], dynamicKeys: ['demo:menuKey'] },
});
```

- Unresolvable dynamic calls fail production builds unless covered by `dynamicKeys`. Development servers and `generated.d.ts` always keep the full base schema.
- For Astro 7, set `includeKeys.astro: true` or pass `saylo-key-usage --astro --from src` to include `.astro` files in directory scans. You can also name a single `.astro` file in `from`. The scanner uses the project's Astro compiler for frontmatter, template expressions and inline scripts. Unresolved dynamic calls in Astro components retain all base keys in the scan unless you provide `dynamicKeys`. The same diagnostics in JavaScript or TypeScript keep their existing blocking behavior.
- Watch rebuilds and repeated `inspectKeyUsage()` calls in one process can reuse unchanged file analysis. Import resolution and catalog selection run again for each scan. A new CLI process starts with a fresh scan.
- Inspect or register keys from source without running Vite using the `saylo-key-usage` CLI or `inspectKeyUsage()` from `@0disoft/saylo-vite`:

```js
import { inspectKeyUsage } from '@0disoft/saylo-vite';

const report = await inspectKeyUsage({
  localesDir: 'locales',
  baseLocale: 'en',
  includeKeys: { from: ['src'], dynamicKeys: ['common:defaultTitle'] },
});
console.log(JSON.stringify(report, null, 2));
if (report.blocked) process.exitCode = 1;
```

### Draft base keys from source

Declare keys and ICU source strings in a top-level `export const sayloMessages` object in any scanned JavaScript or TypeScript module. Use a statically resolved translation call for each key you want to register.

```ts
export const sayloMessages = {
  'common:welcome': 'Welcome, {name}!',
  'common:items': '{count, plural, one {# item} other {# items}}',
} as const;
```

Generate a draft to a new file, review the additions and preview the registration. Use the same source paths and alias options for both commands.

```sh
npx --no-install saylo-key-usage --from src --draft-registration > additions.json
npx --no-install saylo-key-usage --from src --register additions.json
npx --no-install saylo-key-usage --from src --register additions.json --apply --expect-plan "$PLAN_ID"
```

Set `PLAN_ID` to the ID from the reviewed registration preview. The draft is a JSON array of `{ key, source }` entries for missing keys with static calls and existing base catalog namespaces. Existing keys with the same source are skipped. A conflicting declaration, a different source for an existing key, a dynamic declaration, or invalid ICU blocks draft output. Diagnostics go to stderr with source locations when available. Generating the draft and previewing the registration leave the catalogs untouched.

## Route catalog scopes & prefetch

```js
saylo({
  localesDir: 'locales',
  baseLocale: 'en',
  initialNamespaces: ['common'],
  routeCatalogScopes: { shared: ['common'], routes: { '/checkout': ['cart'] } },
});
```

Import `catalogNamespacesForRoute` from `virtual:saylo/route-catalog-scopes` to align SSR (`createRequestI18n`), client navigation (`setNamespaces`), and hover/focus prefetch (`prefetchNamespaces`).

For standard SvelteKit projects, generate an entry draft from filenames before reviewing catalog usage:

```sh
npx --no-install saylo-key-usage --from src --discover-routes sveltekit --emit-route-entries > entries.draft.json
```

Review the draft and save your approved copy as `route-entries.json`. Compare it with the current tree in CI:

```sh
npx --no-install saylo-key-usage --from src --discover-routes sveltekit --route-entries route-entries.json
```

Discovery requires a single `--from src` and uses `src/routes` under the project root. It reads directory entries without executing project configuration. It keeps group and parameter names in route IDs, collects page components and JS/TS page modules, inherits layouts and shares root layouts and hooks. Endpoint-only directories are excluded. Use manual entries for custom extensions, custom route roots and additional sources such as error boundaries.

The default `saylo-route-discovery/v1` report includes candidate entries and a `review` list for layout resets or duplicate roles. Comparison adds `changes.added`, `changes.removed` and `changes.changed` by route ID. Changed routes have a different set of effective source paths including shared files. Ordering, catalog settings, external imports and source contents are outside this comparison. Exit 1 indicates drift, review items or no pages. Exit 2 indicates invalid input. In draft mode a blocked discovery writes the report to stderr and leaves stdout empty. Keep the draft separate from your approved file.

To review a scope before configuring it, list the source entry files for each runtime route ID. Include the page, any applicable layouts and hooks, and browser and server entry files when the framework wires them implicitly. Use `shared` for sources that run on every route.

```json
{
  "format": "saylo-route-catalog-entries/v1",
  "routes": { "/checkout": ["src/routes/checkout/+page.svelte", "src/routes/checkout/+page.server.ts"] },
  "shared": ["src/routes/+layout.svelte"],
  "external": ["svelte"],
  "configuredScopes": { "shared": ["common"], "routes": { "/checkout": ["cart"] } }
}
```

```sh
npx --no-install saylo-key-usage --from src --route-entries route-entries.json
```

Resolve entry paths against the project root and include them in the `--from` scan. Add `--alias @app=src` for project aliases and `--astro` to scan Astro components in directories. The analyzer follows imports and reexports, including literal lazy imports. It treats common static assets, Node built-ins and Saylo runtime modules as leaves. Use `external` for exact bare specifiers you have verified cannot add application catalog usage.

The JSON report groups evidence by namespace with source locations. A `ready` route suggests observed namespaces plus any supplied `configuredScopes` for that route. A route with unresolved imports, an opaque source or uncertain keys reports `needs-review` and omits `suggestedNamespaces`, even when global `--dynamic-key` declarations are present. Shared entries can affect every route. Exit code 1 indicates that at least one route needs review. Exit code 2 indicates a command or input error.

To investigate one exact runtime route ID, run:

```sh
npx --no-install saylo-key-usage --from src --route-entries route-entries.json --explain-route /checkout
```

The `saylo-route-catalog-explanation/v1` JSON shows the configured scope source (`explicit`, `shared` fallback or `unconfigured`), shared and directly declared namespaces, and observed namespaces with file and line evidence. A namespace can appear in more than one list. The effective `configuredNamespaces` includes shared names when configured. Only a ready route includes `suggestedNamespaces`. Exit code 1 means the selected route needs review. An unknown ID or combining this option with `--emit-route-scopes` exits with code 2. Use the full report to check all routes.

The CLI and its Node API, `inspectRouteCatalogScopes`, only read inputs. To draft a reusable scope file, run:

```sh
npx --no-install saylo-key-usage --from src --route-entries route-entries.json --emit-route-scopes > route-scopes.draft.json
```

Stdout contains a `saylo-route-catalog-scopes/v1` document. The draft adds suggestions from `ready` routes, keeps explicit `configuredScopes` (including routes outside the scan), and preserves the configured shared list. Routes needing review only appear in the draft if they already have an explicit manual scope. Exit code 1 still signals a partial analysis and sends the diagnostic report to stderr.

Review the draft, resolve outstanding routes manually as needed, and save the approved file. In the Vite plugin options, set `routeCatalogScopesFile: 'route-scopes.json'` relative to the Vite root. The file's canonical `baseLocale` must match the project. Production builds validate its namespaces against the base catalogs. Choose one of the file or inline options. Both use the same virtual module and unmapped routes still use the shared list. Restart the dev server after editing the file. For [deployment verification](../../docs/http-catalog-releases.md#generate-ssr-verification-targets-from-build-contracts), keep the approved bytes with the build and reference that same file.

To compare what was built with the reviewed scopes, enable `emitCatalogRelease: true` and `emitRouteScopeEvidence: true`. The client emits `saylo-catalogs/route-scope-evidence.json`. For SSR enable Vite's `build.emitAssets: true` and keep `saylo-catalogs/route-scope-evidence.ssr.json`. See [bind route scopes to deployment approval](../../docs/http-catalog-releases.md#bind-route-scopes-to-deployment-approval).

## HTTP catalog releases

Set `emitCatalogRelease: true` to emit an app schema contract and seed HTTP release during production builds, then publish translation-only updates via `writeCatalogRelease()` and load pinned releases from `@0disoft/saylo-vite/http`. See [HTTP catalog releases](../../docs/http-catalog-releases.md).

## Related packages

- [@0disoft/saylo-core](https://github.com/0disoft/saylo/tree/main/packages/core#readme) — `createStore`, `createI18n`, `createServerI18n`
- [@0disoft/saylo-typegen](https://github.com/0disoft/saylo/tree/main/packages/typegen#readme) — `AppSchema` generation and `saylo` CLI
- [@0disoft/saylo-react](https://github.com/0disoft/saylo/tree/main/packages/react#readme) · [@0disoft/saylo-svelte](https://github.com/0disoft/saylo/tree/main/packages/svelte#readme) · [@0disoft/saylo-vue](https://github.com/0disoft/saylo/tree/main/packages/vue#readme) — framework adapters

## Support and license

- Support & security: see [SUPPORT.md](../../SUPPORT.md) and [SECURITY.md](../../SECURITY.md)
- License: Apache-2.0 (`LICENSE` and `NOTICE` included in tarball)
