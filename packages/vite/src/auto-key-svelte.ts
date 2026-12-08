import { createRequire } from 'node:module';
import path from 'node:path';
import type { SourceOrigin } from './auto-key-sources.js';

type SyntaxNode = { readonly type?: string; readonly start?: number; readonly end?: number; readonly [key: string]: unknown };
type AddSource = (text: string, expression?: boolean, statements?: boolean, origin?: SourceOrigin) => void;

/** Let the app's Svelte compiler delimit JavaScript; Babel still owns JS/TS analysis. */
export function svelteSources(source: string, file: string, add: AddSource): void {
  const require = createRequire(path.resolve(file));
  let compiler: typeof import('svelte/compiler');
  try { compiler = require('svelte/compiler'); }
  catch (cause) {
    throw new Error(`[saylo:auto-keys] Cannot load svelte/compiler for ${file}. Install Svelte 5 in the app or use explicit includeKeys.`, { cause });
  }
  if (!compiler.VERSION.startsWith('5.')) throw new Error(`[saylo:auto-keys] ${file} requires Svelte 5 for automatic source analysis. Use explicit includeKeys with other versions.`);
  let root: unknown;
  try { root = compiler.parse(source, { modern: true, filename: file }); }
  catch (cause) {
    throw new Error(`[saylo:auto-keys] Cannot analyze ${file}: ${cause instanceof Error ? cause.message : String(cause)}.`, { cause });
  }
  const text = (value: SyntaxNode) => {
    if (typeof value.start !== 'number' || typeof value.end !== 'number') throw new Error(`[saylo:auto-keys] Missing Svelte source range in ${file}.`);
    return source.slice(value.start, value.end);
  };
  const addNode = (value: SyntaxNode, expression = false) => add(text(value), expression, false, value.start);
  function collect(value: unknown): void {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) { for (const item of value) collect(item); return; }
    const current = value as SyntaxNode;
    if (current.type === 'Script') {
      if ((current.attributes as SyntaxNode[]).some(attribute => typeof attribute.name === 'string' && attribute.name.toLowerCase() === 'src'))
        throw new Error(`[saylo:auto-keys] External SFC script sources in ${file} need an explicit includeKeys list.`);
      addNode(current.content as SyntaxNode); return;
    }
    if (current.type === 'SnippetBlock') {
      // Synthetic snippet parameters can span disjoint ranges. Anchor them to the snippet.
      add(`function ${text(current.expression as SyntaxNode)}(${(current.parameters as SyntaxNode[]).map(text).join(',')}) {}`,
        false, false, () => current.start ?? 0);
      collect(current.body); return;
    }
    if (current.type === 'EachBlock' || current.type === 'AwaitBlock') {
      const bindings = current.type === 'EachBlock' ? ['context'] : ['value', 'error'];
      for (const [name, child] of Object.entries(current)) {
        // Preserve patterns as declarations: isolated identifiers lose aliases and look like escaped callbacks.
        // This declaration is only parsed, never executed; defaults and computed keys still reach Babel.
        if (bindings.includes(name)) {
          if (child) {
            const binding = child as SyntaxNode;
            add(`const ${text(binding)} = null;`, false, false, binding.start! - 'const '.length);
          }
        }
        else collect(child);
      }
      return;
    }
    if (current.type === 'VariableDeclaration') { addNode(current); return; }
    if (current.type && /(?:Expression|Literal)$|^(?:Identifier|Super|MetaProperty)$/.test(current.type)) {
      addNode(current, true); return;
    }
    for (const child of Object.values(current)) collect(child);
  }
  const component = root as SyntaxNode;
  collect(component.module);
  collect(component.instance);
  collect(component.fragment);
}
