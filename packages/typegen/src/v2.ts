import { registryKeys, compileMessages, type MessageRegistryV2 } from '@0disoft/saylo-core/v2';
import type { ParsedCatalog } from '@0disoft/saylo-core';
import { catalogMessageKeys, planMessageRegistry, readMessageRegistry } from './message-registry.js';
import { approvalIdentity, readReviewApprovals, reviewApprovalStatus } from './catalog-approvals.js';
import { createCatalogWorkIndex } from './catalog-work-index.js';
import { inspectProject } from './catalog-audit.js';
import { loadProjectConfig } from './config.js';

export function generateBindings(compiled: ReturnType<typeof compileMessages>, catalogs: readonly ParsedCatalog[]) {
  const entries=new Map<string, [string,typeof compiled.refs[string]][]>();
  for(const [key,ref] of Object.entries(compiled.refs)){
    const i=key.indexOf(':'),name=key.slice(0,i);
    const rows=entries.get(name)??[];
    rows.push([key.slice(i+1),ref]);
    entries.set(name,rows);
  }
  const groups = new Map<string, string[]>();
  for (const catalog of catalogs) {
    if (catalog.locale !== compiled.contract.baseLocale) continue;
    for (const [id, message] of Object.entries(catalog.messages)) {
      const key = catalog.namespace + ':' + id;
      const args = Object.entries(message.arguments).map(([name, schema]) =>
        JSON.stringify(name) + ': ' + schema.acceptedTypes.map(t => t === 'date' ? 'Date' : t).join(' | '));
      const items = groups.get(catalog.namespace) ?? [];
      items.push('readonly ' + JSON.stringify(id) + ': MessageRef<{' + args.join('; ') + '}>');
      groups.set(catalog.namespace, items);
      if (!compiled.refs[key]) throw new Error('Missing generated ref ' + key);
    }
  }
  const names = [...groups].map(([name, items]) => 'readonly ' + JSON.stringify(name) + ': {' + items.join('; ') + '}');
  const types = "import type { MessageRef, MessageContract } from '@0disoft/saylo-core/v2';\n" +
    'export declare const messages: {' + names.join('; ') + '};\nexport declare const contract: MessageContract;\n';
  const nested = Object.fromEntries([...groups.keys()].map(name => [name, Object.fromEntries(entries.get(name)??[])]));
  const code = 'export const messages = JSON.parse(' + JSON.stringify(JSON.stringify(nested)) + ');\n' +
    'export const contract = ' + JSON.stringify(compiled.contract) + ';\n';
  return { types, code };
}

export async function buildMessageProject(configFile: string, projectId?: string, prior?: MessageRegistryV2, options:import('@0disoft/saylo-core/v2').CompilePolicy = {}, compile:typeof compileMessages=compileMessages) {
  const config = loadProjectConfig(configFile);
  const { inspection, report } = await inspectProject(config);
  if (report.summary.errors || inspection.invalidCatalogs.length) throw new Error('Fix catalog errors before migrating.');
  const { baseLocale } = config;
  const keys = catalogMessageKeys(inspection, baseLocale);
  const existing = config.messageRegistry ? await readMessageRegistry(config.messageRegistry, keys) : undefined;
  const identity = existing?.document.projectId ?? prior?.projectId ?? projectId;
  if (!identity || projectId && projectId !== identity || prior && prior.projectId !== identity)
    throw new Error('Supply a stable --project-id (64 lowercase hex digits) unless already registered.');
  if (prior && prior.format !== 'saylo-message-registry/v2') throw new TypeError('Expected a v2 registry.');
  const registry: MessageRegistryV2 = prior ?? { ...(existing?.document ?? planMessageRegistry(identity,keys)),
    format: 'saylo-message-registry/v2' };
  if (existing && (registry.entries.length !== existing.byId.size || registry.entries.some(e => existing.byId.get(e.messageId) !== e.key)))
    throw new Error('Conflicting project identities.');
  const approvals = config.reviews ? (await readReviewApprovals(config.reviews, baseLocale, false, existing)).approvals.entries : [];
  const ledger = new Map(approvals.map(a => [approvalIdentity(a),a]));
  const hashes = createCatalogWorkIndex(inspection.files,baseLocale).sourceHashes();
  const catalogs = inspection.files.map(f => f.catalog);
  const reviewed = new Set<string>();
  for (const catalog of catalogs) for (const [id,message] of Object.entries(catalog.messages)) {
    const { locale, namespace } = catalog;
    const key = approvalIdentity({ locale,namespace,id });
    if ((!prior || existing || !prior.entries.some(e => e.key === null)) &&
        reviewApprovalStatus(ledger.get(key), hashes[namespace + ':' + id]!, message) === 'approved') reviewed.add(key);
  }
  const compiled = compile(registry,baseLocale,catalogs,reviewed,options);
  if (config.requireReviewedTranslations || config.requireCompleteTranslations) {
    const assets = new Map(compiled.bundle.release.assets.map(row => [row.slot + '/' + row.locale,row]));
    for (const locale of config.checkLocales ?? report.locales) if (locale !== baseLocale)
      for (const slot of compiled.contract.slots) {
        const row = assets.get(slot + '/' + locale);
        if (!row || config.requireReviewedTranslations && !row.approval) throw new Error('Incomplete or unapproved ' + slot);
      }
  }
  const managed = { format:'saylo-review-approvals/v2', projectId:identity, baseLocale, entries:approvals.flatMap(entry => {
    if (!reviewed.has(approvalIdentity(entry))) return [];
    const { namespace, id, ...approval } = entry;
    return [{ ...approval, messageId:compiled.refs[namespace + ':' + id]!.messageId }];
  }) };
  return { ...compiled, registry, managed, bindings: generateBindings(compiled,catalogs), reviewed: reviewed.size };
}

export function moveMessages(registry: MessageRegistryV2, moves: ReadonlyMap<string,string>): MessageRegistryV2 {
  const entries = registry.entries.map(entry => entry.key === null ? entry : { ...entry, key: moves.get(entry.key) ?? entry.key });
  const active = new Set(registry.entries.map(e => e.key));
  for (const [from,to] of moves) if (!active.has(from) || active.has(to)) throw new Error('Unknown or occupied message key.');
  const result = { ...registry, entries };
  registryKeys(result);
  return result;
}

export function replaceGeneration(registry: MessageRegistryV2, key: string): MessageRegistryV2 {
  const old = registryKeys(registry).get(key);
  if (!old) throw new Error('Unknown key.');
  const prior = { format: 'saylo-message-registry/v1' as const, projectId:registry.projectId, entries:registry.entries };
  const keys = [...registryKeys(registry).keys()];
  const retired = planMessageRegistry(registry.projectId,keys.filter(k => k !== key),prior,new Map(),new Set([key]));
  return { ...planMessageRegistry(registry.projectId,keys,retired), format:registry.format };
}
export * from './auto-key-ast.js';
export * from './auto-key-sources.js';
export * from './auto-key-astro.js';
export * from './auto-key-svelte.js';
export * from './message-facts.js';
export {convert as migrateMessageSource,checkTemplate} from './migration-v2.js';
export {routeReviewImpact,routeReviewChanges,routeReviewKeys} from './route-review.js';
