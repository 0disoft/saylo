const checks = [];
const errors = [];
addEventListener('error', event => errors.push(event.message || 'Browser resource error'));
addEventListener('unhandledrejection', event => errors.push(String(event.reason)));
for (const level of ['warn', 'error']) {
  const original = console[level];
  console[level] = (...args) => { errors.push(args.map(String).join(' ')); original.apply(console, args); };
}
const element = selector => document.querySelector(selector);
const assert = (value, message) => { if (!value) throw new Error(message); };
const wait = async (condition, message) => {
  const until = performance.now() + 12000;
  while (!condition()) {
    if (performance.now() > until) throw new Error(message);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
};
const post = (route, body) => fetch(route, { method: 'POST', body });
const action = async command => assert((await post('/__catalog_action', command)).ok, `Action failed: ${command}`);
const choose = locale => {
  const select = element('#locale');
  select.value = locale;
  select.dispatchEvent(new Event('change', { bubbles: true }));
};
void (async () => {
  try {
    assert(element('h1')?.textContent === 'Release A KO home', 'Initial SSR did not render A');
    await wait(() => element('#saylo-layout')?.dataset.ready === 'true', 'Hydration did not attach the pinned source');
    assert(element('h1').textContent === 'Release A KO home', 'Hydration adopted the new pointer');
    checks.push('hydration-pinned');
    const name = element('#name');
    name.value = 'Preserved'; name.dispatchEvent(new Event('input', { bubbles: true })); name.focus();
    await action('check-b');
    await action('hide-a-en');
    choose('en');
    await wait(() => element('#transition-error').textContent.includes('Catalog en/demo failed to load'),
      'Missing pinned locale did not report a load error');
    assert(element('h1').textContent === 'Release A KO home' && document.documentElement.lang === 'ko', 'Missing file replaced the last good snapshot');
    assert(element('#name') === name && name.value === 'Preserved' && document.activeElement === name, 'Locale failure lost input or focus');
    checks.push('last-good-on-missing-pair');
    await action('stall-a-en');
    choose('en');
    await wait(() => !element('#transition-error').textContent, 'A locale retry did not start');
    await wait(() => /Catalog en\/demo (?:did not load within|failed to load)/.test(element('#transition-error').textContent),
      'Timed-out pinned locale did not report a load error');
    assert(element('h1').textContent === 'Release A KO home' && name.value === 'Preserved' && document.activeElement === name,
      'Locale timeout replaced the last good snapshot or input');
    checks.push('last-good-on-timeout');
    await action('restore-a-en');
    choose('en');
    await wait(() => element('h1').textContent === 'Release A EN home' && document.documentElement.lang === 'en', 'Pinned locale did not recover');
    element('#about-link').click();
    await wait(() => location.pathname === '/about' && element('h1')?.textContent === 'Release A EN about', 'Lazy route did not use A');
    assert(element('.intro').textContent.includes('Release A KO fallback'), 'Missing English key did not fall back within A');
    assert(element('#name') === name && name.value === 'Preserved', 'Route changed shared layout state');
    checks.push('pinned-route-and-fallback');
    await post('/__catalog_result', JSON.stringify({ ok: true, checks, errors }));
  } catch (error) {
    await post('/__catalog_result', JSON.stringify({ ok: false, checks, errors, message: String(error),
      heading: element('h1')?.textContent, diagnostic: element('#error')?.textContent, transition: element('#transition-error')?.textContent }));
  }
})();
