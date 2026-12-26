import path from 'node:path';
import { parseArgs } from 'node:util';
import { CatalogUsageError } from './catalog-cli-options.js';
import { readInitFile } from './init.js';
import { withOutputLock } from './output-lock.js';
import { buildMessageProject } from './v2.js';
import { declarationPath, isManagedDeclaration, markDeclaration, viteDeclaration } from './vite-declarations.js';
import { writeGenerated } from './write.js';

const usage = 'Usage: saylo bindings --v2 (--check | --write) [--config saylo.config.json] [--json]';

export async function runBindings(args: readonly string[]) {
  const { values } = parseArgs({ args: [...args], options: {
    v2: { type: 'boolean' }, check: { type: 'boolean' }, write: { type: 'boolean' },
    config: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) { console.log(usage); return; }
  if (!values.v2 || Boolean(values.check) === Boolean(values.write)) throw new CatalogUsageError(usage);
  const config = path.resolve(values.config ?? 'saylo.config.json');
  const root = path.dirname(config);
  const file = path.join(root, declarationPath);
  const read = () => readInitFile(root, declarationPath);
  const before = read();
  const existing = before?.replaceAll('\r\n', '\n');
  const project = await buildMessageProject(config);
  const body = viteDeclaration(project.bindings.types);
  const expected = markDeclaration(body);
  const report = (status: string) => console.log(values.json
    ? JSON.stringify({ file, status }) : `[saylo:bindings] ${status} ${file}`);
  if (existing === expected) return report('current');
  if (values.check) {
    report(existing === undefined ? 'missing' : existing === body ? 'unmarked' : 'stale');
    process.exitCode = 1;
    return;
  }
  if (existing !== undefined && existing !== body && !isManagedDeclaration(existing))
    throw new Error(`Refusing to overwrite ${file}. Back up and move the edited or unrecognized declaration first.`);
  const result = await withOutputLock(file, lock =>
    writeGenerated(file, expected, () => read() === before, { lock }));
  if (result === 'cancelled') throw new Error(`Declaration changed during generation: ${file}`);
  report(result);
}
