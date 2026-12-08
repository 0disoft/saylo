/** Complete, isolated route preset; application hooks and existing layouts remain owned by the app. */
export function svelteKitFiles(): Readonly<Record<string, string>> {
  return {
    'src/saylo/i18n.ts': `import { createSayloSvelte } from '@0disoft/saylo-svelte';
import { createBootClient } from '@0disoft/saylo-vite/client';
import type { AppSchema } from './generated';

export const { setSayloContext, getI18n } = createSayloSvelte<AppSchema>();

export const createBootInstance = createBootClient<AppSchema>;
`,
    'src/saylo/client.ts': `import type { BootClient } from '@0disoft/saylo-vite/client';
import type { AppSchema } from './generated';

export function connectBootClient(client: BootClient<AppSchema>, hot?: NonNullable<ImportMeta['hot']>, manifestUrl?: string) {
  const boot = client.instance.getBootSnapshot();
  return client.connect({
    hot: manifestUrl ? undefined : hot,
    loadSource: signal => manifestUrl
      ? import('@0disoft/saylo-vite/http').then(async ({ openHttpCatalogRelease }) =>
        (await openHttpCatalogRelease(manifestUrl, { initialSnapshot: boot, signal })).catalogSource)
      : import('virtual:saylo/lazy').then(module => module.catalogSource),
  });
}
`,
    'src/routes/saylo/+layout.server.ts': `import { resolveLocale, resolveAcceptLanguage } from '@0disoft/saylo-core';
import { resolve as resolvePath } from '$app/paths';
import { createRevisionI18n, serializeBootSnapshot, serializeRevisionBootSnapshot } from '@0disoft/saylo-core/runtime';
import { createHttpCatalogPointer } from '@0disoft/saylo-vite/http-server';
import { catalogSource, createRequestI18n } from 'virtual:saylo/server';
import contract from 'virtual:saylo/catalog-release-contract';
import type { LayoutServerLoad } from './$types';
import type { AppSchema } from '../../saylo/generated';

export const prerender = false;

const pointerUrl = globalThis.process?.env.SAYLO_CATALOG_RELEASE_POINTER;
const background = globalThis.process?.env.SAYLO_CATALOG_REFRESH_MODE === 'background';
const pointer = contract && pointerUrl ? createHttpCatalogPointer(contract, pointerUrl, {
  onError(error) { console.warn('[saylo] Catalog release unavailable:', error instanceof Error ? error.message : String(error)); },
}) : undefined;

export const load: LayoutServerLoad = async ({ url, cookies, request, setHeaders }) => {
  const release = await pointer?.select({ background });
  const source = release?.catalogSource ?? catalogSource;
  const manifest = source.readManifest();
  const negotiated = resolveAcceptLanguage(request.headers.get('accept-language'), manifest.availableLocales, manifest.baseLocale);
  const locale = resolveLocale([url.searchParams.get('locale') ?? '', cookies.get('SAYLO_LOCALE') ?? '', negotiated],
    manifest.availableLocales, manifest.baseLocale);
  const revision = release?.catalogRevision;
  const revisionInstance = revision ? await createRevisionI18n<AppSchema>({ revision, locale,
    initialNamespaces: ['saylo'], signal: request.signal }) : undefined;
  const instance = revisionInstance ?? await createRequestI18n<AppSchema>({ locale, signal: request.signal }, source);
  try {
    setHeaders({ 'cache-control': 'no-store' });
    cookies.set('SAYLO_LOCALE', locale, { path: resolvePath('/saylo'), httpOnly: true, sameSite: 'lax', secure: url.protocol === 'https:' });
    const boot = revisionInstance
      ? serializeRevisionBootSnapshot(revisionInstance.getRevisionBootSnapshot())
      : serializeBootSnapshot(instance.getBootSnapshot(), { compact: true });
    return { sayloBoot: boot, sayloLocale: locale, sayloBootFormat: revision ? 'revision' as const : 'legacy' as const,
      ...(release ? { sayloManifestUrl: release.manifestUrl } : {}) };
  } finally { instance.dispose(); }
};
`,
    'src/routes/saylo/+layout.svelte': `<script lang="ts">
  import { onDestroy, onMount, untrack } from 'svelte';
  import { goto } from '$app/navigation';
  import { page } from '$app/state';
  import { decodeBootSnapshot, decodeRevisionBootSnapshot, hydrateRevisionI18n } from '@0disoft/saylo-core/runtime';
  import { connectHttpCatalogRevision } from '@0disoft/saylo-vite/http';
  import type { AppSchema } from '../../saylo/generated';
  import { createBootInstance, setSayloContext } from '../../saylo/i18n';
  import { connectBootClient } from '../../saylo/client';
  import type { LayoutProps } from './$types';

  let { data, children }: LayoutProps = $props();
  const manifestUrl = untrack(() => data.sayloManifestUrl);
  const layoutBoot = untrack(() => {
    if (data.sayloBootFormat === 'revision' && data.sayloManifestUrl) {
      const boot = decodeRevisionBootSnapshot(data.sayloBoot);
      return { instance: hydrateRevisionI18n<AppSchema>(connectHttpCatalogRevision(data.sayloManifestUrl, boot), boot) };
    }
    const client = createBootInstance(decodeBootSnapshot(data.sayloBoot));
    return { instance: client.instance, client };
  });
  const { instance, client } = layoutBoot;
  const i18n = setSayloContext(instance);
  let name = $state('Saylo');
  let dialog: HTMLDialogElement;
  let ready = $state(false);
  let error = $state('');
  let generation = 0;
  onDestroy(() => { generation++; instance.dispose(); });
  onMount(() => {
    if (!client) { ready = true; return; }
    let active = true;
    const connection = connectBootClient(client, import.meta.hot, manifestUrl);
    void connection.ready.then(connected => { if (active) ready = connected; })
      .catch(cause => { if (active) error = String(cause); });
    return () => { active = false; connection.stop(); };
  });
  $effect(() => {
    if (!ready) return;
    const locale = data.sayloLocale;
    const request = ++generation;
    void instance.setLocale(locale).catch(cause => { if (request === generation) error = String(cause); });
  });
  async function selectLocale(locale: string) {
    error = '';
    const url = new URL(page.url.href);
    url.searchParams.set('locale', locale);
    try { await goto(url); } catch (cause) { error = String(cause); }
  }
</script>

<section lang={$i18n.locale}>
  <label>Language
    <select id="saylo-locale" disabled={!ready} value={$i18n.locale}
      onchange={event => { void selectLocale(event.currentTarget.value); }}>
      {#each $i18n.availableLocales as locale (locale)}<option value={locale}>{locale}</option>{/each}
    </select>
  </label>
  <label>Name <input id="saylo-name" bind:value={name} /></label>
  <h1 id="saylo-greeting">{$i18n.t('saylo:greeting', { name })}</h1>
  <button type="button" onclick={() => dialog.showModal()}>Open dialog</button>
  <dialog bind:this={dialog}>
    <p>{$i18n.t('saylo:greeting', { name })}</p>
    <button type="button" onclick={() => dialog.close()}>Close</button>
  </dialog>
  {#if error}<p role="alert">{error}</p>{/if}
  {@render children()}
</section>
`,
    'src/routes/saylo/+page.svelte': `<script lang="ts">
  import { getI18n } from '../../saylo/i18n';
  const i18n = getI18n();
</script>

<p id="saylo-child">{$i18n.t('saylo:greeting', { name: 'SvelteKit' })}</p>
`,
  };
}
