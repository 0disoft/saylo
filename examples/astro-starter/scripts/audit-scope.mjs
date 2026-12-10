import { isDeepStrictEqual } from 'node:util';
import { approveRouteRedirects, compareRouteIndexes } from './route-plan.mjs';

export function changedAuditScope(before, after, origin, approval, parsed) {
  if (before?.format !== 'saylo-route-index/v1' || after?.format !== 'saylo-route-index/v1' ||
      before.origin !== origin || after.origin !== origin) {
    throw new Error('Changed audit requires two route indexes for SAYLO_SITE_URL.');
  }
  if (approval !== undefined && (approval?.format !== 'saylo-route-redirects/v1' || approval.origin !== origin || !Array.isArray(approval.redirects))) {
    throw new Error('Expected approved redirects for the same site origin.');
  }
  const aliases = approval?.redirects.map(rule => ({ from: rule?.from, to: rule?.to }));
  const status = approval?.redirects[0]?.status ?? 301;
  let { previous, current, plan } = compareRouteIndexes(before, after, { aliases, status }, parsed);
  if (approval && !approval.redirects.length && approval.planId !== plan.planId) {
    // An empty v1 redirect export carries the selected status only in the plan ID.
    ({ plan } = compareRouteIndexes(before, after, { aliases, status: 308 }, { previous, current }));
  }
  if (plan.blocked) throw new Error(`Resolve route plan issues before auditing: ${[...new Set(plan.issues.map(issue => issue.code))].join(', ')}.`);
  if (approval && !isDeepStrictEqual(approval, approveRouteRedirects(plan, approval.planId))) {
    throw new Error('Approved redirects differ from the reviewed route plan.');
  }
  const redirects = plan.redirects.map(({ from, to, status }) => ({
    from: origin + from, to: origin + to, ...(approval ? { status } : {}),
  }));

  const expected = current.seo;
  if (previous.htmlByPath.size !== previous.pages.size || current.htmlByPath.size !== current.pages.size) {
    return { expected, urls: [...expected.keys()], redirects, mode: 'full', reason: 'missing-html-fingerprints' };
  }
  const selected = new Set([
    ...plan.changes.filter(change => change.to !== undefined).map(change => origin + change.to),
    ...redirects.map(redirect => redirect.to),
  ]);
  for (const [path, digest] of current.htmlByPath) {
    if (previous.htmlByPath.get(path) !== digest) selected.add(origin + path);
  }
  for (const url of selected) {
    for (const alternate of expected.get(url).links.values()) selected.add(alternate);
  }
  return { expected, urls: [...selected].sort(), redirects, mode: selected.size === expected.size ? 'full' : 'changed' };
}
