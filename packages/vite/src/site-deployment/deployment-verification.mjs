import { isDeepStrictEqual } from 'node:util';
import { verifyCatalogDeploymentWithLimit } from '../catalog-deployment-audit.js';
import { auditSite } from './audit-site.mjs';
import { readEvidence } from './deployment-evidence.mjs';
import { prepareDeploymentPlan } from './deployment-plan.mjs';

const format = 'saylo-deployment-verification/v1';
const errorMessage = error => error instanceof Error ? error.message : String(error);

export async function readApprovedDeployment(values, origin) {
  const [approved, prepared] = await Promise.all([readEvidence(values.plan), prepareDeploymentPlan(values, origin)]);
  if (!isDeepStrictEqual(approved.data, prepared.plan))
    throw new Error('Deployment inputs differ from the approved plan.');
  return { ...prepared, approval: { planId: prepared.plan.planId, sha256: approved.sha256 } };
}

export function rejectedDeploymentPlan(error) {
  return { format, passed: false, site: { passed: false, skipped: true }, catalog: { passed: false, skipped: true },
    error: { code: 'DEPLOYMENT_PLAN_REJECTED', message: errorMessage(error) } };
}

function result(settled, passed) {
  return settled.status === 'fulfilled'
    ? { passed: passed(settled.value), ...settled.value }
    : { passed: false, error: errorMessage(settled.reason) };
}

export async function verifySiteDeployment(values, { readOrigin, adsConfig, routeConcurrency, requestConcurrency, acquireRequest, catalogCache }, prepared) {
  async function auditCatalog() {
    const [receipt, endpoints] = prepared ? [prepared.receipt, prepared.endpoints]
      : await Promise.all([readEvidence(values.receipt), readEvidence(values.endpoints)]);
    const report = await verifyCatalogDeploymentWithLimit(receipt.data, endpoints.data, {
      routeConcurrency, ...(requestConcurrency === undefined ? {} : { requestConcurrency }),
    }, acquireRequest, catalogCache);
    return { receiptSha256: receipt.sha256, endpointsSha256: endpoints.sha256, report };
  }

  const [siteCheck, catalogCheck] = await Promise.allSettled([
    auditSite({ live: true, 'build-evidence': values.build, ads: values.ads },
      { readOrigin, adsConfig, acquireRequest }, prepared?.siteAudit).then(({ htmlEvidence, ...report }) => ({ report, htmlEvidence })),
    auditCatalog(),
  ]);
  const { htmlEvidence, ...site } = result(siteCheck, ({ report }) => report.passed);
  const catalog = result(catalogCheck, ({ report }) => report.outcome === 'verified');
  const passed = site.passed && catalog.passed;
  return { format, passed, site, catalog, ...(prepared ? { plan: prepared.approval } : {}),
    ...(passed && htmlEvidence ? { htmlEvidence } : {}) };
}
