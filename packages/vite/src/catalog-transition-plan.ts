import { assertPointer, assertPromotionManifest } from './catalog-promotion-pointer.js';
import type { CatalogPointer } from './catalog-promotion-pointer.js';
import { SHA256 } from './catalog-release-layout.js';

export interface CatalogTransitionIntent {
  readonly phase: 'expand' | 'drain';
  readonly manifest: string;
  readonly currentContractIds: readonly string[];
  readonly targetContractIds: readonly string[];
  /** Absolute UTC time through which receipts retain both roots. */
  readonly retainUntil: string;
}

export interface CatalogTransitionPlan extends Omit<CatalogTransitionIntent, 'phase'> {
  readonly format: 'saylo-catalog-transition/v1';
  readonly store: string;
  readonly phase: CatalogTransitionIntent['phase'] | 'rollback';
  readonly expected: CatalogPointer;
  readonly liveContractIds: readonly string[];
  readonly confirmedDrainedContractIds: readonly string[];
}

export interface CatalogTransitionReceipt {
  readonly format: 'saylo-catalog-transition-receipt/v1';
  readonly plan: CatalogTransitionPlan;
  readonly current: CatalogPointer;
}

export function readCatalogTimestamp(value: unknown): number | undefined {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value)) return;
  const canonical = value.length === 20 ? value.slice(0, -1) + '.000Z' : value;
  const time = Date.parse(canonical);
  if (Number.isFinite(time) && new Date(time).toISOString() === canonical) return time;
}

export function readTransitionContractIds(value: readonly string[], label: string, allowEmpty = false): string[] {
  if (!Array.isArray(value) || (!allowEmpty && value.length === 0) ||
      !Array.from(value).every(id => typeof id === 'string' && SHA256.test(id)) || new Set(value).size !== value.length)
    throw new TypeError(label + ' must contain distinct v3 app contract IDs.');
  return [...value].sort();
}

export function requireFutureRetention(retainUntil: string) {
  if ((readCatalogTimestamp(retainUntil) ?? 0) <= Date.now())
    throw new TypeError('Catalog transition retainUntil must be a future UTC timestamp.');
}

export function validateCatalogTransitionPlan(input: CatalogTransitionPlan, store: string | undefined): CatalogTransitionPlan {
  if (!store || input?.format !== 'saylo-catalog-transition/v1' || input.store !== store)
    throw new TypeError('Expected a catalog transition plan for this store.');
  const { phase, expected, manifest, retainUntil } = input;
  if (phase !== 'expand' && phase !== 'drain' && phase !== 'rollback')
    throw new TypeError('Expected a catalog transition phase.');
  assertPointer(expected);
  assertPromotionManifest(expected.manifest);
  assertPromotionManifest(manifest);
  if (manifest === expected.manifest) throw new TypeError('Catalog transitions require a different target root.');
  if (readCatalogTimestamp(retainUntil) === undefined) throw new TypeError('Invalid catalog transition retention timestamp.');

  const currentContractIds = readTransitionContractIds(input.currentContractIds, 'currentContractIds');
  const targetContractIds = readTransitionContractIds(input.targetContractIds, 'targetContractIds');
  const liveContractIds = readTransitionContractIds(input.liveContractIds, 'liveContractIds');
  const confirmedDrainedContractIds = readTransitionContractIds(input.confirmedDrainedContractIds, 'confirmedDrainedContractIds', true);
  const from = new Set(currentContractIds), to = new Set(targetContractIds);
  const added = targetContractIds.filter(id => !from.has(id));
  const removed = currentContractIds.filter(id => !to.has(id));
  if ((added.length === 0) === (removed.length === 0) ||
      (phase === 'expand' && removed.length) || (phase === 'drain' && added.length))
    throw new TypeError('A catalog transition must expand or narrow one contract set at a time.');
  if (liveContractIds.some(id => !from.has(id) || !to.has(id)))
    throw new TypeError('Every live app contract must be supported by both transition roots.');
  if (confirmedDrainedContractIds.length !== removed.length || removed.some((id, index) => confirmedDrainedContractIds[index] !== id))
    throw new TypeError('Explicitly confirm every removed app contract has drained.');
  return { format: input.format, store, phase, expected: { ...expected }, manifest, retainUntil,
    currentContractIds, targetContractIds, liveContractIds, confirmedDrainedContractIds };
}

export function validateCatalogTransitionReceipt(receipt: CatalogTransitionReceipt, store: string | undefined) {
  if (receipt?.format !== 'saylo-catalog-transition-receipt/v1') throw new TypeError('Expected a catalog transition receipt.');
  const plan = validateCatalogTransitionPlan(receipt.plan, store);
  assertPointer(receipt.current);
  if (receipt.current.manifest !== plan.manifest) throw new TypeError('Catalog transition receipt does not match its applied root.');
  return { plan, current: { ...receipt.current } };
}
