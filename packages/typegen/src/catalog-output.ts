import { randomUUID } from 'node:crypto';
import { link, lstat, mkdir, open, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import { assertSafePath } from './catalog-io.js';
import { writeAndCloseStagedFile } from './staged-file.js';

export class CatalogOutputError extends Error {
  constructor(message: string, readonly writtenFiles: readonly string[], cause: unknown) { super(message, { cause }); }
}
export interface CatalogOutputOptions {
  readonly localesDir?: string;
  readonly protectedFiles?: readonly string[];
  readonly signal?: AbortSignal;
  /** Validate inputs after staging, immediately before the final path checks. */
  readonly beforePublish?: () => Promise<void>;
  readonly publish?: typeof link;
}
const inside = (root: string, file: string) => {
  const relative = path.relative(root, file);
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`);
};

/** Publish a complete new JSON artifact without ever replacing an existing path. */
export async function writeCatalogOutput(filename: string, value: unknown, options: CatalogOutputOptions): Promise<readonly string[]> {
  return writeArtifacts([{ filename, value, format: 'json' }], options);
}
export async function writeCatalogTextOutput(filename: string, source: string, options: CatalogOutputOptions,
  format: 'po' | 'xliff' = 'po'): Promise<readonly string[]> {
  return writeArtifacts([{ filename, value: source, format }], options);
}

export function writeXliffExchangeOutput(filename: string, source: string, checkpointFile: string, checkpoint: unknown,
  options: CatalogOutputOptions): Promise<readonly string[]> {
  return writeArtifacts([{ filename: checkpointFile, value: checkpoint, format: 'json' }, { filename, value: source, format: 'xliff' }],
    options);
}

export interface CatalogArtifact {
  readonly filename: string;
  readonly value: unknown;
  readonly format: 'json' | 'po' | 'xliff';
}

async function newOutputPath(filename: string, options: CatalogOutputOptions) {
  const target = path.resolve(filename), directory = path.dirname(target), parent = await realpath(directory);
  if (path.relative(directory, parent)) throw new Error('Output parent must be an existing, non-symlink directory.');
  if (options.localesDir !== undefined) {
    const locales = await realpath(options.localesDir);
    if (inside(locales, target) || inside(path.resolve(options.localesDir), target))
      throw new Error('Output must be outside the locales directory.');
  }
  if (options.protectedFiles?.some(file => !path.relative(path.resolve(file), target)))
    throw new Error('Output must not replace an input file.');
  assertSafePath(parent, target);
  try { await lstat(target); throw new Error(`Output already exists: ${target}`); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  return { parent, target };
}

async function outputPath(filename: string, format: CatalogArtifact['format'], options: CatalogOutputOptions) {
  const extension = format === 'xliff' ? '.xlf or .xliff' : `.${format}`;
  if (!(format === 'xliff' ? /\.(?:xlf|xliff)$/i.test(filename) : filename.endsWith(extension)))
    throw new Error(`--out-file must name a new ${extension} file.`);
  return newOutputPath(filename, options);
}

export function catalogArtifactSource({ value, format }: CatalogArtifact): string {
  const source = format === 'json' ? JSON.stringify(value, null, 2) : value;
  if (typeof source !== 'string') throw new Error('Output must be JSON serializable or text.');
  return source.endsWith('\n') ? source : source + '\n';
}

/** Reserve a new directory exclusively and publish its artifacts in the supplied order. */
export async function writeCatalogOutputDirectory(directory: string, artifacts: readonly CatalogArtifact[],
  options: CatalogOutputOptions): Promise<readonly string[]> {
  if (artifacts.some(({ filename }) => !filename || /[\\/]/.test(filename) || filename === '.' || filename === '..'))
    throw new TypeError('Directory outputs require simple filenames.');
  const { parent, target } = await newOutputPath(directory, options);
  options.signal?.throwIfAborted();
  assertSafePath(parent, target);
  await mkdir(target);
  return writeArtifacts(artifacts.map(artifact => ({ ...artifact, filename: path.join(target, artifact.filename) })), options);
}

async function writeArtifacts(artifacts: readonly CatalogArtifact[], options: CatalogOutputOptions): Promise<readonly string[]> {
  const writtenFiles: string[] = [];
  const staged: { parent: string; target: string; temp: string }[] = [];
  let failure: unknown, failed = false;
  const cleanupErrors: unknown[] = [];
  try {
    options.signal?.throwIfAborted();
    const outputs = await Promise.all(artifacts.map(async artifact => ({
      ...await outputPath(artifact.filename, artifact.format, options), source: catalogArtifactSource(artifact),
    })));
    for (const { parent, target, source } of outputs) {
      options.signal?.throwIfAborted();
      const temp = path.join(parent, `.${path.basename(target)}.saylo-output-${randomUUID()}.tmp`);
      const handle = await open(temp, 'wx', 0o666);
      staged.push({ parent, target, temp });
      await writeAndCloseStagedFile(handle, 'Output staging and handle cleanup failed', () => {
        options.signal?.throwIfAborted();
        return handle.writeFile(source);
      });
    }
    options.signal?.throwIfAborted();
    await options.beforePublish?.();
    for (const { parent, target, temp } of staged) {
      options.signal?.throwIfAborted();
      assertSafePath(parent, temp); assertSafePath(parent, target);
      // Same-directory hard link creates the final name exclusively.
      await (options.publish ?? link)(temp, target);
      writtenFiles.push(target);
    }
  } catch (error) { failed = true; failure = error; }
  for (const { temp } of staged) {
    try { await rm(temp); } catch (error) { cleanupErrors.push(error); }
  }
  if (failed || cleanupErrors.length) {
    const cause = cleanupErrors.length ? new AggregateError([...(failed ? [failure] : []), ...cleanupErrors], 'Output cleanup failed') : failure;
    throw new CatalogOutputError(`Catalog output failed: ${failure instanceof Error ? failure.message : 'Resource cleanup failed'}`, writtenFiles, cause);
  }
  return writtenFiles;
}
