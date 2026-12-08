// Shared by the Node channel and browser probe; no product code is instrumented.
export function catalogReceipt(event, data, locale = 'en', namespace = 'bench') {
  if (event === 'saylo:eager-snapshot' && data?.kind === 'update') {
    const catalog = data.catalogs.find(catalog => catalog.locale === locale && catalog.namespace === namespace);
    const source = catalog?.messages.probe?.source;
    if (source !== undefined) return { result: { status: 'present', catalog }, source, transport: 'eager-full' };
    return;
  }
  const outcomes = event === 'saylo:catalog-push' && data?.kind === 'patch' ? data.outcomes
    : event === 'saylo:eager-delta' && data?.kind === 'delta' ? data.outcomes
    : event === 'saylo:catalog' ? [data?.result] : [];
  if (!Array.isArray(outcomes)) return;
  const result = outcomes.find(outcome => outcome?.key?.locale === locale && outcome.key.namespace === namespace &&
    ['present', 'compact', 'patch'].includes(outcome.status));
  if (!result) return;
  const source = result.status === 'compact' ? result.catalog.messages.find(([id]) => id === 'probe')?.[1]
    : (result.status === 'patch' ? result.upsert.find(([id]) => id === 'probe')?.[1] : result.catalog.messages.probe)?.source;
  if (source === undefined) return;
  return { result, source, transport: event === 'saylo:catalog-push' ? 'push' : event === 'saylo:eager-delta' ? 'eager-delta' : 'request' };
}
