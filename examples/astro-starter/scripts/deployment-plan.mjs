import { describeCatalogDeployment } from '@0disoft/saylo-vite/catalog-promotion';
import { readDeploymentBuild, readEvidence, scopeDeploymentBuild, sha256 } from './deployment-evidence.mjs';
import { siteOrigin } from './site-config.mjs';

function assertVerifiedBuild(verification, build, origin) {
  const site = verification?.site?.report;
  const count = build.index.pages.size;
  const coverage = site?.coverage;
  if (verification?.format !== 'saylo-deployment-verification/v1' || verification.passed !== true ||
      verification.site?.passed !== true || site?.format !== 'saylo-site-audit/v1' ||
      site.passed !== true || site.origin !== origin || site.input !== 'http' ||
      site.build?.publicationApproved !== true || site.build.sha256 !== build.sha256 ||
      site.build.expectedPages !== count || site.auditedPages !== count ||
      (coverage !== undefined && (coverage?.mode !== 'full' || coverage.sitemapChecked !== true ||
        coverage.html?.checked !== count || coverage.html.unverified !== 0 || coverage.html.skipped !== 0)))
    throw new Error('Previous build evidence needs a passing full deployment verification for those exact build bytes and site origin.');
}

export async function prepareDeploymentPlan(values, env = process.env) {
  const origin = siteOrigin(env.SAYLO_SITE_URL);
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
  if (previous) assertVerifiedBuild(verification.data, previous, origin);
  const siteAudit = scopeDeploymentBuild(build, origin, previous?.routeIndex, redirects?.data);
  if (siteAudit.scope?.redirects.length && redirects === undefined)
    throw new Error('Moved or aliased URLs require --redirects with the approved route plan.');

  const catalog = describeCatalogDeployment(receipt.data, endpoints.data);
  const evidence = { format: 'saylo-deployment-plan/v1',
    site: { origin, ads: values.ads === true, mode: previous ? 'changed' : 'full' },
    catalog,
    artifacts: { buildSha256: build.sha256, receiptSha256: receipt.sha256, endpointsSha256: endpoints.sha256,
      ...(previous ? { previousBuildSha256: previous.sha256, previousVerificationSha256: verification.sha256 } : {}),
      ...(redirects ? { redirectsSha256: redirects.sha256 } : {}),
    },
  };
  return { plan: { ...evidence, planId: sha256(JSON.stringify(evidence)) }, siteAudit, receipt, endpoints };
}
