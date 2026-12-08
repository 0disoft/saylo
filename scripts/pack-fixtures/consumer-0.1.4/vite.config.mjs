import { fileURLToPath } from 'node:url';
import saylo, { loadProjectConfig } from '@0disoft/saylo-vite';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [saylo(loadProjectConfig(fileURLToPath(new URL('saylo.config.json', import.meta.url))))],
});
