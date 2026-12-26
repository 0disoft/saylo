/** Independent Vite entry and output directory for a client preset. */
export function clientDemoFiles(viteFile: string, framework: 'React' | 'Vue' | 'Routes', entry: string): Readonly<Record<string, string>> {
  return {
    'saylo.html': `<!doctype html>
<html lang="en"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Saylo ${framework} demo</title></head><body><div id="saylo-demo"></div>
<script type="module" src="/src/saylo/${entry}"></script></body></html>
`,
    'saylo.demo.config.mjs': `import { fileURLToPath } from 'node:url';
import { mergeConfig } from 'vite';
import app from ${JSON.stringify('./' + viteFile)};

export default mergeConfig(app, { build: { outDir: 'dist-saylo-demo',
  rolldownOptions: { input: fileURLToPath(new URL('./saylo.html', import.meta.url)) } } });
`,
  };
}
