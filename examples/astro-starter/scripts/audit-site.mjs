import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { auditOptions, auditSite as auditOutput } from '@0disoft/saylo-vite/site-deployment';
import { articleAds, siteOrigin } from './site-config.mjs';

const outDir = fileURLToPath(new URL('../dist/', import.meta.url));

export function auditSite(values, env = process.env, prepared) {
  return auditOutput(values, { readOrigin: () => siteOrigin(env.SAYLO_SITE_URL), outDir, adsConfig: () => articleAds(env) }, prepared);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: auditOptions });
  const report = await auditSite(values);
  console.log(JSON.stringify(report, null, 2));
  if (values.strict && !report.passed) process.exitCode = 1;
}
