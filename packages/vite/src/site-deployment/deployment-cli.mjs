import { explainDeploymentPlan } from './deployment-diff.mjs';
import { parseArgs } from 'node:util';
import { parseDeploymentRequestConcurrency, parseDeploymentRouteConcurrency } from '../catalog-deployment-audit.js';
import { prepareDeploymentPlan } from './deployment-plan.mjs';
import { readApprovedDeployment, rejectedDeploymentPlan, verifySiteDeployment } from './deployment-verification.mjs';
import { siteOrigin } from './site-origin.mjs';

const help = 'Usage: saylo-catalog-release verify-site-deployment --site <origin> --build <file.json> ' +
  '--receipt <file.json> --endpoints <file.json> [--ads] [--deployment-map <file.json>] [--create-plan | --plan <file.json> [--explain-plan [--approved-build <file.json>]]] ' +
  '[--previous-build <file.json> --previous-verification <file.json> [--redirects <file.json>]] [--carry-html-evidence] ' +
  '[--verification-route-concurrency <1-32>] [--verification-request-concurrency <count>]';

const emit = report => console.log(JSON.stringify(report, null, 2));

/**
 * @param {readonly string[]} args
 * @param {{ readOrigin: () => string, adsConfig?: () => { provider?: string, client?: string } | undefined }} [legacy]
 */
export async function runSiteDeploymentCli(args, legacy) {
  const { values } = parseArgs({ args: [...args], options: {
    ...(legacy ? {} : { site: { type: 'string' }, help: { type: 'boolean', short: 'h' } }),
    'explain-plan': { type: 'boolean' }, 'approved-build': { type: 'string' },
    build: { type: 'string' }, receipt: { type: 'string' },
    endpoints: { type: 'string' }, ads: { type: 'boolean' }, 'create-plan': { type: 'boolean' }, plan: { type: 'string' },
    'deployment-map': { type: 'string' }, 'previous-build': { type: 'string' }, 'previous-verification': { type: 'string' }, redirects: { type: 'string' },
    'carry-html-evidence': { type: 'boolean' }, 'verification-route-concurrency': { type: 'string' },
    'verification-request-concurrency': { type: 'string' } } });
  if (values.help) {
    console.log(help);
    return 0;
  }
  if (values['approved-build'] !== undefined && (!values['approved-build'].trim() || !values['explain-plan']))
    throw new Error('--approved-build requires --explain-plan and a file.');
  if (values['explain-plan'] && !values.plan) throw new Error('--explain-plan requires --plan.');
  if (!values.build || !values.receipt || !values.endpoints)
    throw new Error('Supply --build <deployment-build.json>, --receipt <applied.json> and --endpoints <targets.json>.');

  if (values['create-plan'] && values.plan !== undefined) throw new Error('Use --create-plan or --plan, one at a time.');
  if (values['carry-html-evidence'] && !values['create-plan'] && values.plan === undefined)
    throw new Error('--carry-html-evidence requires --create-plan or --plan.');
  if (!values['create-plan'] && values.plan === undefined &&
      ['deployment-map', 'previous-build', 'previous-verification', 'redirects'].some(name => values[name] !== undefined))
    throw new Error('Scoped deployment verification requires --create-plan or --plan.');

  const routeConcurrency = parseDeploymentRouteConcurrency(values['verification-route-concurrency']);
  const requestConcurrency = parseDeploymentRequestConcurrency(values['verification-request-concurrency']);
  const origin = legacy ? undefined : siteOrigin(values.site);
  const readOrigin = legacy ? legacy.readOrigin : () => origin;

  if (values['create-plan']) {
    emit((await prepareDeploymentPlan(values, readOrigin())).plan);
    return 0;
  }
  if (values['explain-plan']) {
    const diff = await explainDeploymentPlan(values, readOrigin());
    emit(diff);
    return diff.approvalRequired ? 1 : 0;
  }
  let prepared;
  if (values.plan !== undefined) {
    try { prepared = await readApprovedDeployment(values, readOrigin()); }
    catch (error) {
      emit(rejectedDeploymentPlan(error));
      return 1;
    }
  }
  const report = await verifySiteDeployment(values, { readOrigin, adsConfig: legacy?.adsConfig, routeConcurrency, requestConcurrency }, prepared);
  emit(report);
  return report.passed ? 0 : 1;
}
