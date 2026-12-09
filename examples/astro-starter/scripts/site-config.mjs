export function siteOrigin(value) {
  const site = URL.parse(value ?? '');
  if (!site || !['https:', 'http:'].includes(site.protocol) ||
      site.pathname !== '/' || site.search || site.hash || site.username || site.password) {
    throw new Error('Set SAYLO_SITE_URL to the public HTTP(S) origin, such as https://example.com.');
  }
  return site.origin;
}

export function articleAds(env) {
  const provider = env.SAYLO_AD_PROVIDER;
  if (!provider || provider === 'off') return null;
  if (provider === 'custom') return { provider };
  if (provider !== 'adsense') throw new Error('SAYLO_AD_PROVIDER must be off, adsense or custom.');
  const client = env.SAYLO_ADSENSE_CLIENT ?? '';
  const slot = env.SAYLO_ADSENSE_SLOT ?? '';
  if (!/^ca-pub-[0-9]{16}$/.test(client) || !/^[0-9]+$/.test(slot)) {
    throw new Error('Set SAYLO_ADSENSE_CLIENT and SAYLO_ADSENSE_SLOT to the client and slot IDs from your ad unit.');
  }
  return { provider, client, slot };
}
