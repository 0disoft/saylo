# @0disoft/saylo-core

Framework-agnostic core for Saylo: ICU catalog parsing, base-schema validation, eager and lazy immutable stores, locale resolution, rich text parts, and SSR boot serialization.

## V2 route metadata

Reuse one resolver across navigation and prefetch calls for a single release.

```ts
import { createMessageSession, createRouteAssetResolver } from '@0disoft/saylo-core/v2';

const { resolve } = createRouteAssetResolver({
  index: 'https://example.org/saylo/routes.json',
  maxDescriptors: 32,
});
const session = await createMessageSession({ route: '/', locale: 'fr', resolve });
```

The resolver pins the first validated index. Concurrent requests for the same descriptor share the transfer. Cancelling one caller leaves other callers active. The last cancellation aborts the transfer. A failed transfer can be retried on the next call.

`maxDescriptors` limits the number of verified route descriptors retained in least-recently-used order. Omit it for unlimited retention or pass zero to share only in-flight reads. The index stays pinned even with zero retention. The session's segment limits (`maxEntries` and `maxBytes`) are separate. Create a new resolver to switch releases.

## Installation

```sh
npm install @0disoft/saylo-core
```

Keep all `@0disoft/saylo-*` packages on matching versions. Supports Node.js 24.x and ES2022 browsers with zero runtime peer dependencies.

Use `@0disoft/saylo-core/runtime` if you only consume pre-parsed or transported catalogs and want to omit `parseCatalog` from browser bundles.

## Usage

### Eager store

```js
import { parseCatalog, createStore } from '@0disoft/saylo-core';

const base = parseCatalog('{"items":"{count, number} items"}', {
  locale: 'en', namespace: 'cart', sourceName: 'locales/en/cart.json',
});
const translation = parseCatalog('{"items":"{count, plural, one {# article} other {# articles}}"}', {
  locale: 'fr', namespace: 'cart', sourceName: 'locales/fr/cart.json',
});

const store = createStore({ baseLocale: 'en', locale: 'fr', catalogs: [base, translation] });

store.t('cart:items', { count: 3 });               // "3 articles"
store.getSnapshot().t('cart:items', { count: 1 }); // Fixed snapshot read
store.setLocale('en');
store.dispose();
```

- Messages use ICU MessageFormat. Missing base keys throw `UnknownMessageError`; invalid or missing arguments throw `InvalidArgumentError`. Missing translations fall back to the base locale.
- `getSnapshot()` returns the same object reference when visible UI state has not changed.
- Subscribe with `store.subscribe(snapshot => ...)` and register cleanup hooks with `store.onDispose(cleanup)`.
- Pass a generated `AppSchema` via `createStore<AppSchema>(...)` in TypeScript (or JSDoc `Store<AppSchema>` in JavaScript).

### Lazy loading (`createI18n`) and SSR

```js
import { createI18n } from '@0disoft/saylo-core';

const i18n = createI18n({ catalogSource, locale: 'en', initialNamespaces: ['common'], initialCatalogs });
await i18n.setLocale('fr');
await i18n.loadNamespace('cart');
i18n.dispose();
```

- `createI18n` starts synchronously from boot catalogs and a manifest, then loads additional locales or namespaces on demand via `setLocale(locale, { signal })`, `loadNamespace(ns, { signal })`, `setNamespaces(namespaces, { signal })`, and `refresh({ signal })`.
- Up to 8 `loadCatalog` calls run concurrently per instance (`requestTimeoutMs` defaults to 5,000 ms). Caller `signal` aborts only that caller's wait (`CatalogLoadError` with `code: 'ABORTED'`); a lifetime `signal` disposes the instance.
- `createServerI18n` prepares per-request SSR instances, and `serializeBootSnapshot(snapshot, { compact: true })` / `decodeBootSnapshot()` serialize and restore boot state (`saylo-boot-v2`).
- `encodeCatalog()` and `decodeCatalog()` transport pre-parsed catalogs without reparsing ICU on the client. See [production catalog compaction](../../docs/production-catalogs.md).

### Prepare a request from its route

```js
import { prepareRequestBoot } from '@0disoft/saylo-core/runtime';
import { catalogSource, createRequestI18n } from 'virtual:saylo/server';
import { catalogNamespacesForRoute } from 'virtual:saylo/route-catalog-scopes';

const { locale, format, boot } = await prepareRequestBoot({
  catalogSource,
  routeId,
  catalogNamespacesForRoute,
  locale: { candidates: [queryLocale ?? '', cookieLocale ?? ''],
    acceptLanguage: request.headers.get('accept-language') },
  signal: request.signal,
  createServer: ({ catalogSource, ...options }) => createRequestI18n(options, catalogSource),
});
```

For framework-independent use, supply your own namespace resolver and omit `createServer` to use `createServerI18n`. Pass a selected locale string if routing or middleware has already decided. Otherwise `resolveRequestLocale(manifest, policy)` checks app-ordered candidates, then HTTP preferences, then the manifest base locale or configured fallback.

`prepareRequestBoot` returns HTML-safe boot data after disposing the temporary instance. Use `prepareRequestI18n` if rendering also needs `instance`. Register its `dispose` function with the request's render and error lifecycle.

Restore `format === 'snapshot'` with `decodeBootSnapshot`. To prepare revision boot, pass the matching release's `catalogSource` and `revision`. The returned `format === 'revision'` uses `decodeRevisionBootSnapshot` and `hydrateRevisionI18n`. The Vite factory in the example carries the app's configured server defaults.

## Locale resolution

`resolveLocale(candidates, supported, fallback)`, `parseAcceptLanguage(header)`, and `resolveAcceptLanguage(header, supported, fallback)` are exported from both `@0disoft/saylo-core` and `@0disoft/saylo-core/runtime`. Matching checks exact canonical BCP 47 tags first and widens only along parent tags, respecting `q=0` exclusions.

## Rich text parts (`tParts`)

`tParts(key, args)` returns a deeply frozen tree of `{ type: 'text', value }` and `{ type: 'tag', name, children }` nodes without creating raw HTML strings. Pass `richText: { key: ['strong'] }` to `parseCatalog` to enforce allowed tags at validation time (`INVALID_RICH_TEXT`).

```js
import { parseCatalog, createStore } from '@0disoft/saylo-core';

const en = parseCatalog('{"bold":"Hello, <strong>{name}</strong>"}', {
  locale: 'en', namespace: 'common', sourceName: 'locales/en/common.json',
  richText: { bold: ['strong'] },
});
const richStore = createStore({ baseLocale: 'en', locale: 'en', catalogs: [en] });

richStore.tParts('common:bold', { name: 'Saylo' });
// [
//   { type: 'text', value: 'Hello, ' },
//   { type: 'tag', name: 'strong', children: [{ type: 'text', value: 'Saylo' }] },
// ]
richStore.dispose();
```

See [rich text parts notes](https://github.com/0disoft/saylo/blob/main/docs/78-rich-text-parts.md) and [strict rich text types](../../docs/rich-text-types.md).

## Optional runtime features

- **Pseudo-localization**: `pseudoLocale: 'accent' | 'long'` and `setPseudoLocale(mode?)` — [guide](../../docs/pseudo-localization.md).
- **Dev schema recovery**: `devSchemaRecovery` keeps last valid copy during key deletions or required-argument additions — [guide](../../docs/dev-schema-recovery.md).
- **Error callbacks**: `onMissingKey` and `onFormatError` — [runtime error policy](../../docs/runtime-error-policy.md).
- **Catalog freeze & caches**: `freezeCatalogs(catalogs)` freezes transported catalogs; formatter and key caches use 256-entry second-chance admission ([measurements](../../docs/formatter-cache.md)).

## Related packages

- [@0disoft/saylo-react](https://github.com/0disoft/saylo/tree/main/packages/react#readme) — React 19 bindings
- [@0disoft/saylo-svelte](https://github.com/0disoft/saylo/tree/main/packages/svelte#readme) — Svelte 5 bindings
- [@0disoft/saylo-vue](https://github.com/0disoft/saylo/tree/main/packages/vue#readme) — Vue 3 bindings
- [@0disoft/saylo-typegen](https://github.com/0disoft/saylo/tree/main/packages/typegen#readme) — `AppSchema` type generator and CLI
- [@0disoft/saylo-vite](https://github.com/0disoft/saylo/tree/main/packages/vite#readme) — Vite 8 plugin and dev client

## Support and license

- Support & security: see [SUPPORT.md](../../SUPPORT.md) and [SECURITY.md](../../SECURITY.md)
- License: Apache-2.0 (`LICENSE` and `NOTICE` included in tarball)
