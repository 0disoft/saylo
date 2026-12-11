import { runSiteDeploymentCli } from '@0disoft/saylo-vite/site-deployment';
import { articleAds, siteOrigin } from './site-config.mjs';

process.exitCode = await runSiteDeploymentCli(process.argv.slice(2), {
  readOrigin: () => siteOrigin(process.env.SAYLO_SITE_URL),
  adsConfig: () => articleAds(process.env),
});
