import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { articleAds, siteOrigin } from './site-config.mjs';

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

async function readAds(url, accepts) {
  const response = await fetch(url, { signal: AbortSignal.timeout(10000) });
  const contentType = response.headers.get('content-type');
  const body = response.status === 200 && accepts(contentType) ? await response.text() : undefined;
  if (body === undefined) await response.body?.cancel();
  return { url: response.url, status: response.status, contentType, body };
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
      report.finalUrl = response.url;
      report.status = response.status;
      if (response.status !== 200) issues.push({ code: 'http-status', status: response.status });
      else if (!isPlainText(response.contentType)) issues.push({ code: 'expected-text-plain' });
      else body = response.body;
    } catch (error) {
      issues.push({ code: 'request-failed', message: error.message });
    }
  } else {
    try { body = await readFile(file, { encoding: 'utf8', flag: 'r' }); }
    catch (error) {
      issues.push({ code: error.code === 'ENOENT' ? 'file-missing' : 'file-unreadable' });
    }
  }

  if (body !== undefined) Object.assign(report, checkContent(body, publisher, issues));
  report.passed = issues.length === 0;
  return report;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const { values } = parseArgs({ options: { live: { type: 'boolean' } } });
  const report = await inspectAdsTxt({
    origin: values.live ? siteOrigin(process.env.SAYLO_SITE_URL) : undefined,
    file: new URL('../public/ads.txt', import.meta.url),
    label: 'public/ads.txt',
    ads: articleAds(process.env),
  });
  console.log(JSON.stringify(report, null, 2));
  if (!report.passed) process.exitCode = 1;
}
