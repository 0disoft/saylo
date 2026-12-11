import { createHash } from 'node:crypto';
import { CONTRACT_FORMAT } from './catalog-release.js';
import type { CatalogReleaseContract } from './catalog-release.js';
import { catalogContractIdentity } from './catalog-revision-document.js';

const digest = (text: string) => createHash('sha256').update(text).digest('hex');

function assertIdentityFields(contract: CatalogReleaseContract) {
  if (contract?.format !== CONTRACT_FORMAT || typeof contract.requireCompleteTranslations !== 'boolean' ||
      typeof contract.requireReviewedTranslations !== 'boolean') throw new TypeError('Invalid app catalog contract.');
}

export function getPromotionContractId(contract: CatalogReleaseContract): string {
  assertIdentityFields(contract);
  return digest(JSON.stringify([contract.format, contract.baseLocale, contract.initialLocale, contract.locales,
    contract.schemas, contract.selectedKeys, contract.requireCompleteTranslations, contract.requireReviewedTranslations,
    contract.checkLocales, ...(contract.messageProject ? [contract.messageProject] : [])]));
}

/** Return the ID of this app contract as encoded in a v3 release root. */
export function getCatalogRevisionContractId(contract: CatalogReleaseContract): string {
  assertIdentityFields(contract);
  return digest(catalogContractIdentity(contract));
}
