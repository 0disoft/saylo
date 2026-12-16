import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { immutableSnapshot } from './diagnostics.js';
import { decodeCatalog, type CompactCatalog } from './catalog-codec.js';
import type { ParsedMessage } from './types.js';

export interface MessageRef<A extends Record<string,unknown> = Record<string,unknown>> {
  readonly projectId: string;
  readonly messageId: string;
  readonly abi: string;
  readonly __args?: A;
}
export interface MessageRegistryV2 {
  readonly format: 'saylo-message-registry/v2';
  readonly projectId: string;
  readonly entries: readonly { readonly messageId: string; readonly key: string | null }[];
}
export interface MessageContract {
  readonly format: 'saylo-catalog-contract-v2';
  readonly projectId: string;
  readonly baseLocale: string;
  readonly slots: readonly string[];
}
export interface Segment {
  readonly format: 'saylo-message-segment/v1';
  readonly records: Readonly<Record<string, CompactCatalog>>;
}
export interface Asset {
  readonly slot: string;
  readonly locale: string;
  readonly digest: string;
  readonly segment: string;
  readonly approval?: string;
}
export interface Release {
  readonly format: 'saylo-catalog-release-v4';
  readonly projectId: string;
  readonly baseLocale: string;
  readonly assets: readonly Asset[];
  readonly layout: string;
  readonly root: string;
}
export interface Bundle {
  readonly release: Release;
  readonly segments: Readonly<Record<string, Segment>>;
}
export interface MessageSource {
  readonly release: Release;
  load(segment: string, signal: AbortSignal): Promise<Segment>;
}
export interface MessageBoot {
  readonly format: 'saylo-boot-v3';
  readonly root: string;
  readonly contract: string;
  readonly timeZone: string;
  readonly locale: string;
  readonly coverage: readonly string[];
  readonly records: Segment['records'];
}
export const digest = (value: unknown) => bytesToHex(sha256(utf8ToBytes(JSON.stringify(value))));
const hex = /^[a-f0-9]{64}$/;
export function check(condition: unknown, label: string): asserts condition {
  if (!condition) throw new TypeError('Invalid Saylo v2 ' + label);
}
export function canonical(locale: string) {
  return typeof locale === 'string' && Intl.getCanonicalLocales(locale)[0] === locale;
}
export function messageAbi(message: ParsedMessage) {
  const args = Object.keys(message.arguments).sort().map(k => [k, [...message.arguments[k]!.acceptedTypes].sort()]);
  return digest(['saylo-message-abi/v1', args, message.richTextTags ? [...message.richTextTags].sort() : null]);
}
export function slotOf(ref: MessageRef, projectId: string) {
  check(ref?.projectId === projectId && hex.test(projectId) && hex.test(ref.messageId) && hex.test(ref.abi), 'reference');
  return ref.messageId + '.' + ref.abi;
}
export const addressOf = (slot: string, locale: string) => slot + '/' + locale;
export function messageContract(projectId: string, baseLocale: string, refs: readonly MessageRef[]): MessageContract {
  check(hex.test(projectId) && canonical(baseLocale), 'contract');
  return immutableSnapshot({ format: 'saylo-catalog-contract-v2', projectId, baseLocale,
    slots: [...new Set(refs.map(ref => slotOf(ref, projectId)))].sort() });
}
export function registryKeys(registry: MessageRegistryV2) {
  check(registry.format === 'saylo-message-registry/v2' && hex.test(registry.projectId) && Array.isArray(registry.entries), 'registry');
  const keys = new Map<string, string>(), ids = new Set<string>();
  for (const { messageId, key } of registry.entries) {
    check(hex.test(messageId) && !ids.has(messageId), 'duplicate identity');
    ids.add(messageId);
    if (key === null) continue;
    check(typeof key === 'string' && /^[^:/\\\x00-\x1f]+:[^:\x00-\x1f]+$/.test(key) && !keys.has(key), 'key');
    keys.set(key, messageId);
  }
  return keys;
}
export function verifyRelease(input: Release) {
  const release = immutableSnapshot(input);
  const { root, ...payload } = release;
  check(release.format === 'saylo-catalog-release-v4' && hex.test(release.projectId) &&
    canonical(release.baseLocale) && digest(payload) === root && Array.isArray(release.assets), 'release');
  check(release.layout === digest(release.assets.map(a => [a.slot, a.locale, a.segment])), 'layout');
  return indexRelease(release);
}
function indexRelease(release:Release) {
  const locales=new Set<string>();
  const index = new Map<string, Asset>();
  for (const row of release.assets) {
    const address = addressOf(row.slot, row.locale);
    check(/^[a-f0-9]{64}\.[a-f0-9]{64}$/.test(row.slot) && (locales.has(row.locale)||canonical(row.locale)) && hex.test(row.segment) &&
      hex.test(row.digest) && !index.has(address), 'asset');
    locales.add(row.locale);
    index.set(address, row);
  }
  for (const row of release.assets) {
    const base = index.get(addressOf(row.slot, release.baseLocale));
    check(base && (row.approval === undefined || row.approval === approvalDigest(release.projectId, base.digest, row)), 'approval or base');
  }
  return { release, index };
}
export function approvalDigest(projectId: string, base: string, row: Pick<Asset,'slot'|'locale'|'digest'>) {
  return digest(['saylo-message-approval/v1', projectId, row.slot, row.locale, base, row.digest]);
}
export function sealRelease(projectId: string, baseLocale: string, rows: readonly Asset[]): Release {
  check(hex.test(projectId)&&canonical(baseLocale),'release');
  const assets = [...immutableSnapshot(rows)].sort((a,b) => a.slot===b.slot?
    (a.locale===b.locale?0:a.locale<b.locale?-1:1):a.slot<b.slot?-1:1);
  const payload = { format: 'saylo-catalog-release-v4' as const, projectId, baseLocale, assets,
    layout: digest(assets.map(a => [a.slot, a.locale, a.segment])) };
  // The hashes were just computed over immutable rows. External inputs still use verifyRelease.
  return indexRelease(immutableSnapshot({ ...payload, root: digest(payload) })).release;
}
export function readRecord(asset: Asset, packed: CompactCatalog) {
  check(packed && digest(packed) === asset.digest && packed.locale === asset.locale &&
    packed.namespace === 'v2' && packed.messages.length === 1 && packed.messages[0]?.[0] === asset.slot, 'record');
  return decodeCatalog(packed);
}
export function bundleSource(bundle: Bundle): MessageSource {
  return { release: bundle.release, async load(id) {
    const segment = bundle.segments[id];
    check(segment, 'missing segment');
    return segment;
  } };
}
export function httpMessageSource(release: Release, directory: URL, request: typeof fetch = fetch): MessageSource {
  check(directory.pathname.endsWith('/'), 'segment directory');
  return { release, async load(id, signal) {
    check(hex.test(id), 'segment id');
    const response = await request(new URL(id + '.json', directory), { signal });
    if (!response.ok) throw new Error('Segment HTTP ' + response.status);
    return response.json();
  } };
}

export function messageMeaning(slot:string, locale:string, message:ParsedMessage) {
  return digest([slot,locale,message.source,message.richTextTags ?? null]);
}
