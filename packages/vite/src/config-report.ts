import { randomUUID } from 'node:crypto';
import { lstat, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describeProjectSettings, detailedViteConfigReportFormat, viteConfigReportFile, viteConfigReportFormat } from '@0disoft/saylo-typegen/config';
import type { SayloProjectConfig } from '@0disoft/saylo-typegen/config';
import type { describeProjectSettingSources } from '@0disoft/saylo-typegen/config';

export async function writeViteConfigReport(root: string, command: 'serve' | 'build', settings: SayloProjectConfig,
  sources?: ReturnType<typeof describeProjectSettingSources<'vite-option'>>) {
  const filename = path.join(root, viteConfigReportFile);
  const source = JSON.stringify({ format: sources ? detailedViteConfigReportFormat : viteConfigReportFormat,
    command, settings: describeProjectSettings(settings, root), ...(sources ? { sources } : {}) }, null, 2) + '\n';
  const existing = await lstat(filename).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (existing) {
    if (!existing.isFile()) throw new Error(`[saylo] ${viteConfigReportFile} must be a regular file.`);
    const previous = await readFile(filename, 'utf8');
    if (previous === source) return;
    let format: unknown;
    try { format = JSON.parse(previous)?.format; } catch { /* Preserve files not written by Saylo. */ }
    if (format !== viteConfigReportFormat && format !== detailedViteConfigReportFormat)
      throw new Error(`[saylo] ${viteConfigReportFile} is already used by another file.`);
  }
  const temporary = `${filename}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, source, { flag: 'wx', mode: 0o600 });
    await rename(temporary, filename);
  } finally {
    await rm(temporary, { force: true });
  }
}
