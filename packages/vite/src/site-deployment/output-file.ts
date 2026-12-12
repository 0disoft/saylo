import { realpath } from 'node:fs/promises';
import path from 'node:path';

/** The directory is the canonical root chosen by the caller. */
export async function resolveOutputFile(directory: string, file: string, label: string) {
  const filename = await realpath(file);
  const relative = path.relative(directory, filename);
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative))
    throw new Error(`${label} must resolve inside the build output directory.`);
  return filename;
}
