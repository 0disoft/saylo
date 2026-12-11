import { prepareDeploymentPlan as preparePlan } from '@0disoft/saylo-vite/site-deployment';
import { siteOrigin } from './site-config.mjs';

export async function prepareDeploymentPlan(values, env = process.env) {
  return preparePlan(values, siteOrigin(env.SAYLO_SITE_URL));
}
