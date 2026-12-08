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

## Integrating in an existing app

- Add the Vite plugin to [nuxt.config.mjs](nuxt.config.mjs). Declare shared and per-route catalog namespaces once. The server plugin and client route middleware use the same resolver in [app/saylo.mjs](app/saylo.mjs). Adapt the pathname and locale resolution to your app's routes and negotiation.
- Create one instance per request in [saylo.server.js](app/plugins/saylo.server.js) and dispose it through the Nuxt render or error lifecycle. Put the serialized boot snapshot into Nuxt's `useState` payload. [Nuxt state management](https://nuxt.com/docs/4.x/getting-started/state-management)
- Decode that payload and create the browser instance before mount in [saylo.client.js](app/plugins/saylo.client.js). Keep it through client-side routing and dispose it on app unmount or when leaving the page. A persisted page retains its instance for back/forward cache restoration.
- Update scopes and locale from client navigation in [saylo.global.js](app/middleware/saylo.global.js). Initial hydration uses the server snapshot. Route URLs, locale cookies, localized SEO metadata and the live catalog transport are application integration choices outside this pilot.
