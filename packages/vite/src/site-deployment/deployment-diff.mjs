import { isDeepStrictEqual } from 'node:util';
import { readDeploymentBuild, readEvidence } from './deployment-evidence.mjs';
import { prepareDeploymentPlan } from './deployment-plan.mjs';

// Report identifiers and changed field names without copying endpoints or payloads.
function differences(before, after) {
  const changes = [];
  function visit(a, b, path) {
    if (isDeepStrictEqual(a, b)) return;
    if (a && b && typeof a === 'object' && typeof b === 'object' && Array.isArray(a) === Array.isArray(b)) {
      if (Array.isArray(a)) {
        const key = path.at(-1) === 'routes' ? 'url' : 'id';
        const indexed = rows => Object.fromEntries(rows.map(row => [row[key], row]));
        if ([...a, ...b].every(row => typeof row?.[key] === 'string') &&
            [a,b].every(rows => new Set(rows.map(row => row[key])).size === rows.length)) {
          if (!isDeepStrictEqual(a.map(row => row[key]), b.map(row => row[key])) &&
              isDeepStrictEqual(a.map(row => row[key]).sort(), b.map(row => row[key]).sort()))
            changes.push({ path, action: 'reordered' });
          visit(indexed(a), indexed(b), path);
          return;
        }
      } else {
        for (const field of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort())
          visit(Object.hasOwn(a,field) ? a[field] : undefined, Object.hasOwn(b,field) ? b[field] : undefined, [...path,field]);
        return;
      }
    }
    changes.push({ path, action: a === undefined ? 'added' : b === undefined ? 'removed' : 'changed' });
  }
  visit(before, after, []);
  return changes;
}

export async function explainDeploymentPlan(values, origin) {
  const [{ data: approved }, { plan, siteAudit }] = await Promise.all([
    readEvidence(values.plan), prepareDeploymentPlan(values, origin),
  ]);
  if (!['saylo-deployment-plan/v1','saylo-deployment-plan/v2'].includes(approved?.format) ||
      approved.site?.origin !== origin || !approved.artifacts) throw new Error('Expected a plan for the same origin.');
  let pages;
  if (values['approved-build']) {
    const original = await readEvidence(values['approved-build']);
    if (original.sha256 !== approved.artifacts.buildSha256) throw new Error('Approved build digest differs from plan.');
    const previous = readDeploymentBuild(original, origin);
    const rows = build => Object.fromEntries([...build.index.pages].map(([id, page]) =>
      [id, { ...page, htmlSha256: build.index.htmlByPath.get(page.path) }]));
    pages = differences(rows(previous), rows(siteAudit.build));
  }
  return { format: 'saylo-deployment-plan-diff/v1', origin, approvalRequired: !isDeepStrictEqual(approved, plan),
    approvedPlanId: approved.planId, currentPlanId: plan.planId, changes: differences(approved, plan),
    ...(pages ? { pages } : {}) };
}
