# Saylo

[English](README.md) | [한국어](README.ko.md) | **Español** | [中文](README.zh.md) | [Français](README.fr.md) | [हिन्दी](README.hi.md)

Actualizaciones de textos i18n en vivo en Vite sin perder el estado del DOM ni de los formularios.

Saylo actualiza los textos traducidos en tiempo real durante el desarrollo al editar archivos JSON de localización, sin invalidación de módulos, remontaje de componentes ni recarga de página. Los campos de entrada, el foco, las posiciones de desplazamiento y los modales abiertos permanecen intactos.

- **Actualizaciones en vivo que preservan el estado**: Valida los catálogos editados en el servidor de desarrollo y envía instantáneas inmutables a los suscriptores.
- **Mensajes ICU con seguridad de tipos**: Genera `AppSchema` (`.d.ts`) a partir de tu idioma base y valida los argumentos de traducción en tiempo de compilación.
- **Adaptadores de frameworks y SSR**: Integraciones de primera clase para React 19, Svelte 5 y Vue 3, además de SSR por petición, protecciones de hidratación y un piloto para Nuxt 4.
- **Flujos de producción y traducción**: Poda selectiva de claves, chunks de catálogos bajo demanda, publicaciones HTTP de catálogos, intercambio PO/XLIFF 2.0 y una interfaz local de revisión.

## Inicio rápido

### 1. Instalar

```sh
npm install @0disoft/saylo-core @0disoft/saylo-react
npm install -D @0disoft/saylo-vite @0disoft/saylo-typegen
```

Usa `@0disoft/saylo-svelte` o `@0disoft/saylo-vue` para Svelte 5 o Vue 3, y mantén todos los paquetes `@0disoft/saylo-*` instalados en la misma versión.

> [!TIP]
> Una vez instalado `@0disoft/saylo-typegen`, puedes integrar Saylo en un proyecto Vite existente de forma automática:
> ```sh
> npx --no-install saylo init --base-locale es
> npx --no-install saylo init --base-locale es --apply
> ```
> Consulta [la guía de init](docs/init.md) (o los preajustes para [React](docs/init-react.md) y [SvelteKit](docs/init-sveltekit.md)).

### 2. Añadir catálogos de idioma

Guarda los catálogos como `locales/<locale>/<namespace>.json` (por ejemplo, `locales/es/demo.json` y `locales/en/demo.json`):

```json
{
  "heading": "Configuración",
  "greeting": "Hola, {name}",
  "items": "{count, plural, one {# elemento} other {# elementos}}"
}
```

### 3. Configurar Vite

```js
// vite.config.mjs
import { defineConfig } from 'vite';
import saylo from '@0disoft/saylo-vite';

export default defineConfig({
  plugins: [
    saylo({
      localesDir: 'locales',
      baseLocale: 'es',
      typegen: { outFile: 'generated.d.ts' },
    }),
  ],
});
```

Añade `@0disoft/saylo-vite/virtual` a `compilerOptions.types` en `tsconfig.json` para obtener los tipos del módulo `virtual:saylo`.

### 4. Conectar tu aplicación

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
      <button onClick={() => setLocale(locale === 'es' ? 'en' : 'es')}>Cambiar idioma</button>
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

Edita `locales/es/demo.json` mientras `vite` está en ejecución: el texto se actualiza al instante mientras los campos y modales abiertos conservan su estado.

## Conceptos clave

- **Carga inmediata vs. diferida**: `virtual:saylo` empaqueta todos los catálogos en `createStore`; `virtual:saylo/lazy` carga solo los espacios de nombres iniciales con `createI18n` y obtiene idiomas o espacios de nombres adicionales bajo demanda.
- **Aislamiento de errores en desarrollo**: El JSON inválido, la sintaxis ICU errónea o los argumentos incompatibles se aíslan en desarrollo para que el último texto válido permanezca en pantalla con diagnósticos por archivo. La opción [recuperación de esquema en desarrollo](docs/dev-schema-recovery.md) también conserva los textos al eliminar claves o añadir argumentos obligatorios.
- **Compilaciones selectivas de producción**: Pasa `includeKeys` a `@0disoft/saylo-vite` (lista manual o análisis estático `{ from: ['src'] }`) para eliminar mensajes no utilizados de los bundles de producción.

## Paquetes

| Paquete | Función | npm | Documentación |
| --- | --- | --- | --- |
| `@0disoft/saylo-core` | Analizador, validador de esquemas, stores eager/lazy, códec de arranque SSR | [npm](https://www.npmjs.com/package/@0disoft/saylo-core) | [README](packages/core/README.md) |
| `@0disoft/saylo-react` | Provider de React 19, `useI18n`, hooks selectores, `renderRichText` | [npm](https://www.npmjs.com/package/@0disoft/saylo-react) | [README](packages/react/README.md) |
| `@0disoft/saylo-svelte` | Stores de Svelte 5, utilidades de contexto, stores selectores, `<RichText>` | [npm](https://www.npmjs.com/package/@0disoft/saylo-svelte) | [README](packages/svelte/README.md) |
| `@0disoft/saylo-vue` | Plugin de Vue 3, `provideI18n`/`useI18n`, selectores, `renderRichText` | [npm](https://www.npmjs.com/package/@0disoft/saylo-vue) | [README](packages/vue/README.md) |
| `@0disoft/saylo-typegen` | Generador de `AppSchema` y CLI `saylo` de catálogos y traducciones | [npm](https://www.npmjs.com/package/@0disoft/saylo-typegen) | [README](packages/typegen/README.md) |
| `@0disoft/saylo-vite` | Plugin de Vite 8, puente HMR en vivo, compilaciones selectivas, utilidades SSR | [npm](https://www.npmjs.com/package/@0disoft/saylo-vite) | [README](packages/vite/README.md) |

## Documentación

### Primeros pasos

- [Vanilla JS / TS](docs/getting-started.md) · [Ejemplo solo con npm](examples/npm/README.md)
- [React 19](docs/getting-started-react.md) · [Svelte 5](docs/getting-started-svelte.md) · [Vue 3](docs/getting-started-vue.md)
- [SvelteKit SSR](docs/getting-started-sveltekit.md) · [Astro y SvelteKit estáticos](docs/static-sites.md) · [Piloto SSR de Nuxt 4](examples/nuxt/README.md)

### Flujos de trabajo y funcionalidades

- **Actualización**: [Migrar de 0.x a 1.x](docs/migration-1.0.md) · [Migración desde i18next](docs/migration.md) · [Migración de directorios](docs/migration-directory.md)
- **Operaciones de traducción**: [Intercambio PO](docs/translation-po.md) · [Intercambio XLIFF 2.0](docs/translation-xliff.md) · [Revisión basada en cambios](docs/translation-review-report.md) · [Interfaz local de revisión](docs/local-review.md) · [Metadatos de revisión](docs/translation-metadata.md)
- **Tiempo de ejecución y compilación**: [Cadenas de respaldo](docs/fallback-chains.md) · [Tipos estrictos de texto enriquecido](docs/rich-text-types.md) · [Pseudolocalización](docs/pseudo-localization.md) · [Compactación para producción](docs/production-catalogs.md) · [Publicaciones HTTP de catálogos](docs/http-catalog-releases.md) · [Presupuestos de caché](docs/cache-budgets.md)

### Arquitectura y versiones

- [Índice de documentación](docs/README.md) — especificación completa, registro de decisiones y benchmarks
- [Producto y alcance](docs/01-product-and-scope.md) · [Arquitectura](docs/02-architecture.md) · [Protocolo de actualización](docs/08-update-protocol.md)
- [Últimas notas de la versión (1.36.0)](releases/1.36.0.md) · [Procedimiento de publicación](docs/09-release.md)

## Desarrollo local

Requiere Node.js 24.x.

```sh
npm install
npm run check      # Compilar workspaces, ejecutar pruebas, comprobar tipos de consumidor
npm run dev        # Ejecutar demo de edición en vivo en Vanilla
npm run dev:react  # Ejecutar demo de edición en vivo en React
npm run dev:svelte # Ejecutar demo de edición en vivo en Svelte
npm run dev:vue    # Ejecutar demo de edición en vivo en Vue
```

## Soporte, seguridad y licencia

- Preguntas, errores y solicitudes de funcionalidades: [SUPPORT.md](SUPPORT.md)
- Vulnerabilidades de seguridad: [SECURITY.md](SECURITY.md)
- Licencia: [Apache-2.0](LICENSE)
