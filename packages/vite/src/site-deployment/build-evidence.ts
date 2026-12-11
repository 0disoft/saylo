import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { assertPassingPublicationReport, sha256 } from './deployment-evidence.mjs';
import { readRouteIndex } from './route-plan.mjs';
import { siteOrigin } from './site-origin.mjs';

type RouteIndex = { readonly pages: readonly { readonly url: string }[] };
type FingerprintedIndex<Index extends RouteIndex> = Omit<Index, 'pages'> & {
  pages: (Omit<Index['pages'][number], 'htmlSha256'> & { htmlSha256: string })[];
};

interface BuiltRouteIndexOptions<Index extends RouteIndex> {
  readonly origin: string;
  readonly routeIndex: Index;
  readonly outputDirectory: string | URL;
}

/** Fingerprint the directory-index HTML for each page of a v1 route index. */
export async function fingerprintRouteIndex<Index extends RouteIndex>(
  { origin, routeIndex, outputDirectory }: BuiltRouteIndexOptions<Index>,
): Promise<FingerprintedIndex<Index>> {
  readRouteIndex(routeIndex, siteOrigin(origin));
  const directory = await realpath(outputDirectory);
  const sourcePages: readonly Index['pages'][number][] = routeIndex.pages;
  const pages = [];
  const batchSize = 16;
  for (let start = 0; start < sourcePages.length; start += batchSize) {
    const batch = await Promise.all(sourcePages.slice(start, start + batchSize).map(async page => {
      const pathname = decodeURIComponent(new URL(page.url).pathname);
      const filename = await realpath(path.join(directory, pathname, 'index.html'));
      const relative = path.relative(directory, filename);
      if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative))
        throw new Error(`Built HTML for ${page.url} must resolve inside the build output directory.`);
      return { ...page, htmlSha256: sha256(await readFile(filename)) };
    }));
    pages.push(...batch);
  }
  return { ...routeIndex, pages };
}

/** Create the v1 build evidence consumed by verify-site-deployment. */
export async function createDeploymentBuildEvidence<Index extends RouteIndex, Publication>(
  { publication, ...options }: BuiltRouteIndexOptions<Index> & { readonly publication: Publication },
) {
  assertPassingPublicationReport(publication);
  const routeIndex = await fingerprintRouteIndex(options);
  return { format: 'saylo-deployment-build/v1' as const, publication, routeIndex };
}
