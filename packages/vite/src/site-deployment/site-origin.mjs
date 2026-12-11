export function siteOrigin(value, message = 'Supply --site with the public HTTP(S) origin, such as https://example.com.') {
  const site = URL.parse(value ?? '');
  if (!site || !['https:', 'http:'].includes(site.protocol) ||
      site.pathname !== '/' || site.search || site.hash || site.username || site.password) {
    throw new Error(message);
  }
  return site.origin;
}
