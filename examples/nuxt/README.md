# Nuxt 4 SSR pilot

The example uses the Vue adapter with Nuxt 4.7.1, a Node/Nitro production build and the existing Saylo Vite plugin. It has two routes and selects English or French from the `lang` query parameter.

## Run with release-candidate tarballs

From the repository root, point the verifier at the release candidate's validation directory containing `manifest.json` and the six tarballs. It checks their integrity, installs them into a separate directory, builds the example and runs SSR and Chromium tests. Set `--browser` to use a specific Chromium executable.

```sh
npm run verify:pack:nuxt -- --tarballs-dir "$CANDIDATE_VALIDATION_DIR"
```

For interactive use, copy this example outside the repository, install the released Saylo packages that provide the virtual modules and imports in this example, then run the app.

```sh
npm install @0disoft/saylo-core @0disoft/saylo-vue @0disoft/saylo-vite
npm run dev
```

Visit `/?lang=fr` and follow the About link. For a local candidate, install core, Vue, Vite and typegen from the same tarball set instead of the registry.

## Locale prefixes

The default example serves `/` and `/about` with the `lang` query parameter. Set `SAYLO_NUXT_PREFIX_ROUTES=1` before starting Nuxt or building the example to add `/en`, `/fr`, `/en/about` and `/fr/about`.

```sh
SAYLO_NUXT_PREFIX_ROUTES=1 npm run dev
```

In PowerShell, set `$env:SAYLO_NUXT_PREFIX_ROUTES = '1'` before running `npm run dev`. An explicit locale prefix takes precedence over `lang`. For example, `/fr/about?lang=en` renders French. The query-based URLs still work, and the navigation links retain the URL style of the current page. The server and browser both map a locale alias to the same catalog scope through [app/saylo.mjs](app/saylo.mjs) and [app/route-locales.mjs](app/route-locales.mjs). [Nuxt pages hook](https://nuxt.com/docs/4.x/guide/recipes/custom-routing#pages-hook) · [Vue Router aliases](https://router.vuejs.org/guide/essentials/redirect-and-alias.html#alias)

The packaged consumer tests both URL styles, including conflicting locale values, direct SSR, client navigation and history. Use the `--nuxt` release profile to include this consumer and its evidence in a common verification run. [Release verification](../../docs/09-release.md#nuxt-consumer-profile)

## Integrating in an existing app

- Add the Vite plugin to [nuxt.config.mjs](nuxt.config.mjs). Declare shared and per-route catalog namespaces once. The server plugin and client route middleware use the same resolver in [app/saylo.mjs](app/saylo.mjs). Adapt the pathname and locale resolution to your app's routes and negotiation.
- Use `prepareRequestI18n` in the server plugin to resolve the requested route, create its instance, and serialize its boot snapshot. Put the returned boot string in Nuxt's `useState` payload and register `dispose` with the render and error lifecycle. [Server plugin](app/plugins/saylo.server.js) · [Nuxt state management](https://nuxt.com/docs/4.x/getting-started/state-management)
- Decode that payload and create the browser instance before mount in [saylo.client.js](app/plugins/saylo.client.js). Keep it through client-side routing and dispose it on app unmount or when leaving the page. A persisted page retains its instance for back/forward cache restoration.
- Update scopes and locale from client navigation in [saylo.global.js](app/middleware/saylo.global.js). Initial hydration uses the server snapshot. The example uses English and French at the root of a site. Locale cookies, localized SEO metadata and the live catalog transport are application integration choices outside this pilot.
