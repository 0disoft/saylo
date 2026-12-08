# @0disoft/saylo-vue

Vue 3 bindings for Saylo. `createSayloVue<Schema>()` provides `createPlugin`, `provideI18n`, `useI18n`, and `useI18nSelector`, alongside `useVueStore`, `useVueSelector`, and `renderRichText`.

## Installation

```sh
npm install @0disoft/saylo-vue @0disoft/saylo-core vue@3
```

Keep all `@0disoft/saylo-*` packages on matching versions. Requires Vue 3, Node.js 24.x, and ES2022 browsers.

## Usage

Create the factory once at module scope and install the plugin on your Vue app:

```js
import { createApp, defineComponent, h } from 'vue';
import { createStore, parseCatalog } from '@0disoft/saylo-core';
import { createSayloVue } from '@0disoft/saylo-vue';

const en = parseCatalog('{"greeting":"Hello {name}"}', { locale: 'en', namespace: 'demo' });
const fr = parseCatalog('{"greeting":"Bonjour {name}"}', { locale: 'fr', namespace: 'demo' });

// Create once per module; injection keys are scoped to this factory.
const { createPlugin, provideI18n, useI18n } = createSayloVue();
const store = createStore({ baseLocale: 'en', locale: 'en', catalogs: [en, fr] });

const Child = defineComponent({
  setup() {
    const i18n = useI18n();
    return () => h('button', {
      onClick: () => i18n.value.setLocale(i18n.value.locale === 'en' ? 'fr' : 'en'),
    }, i18n.value.t('demo:greeting', { name: 'Saylo' }));
  },
});

const app = createApp(Child).use(createPlugin(store));
app.mount('#app');

function stop() {
  app.unmount();
  store.dispose();
}
```

- Pass `AppSchema` via `createSayloVue<AppSchema>()` to type `t`, `tParts`, and `setLocale`.
- To override the instance for a specific subtree, call `provideI18n(subtreeInstance)` inside that parent component's `setup()`.
- `useI18n()` returns a read-only `shallowRef` of the frozen snapshot (unwrapped in templates, `.value` in script).
- Subscriptions start in `onMounted` and clean up in `onScopeDispose`. The adapter never disposes the store itself.

## Selector subscriptions

Use `useI18nSelector` (from `createSayloVue<AppSchema>()`) or `useVueSelector(instance, selector)` to derive a `ComputedRef<T>` that skips downstream updates when results match by `Object.is`:

```js
import { defineComponent, h, ref } from 'vue';
import { useI18nSelector } from './i18n';

const Demo = defineComponent({
  setup() {
    const name = ref('Saylo');
    const title = useI18nSelector(s => s.t('demo:greeting', { name: name.value }));
    return () => h('p', title.value);
  },
});
```

## SSR

- Mount hooks do not run on the server, so no subscription is created during SSR.
- Create one Saylo instance per request and install it with `createSSRApp(Root).use(createPlugin(instance))`. Dispose the instance when the request ends.
- See the [Vue getting-started guide](https://github.com/0disoft/saylo/blob/main/docs/getting-started-vue.md) and [Vue SSR demo](https://github.com/0disoft/saylo/tree/main/examples/vue-ssr#readme).

## Rich text rendering (`renderRichText`)

`renderRichText(parts, renderers?)` maps `tParts()` output to Vue VNodes using `h` and `Fragment` (no `v-html`, no SFC compilation required). Use `StrictRichTextRenderers<AppRichTextSchema, Key>` to verify tag coverage against generated types ([strict rich text types](../../docs/rich-text-types.md)).

```ts
import { defineComponent, h } from 'vue';
import { renderRichText } from '@0disoft/saylo-vue';
import type { RichTextRenderers } from '@0disoft/saylo-vue';
import { useI18n } from './i18n';

const richRenderers: RichTextRenderers = {
  strong: children => h('strong', children),
  link: children => h('a', { href: '#order-form' }, children),
};

const RichPreview = defineComponent({
  setup() {
    const i18n = useI18n();
    return () => renderRichText(i18n.value.tParts('demo:rich', { name: 'Saylo' }), richRenderers);
  },
});
```

Keep renderer return types consistent per tag name so Vue preserves element/component identity across live copy edits.

## Related packages

- [@0disoft/saylo-core](https://github.com/0disoft/saylo/tree/main/packages/core#readme) — parsing, validation, and stores
- [@0disoft/saylo-vite](https://github.com/0disoft/saylo/tree/main/packages/vite#readme) — `virtual:saylo`, dev live updates, SSR
- [@0disoft/saylo-typegen](https://github.com/0disoft/saylo/tree/main/packages/typegen#readme) — generates `AppSchema`

## Support and license

- Support & security: see [SUPPORT.md](../../SUPPORT.md) and [SECURITY.md](../../SECURITY.md)
- License: Apache-2.0 (`LICENSE` and `NOTICE` included in tarball)
