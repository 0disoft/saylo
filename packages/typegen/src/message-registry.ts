import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { assertCurrent } from './catalog-io.js';
import path from 'node:path';
import type { CatalogInspection } from './catalog-files.js';
import type { NamedTranslationWorkfile, TranslationWorkfile } from './catalog-workfile.js';

const format = 'saylo-message-registry/v1';
export const identityDigest = /^[a-f0-9]{64}$/;
export const sha256 = (content: string) => createHash('sha256').update(content).digest('hex');

interface RegistryEntry {
  readonly messageId: string;
  /** Null is a permanent tombstone. */
  readonly key: string | null;
}
export interface MessageRegistryDocument {
  readonly format: typeof format | 'saylo-message-registry/v2';
  readonly projectId: string;
  readonly entries: readonly RegistryEntry[];
}
export interface MessageRegistry {
  readonly document: MessageRegistryDocument;
  readonly byKey: ReadonlyMap<string, string>;
  readonly byId: ReadonlyMap<string, string | null>;
  readonly guard: { readonly file: string; readonly source: string };
  assertCurrent(signal?: AbortSignal): void;
}

const keyPattern = /^(?!\.\.?[:])[^:/\\\x00-\x1f]+:[^:\x00-\x1f]+$/;
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
export function parseMessageRegistry(source: string): MessageRegistryDocument {
  const value: unknown = JSON.parse(source.replace(/^\uFEFF/, ''));
  if (!record(value) || Object.keys(value).length !== 3 || (value.format !== format && value.format !== 'saylo-message-registry/v2') ||
      typeof value.projectId !== 'string' || !identityDigest.test(value.projectId) || !Array.isArray(value.entries))
    throw new TypeError('Invalid message registry format or project identity.');
  const ids = new Set<string>(), keys = new Set<string>();
  for (const entry of value.entries) {
    if (!record(entry) || Object.keys(entry).length !== 2 ||
        typeof entry.messageId !== 'string' || !identityDigest.test(entry.messageId) || ids.has(entry.messageId) ||
        !(entry.key === null || (typeof entry.key === 'string' && keyPattern.test(entry.key) && !keys.has(entry.key))))
      throw new TypeError('Invalid or duplicate message registry entry.');
    ids.add(entry.messageId);
    if (entry.key !== null) keys.add(entry.key);
  }
  return value as unknown as MessageRegistryDocument;
}

export function catalogMessageKeys(inspection: Pick<CatalogInspection, 'files'>, baseLocale: string): readonly string[] {
  return inspection.files.filter(file => file.catalog.locale === baseLocale)
    .flatMap(({ catalog }) => Object.keys(catalog.messages).map(id => catalog.namespace + ':' + id)).sort();
}

export function planMessageRegistry(projectId: string, keys: readonly string[], previous?: MessageRegistryDocument,
  moves: ReadonlyMap<string, string> = new Map(), retired: ReadonlySet<string> = new Set()): MessageRegistryDocument {
  if (!identityDigest.test(projectId) || (previous && previous.projectId !== projectId))
    throw new TypeError('Registry project identity does not match.');
  if ((moves.size || retired.size) && !previous) throw new TypeError('Updates require the previous message registry.');
  const wanted = new Set(keys);
  if (wanted.size !== keys.length || keys.some(key => !keyPattern.test(key))) throw new TypeError('Invalid catalog keys for the registry.');
  const active = new Set(previous?.entries.flatMap(entry => entry.key === null ? [] : [entry.key]));
  const destinations = new Set<string>();
  for (const [before, after] of moves) {
    if (!active.has(before) || before === after || wanted.has(before) || !wanted.has(after) ||
        active.has(after) || destinations.has(after) || retired.has(before))
      throw new TypeError('Invalid or ambiguous registry move: ' + before + ' -> ' + after);
    destinations.add(after);
  }
  for (const key of retired)
    if (!active.has(key) || wanted.has(key)) throw new TypeError('Cannot retire a missing or still-present registry key: ' + key);
  const entries: RegistryEntry[] = [];
  const ids = new Set<string>();
  for (const { key, messageId } of previous?.entries ?? []) {
    ids.add(messageId);
    if (key === null || retired.has(key)) { entries.push({ key: null, messageId }); continue; }
    const current = moves.get(key) ?? key;
    if (!wanted.delete(current)) throw new TypeError('Declare an explicit move or retirement for ' + key + '.');
    entries.push({ key: current, messageId });
  }
  for (const key of [...wanted].sort()) {
    let generation = 0, messageId: string;
    do { messageId = sha256(JSON.stringify([projectId, key, generation++])); } while (ids.has(messageId));
    ids.add(messageId);
    entries.push({ key, messageId });
  }
  return { format: previous?.format ?? format, projectId, entries: entries.sort((a, b) => a.messageId.localeCompare(b.messageId)) };
}

export async function readMessageRegistry(file: string, keys?: readonly string[], signal?: AbortSignal): Promise<MessageRegistry> {
  const absolute = path.resolve(file);
  const source = await readFile(absolute, { encoding: 'utf8', ...(signal ? { signal } : {}) });
  const document = parseMessageRegistry(source);
  const byId = new Map(document.entries.map(entry => [entry.messageId, entry.key]));
  const byKey = new Map(document.entries.flatMap(({ key, messageId }) => key === null ? [] : [[key, messageId] as const]));
  if (keys && (keys.length !== byKey.size || keys.some(key => !byKey.has(key))))
    throw new TypeError('Message registry does not match the base keys. Update the registry with explicit moves or retirements.');
  const guard = { file: absolute, source };
  return { document, byKey, byId, guard, assertCurrent(signal) { assertCurrent(path.dirname(absolute), [guard], signal); } };
}

export function managedWorkfile(work: TranslationWorkfile, registry: MessageRegistry): TranslationWorkfile {
  return { ...work, format: 'saylo-translation-work/v4', projectId: registry.document.projectId,
    entries: work.entries.map(entry => {
      const messageId = registry.byKey.get(entry.namespace + ':' + entry.id);
      if (!messageId) throw new TypeError('Unknown managed message key: ' + entry.namespace + ':' + entry.id);
      return { ...entry, messageId };
    }) };
}

export interface WorkRelocation {
  readonly messageId: string;
  readonly locale: string;
  readonly from: string;
  readonly to: string;
}

/** Resolve a managed exchange to its current keys without modifying its checkpoints. */
export function resolveManagedWorkfile(work: TranslationWorkfile, registry?: MessageRegistry): {
  readonly work: TranslationWorkfile;
  readonly relocations: readonly WorkRelocation[];
} {
  if (!registry) {
    if (work.format === 'saylo-translation-work/v4') throw new TypeError('Managed work requires a project message registry.');
    return { work, relocations: [] };
  }
  if (work.format !== 'saylo-translation-work/v4' || work.projectId !== registry.document.projectId)
    throw new TypeError('Workfile requires persistent identities for this project. Convert legacy work explicitly or export it again.');
  const relocations: WorkRelocation[] = [];
  const entries = work.entries.map(entry => {
    const from = entry.namespace + ':' + entry.id;
    const messageId = entry.messageId;
    const to = messageId === undefined ? undefined : registry.byId.get(messageId);
    if (messageId === undefined || to === undefined)
      throw new TypeError('Workfile message ID is unknown in this project: ' + from + '.');
    if (to === null) throw new TypeError('Workfile message ID was retired and cannot be imported: ' + from + '.');
    if (to === from) return entry;
    if (registry.byKey.has(from))
      throw new TypeError('Workfile message ID no longer matches its current key: ' + from + '. The former key is now assigned to another message.');
    relocations.push({ messageId, locale: entry.locale, from, to });
    const split = to.indexOf(':');
    return { ...entry, namespace: to.slice(0, split), id: to.slice(split + 1) };
  });
  return { work: relocations.length ? { ...work, entries } : work, relocations };
}

export function resolveManagedWorkfiles(inputs: readonly NamedTranslationWorkfile[], registry?: MessageRegistry) {
  const moves = new Map<string, WorkRelocation>();
  const workfiles = inputs.map(input => {
    const { work, relocations } = resolveManagedWorkfile(input.work, registry);
    for (const move of relocations) moves.set(JSON.stringify([move.locale, move.from, move.to]), move);
    return { ...input, work };
  });
  return { workfiles, relocations: [...moves.values()] };
}
