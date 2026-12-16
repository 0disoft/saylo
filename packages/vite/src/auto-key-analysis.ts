import {messageFacts} from '@0disoft/saylo-typegen/v2';
import { node, visit } from './auto-key-ast.js';
import type { SourceNode, SourceTree } from './auto-key-ast.js';
import { sourceTrees } from './auto-key-sources.js';
import { namespaceId, memberId, moduleId, localId, linkNamespaceImports } from './auto-key-modules.js';
import type { ModuleDependency, UnresolvedImport } from './auto-key-modules.js';

type Reference = string | true | undefined;
interface Call { callee: Reference; arguments: Reference[]; key: string | undefined; pieces: (string | null)[] | undefined; offset: number }
export type SourceRegistrationDeclaration = { readonly offset: number } & (
  { readonly key: string; readonly source: string } |
  { readonly code: 'DYNAMIC_DECLARATION' | 'INVALID_DECLARATION_KEY'; readonly message: string }
);
export interface SourceFacts {
  messages?:ReturnType<typeof messageFacts>;
  readonly file: string;
  readonly edges: [string, string][];
  readonly seeds: string[];
  readonly literalUses: { key: string; offset: number }[];
  readonly opaqueScripts: number[];
  readonly importOffsets: Map<string, number>;
  readonly dependencies?: ModuleDependency[];
  readonly escapes: { ref: Reference; offset: number }[];
  readonly calls: Call[];
  readonly namespaceImports: { specifier: string; token: string }[];
  readonly exports: [string, Reference][];
  readonly namedImports: { specifier: string; imported: string; local: string }[];
  readonly starExports: string[];
  readonly registrationDeclarations: SourceRegistrationDeclaration[];
}
const wrappers = new Set(['TSAsExpression', 'TSTypeAssertion', 'TSNonNullExpression', 'TSSatisfiesExpression',
  'TSInstantiationExpression', 'TypeCastExpression', 'ParenthesizedExpression', 'ChainExpression']);
// Stored callbacks escape local alias tracking, including public/private class fields.
const storedValueParents = new Set(['ObjectProperty', 'ClassProperty', 'ClassPrivateProperty']);
/** Type-only wrappers do not change the runtime value or break translator aliases. */
const expression = (value: unknown): SourceNode | undefined => {
  let current = node(value);
  while (current && wrappers.has(current.type)) current = node(current.expression);
  return current;
};
const identifier = (value: unknown) => { const current = expression(value); return current?.type === 'Identifier' ? current.name as string : undefined; };
const literal = (value: unknown): string | undefined => {
  const current = expression(value);
  if (current?.type === 'StringLiteral') return current.value as string;
  if (current?.type === 'TemplateLiteral' && Array.isArray(current.expressions) && !current.expressions.length)
    return (current.quasis as { value: { cooked: string } }[])[0]?.value.cooked;
  return;
};
const property = (value: unknown) => { const current = expression(value); return current?.computed ? literal(current.property) : identifier(current?.property); };
const callable = (value: unknown, namespaces: ReadonlyMap<string, string>): Reference => {
  const current = expression(value), name = property(current);
  if (['t', 'tParts'].includes(name ?? '')) return true;
  const owner = namespaces.get(identifier(current?.object) ?? '');
  if (owner) return name === undefined ? owner : memberId(owner, name);
  const direct = identifier(current);
  return namespaces.get(direct ?? '') ?? direct;
};
const reference = (value: unknown, namespaces: ReadonlyMap<string, string>): Reference => {
  const direct = callable(value, namespaces);
  if (direct !== undefined) return direct;
  const current = expression(value);
  const callee = current?.type === 'CallExpression' || current?.type === 'OptionalCallExpression' ? expression(current.callee) : undefined;
  return property(callee) === 'bind' ? reference(callee?.object, namespaces) : undefined;
};

function collectRegistrationDeclarations(statement: SourceNode, tree: SourceTree, out: SourceRegistrationDeclaration[]) {
  const declaration = node(statement.declaration);
  if (statement.type !== 'ExportNamedDeclaration' || declaration?.type !== 'VariableDeclaration') return;
  const offset = (item: SourceNode) => tree.offsetAt(typeof item.start === 'number' ? item.start : 0);
  for (const binding of declaration.declarations as SourceNode[]) {
    if (identifier(binding.id) !== 'sayloMessages') continue;
    const object = expression(binding.init);
    if (declaration.kind !== 'const' || object?.type !== 'ObjectExpression') {
      out.push({ offset: offset(binding), code: 'DYNAMIC_DECLARATION', message: 'Declare sayloMessages as an exported const object literal.' });
      continue;
    }
    for (const item of object.properties as SourceNode[]) {
      const key = literal(item.key) ?? (item.computed ? undefined : identifier(item.key));
      const source = literal(item.value);
      if (item.type !== 'ObjectProperty' || key === undefined || source === undefined) {
        out.push({ offset: offset(item), code: 'DYNAMIC_DECLARATION', message: 'Declare each message with a literal key and ICU source string.' });
      } else if (!/^[^:]+:[^:]+$/.test(key)) {
        out.push({ offset: offset(item), code: 'INVALID_DECLARATION_KEY', message: 'A message declaration key must use namespace:id.' });
      } else {
        out.push({ offset: offset(item), key, source });
      }
    }
  }
}

function collectModuleDependency(current: SourceNode, out: ModuleDependency[], offsetAt: (index: number) => number) {
  let input: unknown;
  if (current.type === 'ImportDeclaration' || current.type === 'ExportAllDeclaration' || current.type === 'ExportNamedDeclaration') {
    if (!current.source || current.importKind === 'type' || current.exportKind === 'type') return;
    const specifiers = current.specifiers as SourceNode[] | undefined;
    if (specifiers?.length && specifiers.every(specifier => specifier.importKind === 'type' || specifier.exportKind === 'type')) return;
    input = current.source;
  } else if (current.type === 'ImportExpression') input = current.source;
  else if (current.type === 'TSImportEqualsDeclaration') {
    const reference = node(current.moduleReference);
    if (current.importKind === 'type' || reference?.type !== 'TSExternalModuleReference') return;
    input = reference.expression;
  } else if (current.type === 'CallExpression' || current.type === 'OptionalCallExpression') {
    const callee = expression(current.callee);
    const owner = expression(callee?.object);
    if (callee?.type === 'Import' || identifier(callee) === 'require' ||
        identifier(owner) === 'module' && property(callee) === 'require')
      input = (current.arguments as unknown[])[0];
    else if (owner?.type !== 'MetaProperty' || identifier(owner.meta) !== 'import' ||
      !['glob', 'globEager'].includes(property(callee) ?? '')) return;
  } else return;
  const specifier = literal(input);
  const start = node(input)?.start ?? current.start;
  out.push({ ...(specifier === undefined ? {} : { specifier }), offset: offsetAt(typeof start === 'number' ? start : 0) });
}

/** Extract only string relationships and key usage; no AST node escapes this file's analysis. */
export function analyzeSource(source: string, file: string, collectRegistration = false, collectDependencies = false): SourceFacts {
  const facts: SourceFacts = { file, edges: [], seeds: [], literalUses: [], opaqueScripts: [], importOffsets: new Map(), escapes: [], calls: [],
    namespaceImports: [], exports: [], namedImports: [], starExports: [], registrationDeclarations: [],
    ...(collectDependencies ? { dependencies: [] } : {}) };
  const bindings = new WeakSet<SourceNode>();
  const trees = sourceTrees(source, file), namespaces = new Map<string, string>();
  if(collectDependencies)facts.messages=messageFacts(trees);
  const collect = collectRegistration && /\.[cm]?[jt]sx?$/.test(file);
  for (const tree of trees) for (const offset of tree.opaqueScripts ?? []) facts.opaqueScripts.push(offset);
  // Imports are hoisted: an earlier use must also recognize a later declaration.
  for (const tree of trees) for (const statement of (node(tree.root.program)?.body as SourceNode[] | undefined) ?? []) {
    if (collect) collectRegistrationDeclarations(statement, tree, facts.registrationDeclarations);
    if (statement.type === 'ImportDeclaration' && statement.importKind !== 'type') for (const specifier of statement.specifiers as SourceNode[]) {
      const name = identifier(specifier.local);
      if (specifier.type === 'ImportNamespaceSpecifier' && name) {
        const specifier = literal(statement.source)!;
        const token = namespaceId(file, specifier);
        namespaces.set(name, token); facts.namespaceImports.push({ specifier, token });
      }
    }
  }
  if (namespaces.size) {
    const dependents = new Map<string, Set<string>>();
    for (const { root } of trees) visit(root, current => {
      if (current.type !== 'VariableDeclarator' && current.type !== 'AssignmentExpression') return;
      const from = identifier(current.init ?? current.right), to = identifier(current.id ?? current.left);
      if (!from || !to) return;
      let targets = dependents.get(from);
      if (!targets) { targets = new Set(); dependents.set(from, targets); }
      targets.add(to);
    });
    const queue = [...namespaces.keys()];
    for (let index = 0; index < queue.length; index++) for (const target of dependents.get(queue[index]!) ?? []) {
      if (namespaces.has(target)) continue;
      namespaces.set(target, namespaces.get(queue[index]!)!); queue.push(target);
    }
  }
  const alias = (from: Reference, to: string | undefined) => {
    if (!to || from === undefined) return;
    if (from === true) facts.seeds.push(to); else facts.edges.push([from, to]);
  };
  for (const { root, offsetAt } of trees) visit(root, (current, parent) => {
    if (facts.dependencies) collectModuleDependency(current, facts.dependencies, offsetAt);
    const offset = (value = current) => typeof value.start === 'number' ? offsetAt(value.start) : 0;
    const escape = (ref: Reference) => { facts.escapes.push({ ref, offset: offset() }); };
    if (['ImportDeclaration', 'ExportAllDeclaration', 'ExportNamedDeclaration'].includes(current.type)) {
      const specifier = literal(current.source);
      if (specifier && !facts.importOffsets.has(specifier)) facts.importOffsets.set(specifier, offset(node(current.source)));
    }
    if (current.type === 'ExportAllDeclaration' && current.exportKind !== 'type') {
      const specifier = literal(current.source);
      if (specifier) facts.starExports.push(specifier);
    }
    if (current.type === 'ExportNamedDeclaration') {
      const declaration = node(current.declaration);
      if (declaration?.type === 'VariableDeclaration') for (const binding of declaration.declarations as SourceNode[]) {
        const name = identifier(binding.id);
        if (name) facts.exports.push([name, reference(binding.id, namespaces)]);
        if (namespaces.has(name ?? '')) escape(reference(binding.id, namespaces));
      }
    }
    if (current.type === 'ExportSpecifier') {
      if (current.exportKind === 'type' || parent?.exportKind === 'type') return;
      const local = identifier(current.local);
      const exported = identifier(current.exported) ?? literal(current.exported);
      const specifier = literal(parent?.source);
      const quotedImport = literal(current.local);
      if (specifier !== undefined && quotedImport !== undefined && exported !== undefined) {
        const binding = memberId(moduleId(file), exported);
        facts.exports.push([exported, undefined]);
        facts.namedImports.push({ specifier, imported: quotedImport, local: binding });
        return;
      }
      alias(local, identifier(current.exported));
      if (exported !== undefined) facts.exports.push([exported, reference(current.local, namespaces)]);
      if (local && specifier) facts.namedImports.push({ specifier, imported: local, local });
      // Default exports cannot be followed through the named-alias graph.
      if (exported === 'default') escape(local);
      if (namespaces.has(local ?? '')) escape(reference(current.local, namespaces));
    }
    if (current.type === 'ImportSpecifier') {
      if (current.importKind === 'type' || parent?.importKind === 'type') return;
      const importedName = identifier(current.imported), local = identifier(current.local), specifier = literal(parent?.source);
      const imported = importedName ?? literal(current.imported);
      alias(importedName, local);
      if (imported !== undefined && local && specifier) facts.namedImports.push({ specifier, imported, local });
    }
    if (current.type === 'VariableDeclarator' || current.type === 'AssignmentExpression') {
      const left = node(current.id ?? current.left), right = node(current.init ?? current.right);
      if (!namespaces.has(identifier(right) ?? '')) alias(reference(right, namespaces), identifier(left));
    }
    if (current.type === 'ObjectPattern') for (const value of current.properties as SourceNode[]) {
      bindings.add(value);
      if (namespaces.has(identifier(parent?.init ?? parent?.right) ?? '') &&
          (value.type === 'RestElement' || value.computed && literal(value.key) === undefined)) {
        escape(reference(parent?.init ?? parent?.right, namespaces));
      } else if (['t', 'tParts'].includes(identifier(value.key) ?? literal(value.key) ?? '')) {
        const binding = node(value.value);
        alias(true, identifier(binding?.type === 'AssignmentPattern' ? binding.left : binding));
      } else if (namespaces.has(identifier(parent?.init ?? parent?.right) ?? '')) {
        const binding = node(value.value);
        alias(memberId(namespaces.get(identifier(parent?.init ?? parent?.right)!)!, (identifier(value.key) ?? literal(value.key))!),
          identifier(binding?.type === 'AssignmentPattern' ? binding.left : binding));
      }
    }
    const ref = reference(current, namespaces);
    if (ref !== undefined && parent && (
      parent.type === 'ReturnStatement' || parent.type === 'ExportDefaultDeclaration' || parent.type === 'ArrayExpression' ||
      parent.type === 'ConditionalExpression' || parent.type === 'LogicalExpression' || parent.type === 'SequenceExpression' ||
      parent.type === 'JSXExpressionContainer' || parent.type === 'ExpressionStatement' ||
      parent.type === 'AwaitExpression' || parent.type === 'YieldExpression' || parent.type === 'SpreadElement' ||
      parent.type === 'AssignmentPattern' && parent.right === current ||
      parent.type === 'ArrowFunctionExpression' && parent.body === current ||
      storedValueParents.has(parent.type) && parent.value === current && !bindings.has(parent) ||
      parent.type === 'AssignmentExpression' && parent.right === current && node(parent.left)?.type !== 'Identifier')) escape(ref);
    const value = literal(current);
    if (value?.includes(':')) facts.literalUses.push({ key: value, offset: offset(expression(current)) });
    if (current.type !== 'CallExpression' && current.type !== 'OptionalCallExpression' && current.type !== 'NewExpression') return;
    const callee = expression(current.callee), target = expression(callee?.object);
    let calleeRef = reference(callee, namespaces), argument = (current.arguments as unknown[])[0];
    if (['call', 'apply'].includes(property(callee) ?? '') && reference(target, namespaces) !== undefined) {
      calleeRef = reference(target, namespaces); argument = (current.arguments as unknown[])[1];
      if (property(callee) === 'apply') argument = (expression(argument)?.elements as unknown[] | undefined)?.[0];
    }
    const arguments_ = (current.arguments as unknown[]).map(value => reference(value, namespaces)).filter(ref => ref !== undefined);
    if (calleeRef === undefined && !arguments_.length) return;
    const template = expression(argument);
    facts.calls.push({ callee: calleeRef, arguments: arguments_, key: literal(argument), offset: offset(),
      pieces: template?.type === 'TemplateLiteral' ? (template.quasis as { value: { cooked: string | null } }[]).map(q => q.value.cooked) : undefined });
  });
  return facts;
}

/** Each newly discovered alias visits its dependents once, including reverse chains and cycles. */
export function resolveAliases(sources: readonly SourceFacts[], resolvedImports: ReadonlyMap<string, string> = new Map(),
  onUnresolved?: UnresolvedImport): ReadonlySet<string> {
  const dependents = new Map<string, Set<string>>(), aliases = new Set(['t', 'tParts', '$t']);
  const edge = (from: string, to: string) => {
    let targets = dependents.get(from);
    if (!targets) { targets = new Set(); dependents.set(from, targets); }
    targets.add(to);
  };
  for (const source of sources) {
    for (const seed of source.seeds) aliases.add(seed);
    for (const seed of ['t', 'tParts', '$t', ...source.seeds]) aliases.add(localId(source.file, seed));
    for (const [from, to] of source.edges) {
      edge(from, to);
      edge(localId(source.file, from), localId(source.file, to));
    }
    for (const [name, ref] of source.exports) {
      const token = memberId(moduleId(source.file), name);
      if (ref === true) aliases.add(token); else if (typeof ref === 'string') edge(localId(source.file, ref), token);
    }
  }
  linkNamespaceImports(sources, edge, token => { aliases.add(token); }, resolvedImports, onUnresolved);
  const queue = [...aliases];
  for (let index = 0; index < queue.length; index++) for (const target of dependents.get(queue[index]!) ?? []) {
    if (aliases.has(target)) continue;
    aliases.add(target); queue.push(target);
  }
  return aliases;
}

export const isTranslator = (file: string, reference: Reference, aliases: ReadonlySet<string>) => reference === true ||
  (typeof reference === 'string' && (aliases.has(reference) || aliases.has(localId(file, reference))));
