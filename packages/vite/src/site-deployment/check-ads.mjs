import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveOutputFile } from './output-file.js';
import { createAuditReader } from './audit-http.mjs';

const domain = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i;
const variable = /^([a-z][a-z0-9_]*)\s*=\s*(\S.*)$/i;

function checkContent(text, expectedPublisher, issues) {
  const sellers = [];
  let referrals = 0;
  for (const [index, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.split('#', 1)[0].trim();
    if (!line) continue;
    const setting = variable.exec(line);
    if (setting) {
      const key = setting[1].toUpperCase();
      if (key === 'SUBDOMAIN' || key === 'INVENTORYPARTNERDOMAIN') {
        if (domain.test(setting[2])) referrals++;
        else issues.push({ code: 'invalid-referral', line: index + 1 });
      }
      continue;
    }
    const fields = line.split(',').map(value => value.trim());
    const [system, account, relationship, authority] = fields;
    if (fields.length < 3 || fields.length > 4 || !domain.test(system) || !account ||
        !['DIRECT', 'RESELLER'].includes(relationship.toUpperCase()) || authority === '') {
      issues.push({ code: 'invalid-seller-record', line: index + 1 });
      continue;
    }
    sellers.push({ system: system.toLowerCase(), account, relationship: relationship.toUpperCase() });
  }
  if (!sellers.length && !referrals) issues.push({ code: 'no-sellers-or-referrals' });
  if (expectedPublisher && !sellers.some(seller => seller.system === 'google.com' &&
    seller.account === expectedPublisher && seller.relationship === 'DIRECT')) {
    issues.push({ code: 'adsense-direct-record-missing', publisher: expectedPublisher });
  }
  return { sellers: sellers.length, referrals };
}

const isPlainText = value => value?.split(';')[0].trim().toLowerCase() === 'text/plain';

function readAds(url, accepts, options) {
  const maxResponseBytes = 8 * 1024 * 1024;
  const reader = createAuditReader({
    maxRequests: 21,
    maxDurationMs: 10_000,
    maxResponseBytes,
    maxTotalBytes: maxResponseBytes,
  });
  return reader.read(url, accepts, options);
}

export async function inspectAdsTxt({ origin, file, label, ads, readHttp = readAds }) {
  const publisher = ads?.provider === 'adsense' ? ads.client.slice(3) : undefined;
  const url = origin ? new URL('/ads.txt', origin).href : undefined;
  const issues = [];
  const report = { format: 'saylo-ads-check/v1', source: url ?? label, issues };
  let body;

  if (url) {
    try {
      const response = await readHttp(url, isPlainText, { followRedirects: true });
      const finalUrl = new URL(response.url);
      report.finalUrl = finalUrl.origin + finalUrl.pathname;
      report.status = response.status;
      if (response.status !== 200) issues.push({ code: 'http-status', status: response.status });
      else if (!isPlainText(response.contentType)) issues.push({ code: 'expected-text-plain' });
      else body = response.body;
    } catch (error) {
      issues.push({ code: 'request-failed', message: error.message });
    }
  } else {
    try {
      const source = file instanceof URL ? fileURLToPath(file) : file;
      const filename = typeof source === 'string'
        ? await resolveOutputFile(await realpath(path.dirname(source)), source, 'ads.txt') : source;
      body = await readFile(filename, { encoding: 'utf8', flag: 'r' });
    } catch (error) {
      issues.push({ code: error.code === 'ENOENT' ? 'file-missing' : 'file-unreadable' });
    }
  }

  if (body !== undefined) Object.assign(report, checkContent(body, publisher, issues));
  report.passed = issues.length === 0;
  return report;
}
