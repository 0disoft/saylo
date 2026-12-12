# Add Saylo to an existing Vite app

## Astro static sites

From an existing Astro project with `astro` in package.json and a standard `src/` directory, run:

```sh
npm install @0disoft/saylo-core
npm install -D @0disoft/saylo-typegen @0disoft/saylo-vite
npx --no-install saylo init --framework astro --dry-run --json
npx --no-install saylo init --framework astro --apply
npx --no-install saylo-typegen --config saylo.config.json
npx --no-install astro build
npx --no-install astro build --config saylo.demo.config.mjs
```

The preset creates an Astro config when missing or merges the plugin into a literal ESM config or Astro's imported `defineConfig`. Review the exact changes and any manual steps. Dynamic or ambiguous nested settings return a blocked preview. Apply refuses a blocked plan. The demo renders both locales in `dist-saylo-demo/index.html` using its own source tree. Your pages, collections, canonical URLs, ads and sitemap stay under your control. Reserve the demo output directory for this build.

For example, in a localized page with an existing locale and list of published translations, import `getGreeting` from `src/saylo/i18n.ts`. Use the same locale, absolute URL and alternates for your sitemap and route index.

```astro
---
import { getGreeting } from '../saylo/i18n';
const { locale, url, alternates } = Astro.props;
const greeting = await getGreeting(locale);
---
<html lang={locale}>
  <head>
    <link rel="canonical" href={url} />
    {alternates.map(link => <link rel="alternate" hreflang={link.locale} href={link.url} />)}
  </head>
  <body>{greeting}</body>
</html>
```

For directory-index sites, export your own `saylo-route-index/v1` and `saylo-publication-report/v1` outside the public directory. Map the home page, locale pages and translated articles as in the [starter route index](../examples/astro-starter/src/route-index.ts). Include only approved translations with reciprocal alternate links. The project supplies publication decisions. Init does not infer approval from the presence of HTML.

```sh
npx --no-install saylo-catalog-release create-deployment-build --site https://example.org --publication publication.json --route-index route-index.json --output-dir dist > deployment-build.json
node saylo.audit.mjs deployment-build.json dist
```

The optional local check validates publication status and HTML fingerprints, then compares languages, canonicals and hreflang with the expected URLs and `dist/sitemap.xml`. A failed check exits nonzero.

## Vite apps

For the request-local SSR and hydration preset, see [SvelteKit init](init-sveltekit.md). Both presets are included in stable `0.1.0`.

`saylo init` is included in the published `0.1.0-alpha.7` release. The [alpha.7 release record](../releases/0.1.0-alpha.7.md) is the authoritative publication record. The command connects the catalog pipeline in an existing Vite app without replacing routes or application components.

Install the stable CLI, then run it from your app directory.

```sh
npm install --save-dev @0disoft/saylo-typegen@latest
npx --no-install saylo init --base-locale ko --json
npx --no-install saylo init --base-locale ko --apply --json
```

The first command is a read-only preview, including each file's complete before/after content. `--dry-run` is optional. The second applies the previewed integration to the current files; it does not reuse an earlier saved plan. Review `changes` and `writtenFiles` in the JSON result.

The app must have `package.json`, a `src/` directory, Vite in its dependencies, and exactly one ESM `vite.config.ts`, `.mts`, `.js`, or `.mjs`. Supported configs export a literal object, either directly or through Vite's imported `defineConfig`. Literal `plugins` arrays, comments, aliases, and other settings are retained. Function configs, config spreads, computed keys, and existing Saylo integrations require manual integration. Config source is parsed and is never executed by init.

The command creates:

- `saylo.config.json` and `locales/<base-locale>/saylo.json`, with one ICU greeting.
- `saylo.vite.mjs`, imported into the app's existing Vite plugin list.
- `src/saylo/generated.d.ts` and `env.d.ts`, with the initial schema and Vite virtual-module types.
- `src/saylo/i18n.ts`, exporting an instance factory with development translation updates and cleanup.

No install scripts, package-manager commands, or application code run. `nextSteps` lists install commands for the package manager declared in `package.json` or detected from a single lockfile family. Ambiguous detection falls back to npm. Dependencies use the stable `@latest` channel. No dependency versions or lockfiles are rewritten.

## Connect the UI

Create `createAppI18n()` inside the owner of your app tree. Read `store.getSnapshot()`, subscribe with `store.subscribe(render)`, and call the returned `dispose()` when the owner unmounts. The factory owns the store and its development connection. Module replacement also disposes its active browser instances.

```ts
import { createAppI18n } from './saylo/i18n';

export function mountGreeting(element: HTMLElement) {
  const app = createAppI18n();
  const render = () => {
    element.textContent = app.store.getSnapshot().t('saylo:greeting', { name: 'Saylo' });
  };
  const unsubscribe = app.store.subscribe(render);
  render();
  return () => { unsubscribe(); app.dispose(); };
}
```

For SSR, create and dispose an instance per request. Do not export a shared server store. The initial factory uses eager catalogs; it does not configure framework providers, request locale negotiation, hydration boot data, lazy loading, URL prefixes, or SEO. Use the [React guide](getting-started-react.md), [Svelte guide](getting-started-svelte.md), or [SvelteKit SSR guide](getting-started-sveltekit.md) for framework wiring.

Run your app's existing dev/build commands after installing the dependencies shown in `nextSteps`. Vite regenerates the type declarations as catalogs change.

## Initialize a Vue 3 app

The v0.24.0 candidate adds `--framework vue` for an existing Vue 3 client app whose static Vite config uses `@vitejs/plugin-vue`. Run these commands with the matching Saylo packages installed in the app.

```sh
npx --no-install saylo init --framework vue --base-locale en --json
npx --no-install saylo init --framework vue --base-locale en --apply
npx --no-install vite build --config saylo.demo.config.mjs
```

Open `/saylo.html` on the app's Vite dev server to try locale switching and an interpolated greeting. The isolated build writes `dist-saylo-demo/`. The original app keeps its entry point, Vue plugin, router, and normal build command.

For the application entry, call `createAppI18n()` from `src/saylo/i18n.ts` and install `createPlugin(store)` from `src/saylo/vue.ts` before mounting. Use the typed `useI18n()` in components and call the returned `dispose()` after the app unmounts to release its store and development connection. The generated demo illustrates cleanup on page exit and module replacement.

## Conflicts and interrupted writes

Existing integration files are accepted only when identical to the generated content. Other content is preserved and stops the command before writes. An unchanged rerun writes nothing; after editing generated files, use the existing integration rather than reinitializing it.

Initializers use a project lock. Files changed after planning stop application; new file names are published exclusively, and existing Vite config replacement is atomic per file. The operation is not a multi-file transaction: disk failures or cancellation can leave completed files behind. Errors include `writtenFiles`; inspect them before retrying. Temporary files and the lock are cleaned up on ordinary failure and handled signals. After a forced process exit, verify that the initializer has stopped before removing `.saylo-init.lock`.
