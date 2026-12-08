import type { ReviewApproval, ReviewApprovals } from './catalog-approvals.js';
import type { MessageRegistry } from './message-registry.js';
import { identityDigest } from './message-registry.js';

export interface ManagedApproval extends Omit<ReviewApproval, 'namespace' | 'id'> {
  readonly messageId: string;
}
export interface ManagedApprovals {
  readonly format: 'saylo-review-approvals/v2';
  readonly projectId: string;
  readonly baseLocale: string;
  readonly entries: readonly ManagedApproval[];
}
export type ApprovalManagement = { readonly registry: MessageRegistry; readonly retired: readonly ManagedApproval[] };

export function readManagedApprovals(source: string, baseLocale: string, registry: MessageRegistry,
  parseLegacy: (source: string, baseLocale: string) => ReviewApprovals) {
  const value = JSON.parse(source.replace(/^\uFEFF/, '')) as ManagedApprovals | null;
  if (!value || Object.keys(value).length !== 4 || value.format !== 'saylo-review-approvals/v2' ||
      value.projectId !== registry.document.projectId || value.baseLocale !== baseLocale || !Array.isArray(value.entries))
    throw new TypeError('A managed approval ledger requires persistent message IDs for this project. Convert the old ledger first.');
  const normalized = value.entries.map(entry => {
    if (!entry || !identityDigest.test(entry.messageId) || !registry.byId.has(entry.messageId) ||
        Object.hasOwn(entry, 'namespace') || Object.hasOwn(entry, 'id'))
      throw new TypeError('Unknown or invalid managed approval identity.');
    const { messageId, ...approval } = entry;
    return { ...approval, namespace: 'managed', id: messageId };
  });
  const checked = parseLegacy(JSON.stringify({ format: 'saylo-review-approvals/v1', baseLocale, entries: normalized }), baseLocale);
  const entries: ReviewApproval[] = [];
  const retired: ManagedApproval[] = [];
  for (const { id: messageId, namespace: _, ...entry } of checked.entries) {
    const key = registry.byId.get(messageId);
    if (!key) { retired.push({ ...entry, messageId }); continue; }
    const split = key.indexOf(':');
    entries.push({ ...entry, namespace: key.slice(0, split), id: key.slice(split + 1) });
  }
  return { approvals: { ...checked, entries }, managed: { registry, retired } };
}

export function encodeManagedApprovals(approvals: ReviewApprovals, managed: ApprovalManagement): ManagedApprovals {
  const entries = [...managed.retired];
  for (const { namespace, id, ...entry } of approvals.entries) {
    const messageId = managed.registry.byKey.get(namespace + ':' + id);
    if (messageId === undefined) throw new TypeError('Approval does not have a current persistent message ID.');
    entries.push({ ...entry, messageId });
  }
  entries.sort((a, b) => a.locale.localeCompare(b.locale) || a.messageId.localeCompare(b.messageId));
  return { format: 'saylo-review-approvals/v2', projectId: managed.registry.document.projectId,
    baseLocale: approvals.baseLocale, entries };
}
