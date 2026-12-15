import assert from 'node:assert/strict';
import test from 'node:test';
import { approveRouteRedirects, planRouteChanges } from '../../examples/astro-starter/scripts/route-plan.mjs';

const origin = 'https://journal.example.test';
const page = (locale, path) => ({ locale, url: new URL(path, origin).href });
const article = (locale, slug, articleId = 'walk', version = 'a', prefix = locale) => ({ kind: 'article', articleId,
  ...page(locale, `/${prefix}/articles/${slug}/`), contentSha256: version.repeat(64) });

function index(articles, prefixes = {}) {
  const locales = [...new Set(articles.map(row => row.locale))].sort().map(locale => page(locale, `/${prefixes[locale] ?? locale}/`));
  return { format: 'saylo-route-index/v1', origin, pages: [
    { kind: 'home', ...page('en', '/'), alternates: [] },
    ...locales.map(row => ({ kind: 'locale', ...row, alternates: locales })),
    ...articles.map(row => ({ ...row, alternates: articles.filter(other => other.articleId === row.articleId)
      .map(({ locale, url }) => ({ locale, url })) })),
  ] };
}

test('locale paths and Unicode slugs move by identity, with one-hop approved redirects and removal reporting', () => {
  const before = index([article('en', 'old-walk'), article('ko', '이전'), article('ja', '京都')]);
  const after = index([article('en', 'new-walk', 'walk', 'b'), article('ko', '산책', 'walk', 'a', 'kr')], { ko: 'kr' });
  const plan = planRouteChanges(before, after, { status: 308 });
  assert.equal(plan.blocked, false);
  assert.deepEqual(plan.redirects, [
    { from: '/en/articles/old-walk/', to: '/en/articles/new-walk/', status: 308 },
    { from: '/ko/', to: '/kr/', status: 308 },
    { from: new URL('/ko/articles/이전/', origin).pathname, to: new URL('/kr/articles/산책/', origin).pathname, status: 308 },
  ]);
  assert.ok(plan.changes.some(row => row.locale === 'ja' && row.kind === 'article' && row.action === 'removed' && !row.to));
  assert.ok(plan.changes.some(row => row.locale === 'en' && row.kind === 'article' && row.contentChanged && row.alternatesChanged));
  assert.deepEqual(approveRouteRedirects(plan, plan.planId).redirects, plan.redirects);
  assert.throws(() => approveRouteRedirects(planRouteChanges(before, after), plan.planId), /differs from the reviewed plan/);
  const reordered = { ...after, pages: [...after.pages].reverse().map(row => ({ ...row, alternates: [...row.alternates].reverse() })) };
  assert.equal(planRouteChanges(before, reordered, { status: 308 }).planId, plan.planId);
});

test('reused paths, redirect chains and conflicting identities block export', () => {
  const before = index([article('en', 'first', 'a'), article('en', 'second', 'b')]);
  const after = index([article('en', 'second', 'a'), article('en', 'third', 'b')]);
  const plan = planRouteChanges(before, after, { aliases: [{ from: '/en/articles/first/', to: '/en/articles/third/' }] });
  assert.equal(plan.blocked, true);
  for (const code of ['canonical-path-reassigned', 'canonical-path-in-use', 'redirect-chain', 'conflicting-redirects', 'identity-mismatch']) {
    assert.ok(plan.issues.some(issue => issue.code === code), code);
  }
  assert.throws(() => approveRouteRedirects(plan, plan.planId), /Resolve the route plan issues/);
  const recased = planRouteChanges(index([article('en', 'Walk')]), index([article('en', 'walk')]));
  assert.ok(recased.issues.some(issue => issue.code === 'canonical-path-in-use'));
});

test('a v1 baseline requires explicit aliases to current canonical pages of the same locale and route kind', () => {
  const before = index([article('en', 'old'), article('ko', '이전')]);
  const legacy = { ...before, format: 'saylo-site-index/v1', pages: before.pages.map(({ locale, url, alternates }) => ({ locale, url, alternates })) };
  const after = index([article('en', 'walk'), article('ko', '산책')]);
  assert.throws(() => planRouteChanges(legacy, after), /no stable route identities/);
  const from = '/ko/articles/이전/', to = '/ko/articles/산책/';
  const plan = planRouteChanges(legacy, after, { aliases: [{ from, to }] });
  assert.equal(plan.blocked, false);
  assert.deepEqual(plan.changes, []);
  assert.deepEqual(plan.redirects, [{ from: new URL(from, origin).pathname, to: new URL(to, origin).pathname, status: 301 }]);
  const invalid = planRouteChanges(legacy, after, { aliases: [
    { from, to: '/en/articles/walk/' }, { from: '/en/', to: '/en/articles/walk/' },
    { from: '/en/articles/absent/', to: '/en/articles/walk/' },
    { from, to: '//elsewhere.test/path/' }, { from: '/ko/articles/x%2fy/', to },
  ] });
  for (const code of ['locale-mismatch', 'route-kind-mismatch', 'unknown-previous-path', 'invalid-alias-path']) {
    assert.ok(invalid.issues.some(issue => issue.code === code), code);
  }
});

test('invalid origin, duplicate stable identity and incomplete alternate groups are rejected', () => {
  const baseline = index([article('en', 'walk'), article('ko', '산책')]);
  assert.throws(() => planRouteChanges({ ...baseline, origin: 'https://another.test' }, baseline), /same site origin/);
  const duplicated = index([article('en', 'walk'), article('en', 'other', 'other')]);
  duplicated.pages.at(-1).articleId = 'walk';
  assert.throws(() => planRouteChanges(baseline, duplicated), /Duplicate route identity/);
  const incomplete = structuredClone(baseline);
  for (const row of incomplete.pages.filter(page => page.kind === 'article')) row.alternates = [{ locale: row.locale, url: row.url }];
  assert.throws(() => planRouteChanges(baseline, incomplete), /Alternate URLs do not match/);
});

test('v2 preserves identities across different localized depths and still rejects collisions', () => {
  const before = index([article('en','walk'),article('ko','walk')]);
  const after = index([{ ...article('en','walk'), ...page('en','/en/travel/parks/walk/') },
    { ...article('ko','walk'), ...page('ko','/ko/산책/') }]);
  assert.throws(() => planRouteChanges(before,after), /Invalid route index identity/);
  after.format = 'saylo-route-index/v2';
  const plan = planRouteChanges(before,after);
  assert.equal(plan.blocked,false);
  assert.equal(plan.redirects.length,2);
  assert.equal(planRouteChanges(after,after).baseline, after.format);
  const collision = index([{ ...article('en','walk'), ...page('en','/EN/') }]);
  collision.format = after.format;
  assert.throws(() => planRouteChanges(before,collision), /Duplicate route/);
});
