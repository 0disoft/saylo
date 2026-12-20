import { readFile } from 'node:fs/promises';

export async function readMigrationSource(file: string, signal?: AbortSignal): Promise<string> {
  const bytes = await readFile(file, signal ? { signal } : undefined);
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
}
