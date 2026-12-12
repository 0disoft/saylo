import { isDeepStrictEqual } from 'node:util';
import { readDeploymentMap } from '../catalog-deployment-map.js';
import { describeCatalogDeployment } from '../catalog-deployment-evidence.js';
import { readDeploymentBuild, readEvidence, scopeDeploymentBuild, sha256 } from './deployment-evidence.mjs';
import { htmlEvidencePolicy, previousHtmlObservations } from './html-evidence.mjs';

function assertVerifiedBuild(verification, build, origin, carryHtmlEvidence) {
  const fullVerificationRequired = 'Previous build evidence needs a passing full deployment verification for those exact build bytes and site origin.';
  const site = verification?.site?.report;
  const count = build.index.pages.size;
  const coverage = site?.coverage;
  if (verification?.format !== 'saylo-deployment-verification/v1' || verification.passed !== true ||
      verification.site?.passed !== true || site?.format !== 'saylo-site-audit/v1' ||
      site.passed !== true || site.origin !== origin || site.input !== 'http' ||
      site.build?.publicationApproved !== true || site.build.sha256 !== build.sha256 ||
      site.build.expectedPages !== count)
    throw new Error(fullVerificationRequired);

  if (carryHtmlEvidence && verification.htmlEvidence !== undefined) {
    if (verification.catalog?.passed !== true || verification.catalog.report?.outcome !== 'verified' ||
        coverage?.sitemapChecked !== true || coverage.html?.unverified !== 0)
      throw new Error('Previous HTML evidence needs a passing site and SSR deployment verification.');
    return;
  }

  if (site.auditedPages !== count ||
      (coverage !== undefined && (coverage?.mode !== 'full' || coverage.sitemapChecked !== true ||
        coverage.html?.checked !== count || coverage.html.unverified !== 0 || coverage.html.skipped !== 0)))
    throw new Error(fullVerificationRequired);
}

export async function prepareDeploymentPlan(values, origin) {
  const carryHtmlEvidence = values['carry-html-evidence'] === true;
  const previousFile = values['previous-build'];
  const verificationFile = values['previous-verification'];
  if ((previousFile === undefined) !== (verificationFile === undefined) ||
      (values.redirects !== undefined && previousFile === undefined))
    throw new Error('Use --previous-build and --previous-verification together. --redirects requires both.');
  const [buildEvidence, receipt, endpoints, previousEvidence, verification, redirects] = await Promise.all([
    readEvidence(values.build), readEvidence(values.receipt), readEvidence(values.endpoints),
    previousFile === undefined ? undefined : readEvidence(previousFile),
    verificationFile === undefined ? undefined : readEvidence(verificationFile),
    values.redirects === undefined ? undefined : readEvidence(values.redirects),
  ]);
  const build = readDeploymentBuild(buildEvidence, origin);
  const previous = previousEvidence && readDeploymentBuild(previousEvidence, origin);
  if (previous) assertVerifiedBuild(verification.data, previous, origin, carryHtmlEvidence);
  const siteAudit = scopeDeploymentBuild(build, origin, previous, redirects?.data);
  if (siteAudit.scope?.redirects.length && redirects === undefined)
    throw new Error('Moved or aliased URLs require --redirects with the approved route plan.');

  const catalog = describeCatalogDeployment(receipt.data, endpoints.data);
  const mapped = values['deployment-map'] === undefined ? undefined : await readDeploymentMap(values['deployment-map'], true);
  if (mapped && !isDeepStrictEqual(mapped.targets, endpoints.data))
    throw new Error('Deployment targets differ from the verified deployment map.');
  if (mapped && receipt.data.format === 'saylo-catalog-promotion-receipt/v1' &&
      mapped.promotionIds.some(id => id !== receipt.data.plan.contract))
    throw new Error('Deployment map contract differs from the promotion receipt.');
  const evidence = { format: mapped ? 'saylo-deployment-plan/v2' : 'saylo-deployment-plan/v1',
    site: { origin, ads: values.ads === true, mode: previous ? 'changed' : 'full',
      ...(carryHtmlEvidence ? { htmlEvidence: htmlEvidencePolicy } : {}) },
    catalog,
    artifacts: { buildSha256: build.sha256, receiptSha256: receipt.sha256, endpointsSha256: endpoints.sha256,
      ...(mapped ? { routeScopeEvidence: mapped.artifacts } : {}),
      ...(previous ? { previousBuildSha256: previous.sha256, previousVerificationSha256: verification.sha256 } : {}),
      ...(redirects ? { redirectsSha256: redirects.sha256 } : {}),
    },
  };
  const previousHtml = carryHtmlEvidence
    ? (previous ? previousHtmlObservations(verification.data.htmlEvidence, previous, origin) : new Map())
    : undefined;
  return { plan: { ...evidence, planId: sha256(JSON.stringify(evidence)) },
    siteAudit: { ...siteAudit, ...(previousHtml ? { previousHtml } : {}) }, receipt, endpoints };
}
