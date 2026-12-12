import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { getPromotionContractId } from './catalog-contract-id.js';
import { createCatalogDeploymentTargets, type CatalogDeploymentApp } from './catalog-deployment-targets.js';
import { assertRouteCatalogScopes, readRouteCatalogScopes, readRouteCatalogScopesDocument } from './route-catalog-scopes.js';
import { verifyRouteScopeEvidence } from './route-scope-evidence.js';

async function readArtifact(file: string) {
  const bytes = await readFile(file);
  const data: unknown = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
  return { data, sha256: createHash('sha256').update(bytes).digest('hex') };
}

export async function readDeploymentMap(filename: string, requireEvidence = false) {
  const map = await readArtifact(filename);
  const data = map.data as { format?: unknown; apps?: unknown } | null;
  if (data?.format !== 'saylo-catalog-deployment-map/v1' || Object.keys(data).length !== 2 || !Array.isArray(data.apps) || !data.apps.length)
    throw new TypeError('Expected saylo-catalog-deployment-map/v1 with at least one app.');
  const root = path.dirname(path.resolve(filename));
  const entries = await Promise.all(data.apps.map(async (item: unknown) => {
    const entry = item as Record<string, unknown> | null;
    if (!entry || typeof entry.contract !== 'string' || !entry.contract.trim())
      throw new TypeError('Each deployment app needs a contract file.');
    const { routeCatalogScopesFile, routeRecommendations, routeScopeEvidenceFile, ssrRouteScopeEvidenceFile, ...app } = entry;
    if ('routeCatalogScopesDocument' in app) throw new TypeError('Use routeCatalogScopesFile to reference a scopes document.');
    if ((requireEvidence || ssrRouteScopeEvidenceFile !== undefined) && routeScopeEvidenceFile === undefined)
      throw new TypeError('Each app needs a client routeScopeEvidenceFile for deployment approval or SSR comparison.');
    function optional(file: unknown) {
      if (file === undefined) return;
      if (typeof file !== 'string' || !file.trim()) throw new TypeError('Deployment file references must be nonempty paths.');
      return readArtifact(path.resolve(root, file));
    }
    const [contract, recommendations, document, client, server] = await Promise.all([
      readArtifact(path.resolve(root, entry.contract)), optional(routeRecommendations), optional(routeCatalogScopesFile),
      optional(routeScopeEvidenceFile), optional(ssrRouteScopeEvidenceFile),
    ]);
    const mapping = { ...app, contract: contract.data, ...(recommendations && { routeRecommendations: recommendations.data }),
      ...(document && { routeCatalogScopesDocument: document.data }) } as CatalogDeploymentApp;
    return { mapping, contract, document, client, server };
  }));
  const targets = createCatalogDeploymentTargets(entries.map(entry => entry.mapping));
  const apps = entries.map(({ mapping, contract, document, client, server }) => {
    if (!client) return;
    const { id, contract: build } = mapping;
    const scopes = document ? readRouteCatalogScopesDocument(document.data, build.baseLocale)
      : readRouteCatalogScopes(mapping.routeCatalogScopes);
    if (!scopes) throw new TypeError('Build evidence requires reviewed route scopes instead of recommendations.');
    assertRouteCatalogScopes(scopes, new Map(build.schemas.map(schema => [schema.namespace, schema])));
    verifyRouteScopeEvidence(client.data, build, scopes, 'client', id);
    if (server) verifyRouteScopeEvidence(server.data, build, scopes, 'server', id);
    return { id, contractSha256: contract.sha256, clientSha256: client.sha256,
      ...(document && { scopesSha256: document.sha256 }), ...(server && { serverSha256: server.sha256 }) };
  });
  return { targets, promotionIds: entries.map(({ mapping }) => getPromotionContractId(mapping.contract)),
    artifacts: { mapSha256: map.sha256, apps } };
}
