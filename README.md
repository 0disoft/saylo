# Saylo

**English** | [한국어](README.ko.md) | [Español](README.es.md) | [中文](README.zh.md) | [Français](README.fr.md) | [हिन्दी](README.hi.md)

Live i18n copy updates in Vite without losing DOM or form state.

Saylo updates translation text in place during development when you edit locale JSON files—no module invalidation, component remount, or page reload. Inputs, focus, scroll positions, and open modals stay intact.

- **State-preserving live updates**: Validates edited catalogs on the dev server and pushes immutable snapshots to subscribers.
- **Type-safe ICU messages**: Generates `AppSchema` (`.d.ts`) from your base locale and validates translation arguments at build time.
- **Framework adapters & SSR**: First-class bindings for React 19, Svelte 5, and Vue 3, plus per-request SSR, hydration guards, and a Nuxt 4 pilot.
- **Production & translation workflows**: Selective key pruning, lazy catalog chunks, HTTP catalog releases, PO/XLIFF 2.0 exchange, and a local review UI.

The [Astro content starter](examples/astro-starter/README.md) generates translated article URLs, language links, and a sitemap. It also offers editorial checks, opt-in advertising, and a deployment audit.

[Refresh route impact without restarting review in v2.53.0](releases/2.53.0.md)

[Route-aware Vite starter in v2.52.0](releases/2.52.0.md)

[Shared route requests and optional descriptor limits in v2.51.0](releases/2.51.0.md)

[Incremental approval checks in v2.50.0](releases/2.50.0.md)

[Vite declaration sync in v2.49.0](releases/2.49.0.md)

[Migration, translation review and runtime fixes in v2.48.1](releases/2.48.1.md)

[V2 setup, route loading, delivery costs and review in v2.40–2.48](releases/2.48.0.md)

[Incremental builds, route assets, deployment jobs and page review in v2.30–2.39](releases/2.39.0.md)

[Scoped delivery, component migration and recoverable deployment in v2.20–2.29](releases/2.29.0.md)

[Development, deployment and retention in v2.10–2.19](releases/2.19.0.md)

## Stable message IDs in v2

See the [v2 migration and deployment guide](releases/2.9.0.md) for the `/v2` APIs. The string-key quick start below uses the legacy entry points.

## Quick start

### 1. Install

```sh
npm install @0disoft/saylo-core @0disoft/saylo-react
npm install -D @0disoft/saylo-vite @0disoft/saylo-typegen
```

Use `@0disoft/saylo-svelte` or `@0disoft/saylo-vue` for Svelte 5 or Vue 3, and keep all installed `@0disoft/saylo-*` packages on the same version.

> [!TIP]
> Once `@0disoft/saylo-typegen` is installed, you can wire Saylo into an existing Vite project automatically:
> ```sh
> npx --no-install saylo init --base-locale en
> npx --no-install saylo init --base-locale en --apply
> ```
> See [the init guide](docs/init.md) (or presets for [React](docs/init-react.md) and [SvelteKit](docs/init-sveltekit.md)).

### 2. Add locale catalogs

Run `npx --no-install saylo doctor` to check your installation, config, catalogs, and generated types. Use `--json` for CI. [Doctor options](packages/typegen/README.md#project-setup--migration)

Store catalogs as `locales/<locale>/<namespace>.json` (for example, `locales/en/demo.json` and `locales/fr/demo.json`):

```json
{
  "heading": "Settings",
  "greeting": "Hello, {name}",
  "items": "{count, plural, one {# item} other {# items}}"
}
```

### 3. Configure Vite

```js
// vite.config.mjs
import { defineConfig } from 'vite';
import saylo from '@0disoft/saylo-vite';

export default defineConfig({
  plugins: [
    saylo({
      localesDir: 'locales',
      baseLocale: 'en',
      typegen: { outFile: 'generated.d.ts' },
    }),
  ],
});
```

Add `@0disoft/saylo-vite/virtual` to `compilerOptions.types` in `tsconfig.json` for `virtual:saylo` module types.

### 4. Connect your app

```tsx
import { createRoot } from 'react-dom/client';
import { createStore } from '@0disoft/saylo-core';
import { createSayloReact } from '@0disoft/saylo-react';
import { connectDev } from '@0disoft/saylo-vite/client';
import { initialCatalogs, baseLocale, initialLocale, timeZone } from 'virtual:saylo';
import type { AppSchema } from './generated';

const store = createStore<AppSchema>({ baseLocale, locale: initialLocale, catalogs: initialCatalogs, timeZone });
const { SayloProvider, useI18n } = createSayloReact<AppSchema>();

function App() {
  const { t, locale, setLocale } = useI18n();
  return (
    <>
      <h1>{t('demo:heading')}</h1>
      <p>{t('demo:items', { count: 3 })}</p>
      <button onClick={() => setLocale(locale === 'en' ? 'fr' : 'en')}>Switch language</button>
    </>
  );
}

createRoot(document.getElementById('root')!).render(
  <SayloProvider instance={store}>
    <App />
  </SayloProvider>,
);
connectDev(store);
```

Edit `locales/en/demo.json` while `vite` is running—text updates immediately while inputs and open modals keep their state.

## Core concepts

- **Eager vs. lazy loading**: `virtual:saylo` bundles all catalogs into `createStore`; `virtual:saylo/lazy` loads only initial namespaces with `createI18n` and fetches additional locales or namespaces on demand.
- **Dev error isolation**: Invalid JSON, broken ICU syntax, or mismatched arguments are quarantined in development so the last valid copy stays on screen with per-file diagnostics. Optional [dev schema recovery](docs/dev-schema-recovery.md) also preserves copy during key deletions or required-argument additions.
- **Selective production builds**: Pass `includeKeys` to `@0disoft/saylo-vite` (manual list or `{ from: ['src'] }` static analysis) to prune unused messages from production bundles.

## Packages

| Package | Role | npm | Docs |
| --- | --- | --- | --- |
| `@0disoft/saylo-core` | Parser, schema validator, eager/lazy stores, SSR boot codec | [npm](https://www.npmjs.com/package/@0disoft/saylo-core) | [README](packages/core/README.md) |
| `@0disoft/saylo-react` | React 19 Provider, `useI18n`, selector hooks, `renderRichText` | [npm](https://www.npmjs.com/package/@0disoft/saylo-react) | [README](packages/react/README.md) |
| `@0disoft/saylo-svelte` | Svelte 5 stores, context helpers, selector stores, `<RichText>` | [npm](https://www.npmjs.com/package/@0disoft/saylo-svelte) | [README](packages/svelte/README.md) |
| `@0disoft/saylo-vue` | Vue 3 plugin, `provideI18n`/`useI18n`, selectors, `renderRichText` | [npm](https://www.npmjs.com/package/@0disoft/saylo-vue) | [README](packages/vue/README.md) |
| `@0disoft/saylo-typegen` | `AppSchema` generator and `saylo` catalog/translation CLI | [npm](https://www.npmjs.com/package/@0disoft/saylo-typegen) | [README](packages/typegen/README.md) |
| `@0disoft/saylo-vite` | Vite 8 plugin, HMR live bridge, selective builds, SSR helpers | [npm](https://www.npmjs.com/package/@0disoft/saylo-vite) | [README](packages/vite/README.md) |

## Documentation

### Getting started

- [Vanilla JS / TS](docs/getting-started.md) · [npm-only example](examples/npm/README.md)
- [React 19](docs/getting-started-react.md) · [Svelte 5](docs/getting-started-svelte.md) · [Vue 3](docs/getting-started-vue.md)
- [SvelteKit SSR](docs/getting-started-sveltekit.md) · [Static Astro & SvelteKit](docs/static-sites.md) · [Nuxt 4 SSR pilot](examples/nuxt/README.md)

### Workflows & features

- **Upgrading**: [Migrating from 0.x to 1.x](docs/migration-1.0.md) · [i18next migration](docs/migration.md) · [Directory migration](docs/migration-directory.md)
- **Translation ops**: [PO exchange](docs/translation-po.md) · [XLIFF 2.0 exchange](docs/translation-xliff.md) · [Change-driven review](docs/translation-review-report.md) · [Local review UI](docs/local-review.md) · [Reviewer metadata](docs/translation-metadata.md)
- **Runtime & build**: [Fallback chains](docs/fallback-chains.md) · [Strict rich text types](docs/rich-text-types.md) · [Pseudo-localization](docs/pseudo-localization.md) · [Production compaction](docs/production-catalogs.md) · [HTTP catalog releases](docs/http-catalog-releases.md) · [Cache budgets](docs/cache-budgets.md)

### Architecture & releases

- [Documentation index](docs/README.md) — full spec, decision log, and benchmarks
- [Product & scope](docs/01-product-and-scope.md) · [Architecture](docs/02-architecture.md) · [Update protocol](docs/08-update-protocol.md)
- [Latest release notes (1.59.0)](releases/1.59.0.md) · [Release procedure](docs/09-release.md)

## Local development

Requires Node.js 24.x.

```sh
npm install
npm run check      # Build workspaces, run tests, check consumer types
npm run dev        # Run vanilla live-edit demo
npm run dev:react  # Run React live-edit demo
npm run dev:svelte # Run Svelte live-edit demo
npm run dev:vue    # Run Vue live-edit demo
```

## Support, security, and license

- Questions, bugs, and feature requests: [SUPPORT.md](SUPPORT.md)
- Security vulnerabilities: [SECURITY.md](SECURITY.md)
- License: [Apache-2.0](LICENSE)
