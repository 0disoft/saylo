import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { inspectAdsTxt } from '@0disoft/saylo-vite/site-deployment';
import { articleAds, siteOrigin } from './site-config.mjs';

export { inspectAdsTxt };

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
