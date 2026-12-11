import { isDeepStrictEqual, parseArgs } from 'node:util';
import { parseDeploymentRequestConcurrency, parseDeploymentRouteConcurrency, verifyCatalogDeployment } from '../catalog-deployment-audit.js';
import { auditSite } from './audit-site.mjs';
import { readEvidence } from './deployment-evidence.mjs';
import { prepareDeploymentPlan } from './deployment-plan.mjs';
import { siteOrigin } from './site-origin.mjs';

const help = 'Usage: saylo-catalog-release verify-site-deployment --site <origin> --build <file.json> ' +
  '--receipt <file.json> --endpoints <file.json> [--ads] [--create-plan | --plan <file.json>] ' +
  '[--previous-build <file.json> --previous-verification <file.json> [--redirects <file.json>]] [--carry-html-evidence] ' +
  '[--verification-route-concurrency <1-32>] [--verification-request-concurrency <count>]';

function result(settled, passed) {
  return settled.status === 'fulfilled'
    ? { passed: passed(settled.value), ...settled.value }
    : { passed: false, error: settled.reason instanceof Error ? settled.reason.message : String(settled.reason) };
}

const emit = report => console.log(JSON.stringify(report, null, 2));
const format = 'saylo-deployment-verification/v1';

/**
 * @param {readonly string[]} args
 * @param {{ readOrigin: () => string, adsConfig?: () => { provider?: string, client?: string } | undefined }} [legacy]
 */
export async function runSiteDeploymentCli(args, legacy) {
  const { values } = parseArgs({ args: [...args], options: {
    ...(legacy ? {} : { site: { type: 'string' }, help: { type: 'boolean', short: 'h' } }),
    build: { type: 'string' }, receipt: { type: 'string' },
    endpoints: { type: 'string' }, ads: { type: 'boolean' }, 'create-plan': { type: 'boolean' }, plan: { type: 'string' },
    'previous-build': { type: 'string' }, 'previous-verification': { type: 'string' }, redirects: { type: 'string' },
    'carry-html-evidence': { type: 'boolean' }, 'verification-route-concurrency': { type: 'string' },
    'verification-request-concurrency': { type: 'string' } } });
  if (values.help) {
    console.log(help);
    return 0;
  }
  if (!values.build || !values.receipt || !values.endpoints)
    throw new Error('Supply --build <deployment-build.json>, --receipt <applied.json> and --endpoints <targets.json>.');

  if (values['create-plan'] && values.plan !== undefined) throw new Error('Use --create-plan or --plan, one at a time.');
  if (values['carry-html-evidence'] && !values['create-plan'] && values.plan === undefined)
    throw new Error('--carry-html-evidence requires --create-plan or --plan.');
  if (!values['create-plan'] && values.plan === undefined &&
      ['previous-build', 'previous-verification', 'redirects'].some(name => values[name] !== undefined))
    throw new Error('Scoped deployment verification requires --create-plan or --plan.');

  const routeConcurrency = parseDeploymentRouteConcurrency(values['verification-route-concurrency']);
  const requestConcurrency = parseDeploymentRequestConcurrency(values['verification-request-concurrency']);
  const origin = legacy ? undefined : siteOrigin(values.site);
  const readOrigin = legacy ? legacy.readOrigin : () => origin;
  const prepare = async () => prepareDeploymentPlan(values, readOrigin());

  async function auditCatalog(prepared) {
    const [receipt, endpoints] = prepared ? [prepared.receipt, prepared.endpoints]
      : await Promise.all([readEvidence(values.receipt), readEvidence(values.endpoints)]);
    const report = await verifyCatalogDeployment(receipt.data, endpoints.data, {
      routeConcurrency, ...(requestConcurrency === undefined ? {} : { requestConcurrency }),
    });
    return { receiptSha256: receipt.sha256, endpointsSha256: endpoints.sha256, report };
  }

  async function verifyDeployment() {
    let prepared, approved;
    if (values.plan !== undefined) {
      try {
        [approved, prepared] = await Promise.all([readEvidence(values.plan), prepare()]);
        if (!isDeepStrictEqual(approved.data, prepared.plan))
          throw new Error('Deployment inputs differ from the approved plan.');
      } catch (error) {
        emit({ format, passed: false, site: { passed: false, skipped: true }, catalog: { passed: false, skipped: true },
          error: { code: 'DEPLOYMENT_PLAN_REJECTED', message: error.message } });
        return false;
      }
    }
    const [siteCheck, catalogCheck] = await Promise.allSettled([
      auditSite({ live: true, 'build-evidence': values.build, ads: values.ads },
        { readOrigin, adsConfig: legacy?.adsConfig }, prepared?.siteAudit).then(({ htmlEvidence, ...report }) => ({ report, htmlEvidence })),
      auditCatalog(prepared),
    ]);
    const { htmlEvidence, ...site } = result(siteCheck, ({ report }) => report.passed);
    const catalog = result(catalogCheck, ({ report }) => report.outcome === 'verified');
    const passed = site.passed && catalog.passed;
    emit({ format, passed, site, catalog, ...(prepared ? { plan: { planId: prepared.plan.planId, sha256: approved.sha256 } } : {}),
      ...(passed && htmlEvidence ? { htmlEvidence } : {}) });
    return passed;
  }

  if (values['create-plan']) {
    emit((await prepare()).plan);
    return 0;
  }
  return await verifyDeployment() ? 0 : 1;
}
