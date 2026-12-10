import { defineNitroPlugin } from 'nitropack/runtime';

export default defineNitroPlugin(nitro => {
  nitro.hooks.hook('render:response', (response, { event }) => {
    const boot = event.context.sayloAuditBoot;
    if (!boot || (response.statusCode ?? 200) !== 200) return;
    response.body = JSON.stringify(boot);
    response.headers['content-type'] = 'application/json; charset=utf-8';
    response.headers['cache-control'] = 'no-store';
  });
});
