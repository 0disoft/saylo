import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { packageIds } from './release-check.mjs';

export async function readVerifiedTarballs(directory, expectedVersion) {
  const manifest = await readFile(path.join(directory, 'manifest.json'));
  const packs = JSON.parse(manifest);
  assert.ok(Array.isArray(packs), 'Tarball manifest must be an array.');
  assert.deepEqual(packs.map(pack => pack.name).sort(), packageIds.map(id => `@0disoft/saylo-${id}`).sort(),
    'Tarball manifest must contain exactly the current public packages.');
  const version = packs[0].version;
  assert.match(version, /^\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)\.\d+)?$/, 'Invalid tarball version.');
  if (expectedVersion !== undefined) assert.equal(version, expectedVersion, 'Tarballs must use the requested release version.');
  const verified = [];
  for (const pack of packs) {
    assert.equal(pack.version, version, 'Tarballs must share one version.');
    const filename = `${pack.name.slice(1).replace('/', '-')}-${version}.tgz`;
    assert.equal(pack.filename, filename, 'Unexpected tarball filename.');
    const file = path.join(directory, filename);
    assert.ok((await lstat(file)).isFile(), `${filename}: expected a regular tarball file.`);
    const bytes = await readFile(file);
    assert.equal(pack.integrity, `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
      `${filename}: tarball integrity differs from manifest.`);
    verified.push({ filename, bytes });
  }
  return { packs, manifest, files: verified };
}

// Consume the exact validated bytes instead of creating a second pack from source.
export async function copyVerifiedTarballs(directory, destination, expectedManifestSha256, names) {
  const { packs, files, manifest } = await readVerifiedTarballs(directory);
  if (expectedManifestSha256 !== undefined)
    assert.equal(createHash('sha256').update(manifest).digest('hex'), expectedManifestSha256,
      'Tarball manifest differs from the requested artifact set.');
  // Do not copy a partial set if a later artifact fails verification.
  const selected = names ? packs.filter(pack => names.includes(pack.name)) : packs;
  const filenames = new Set(selected.map(pack => pack.filename));
  for (const { filename, bytes } of files) {
    if (filenames.has(filename)) await writeFile(path.join(destination, filename), bytes, { flag: 'wx' });
  }
  return selected;
}
