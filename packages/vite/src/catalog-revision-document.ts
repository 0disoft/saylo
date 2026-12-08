import { CatalogLoadError } from '@0disoft/saylo-core/runtime';
import { SHA256 } from './catalog-release-layout.js';
import type { CatalogReleaseContract } from './catalog-release.js';

export const revisionFormat = 'saylo-catalog-release-v3';
export const namespaceFormat = 'saylo-catalog-namespace/v1';

interface NamespaceReference {
  readonly namespace: string;
  readonly fingerprint: string;
  readonly sha256: string;
}
export interface RevisionProfile {
  readonly contractId: string;
  readonly baseLocale: string;
  readonly locales: readonly string[];
  readonly namespaces: readonly NamespaceReference[];
}

const invalid = (message: string) => new CatalogLoadError('CATALOG_RELEASE_FORMAT', message);
const canonicalLocale = (value: unknown) => {
  if (typeof value !== 'string') return false;
  try { return Intl.getCanonicalLocales(value)[0] === value; }
  catch { return false; }
};
const namespaceName = (value: unknown) => typeof value === 'string' && value !== '' && value !== '.' && value !== '..' && !/[:/\\\x00-\x1f]/.test(value);
const hash = (value: unknown) => typeof value === 'string' && SHA256.test(value);
const unique = <T>(values: readonly T[]) => values.length === new Set(values).size;
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

export function isRevisionDocument(value: unknown): boolean {
  return record(value) && value.format === revisionFormat;
}

/** Independent of object property order; pick the fields already validated by release publication. */
export function catalogContractIdentity(contract: CatalogReleaseContract): string {
  return JSON.stringify([contract.format, contract.baseLocale, contract.initialLocale, contract.locales,
    contract.schemas.map(schema => [schema.namespace, schema.fingerprint]), contract.selectedKeys,
    contract.requireCompleteTranslations, contract.requireReviewedTranslations, contract.checkLocales ?? null, contract.messageProject ?? null]);
}

export function readRevisionProfiles(value: unknown): readonly RevisionProfile[] {
  if (!record(value) || value.format !== revisionFormat || !Array.isArray(value.profiles) || !value.profiles.length)
    throw invalid('Catalog release needs at least one app contract.');
  const profiles = value.profiles.map((profile: unknown) => {
    if (!record(profile) || !hash(profile.contractId) || !canonicalLocale(profile.baseLocale) ||
        !Array.isArray(profile.locales) || !profile.locales.every(canonicalLocale) || !profile.locales.includes(profile.baseLocale) ||
        !unique(profile.locales) || !Array.isArray(profile.namespaces) || !profile.namespaces.length ||
        !profile.namespaces.every((ref: unknown) => record(ref) && namespaceName(ref.namespace) && hash(ref.sha256) &&
          typeof ref.fingerprint === 'string' && ref.fingerprint.length > 0) ||
        !unique(profile.namespaces.map(ref => ref.namespace))) throw invalid('Invalid app contract in catalog release.');
    return profile as unknown as RevisionProfile;
  });
  if (!unique(profiles.map(profile => profile.contractId))) throw invalid('Duplicate app contract in catalog release.');
  return profiles;
}

export function readNamespaceAssets(value: unknown, profile: RevisionProfile, namespace: string): readonly { locale: string; sha256: string }[] {
  if (!record(value) || value.format !== namespaceFormat || value.namespace !== namespace || !Array.isArray(value.assets) ||
      !value.assets.every((asset: unknown) => record(asset) && typeof asset.locale === 'string' &&
        profile.locales.includes(asset.locale) && hash(asset.sha256)) ||
      !unique(value.assets.map(asset => asset.locale)) || !value.assets.some(asset => asset.locale === profile.baseLocale))
    throw invalid('Invalid namespace catalog index.');
  return value.assets;
}
