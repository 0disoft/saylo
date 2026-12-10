export function expectedSvelteKitChecks({ richChecks, supportChecks }) {
  return ['hydration', ...(richChecks ? ['rich-hydration', 'rich-input'] : []), 'ko-en-ko',
    ...(richChecks ? ['scoped-catalog-omitted'] : []), ...(supportChecks ? ['support-report'] : []),
    ...(richChecks ? ['scoped-catalog-loaded'] : []), ...(supportChecks ? ['modal-navigation-focus'] : []), 'shared-layout',
    ...(richChecks ? ['rapid-route-scope'] : []), 'exit-reentry'];
}

export function matchesSvelteKitBrowser(engine, userAgent) {
  if (typeof userAgent !== 'string') return false;
  if (engine === 'firefox') return /\bFirefox\/[\d.]+/.test(userAgent);
  return engine === 'chromium' && /\b(?:HeadlessChrome|Chrome|Chromium)\/[\d.]+/.test(userAgent);
}
