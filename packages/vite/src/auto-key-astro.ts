import { createRequire } from 'node:module';
import { node, visit } from './auto-key-sources.js';
import type { SourceTree } from './auto-key-sources.js';

interface AstroCompiler {
  parse(source: string): {
    ast: { frontmatter?: { program: unknown }; body: unknown[] };
    diagnostics: readonly { severity: string; text: string }[];
  };
}

function compilerFor(file: string): AstroCompiler {
  const project = createRequire(file);
  try {
    const astro = createRequire(project.resolve('astro/package.json'));
    return astro('@astrojs/compiler-rs') as AstroCompiler;
  } catch (cause) {
    throw new Error(`[saylo:auto-keys] Cannot load the Astro 7 compiler for ${file}. Install Astro 7 in the app or use explicit includeKeys.`, { cause });
  }
}

function externalScript(value: unknown): boolean {
  const input = node(value);
  if (input?.type === 'JSXExpressionContainer') return externalScript(input.expression);
  if (input?.type === 'TemplateLiteral') {
    const first = (input.quasis as { value: { cooked: string } }[])[0];
    return /^(?:https?:)?\/\//i.test(first?.value.cooked ?? '');
  }
  return input?.type === 'Literal' && typeof input.value === 'string' && /^(?:https?:)?\/\//i.test(input.value);
}

/** Astro's compiler parses the component. Normalize the ESTree nodes used by the shared analysis. */
export function astroSources(source: string, file: string): SourceTree[] {
  const compiler = compilerFor(file);
  const { ast, diagnostics } = compiler.parse(source);
  const error = diagnostics.find(item => item.severity === 'error');
  if (error) throw new Error(`[saylo:auto-keys] Cannot analyze ${file}: ${error.text}. Use explicit includeKeys for unsupported syntax.`);
  if (!Array.isArray(ast?.body)) throw new Error(`[saylo:auto-keys] Unexpected Astro syntax tree for ${file}.`);

  const offsetAt = (index: number) => index;
  const roots: SourceTree[] = [];
  const scripts: unknown[] = [ast.frontmatter?.program];
  const opaqueScripts: number[] = [];
  const markup = { type: 'AstroTemplate', body: ast.body };
  visit(markup, current => {
    const mutable = current as { type: string; program?: unknown };
    if (current.type === 'AstroScript') {
      scripts.push(current.program);
      delete mutable.program;
    }
    if (current.type === 'JSXOpeningElement' && node(current.name)?.name === 'script') {
      for (const attribute of current.attributes as unknown[]) {
        const attr = node(attribute);
        if (attr?.type === 'JSXSpreadAttribute' || node(attr?.name)?.name === 'src' && !externalScript(attr?.value)) {
          opaqueScripts.push(Number(attr?.start ?? current.start));
        }
      }
    }
    if (current.type === 'JSXSpreadAttribute') mutable.type = 'SpreadElement';
  });
  for (const program of scripts) {
    if (node(program)) roots.push({ root: { type: 'File', program }, offsetAt });
  }
  roots.push({ root: markup, offsetAt, opaqueScripts });
  for (const { root } of roots) visit(root, current => {
    const mutable = current as { type: string };
    if (current.type === 'Literal' && typeof current.value === 'string') mutable.type = 'StringLiteral';
    if (current.type === 'Property' && current.kind === 'init' && !current.method) mutable.type = 'ObjectProperty';
    if (current.type === 'PropertyDefinition') mutable.type = 'ClassProperty';
  });
  return roots;
}
