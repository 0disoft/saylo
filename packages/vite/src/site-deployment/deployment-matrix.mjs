import { previousHtmlObservations } from './html-evidence.mjs';
import { createCatalogAuditCache } from '../catalog-audit-cache.js';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { readDeploymentRequestConcurrency } from '../catalog-deployment-audit.js';
import { readCatalogVerificationConcurrency } from '../catalog-release-preflight.js';
import { createRequestLimit, mapConcurrently } from '../scheduling.js';
import { readEvidence } from './deployment-evidence.mjs';
import { prepareDeploymentPlan } from './deployment-plan.mjs';
import { readApprovedDeployment, rejectedDeploymentPlan, verifySiteDeployment } from './deployment-verification.mjs';
import { siteOrigin } from './site-origin.mjs';

const inputFormat = 'saylo-deployment-matrix/v1';
const verificationFormat = 'saylo-deployment-verification-matrix/v1';
const planningFormat = 'saylo-deployment-plan-matrix/v1';
const requiredFiles = ['build', 'receipt', 'endpoints'];
const optionalFiles = { deploymentMap: 'deployment-map', previousBuild: 'previous-build', previousVerification: 'previous-verification', redirects: 'redirects' };
const fields = new Set(['id', 'origin', 'plan', ...requiredFiles, ...Object.keys(optionalFiles),
  'ads', 'carryHtmlEvidence', 'routeConcurrency', 'requestConcurrency']);

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = value => typeof value === 'string' && value.trim().length > 0;

function readMatrix(data, root, planning) {
  if (!object(data) || data.format !== inputFormat || Object.keys(data).length !== 2 ||
      !Array.isArray(data.sites) || !data.sites.length)
    throw new TypeError(`Expected a nonempty ${inputFormat} manifest.`);
  const ids = new Set();
  return data.sites.map((entry, index) => {
    if (!object(entry) || !text(entry.id) || ids.has(entry.id) || Object.keys(entry).some(key => !fields.has(key)))
      throw new TypeError(`Matrix sites[${index}] must have a unique id and supported fields.`);
    const { id, ads, carryHtmlEvidence, routeConcurrency, requestConcurrency } = entry;
    ids.add(id);
    const label = `Matrix site "${id}"`;
    const origin = siteOrigin(typeof entry.origin === 'string' ? entry.origin : undefined, label + ' needs an HTTP(S) origin.');
    const values = { ads, 'carry-html-evidence': carryHtmlEvidence };
    const files = planning && entry.plan === undefined ? requiredFiles : [...requiredFiles, 'plan'];
    for (const key of files) {
      if (!text(entry[key])) throw new TypeError(`${label} needs a ${key} file.`);
      values[key] = path.resolve(root, entry[key]);
    }
    for (const [key, flag] of Object.entries(optionalFiles)) {
      if (entry[key] === undefined) continue;
      if (!text(entry[key])) throw new TypeError(`${label} needs a file for ${key}.`);
      values[flag] = path.resolve(root, entry[key]);
    }
    if ((ads !== undefined && typeof ads !== 'boolean') ||
        (carryHtmlEvidence !== undefined && typeof carryHtmlEvidence !== 'boolean'))
      throw new TypeError(`${label} ads and carryHtmlEvidence must be booleans.`);
    const options = {
      readOrigin: () => origin,
      routeConcurrency: routeConcurrency === undefined ? undefined
        : readCatalogVerificationConcurrency(routeConcurrency, label + ' routeConcurrency'),
      requestConcurrency: requestConcurrency === undefined ? undefined
        : readDeploymentRequestConcurrency(requestConcurrency, label + ' requestConcurrency'),
    };
    return { id, origin, values, options };
  });
}

async function planMatrix(sites, concurrency) {
  const plans = await mapConcurrently(sites, concurrency, async ({ id, origin, values }) => {
    try {
      const { plan } = await prepareDeploymentPlan(values, origin);
      return { id, origin, status: 'planned', plan };
    } catch (error) {
      return { id, origin, status: 'plan-rejected', error: rejectedDeploymentPlan(error).error };
    }
  });
  return { passed: plans.every(site => site.status === 'planned'), sites: plans };
}

function resumeIndex(report) {
  const rows = new Map();
  if (report?.format !== verificationFormat || !Array.isArray(report.sites)) return rows;
  for (const row of report.sites) {
    if (text(row?.id)) rows.set(row.id, rows.has(row.id) ? null : row);
  }
  return rows;
}

// Only HTML observations travel across runs. The current plan must explicitly enable carry.
function resumeAudit(row, origin, prepared) {
  const audit = prepared.siteAudit;
  if (!audit.previousHtml) {
    if (audit.scope) audit.scope = { ...audit.scope, mode: 'full', urls: [...audit.build.index.seo.keys()] };
    return;
  }
  const prior = row?.verification;
  const report = prior?.site?.report;
  const match = row?.origin === origin && row.status === 'passed' &&
    prior?.format === 'saylo-deployment-verification/v1' && prior.passed === true &&
    prior.plan?.planId === prepared.approval.planId && prior.plan.sha256 === prepared.approval.sha256 &&
    prior.catalog?.passed === true && prior.catalog.report?.outcome === 'verified' &&
    prior.catalog.receiptSha256 === prepared.receipt.sha256 && prior.catalog.endpointsSha256 === prepared.endpoints.sha256 &&
    prior.site?.passed === true && report?.passed === true && report.origin === origin && report.input === 'http' &&
    report.build?.publicationApproved === true && report.build.sha256 === audit.build.sha256 &&
    report.build.expectedPages === audit.build.index.pages.size && report.coverage?.sitemapChecked === true &&
    report.coverage.html?.unverified === 0 && report.coverage.redirects?.unverified === 0;
  audit.previousHtml = match ? previousHtmlObservations(prior.htmlEvidence, audit.build, origin) : new Map();
  audit.resumeHtml = true;
}

async function verifyMatrix(sites, concurrency, requestConcurrency, share, resume) {
  const started = performance.now();
  const catalogCache = share ? createCatalogAuditCache() : undefined;
  const costs = () => catalogCache ? { catalogMetrics: { ...catalogCache.stats, durationMs: performance.now() - started } } : {};
  const approvals = await mapConcurrently(sites, concurrency, async site => {
    try { return { ...site, prepared: await readApprovedDeployment(site.values, site.origin) }; }
    catch (error) { return { ...site, rejection: rejectedDeploymentPlan(error) }; }
  });
  if (approvals.some(item => item.rejection)) {
    const skipped = approvals.map(({ id, origin, rejection }) => rejection === undefined
      ? { id, origin, status: 'skipped' }
      : { id, origin, status: 'plan-rejected', verification: rejection });
    return { passed: false, sites: skipped, ...costs() };
  }
  const acquireRequest = requestConcurrency === undefined ? undefined : createRequestLimit(requestConcurrency);
  const reports = await mapConcurrently(approvals, concurrency, async ({ id, origin, values, options, prepared }) => {
    if (resume) resumeAudit(resume.get(id), origin, prepared);
    const verification = await verifySiteDeployment(values, { ...options, acquireRequest, catalogCache }, prepared);
    const inherited = verification.site.report?.coverage?.html?.inherited ?? 0;
    return { id, origin, status: verification.passed ? 'passed' : 'failed', verification,
      ...(resume ? { htmlReused: inherited, liveChecks: true } : {}) };
  });
  return { passed: reports.every(row => row.verification.passed), sites: reports, ...costs() };
}

/**
 * @param {readonly string[]} args
 * @param {'plan-site-deployments' | 'verify-site-deployments'} command
 */
export async function runSiteDeploymentMatrixCli(args, command = 'verify-site-deployments') {
  const planning = command === 'plan-site-deployments';
  const { values } = parseArgs({ args: [...args], options: {
    matrix: { type: 'string' }, concurrency: { type: 'string' }, help: { type: 'boolean', short: 'h' },
    ...(planning ? {} : { resume: { type: 'string' }, 'share-catalog-artifacts': { type: 'boolean' }, 'request-concurrency': { type: 'string' } }),
  } });
  if (values.help) {
    console.log(`Usage: saylo-catalog-release ${command} --matrix <file.json> [--concurrency <1-32>]${planning ? '' : ' [--request-concurrency <count>] [--share-catalog-artifacts] [--resume <trusted-report.json>]'}`);
    return 0;
  }
  if (!text(values.matrix)) throw new TypeError('Supply --matrix <file.json>.');
  const concurrency = values.concurrency === undefined ? 1
    : readCatalogVerificationConcurrency(/^\d+$/.test(values.concurrency) ? Number(values.concurrency) : NaN, '--concurrency');
  const requests = values['request-concurrency'];
  const requestConcurrency = requests === undefined ? undefined
    : readDeploymentRequestConcurrency(/^\d+$/.test(requests) ? Number(requests) : NaN, '--request-concurrency');
  const filename = path.resolve(values.matrix);
  const { data, sha256: matrixSha256 } = await readEvidence(filename);
  const sites = readMatrix(data, path.dirname(filename), planning);
  let resume;
  if (values.resume !== undefined) {
    if (!text(values.resume)) throw new TypeError('--resume needs a report path.');
    try { resume = resumeIndex((await readEvidence(values.resume)).data); }
    catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
      console.error('Resume report missing or invalid. Running all checks.');
      resume = new Map();
    }
  }
  const report = planning ? await planMatrix(sites, concurrency) : await verifyMatrix(sites, concurrency, requestConcurrency, values['share-catalog-artifacts'], resume);
  console.log(JSON.stringify({ format: planning ? planningFormat : verificationFormat, matrixSha256, ...report }, null, 2));
  return report.passed ? 0 : 1;
}
