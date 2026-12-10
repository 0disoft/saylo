import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { verifyCatalogDeployment } from '@0disoft/saylo-vite/catalog-promotion';
import { auditSite } from './audit-site.mjs';

const { values } = parseArgs({ options: { build: { type: 'string' }, receipt: { type: 'string' },
  endpoints: { type: 'string' }, ads: { type: 'boolean' } } });
if (!values.build || !values.receipt || !values.endpoints)
  throw new Error('Supply --build <deployment-build.json>, --receipt <applied.json> and --endpoints <targets.json>.');

async function readEvidence(file) {
  const bytes = await readFile(file);
  return { data: JSON.parse(bytes.toString('utf8')), sha256: createHash('sha256').update(bytes).digest('hex') };
}

async function auditCatalog() {
  const [receipt, endpoints] = await Promise.all([readEvidence(values.receipt), readEvidence(values.endpoints)]);
  const report = await verifyCatalogDeployment(receipt.data, endpoints.data);
  return { receiptSha256: receipt.sha256, endpointsSha256: endpoints.sha256, report };
}

function result(settled, passed) {
  return settled.status === 'fulfilled'
    ? { passed: passed(settled.value), ...settled.value }
    : { passed: false, error: settled.reason instanceof Error ? settled.reason.message : String(settled.reason) };
}

const [siteCheck, catalogCheck] = await Promise.allSettled([
  auditSite({ live: true, 'build-evidence': values.build, ads: values.ads }).then(report => ({ report })),
  auditCatalog(),
]);
const site = result(siteCheck, ({ report }) => report.passed);
const catalog = result(catalogCheck, ({ report }) => report.outcome === 'verified');
const passed = site.passed && catalog.passed;
console.log(JSON.stringify({ format: 'saylo-deployment-verification/v1', passed, site, catalog }, null, 2));
if (!passed) process.exitCode = 1;
