import assert from 'node:assert/strict';
import { parseCatalog } from '@0disoft/saylo-core';
import { compileMessages, bundleSource, createMessageRuntime, digest } from '@0disoft/saylo-core/v2';
import { createVerificationSession, routeEvidence } from '@0disoft/saylo-vite/v2';

const keys = Array.from({ length: 8 }, (_, i) => 'item' + i);
const registry = { format: 'saylo-message-registry/v2', projectId: digest('demo'),
  entries: keys.map(key => ({ key: 'news:' + key, messageId: digest(key) })) };
const catalogs = ['en', 'fr'].map(locale => parseCatalog(JSON.stringify(
  Object.fromEntries(keys.map(key => [key, locale + ' ' + key]))), { locale, namespace: 'news' }));
const { bundle, contract, refs } = compileMessages(registry, 'en', catalogs);
const selected = [refs['news:item0']];
const client = routeEvidence(contract, { '/news': selected });
const app = { id: 'demo', contract, client, server: client };
const runtime = createMessageRuntime({ source: bundleSource(bundle), contract, locale: 'fr' });
const boot = (await runtime.prepare(selected)).boot();
runtime.dispose();
const pages = Array.from({ length: 1000 }, (_, i) => ({
  url: 'https://test.example/news/' + i, app, boot, route: '/news', html: 'Article ' + i,
}));
function run(shared) {
  const start = process.cpuUsage();
  const open = () => createVerificationSession(bundle, [app]);
  const session = shared && open();
  const proofs = pages.map(page => (session || open()).capture(page));
  const { user, system } = process.cpuUsage(start);
  return { proofs, cpuMs: (user + system) / 1000 };
}
const cold = run(false);
const shared = run(true);
assert.deepEqual(shared.proofs, cold.proofs);
console.log({ pages: pages.length, isolatedCpuMs: cold.cpuMs, sharedCpuMs: shared.cpuMs });
