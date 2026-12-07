# Add Saylo to an existing Vite app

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
