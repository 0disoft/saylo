import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'astro';

const root = fileURLToPath(new URL('../', import.meta.url));
if (process.argv[2] === '--strict') {
  await build({ root, vite: { define: { 'import.meta.env.SAYLO_STRICT_PUBLICATION': 'true' } } });
} else {
  // The report builds in a temporary directory and leaves the deployment index alone.
  delete process.env.SAYLO_SITE_INDEX;
  delete process.env.SAYLO_ROUTE_INDEX;
  delete process.env.SAYLO_DEPLOYMENT_EVIDENCE;
  const directory = await mkdtemp(join(tmpdir(), 'saylo-publication-'));
  const filename = '__saylo-publication-report.json';
  try {
    await build({
      root,
      outDir: directory,
      logLevel: 'silent',
      integrations: [{
        name: 'saylo-publication-report',
        hooks: {
          'astro:config:setup': ({ injectRoute }) => injectRoute({
            pattern: `/${filename}`,
            entrypoint: new URL('../src/publication-report.ts', import.meta.url),
            prerender: true,
          }),
        },
      }],
    });
    console.log(JSON.stringify(JSON.parse(await readFile(join(directory, filename), 'utf8')), null, 2));
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}
