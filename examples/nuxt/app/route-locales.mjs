export const routeLocales = Object.freeze(['en', 'fr']);

export function localizedPath(locale, path) {
  return path === '/' ? '/' + locale : '/' + locale + path;
}

export function readLocalizedPath(pathname) {
  const [, first = '', rest = ''] = /^\/([^/]+)(\/.*)?$/.exec(pathname) ?? [];
  const segment = first.toLowerCase();
  const prefix = routeLocales.includes(segment) ? segment : undefined;
  const path = prefix ? rest : pathname;
  return { prefix, path: path.replace(/\/$/, '').toLowerCase() || '/' };
}

export function catalogLinks(pathname, query) {
  const { prefix, path } = readLocalizedPath(pathname);
  return {
    page: target => ({ path: prefix ? localizedPath(prefix, target) : target, query }),
    language: locale => {
      if (!prefix) return { path: pathname, query: { lang: locale } };
      const { lang, ...rest } = query;
      return { path: localizedPath(locale, path), query: rest };
    },
  };
}
