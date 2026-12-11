export const htmlEvidencePolicy = Object.freeze({
  format: 'saylo-html-verification-evidence/v1',
  maxAgeMs: 7 * 24 * 60 * 60 * 1000,
});

export function previousHtmlObservations(evidence, build, origin) {
  const observations = new Map();
  if (evidence?.format !== htmlEvidencePolicy.format || evidence.origin !== origin ||
      evidence.buildSha256 !== build.sha256 || !Array.isArray(evidence.pages)) return observations;

  const seen = new Set();
  for (const row of evidence.pages) {
    const url = row?.url;
    if (!build.index.seo.has(url)) continue;
    if (seen.has(url)) {
      observations.delete(url);
      continue;
    }
    seen.add(url);
    const expected = build.index.htmlByPath.get(new URL(url).pathname);
    if (row.htmlSha256 === expected && Number.isSafeInteger(row.verifiedAt) && row.verifiedAt >= 0) {
      observations.set(url, { url, htmlSha256: expected, verifiedAt: row.verifiedAt });
    }
  }
  return observations;
}

export function selectHtmlObservations(expected, htmlByPath, required, previous, now) {
  const urls = [], inherited = new Map();
  for (const url of expected.keys()) {
    const row = previous.get(url);
    if (!required.has(url) && row && row.htmlSha256 === htmlByPath.get(new URL(url).pathname) &&
        row.verifiedAt <= now && now - row.verifiedAt < htmlEvidencePolicy.maxAgeMs) {
      inherited.set(url, row);
    } else urls.push(url);
  }
  return { urls, inherited };
}
