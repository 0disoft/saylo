export type CatalogReleaseFormat = 'v1' | 'v2' | 'v3';

export const releasesDirectory = 'releases';
export const sharedBlobsDirectory = 'blobs';
export const releaseManifestName = 'manifest.json';

const sha256Pattern = '[a-f0-9]{64}';
export const SHA256 = new RegExp(`^${sha256Pattern}$`);
const manifestAddress = new RegExp(`(?:^|/)(${sha256Pattern})/manifest\\.json$`);
const artifactAddress = new RegExp(`^(?:${releasesDirectory}/${sha256Pattern}/(?:manifest|${sha256Pattern})|${sharedBlobsDirectory}/${sha256Pattern})\\.json$`);

export const releaseDirectoryPath = (releaseId: string) => `${releasesDirectory}/${releaseId}/`;
export const releaseManifestPath = (releaseId: string) => releaseDirectoryPath(releaseId) + releaseManifestName;
export const releaseManifestDigest = (pathname: string) => manifestAddress.exec(pathname)?.[1];
export const isReleaseArtifactPath = (pathname: string) => artifactAddress.test(pathname);

/** V1 catalogs may be addressed relative to a manifest or to the store root. */
export function catalogArtifactPath(format: CatalogReleaseFormat, sha256: string, directory = '') {
  const prefix = format !== 'v1' ? `${sharedBlobsDirectory}/` : directory;
  return `${prefix}${sha256}.json`;
}

export function catalogArtifactUrl(format: CatalogReleaseFormat, sha256: string, manifest: URL) {
  const base = format !== 'v1' ? new URL('../../', manifest) : manifest;
  return new URL(catalogArtifactPath(format, sha256), base);
}
