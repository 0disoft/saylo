import { parse } from '@babel/parser';
import { svelteSources } from './auto-key-svelte.js';
import { astroSources } from './auto-key-astro.js';

export interface SourceNode {
  readonly type: string;
  readonly [key: string]: unknown;
}

export function node(value: unknown): SourceNode | undefined {
  return value !== null && typeof value === 'object' && 'type' in value && typeof value.type === 'string'
    ? value as SourceNode : undefined;
}

export function visit(value: unknown, callback: (value: SourceNode, parent?: SourceNode) => void, parent?: SourceNode) {
  const current = node(value);
  if (!current) return;
  callback(current, parent);
  for (const child of Object.values(current)) {
    if (Array.isArray(child)) child.forEach(value => visit(value, callback, current));
    else if (node(child)) visit(child, callback, current);
  }
}

export type SourceOrigin = number | ((offset: number) => number);
export interface SourceTree { readonly root: SourceNode; readonly opaqueScripts?: readonly number[]; offsetAt(index: number): number }
type OffsetShift = { readonly at: number; readonly length: number };

function originalOffset(shifts: readonly OffsetShift[], offset: number): number {
  let original = offset;
  for (const shift of shifts) {
    if (shift.at > offset) break;
    original += shift.length;
  }
  return original;
}

const entities: Record<string, string> = { '&quot;': '"', '&apos;': "'", '&amp;': '&', '&lt;': '<', '&gt;': '>' };

/** SFC markup is never parsed as JavaScript. Extract its scripts and expressions separately. */
export function sourceTrees(source: string, file: string): SourceTree[] {
  if (file.endsWith('.astro')) return astroSources(source, file);
  const result: SourceTree[] = [];
  const add = (text: string, expression = false, statements = false, origin: SourceOrigin = 0) => {
    if (!text.trim()) return;
    try {
      const root = parse(expression ? `(${text})` : text, { sourceType: 'unambiguous',
        plugins: ['typescript', 'jsx'], attachComment: false }) as unknown as SourceNode;
      result.push({ root, offsetAt: index => {
        const offset = Math.max(0, index - Number(expression));
        return typeof origin === 'number' ? origin + offset : origin(offset);
      } });
    } catch (error) {
      if (expression && statements) { add(text, false, false, origin); return; }
      throw new Error(`[saylo:auto-keys] Cannot analyze ${file}: ${error instanceof Error ? error.message : String(error)}. Use explicit includeKeys for unsupported syntax.`);
    }
  };
  if (file.endsWith('.svelte')) { svelteSources(source, file, add); return result; }
  if (!/\.vue$/.test(file)) { add(source); return result; }
  let cursor = 0, braces = 0, expressionQuote = '', attributeQuote = '', inTag = false;
  let removed = 0;
  const markupShifts: OffsetShift[] = [];
  // Inspect only markup between blocks. Raw scripts and real comments are each
  // consumed whole, so comment-looking JavaScript strings cannot erase code.
  const inspectPrefix = (text: string) => {
    for (let i = 0; i < text.length; i++) {
      const character = text[i]!;
      if (braces) {
        if (expressionQuote) {
          if (character === '\\') i++;
          else if (character === expressionQuote) expressionQuote = '';
        } else if ('\"\'`'.includes(character)) expressionQuote = character;
        else if (character === '{') braces++;
        else if (character === '}') braces--;
      } else if (character === '{' && (!attributeQuote && text[i + 1] === '{')) {
        braces = 2;
        i++;
      } else if (attributeQuote) {
        if (character === attributeQuote) attributeQuote = '';
      } else if (inTag) {
        if (character === '"' || character === "'") attributeQuote = character;
        else if (character === '>') inTag = false;
      } else if (character === '<' && /[a-z/!]/i.test(text[i + 1] ?? '')) inTag = true;
    }
  };
  const markup = source.replace(/<!--[^]*?-->|<(script|style)\b([^>]*)>([^]*?)<\/\1\s*>/gi,
    (whole, tag: string | undefined, attributes: string, body: string, offset: number) => {
      inspectPrefix(source.slice(cursor, offset));
      if (braces || attributeQuote || inTag)
        throw new Error(`[saylo:auto-keys] Comment or script markers inside template expressions or attributes in ${file} need an explicit includeKeys list.`);
      cursor = offset + whole.length;
      markupShifts.push({ at: offset - removed, length: whole.length });
      removed += whole.length;
      if (tag?.toLowerCase() === 'script') {
        if (/\bsrc\s*=/i.test(attributes))
          throw new Error(`[saylo:auto-keys] External SFC script/template sources in ${file} need an explicit includeKeys list.`);
        add(body, false, false, offset + 1 + tag.length + attributes.length + 1);
      }
      return '';
    });
  if (/<(?:script|template)\b[^>]*\bsrc\s*=/i.test(markup))
    throw new Error(`[saylo:auto-keys] External SFC script/template sources in ${file} need an explicit includeKeys list.`);
  for (const match of markup.matchAll(/{{([^]*?)}}/dg)) {
    const start = match.indices![1]![0];
    add(match[1]!, true, false, offset => originalOffset(markupShifts, start + offset));
  }
  for (const match of markup.matchAll(/(?:\s|<)(?:[:@][\w:.[\]-]+|v-[\w:.[\]-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/dg)) {
    const start = (match.indices![1] ?? match.indices![2]!)[0];
    const shifts: OffsetShift[] = [];
    let decoded = 0;
    const text = (match[1] ?? match[2]!).replace(/&(?:quot|apos|amp|lt|gt);/g, (entity, offset: number) => {
      shifts.push({ at: offset - decoded + 1, length: entity.length - 1 });
      decoded += entity.length - 1;
      return entities[entity]!;
    });
    const expression = /v-for\s*=/.test(match[0]) ? text.replace(/^[^]*?\s+(?:in|of)\s+/, '') : text;
    add(expression, true, true, offset => originalOffset(markupShifts,
      start + originalOffset(shifts, offset + text.length - expression.length)));
  }
  return result;
}
