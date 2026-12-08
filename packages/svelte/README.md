# @0disoft/saylo-svelte

Svelte 5 bindings for Saylo. Subscribe to immutable snapshots with `$i18n`, pass instances via context, create selector stores, and render rich text safely.

## Installation

```sh
npm install @0disoft/saylo-svelte @0disoft/saylo-core svelte@5
```

Keep all `@0disoft/saylo-*` packages on matching versions. Supports Svelte 5, Node.js 24.x, and ES2022 browsers.

## Direct subscription

```js
import { createStore, parseCatalog } from '@0disoft/saylo-core';
import { createSvelteStore } from '@0disoft/saylo-svelte';

const catalog = parseCatalog('{"title":"Cart"}', { locale: 'en', namespace: 'cart' });
const instance = createStore({ baseLocale: 'en', locale: 'en', catalogs: [catalog] });
const i18n = createSvelteStore(instance);
const unsubscribe = i18n.subscribe(snapshot => console.log(snapshot.t('cart:title')));
unsubscribe();
instance.dispose();
```

In a Svelte component, call `const i18n = createSvelteStore(instance)` and read `{$i18n.t('cart:title')}`. Generic key/argument types from `createStore<AppSchema>` or `createI18n<AppSchema>` are preserved.

## Context helpers

Create a typed context factory once in a shared module:

```ts
import { createSayloSvelte } from '@0disoft/saylo-svelte';
import type { AppSchema } from './generated';

export const { setSayloContext, getI18n, getI18nSelector } = createSayloSvelte<AppSchema>();
```

Call `setSayloContext(instance)` during parent component initialization and `const i18n = getI18n()` in descendants.

## Selector subscriptions (`selectSvelteStore` and `getI18nSelector`)

Pick only the values a component needs; updates are compared with `Object.is` and skipped when unchanged.

```ts
import { selectSvelteStore } from '@0disoft/saylo-svelte';

const title = selectSvelteStore(i18n, snapshot => snapshot.t('cart:title'), {
  onError: error => console.error('selector failed', error),
});
```

```ts
// Inside child component initialization
const title = getI18nSelector(snapshot => snapshot.t('cart:title'));
```

- Keep selectors pure. To combine dynamic component props with translations, read `$i18n` inside Svelte `$derived`:

```svelte
<script lang="ts">
  let { name }: { name: string } = $props();
  const i18n = getI18n();
  const greeting = $derived($i18n.t('demo:greeting', { name }));
</script>
<p>{greeting}</p>
```

- During an active subscription, selector errors retain the last valid value and report via `onError` (errors on initial subscribe rethrow synchronously).

## Snapshots and SSR ownership

- Active subscribers share a single core subscription; when the last subscriber unsubscribes, the core listener is released.
- The adapter never calls `instance.dispose()`. The owner that created the store or `createI18n` instance is responsible for disposing it.
- In SSR, create one instance per request, pass it via `setSayloContext(request)`, and initialize live `connectDev` after client mount. See [Svelte getting started](../../docs/getting-started-svelte.md) and [SvelteKit SSR guide](../../docs/getting-started-sveltekit.md).

## Rich text component (`RichText.svelte`)

Import `@0disoft/saylo-svelte/RichText.svelte` to render `tParts` output using Svelte 5 snippets without `{@html}`. The root package entry stays pure JS/TS for Node SSR. Use `StrictRichTextRenderers<AppRichTextSchema, Key>` to typecheck snippet maps ([strict rich text types](../../docs/rich-text-types.md)).

```svelte
<script lang="ts">
  import type { Snippet } from 'svelte';
  import type { RichTextPart } from '@0disoft/saylo-core';
  import RichText from '@0disoft/saylo-svelte/RichText.svelte';

  let { parts }: { parts: readonly RichTextPart[] } = $props();
</script>

{#snippet strong(children: Snippet)}
  <strong>{@render children()}</strong>
{/snippet}

{#snippet link(children: Snippet)}
  <a href="#order-form">{@render children()}</a>
{/snippet}

<RichText {parts} renderers={{ strong, link }} />
```

See [Svelte rich text notes](https://github.com/0disoft/saylo/blob/main/docs/80-svelte-rich-text.md) and [Svelte adapter notes](https://github.com/0disoft/saylo/blob/main/docs/38-svelte-adapter.md).

## Related packages

- [@0disoft/saylo-core](https://github.com/0disoft/saylo/tree/main/packages/core#readme) — parsing, validation, and stores
- [@0disoft/saylo-vite](https://github.com/0disoft/saylo/tree/main/packages/vite#readme) — `virtual:saylo`, dev live updates, SSR
- [@0disoft/saylo-typegen](https://github.com/0disoft/saylo/tree/main/packages/typegen#readme) — generates `AppSchema`

## Support and license

- Support & security: see [SUPPORT.md](../../SUPPORT.md) and [SECURITY.md](../../SECURITY.md)
- License: Apache-2.0 (`LICENSE` and `NOTICE` included in tarball)
