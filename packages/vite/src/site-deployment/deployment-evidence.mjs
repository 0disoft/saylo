import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { changedAuditScope } from './audit-scope.mjs';
import { readRouteIndex } from './route-plan.mjs';

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

export async function readEvidence(file) {
  const bytes = await readFile(file);
  return { data: JSON.parse(bytes.toString('utf8')), sha256: sha256(bytes) };
}

export function assertPassingPublicationReport(publication) {
  if (publication?.format !== 'saylo-publication-report/v1' || publication.blocked !== false ||
      publication.uiApprovals?.passed !== true || !Array.isArray(publication.articles) ||
      publication.articles.some(article => !article || (!article.draft && article.issues?.length !== 0)))
    throw new Error('Expected deployment build evidence from a passing publication check.');
}

export function readDeploymentBuild({ data, sha256 }, origin) {
  if (data?.format !== 'saylo-deployment-build/v1')
    throw new Error('Expected deployment build evidence from a passing publication check.');
  assertPassingPublicationReport(data.publication);
  const index = readRouteIndex(data.routeIndex, origin);
  if (index.htmlByPath.size !== index.pages.size) throw new Error('Build evidence needs an HTML fingerprint for every page.');
  return { index, routeIndex: data.routeIndex, sha256 };
}

export function scopeDeploymentBuild(build, origin, previous, redirects) {
  return { build, ...(previous === undefined ? {} : {
    scope: changedAuditScope(previous.routeIndex, build.routeIndex, origin, redirects,
      { previous: previous.index, current: build.index }),
  }) };
}
