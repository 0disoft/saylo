# Saylo

[English](README.md) | [한국어](README.ko.md) | [Español](README.es.md) | [中文](README.zh.md) | **Français** | [हिन्दी](README.hi.md)

Mises à jour i18n en direct sous Vite sans perdre l'état du DOM ni des formulaires.

Saylo met à jour les textes traduits sur place pendant le développement lorsque vous modifiez les fichiers JSON de locale—sans invalidation de module, remontage de composant ni rechargement de page. Les champs de saisie, le focus, la position de défilement et les modales ouvertes restent intacts.

- **Mises à jour en direct avec préservation d'état** : Valide les catalogues modifiés sur le serveur de développement et pousse des instantanés immuables aux abonnés.
- **Messages ICU typés** : Génère `AppSchema` (`.d.ts`) à partir de votre locale de base et valide les arguments de traduction à la compilation.
- **Adaptateurs de frameworks et SSR** : Liaisons natives pour React 19, Svelte 5 et Vue 3, plus SSR par requête, gardes d'hydratation et pilote Nuxt 4.
- **Workflows de production et de traduction** : Élagage sélectif des clés, chunks de catalogues paresseux, publication HTTP des catalogues, échange PO/XLIFF 2.0 et interface locale de révision.

## Démarrage rapide

### 1. Installer

```sh
npm install @0disoft/saylo-core @0disoft/saylo-react
npm install -D @0disoft/saylo-vite @0disoft/saylo-typegen
```

Utilisez `@0disoft/saylo-svelte` ou `@0disoft/saylo-vue` pour Svelte 5 ou Vue 3, et conservez la même version pour tous les paquets `@0disoft/saylo-*` installés.

> [!TIP]
> Une fois `@0disoft/saylo-typegen` installé, vous pouvez intégrer Saylo automatiquement à un projet Vite existant :
> ```sh
> npx --no-install saylo init --base-locale fr
> npx --no-install saylo init --base-locale fr --apply
> ```
> Consultez [le guide init](docs/init.md) (ou les préréglages pour [React](docs/init-react.md) et [SvelteKit](docs/init-sveltekit.md)).

### 2. Ajouter les catalogues de locale

Stockez les catalogues dans `locales/<locale>/<namespace>.json` (par exemple, `locales/fr/demo.json` et `locales/en/demo.json`) :

```json
{
  "heading": "Paramètres",
  "greeting": "Bonjour, {name}",
  "items": "{count, plural, one {# élément} other {# éléments}}"
}
```

### 3. Configurer Vite

```js
// vite.config.mjs
import { defineConfig } from 'vite';
import saylo from '@0disoft/saylo-vite';

export default defineConfig({
  plugins: [
    saylo({
      localesDir: 'locales',
      baseLocale: 'fr',
      typegen: { outFile: 'generated.d.ts' },
    }),
  ],
});
```

Ajoutez `@0disoft/saylo-vite/virtual` à `compilerOptions.types` dans `tsconfig.json` pour les types du module `virtual:saylo`.

### 4. Connecter votre application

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
      <button onClick={() => setLocale(locale === 'fr' ? 'en' : 'fr')}>Changer de langue</button>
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

Modifiez `locales/fr/demo.json` pendant que `vite` tourne : le texte se met à jour immédiatement tandis que les champs et les modales ouvertes conservent leur état.

## Concepts clés

- **Chargement immédiat vs paresseux** : `virtual:saylo` regroupe tous les catalogues dans `createStore` ; `virtual:saylo/lazy` charge uniquement les espaces de noms initiaux avec `createI18n` et récupère les autres locales ou espaces de noms à la demande.
- **Isolation des erreurs en développement** : Le JSON invalide, la syntaxe ICU erronée ou les arguments incohérents sont mis en quarantaine en développement afin de conserver le dernier texte valide à l'écran avec des diagnostics par fichier. L'option [récupération de schéma en dev](docs/dev-schema-recovery.md) préserve également le texte lors de la suppression de clés ou de l'ajout d'arguments requis.
- **Builds de production sélectifs** : Passez `includeKeys` à `@0disoft/saylo-vite` (liste manuelle ou analyse statique `{ from: ['src'] }`) pour élaguer les messages inutilisés des bundles de production.

## Paquets

| Paquet | Rôle | npm | Docs |
| --- | --- | --- | --- |
| `@0disoft/saylo-core` | Parseur, validateur de schéma, stores eager/lazy, codec de démarrage SSR | [npm](https://www.npmjs.com/package/@0disoft/saylo-core) | [README](packages/core/README.md) |
| `@0disoft/saylo-react` | Provider React 19, `useI18n`, hooks sélecteurs, `renderRichText` | [npm](https://www.npmjs.com/package/@0disoft/saylo-react) | [README](packages/react/README.md) |
| `@0disoft/saylo-svelte` | Stores Svelte 5, utilitaires de contexte, stores sélecteurs, `<RichText>` | [npm](https://www.npmjs.com/package/@0disoft/saylo-svelte) | [README](packages/svelte/README.md) |
| `@0disoft/saylo-vue` | Plugin Vue 3, `provideI18n`/`useI18n`, sélecteurs, `renderRichText` | [npm](https://www.npmjs.com/package/@0disoft/saylo-vue) | [README](packages/vue/README.md) |
| `@0disoft/saylo-typegen` | Générateur `AppSchema` et CLI `saylo` pour catalogues et traductions | [npm](https://www.npmjs.com/package/@0disoft/saylo-typegen) | [README](packages/typegen/README.md) |
| `@0disoft/saylo-vite` | Plugin Vite 8, pont HMR en direct, builds sélectifs, utilitaires SSR | [npm](https://www.npmjs.com/package/@0disoft/saylo-vite) | [README](packages/vite/README.md) |

## Documentation

### Prise en main

- [Vanilla JS / TS](docs/getting-started.md) · [Exemple npm uniquement](examples/npm/README.md)
- [React 19](docs/getting-started-react.md) · [Svelte 5](docs/getting-started-svelte.md) · [Vue 3](docs/getting-started-vue.md)
- [SvelteKit SSR](docs/getting-started-sveltekit.md) · [Astro & SvelteKit statiques](docs/static-sites.md) · [Pilote SSR Nuxt 4](examples/nuxt/README.md)

### Workflows et fonctionnalités

- **Mise à niveau** : [Migration de 0.x vers 1.x](docs/migration-1.0.md) · [Migration i18next](docs/migration.md) · [Migration de répertoires](docs/migration-directory.md)
- **Opérations de traduction** : [Échange PO](docs/translation-po.md) · [Échange XLIFF 2.0](docs/translation-xliff.md) · [Revue basée sur les changements](docs/translation-review-report.md) · [Interface locale de révision](docs/local-review.md) · [Métadonnées de révision](docs/translation-metadata.md)
- **Exécution et build** : [Chaînes de repli](docs/fallback-chains.md) · [Types stricts de texte riche](docs/rich-text-types.md) · [Pseudo-localisation](docs/pseudo-localization.md) · [Compactage de production](docs/production-catalogs.md) · [Publications HTTP des catalogues](docs/http-catalog-releases.md) · [Budgets de cache](docs/cache-budgets.md)

### Architecture et versions

- [Index de la documentation](docs/README.md) — spécification complète, journal des décisions et benchmarks
- [Produit et portée](docs/01-product-and-scope.md) · [Architecture](docs/02-architecture.md) · [Protocole de mise à jour](docs/08-update-protocol.md)
- [Dernières notes de version (1.36.0)](releases/1.36.0.md) · [Procédure de publication](docs/09-release.md)

## Développement local

Nécessite Node.js 24.x.

```sh
npm install
npm run check      # Compiler les workspaces, exécuter les tests, vérifier les types consommateurs
npm run dev        # Lancer la démo d'édition en direct Vanilla
npm run dev:react  # Lancer la démo d'édition en direct React
npm run dev:svelte # Lancer la démo d'édition en direct Svelte
npm run dev:vue    # Lancer la démo d'édition en direct Vue
```

## Support, sécurité et licence

- Questions, bugs et demandes de fonctionnalités : [SUPPORT.md](SUPPORT.md)
- Vulnérabilités de sécurité : [SECURITY.md](SECURITY.md)
- Licence : [Apache-2.0](LICENSE)
