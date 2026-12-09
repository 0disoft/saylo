export function siteOrigin(value) {
  const site = URL.parse(value ?? '');
  if (!site || !['https:', 'http:'].includes(site.protocol) ||
      site.pathname !== '/' || site.search || site.hash || site.username || site.password) {
    throw new Error('Set SAYLO_SITE_URL to the public HTTP(S) origin, such as https://example.com.');
  }
  return site.origin;
}

export function publicationRoutes(config, { articleSegment = 'articles', localePrefixes = {} } = {}) {
  const locales = [...new Set([config.baseLocale, ...(config.checkLocales ?? ['en', 'ko', 'ja'])])];
  const isSegment = value => typeof value === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value);
  if (!isSegment(articleSegment)) throw new Error('The article section must be one lowercase URL segment.');
  for (const locale of Object.keys(localePrefixes)) {
    if (!locales.includes(locale)) throw new Error(`URL prefix configured for undeclared locale: ${locale}`);
  }
  const used = new Set();
  const prefixes = Object.fromEntries(locales.map(locale => {
    const prefix = Object.hasOwn(localePrefixes, locale) ? localePrefixes[locale] : locale.toLowerCase();
    if (!isSegment(prefix)) throw new Error(`Invalid URL prefix for locale: ${locale}`);
    if (used.has(prefix)) throw new Error(`Duplicate locale URL prefix: ${prefix}`);
    used.add(prefix);
    return [locale, prefix];
  }));
  return { locales, defaultLocale: config.baseLocale, articleSegment, prefixes };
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
