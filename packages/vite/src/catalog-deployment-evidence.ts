import { deploymentTargetsDocument, readDeploymentTargets } from './catalog-deployment-targets.js';
import type { CatalogDeploymentTarget, CatalogDeploymentTargets } from './catalog-deployment-targets.js';
import { assertPointer, assertPromotionManifest } from './catalog-promotion-pointer.js';
import type { CatalogPromotionReceipt, CatalogRolloutReceipt } from './catalog-promotion.js';
import { releaseManifestDigest, SHA256 } from './catalog-release-layout.js';
import { readTransitionContractIds, validateCatalogTransitionReceipt } from './catalog-transition-plan.js';
import type { CatalogTransitionReceipt } from './catalog-transition-plan.js';

export type CatalogDeploymentReceipt = CatalogPromotionReceipt | CatalogRolloutReceipt | CatalogTransitionReceipt;

export interface CatalogDeploymentExpectation {
  readonly manifest: string;
  readonly releaseId: string;
  readonly pointerRevision: string;
  readonly contractIds?: readonly string[];
}

function receiptExpected(receipt: CatalogDeploymentReceipt): CatalogDeploymentExpectation {
  let manifest: string;
  let contractIds: readonly string[] | undefined;
  if (receipt?.format === 'saylo-catalog-transition-receipt/v1') {
    const verified = validateCatalogTransitionReceipt(receipt, receipt.plan?.store);
    manifest = verified.plan.manifest;
    contractIds = verified.plan.targetContractIds;
  } else {
    const { plan, current, format } = receipt ?? {};
    if (format === 'saylo-catalog-promotion-receipt/v1' && plan?.format === 'saylo-catalog-promotion/v1') {
      if (typeof plan.contract !== 'string' || !SHA256.test(plan.contract)) throw new TypeError('Invalid promotion receipt contract.');
    } else if (format === 'saylo-catalog-rollout-receipt/v1' && plan?.format === 'saylo-catalog-rollout/v1') {
      contractIds = readTransitionContractIds(plan.contractIds, 'Receipt contractIds');
    } else throw new TypeError('Expected an applied catalog promotion, rollout or transition receipt.');
    if (typeof plan.store !== 'string' || !plan.store.trim()) throw new TypeError('Invalid receipt store.');
    assertPointer(plan.expected);
    assertPointer(current);
    assertPromotionManifest(plan.manifest);
    if (current.manifest !== plan.manifest) throw new TypeError('Catalog receipt does not match its applied root.');
    manifest = plan.manifest;
  }
  return { manifest, releaseId: releaseManifestDigest(manifest)!, pointerRevision: receipt.current.revision!,
    ...(contractIds ? { contractIds } : {}) };
}

export function readCatalogDeploymentEvidence(receipt: CatalogDeploymentReceipt, input: CatalogDeploymentTargets) {
  const expected = receiptExpected(receipt);
  return { expected, targets: readDeploymentTargets(input, expected.contractIds) };
}

/** Validate receipt and targets and describe the expected deployment without contacting its endpoints. */
export function describeCatalogDeployment(receipt: CatalogDeploymentReceipt, input: CatalogDeploymentTargets):
  { readonly expected: CatalogDeploymentExpectation; readonly targets: readonly CatalogDeploymentTarget[] } {
  const { expected, targets } = readCatalogDeploymentEvidence(receipt, input);
  return { expected, targets: deploymentTargetsDocument(targets).targets };
}
