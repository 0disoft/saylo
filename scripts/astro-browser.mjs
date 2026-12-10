import assert from 'node:assert/strict';
import { once } from 'node:events';
import { access, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const contentTypes = { '.html': 'text/html', '.txt': 'text/plain', '.xml': 'application/xml',
  '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' };

export async function withAstroOutput(directory, verify) {
  const dist = path.resolve(directory, 'dist');
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, 'http://localhost');
      const file = path.resolve(dist, '.' + decodeURIComponent(url.pathname) + (url.pathname.endsWith('/') ? 'index.html' : ''));
      if (!file.startsWith(dist + path.sep)) {
        response.writeHead(404).end();
        return;
      }
      const body = await readFile(file);
      response.writeHead(200, { 'content-type': contentTypes[path.extname(file)] ?? 'application/octet-stream' }).end(body);
    } catch {
      response.writeHead(404).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try { return await verify(`http://127.0.0.1:${server.address().port}`, server); }
  finally { await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
}

const unit = '[data-saylo-ad-slot]';
const google = 'https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js';

async function browserExecutable(explicit) {
  const candidates = explicit ? [explicit] : process.env.CHROME_BIN ? [process.env.CHROME_BIN] :
    process.platform === 'win32' ? [
      path.join(process.env.ProgramFiles ?? 'C:/Program Files', 'Google/Chrome/Application/chrome.exe'),
      path.join(process.env['ProgramFiles(x86)'] ?? 'C:/Program Files (x86)', 'Microsoft/Edge/Application/msedge.exe'),
    ] : ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome',
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'];
  for (const file of candidates) {
    try { await access(file); return path.resolve(file); } catch {}
  }
  throw new Error('No installed Chromium browser found. Pass --browser <executable>.');
}

export async function verifyAstroBrowser({ directory, origin, enArticle, koArticle, browser, maxShift, maxCatalogBytes }) {
  const { chromium } = await import(pathToFileURL(path.join(directory, 'node_modules/playwright-core/index.mjs')).href);
  const instance = await chromium.launch({ executablePath: await browserExecutable(browser) });
  const results = [];
  try {
    for (const profile of [{ width: 390, height: 900, slot: [250, 250] }, { width: 1280, height: 960, slot: [468, 60] }]) {
      const context = await instance.newContext({ viewport: { width: profile.width, height: profile.height } });
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      let gate = Promise.withResolvers();
      let loads = 0;
      await context.route('**/*', async route => {
        const url = new URL(route.request().url());
        if (url.origin === origin) return route.continue();
        if (url.origin + url.pathname !== google) return route.abort();
        loads++;
        await gate.promise;
        // Model a late creative with the contracted size, without contacting the ad network.
        return route.fulfill({ contentType: 'text/javascript', body: `
function fill() {
  const slot = document.querySelector('[data-saylo-ad-slot] ins');
  if (slot && window.adsbygoogle?.length === 1) {
    const creative = document.createElement('div');
    creative.style.cssText = 'width:' + ${profile.slot[0]} + 'px;height:' + ${profile.slot[1]} + 'px;background:#ddd';
    creative.textContent = 'Local ad fixture';
    slot.append(creative);
    slot.dataset.mockFilled = 'true';
  }
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', fill, { once: true });
else fill();
` });
      });
      await context.addInitScript(() => {
        window.sayloShift = [];
        window.sayloShiftObserver = new PerformanceObserver(list => window.sayloShift.push(...list.getEntries()));
        window.sayloShiftObserver.observe({ type: 'layout-shift', buffered: true });
      });
      const geometry = () => {
        const box = document.querySelector('[data-saylo-ad-slot]').getBoundingClientRect();
        return { slot: [box.width, box.height], top: document.querySelector('#saylo-shift-probe').getBoundingClientRect().top };
      };
      try {
        await page.goto(origin + enArticle, { waitUntil: 'domcontentloaded' });
        await page.locator(unit).evaluate(element => {
          const probe = document.createElement('div');
          probe.id = 'saylo-shift-probe';
          probe.textContent = 'Layout measurement probe';
          element.after(probe);
        });
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        const before = await page.evaluate(geometry);
        assert.deepEqual(before.slot, profile.slot, 'Expected the slot size to be reserved before the creative loads.');
        assert.ok(before.top < profile.height, 'The following content must be visible for the layout regression sample.');
        const start = await page.evaluate(() => performance.now());
        gate.resolve();
        await page.locator('[data-mock-filled]').waitFor();
        await page.waitForLoadState('networkidle');
        const initialCatalogBytesUpperBound = await page.evaluate(start => performance.getEntriesByType('resource')
          .filter(entry => {
            const url = new URL(entry.name);
            return entry.startTime <= start && url.origin === location.origin &&
              (['script', 'fetch', 'xmlhttprequest'].includes(entry.initiatorType) || /\.(?:[cm]?js|json)$/i.test(url.pathname));
          })
          .reduce((bytes, entry) => bytes + entry.encodedBodySize, 0), start);
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        const layoutShift = await page.evaluate(start => [...window.sayloShift, ...window.sayloShiftObserver.takeRecords()]
          .filter(entry => entry.startTime >= start && !entry.hadRecentInput).reduce((score, entry) => score + entry.value, 0), start);
        assert.deepEqual(await page.evaluate(geometry), before, 'Late fill changed the slot or shifted following content.');
        assert.equal(loads, 1);
        assert.ok(layoutShift <= maxShift, `Late-fill layout shift ${layoutShift} exceeds ${maxShift}.`);
        assert.ok(initialCatalogBytesUpperBound <= maxCatalogBytes, `Initial first-party script/data ${initialCatalogBytesUpperBound} bytes exceeds ${maxCatalogBytes}.`);

        gate = Promise.withResolvers();
        gate.resolve();
        await page.locator('nav a[hreflang=ko]').click();
        await page.waitForURL(origin + new URL(koArticle, origin).pathname);
        await page.locator('[data-mock-filled]').waitFor();
        assert.equal(await page.locator('html').getAttribute('lang'), 'ko');
        assert.equal(await page.locator('head script[src*="adsbygoogle.js"]').count(), 1);
        assert.equal(loads, 2);
        assert.deepEqual(errors, []);
        results.push({ viewport: [profile.width, profile.height], slot: profile.slot, layoutShift, initialCatalogBytesUpperBound,
          adLoadsAcrossLocales: loads });
      } finally {
        gate.resolve();
        await context.close();
      }
    }
  } finally { await instance.close(); }
  console.log('[astro-browser] ' + JSON.stringify({ maxShift, maxCatalogBytes, results }));
}
