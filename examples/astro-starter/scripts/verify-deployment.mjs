import { isDeepStrictEqual, parseArgs } from 'node:util';
import { verifyCatalogDeployment } from '@0disoft/saylo-vite/catalog-promotion';
import { auditSite } from './audit-site.mjs';
import { readEvidence } from './deployment-evidence.mjs';
import { prepareDeploymentPlan } from './deployment-plan.mjs';

const { values } = parseArgs({ options: { build: { type: 'string' }, receipt: { type: 'string' },
  endpoints: { type: 'string' }, ads: { type: 'boolean' }, 'create-plan': { type: 'boolean' }, plan: { type: 'string' },
  'previous-build': { type: 'string' }, 'previous-verification': { type: 'string' }, redirects: { type: 'string' } } });
if (!values.build || !values.receipt || !values.endpoints)
  throw new Error('Supply --build <deployment-build.json>, --receipt <applied.json> and --endpoints <targets.json>.');

if (values['create-plan'] && values.plan !== undefined) throw new Error('Use --create-plan or --plan, one at a time.');
if (!values['create-plan'] && values.plan === undefined &&
    ['previous-build', 'previous-verification', 'redirects'].some(name => values[name] !== undefined))
  throw new Error('Scoped deployment verification requires --create-plan or --plan.');

async function auditCatalog(prepared) {
  const [receipt, endpoints] = prepared ? [prepared.receipt, prepared.endpoints]
    : await Promise.all([readEvidence(values.receipt), readEvidence(values.endpoints)]);
  const report = await verifyCatalogDeployment(receipt.data, endpoints.data);
  return { receiptSha256: receipt.sha256, endpointsSha256: endpoints.sha256, report };
}

function result(settled, passed) {
  return settled.status === 'fulfilled'
    ? { passed: passed(settled.value), ...settled.value }
    : { passed: false, error: settled.reason instanceof Error ? settled.reason.message : String(settled.reason) };
}

const emit = report => console.log(JSON.stringify(report, null, 2));
const format = 'saylo-deployment-verification/v1';

async function verifyDeployment() {
  let prepared, approved;
  if (values.plan !== undefined) {
    try {
      [approved, prepared] = await Promise.all([readEvidence(values.plan), prepareDeploymentPlan(values)]);
      if (!isDeepStrictEqual(approved.data, prepared.plan))
        throw new Error('Deployment inputs differ from the approved plan.');
    } catch (error) {
      emit({ format, passed: false, site: { passed: false, skipped: true }, catalog: { passed: false, skipped: true },
        error: { code: 'DEPLOYMENT_PLAN_REJECTED', message: error.message } });
      return false;
    }
  }
  const [siteCheck, catalogCheck] = await Promise.allSettled([
    auditSite({ live: true, 'build-evidence': values.build, ads: values.ads }, process.env, prepared?.siteAudit).then(report => ({ report })),
    auditCatalog(prepared),
  ]);
  const site = result(siteCheck, ({ report }) => report.passed);
  const catalog = result(catalogCheck, ({ report }) => report.outcome === 'verified');
  const passed = site.passed && catalog.passed;
  emit({ format, passed, site, catalog, ...(prepared ? { plan: { planId: prepared.plan.planId, sha256: approved.sha256 } } : {}) });
  return passed;
}

if (values['create-plan']) emit((await prepareDeploymentPlan(values)).plan);
else if (!await verifyDeployment()) process.exitCode = 1;
