/** Crowdin documents state on a 2.0 segment and on targets in its offline workflow. */
export function crowdinSegmentState(segment: string | undefined, target: string | undefined) {
  const normalized = target === 'needs-translation' ? 'initial' : target;
  if (segment !== undefined && normalized !== undefined && segment !== normalized)
    throw new TypeError('XLIFF 2.0: Crowdin segment and target states disagree.');
  return segment ?? normalized ?? 'initial';
}

/** Crowdin can fill an untranslated target with the source on download. */
export function crowdinTranslation(translation: string | null, source: string, originalTranslation: string | null) {
  return translation === source && originalTranslation !== source ? null : translation;
}
