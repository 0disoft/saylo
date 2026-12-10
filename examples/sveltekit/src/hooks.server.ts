import type { Handle } from '@sveltejs/kit/hooks';
import { resolveRequestLocale } from '@0disoft/saylo-core/runtime';
import { catalogSource } from 'virtual:saylo/server';
import { selectHttpRelease } from '#lib/catalog-deployment.server.ts';

/** App-owned priority: query, cookie, HTTP preferences, then the manifest base locale. */
export const handle: Handle = async ({ event, resolve }) => {
  const release = event.route.id?.startsWith('/(saylo)') ? await selectHttpRelease() : undefined;
  if (release) event.locals.sayloRelease = release;
  const manifest = (release?.catalogSource ?? catalogSource).readManifest();
  const locale = resolveRequestLocale(manifest, {
    candidates: [event.url.searchParams.get('locale') ?? '', event.cookies.get('saylo-locale') ?? ''],
    acceptLanguage: event.request.headers.get('accept-language'),
  });
  event.locals.locale = locale;
  const response = await resolve(event, { transformPageChunk: ({ html }) => html.replace('%saylo.lang%', locale) });
  if (event.locals.sayloAuditBoot && response.ok && response.headers.get('content-type')?.startsWith('text/html')) {
    void response.body?.cancel().catch(() => {});
    return Response.json(event.locals.sayloAuditBoot, { headers: { 'cache-control': 'no-store' } });
  }
  return response;
};
