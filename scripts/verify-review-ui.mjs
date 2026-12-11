import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startReviewServer } from '../packages/typegen/dist/review-server.js';
import { inspectCatalogs } from '../packages/typegen/dist/catalog-files.js';
import { createReviewBaseline } from '../packages/typegen/dist/catalog-review.js';

if (!process.argv[2]) throw new Error('Supply the path to a Playwright module.');
const repository = fileURLToPath(new URL('..', import.meta.url));
const parent = path.join(repository, '.release');
await mkdir(parent, { recursive: true });
const root = await mkdtemp(path.join(parent, 'review-ui-'));
let server, browser;
try {
  const localesDir = path.join(root, 'locales');
  for (const locale of ['en', 'ko']) await mkdir(path.join(localesDir, locale), { recursive: true });
  const sourceFile = path.join(localesDir, 'en/common.json');
  await writeFile(sourceFile, JSON.stringify({ greeting: 'Hello {name}' }));
  await writeFile(path.join(localesDir, 'ko/common.json'), '{}');
  await writeFile(path.join(localesDir, 'en/checkout.json'), '{"total":"Total"}');
  await writeFile(path.join(localesDir, 'ko/checkout.json'), '{}');
  const metadataFile = path.join(root, 'notes.json');
  await writeFile(metadataFile, JSON.stringify({ format: 'saylo-translation-metadata/v1', messages: {
    'common:greeting': { description: '<img src=x onerror="window.pwned=true"> Checkout greeting', maxLength: 40 } } }));
  const baselineFile = path.join(root, 'baseline.json'), workFile = path.join(root, 'work.json');
  const baseline = createReviewBaseline(await inspectCatalogs(localesDir), 'en');
  await writeFile(baselineFile, JSON.stringify(baseline));
  const work = { format: 'saylo-translation-work/v1', baseLocale: 'en', entries: [] };
  await writeFile(workFile, JSON.stringify(work));
  server = await startReviewServer({ localesDir, baseLocale: 'en', checkLocales: ['ko'], baseline: baselineFile }, { metadataFile, workFile });
  const { chromium } = await import(pathToFileURL(path.resolve(process.argv[2])));
  browser = await chromium.launch({ channel: process.platform === 'win32' ? 'msedge' : 'chrome', headless: true });
  const page = await browser.newPage();
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.goto(server.launchUrl);
  await page.getByRole('button', { name: /ko checkout:total/ }).waitFor();
  await page.getByRole('combobox', { name: 'Language', exact: true }).selectOption('ko');
  await page.getByRole('combobox', { name: 'Namespace', exact: true }).selectOption('common');
  await page.getByRole('button', { name: /ko checkout:total/ }).waitFor({ state: 'detached' });
  await page.getByRole('button', { name: /ko common:greeting/ }).click();
  assert.match(await page.locator('#context').textContent(), /Checkout greeting/);
  assert.equal(await page.locator('#context img').count(), 0);
  await page.locator('#draft').fill('안녕하세요 {name}');
  await page.getByRole('button', { name: 'Validate draft', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#result').textContent.includes('"blocked": false'));
  assert.deepEqual(JSON.parse(await readFile(path.join(localesDir, 'ko/common.json'), 'utf8')), {});
  await page.getByRole('button', { name: 'Save translation', exact: true }).click();
  await page.getByRole('button', { name: /ko common:greeting — REVIEW_REQUIRED/ }).click();
  assert.equal(await page.locator('#draft').inputValue(), '안녕하세요 {name}');
  await page.locator('#reviewer').fill('Browser reviewer');
  await page.getByRole('button', { name: 'Approve saved translation', exact: true }).click();
  await page.getByRole('button', { name: /ko common:greeting — approved/ }).waitFor();
  const ledger = JSON.parse(await readFile(path.join(root, '.saylo-reviews.json'), 'utf8'));
  assert.equal(ledger.entries[0].reviewer, 'Browser reviewer');

  const draft = '반갑습니다 {name}';
  const workBytes = JSON.stringify({ ...work, entries: [{ locale: 'ko', namespace: 'common', id: 'greeting', reason: 'review',
    source: 'Hello {name}', sourceHash: baseline.messages['common:greeting'],
    originalTranslation: '안녕하세요 {name}', translation: draft }] });
  await writeFile(workFile, workBytes);
  await writeFile(sourceFile, JSON.stringify({ greeting: 'Welcome {name}' }));
  await page.getByRole('combobox', { name: 'Queue', exact: true }).selectOption('conflict');
  await page.waitForFunction(() => document.querySelector('#status').textContent.startsWith('0 messages'));
  await page.getByRole('button', { name: 'Refresh catalogs', exact: true }).click();
  await page.getByRole('button', { name: /ko common:greeting — SOURCE_CHANGED/ }).click();
  assert.equal(await page.getByRole('combobox', { name: 'Namespace', exact: true }).inputValue(), 'common');
  assert.equal(await page.locator('#previous-source').textContent(), 'Hello {name}');
  assert.equal(await page.locator('#source').textContent(), 'Welcome {name}');
  assert.equal(await page.locator('#original').textContent(), '안녕하세요 {name}');
  assert.equal(await page.locator('#work-draft').textContent(), draft);
  await page.getByRole('button', { name: 'Use work-file draft' }).click();
  assert.equal(await page.locator('#draft').inputValue(), draft);
  await page.getByRole('button', { name: 'Save and resolve conflict' }).click();
  await page.waitForFunction(() => document.querySelector('#status').textContent.startsWith('0 messages'));
  assert.equal(JSON.parse(await readFile(path.join(localesDir, 'ko/common.json'), 'utf8')).greeting, draft);
  assert.equal(await readFile(workFile, 'utf8'), workBytes);
  assert.deepEqual(JSON.parse(await readFile(path.join(root, '.saylo-reviews.json'), 'utf8')), ledger);
  assert.equal(await page.evaluate(() => window.pwned), undefined);
  assert.deepEqual(errors, []);
  console.log('PASS real-browser review, guarded save, explicit approval, cached filters, disk refresh and conflict resolution');
} finally {
  await browser?.close(); await server?.close();
  assert.equal(path.dirname(root), parent); assert.ok(path.basename(root).startsWith('review-ui-'));
  await rm(root, { recursive: true, force: true });
}
