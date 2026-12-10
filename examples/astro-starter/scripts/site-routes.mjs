import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { approveRouteRedirects, planRouteChanges } from './route-plan.mjs';

const help = 'Usage: npm run --silent site:routes -- --before <index.json> --after <route-index.json> ' +
  '[--aliases <aliases.json>] [--status 301|308] [--approve-plan <planId>]';
const readJson = async file => JSON.parse(await readFile(file, 'utf8'));

try {
  const { values } = parseArgs({ options: {
    before: { type: 'string' }, after: { type: 'string' }, aliases: { type: 'string' }, status: { type: 'string' },
    'approve-plan': { type: 'string' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) console.log(help);
  else {
    if (!values.before || !values.after) throw new Error(help);
    const status = values.status ?? '301';
    if (status !== '301' && status !== '308') throw new Error('--status must be 301 or 308.');
    const [before, after, aliases] = await Promise.all([
      readJson(values.before), readJson(values.after), values.aliases === undefined ? [] : readJson(values.aliases),
    ]);
    const plan = planRouteChanges(before, after, { aliases, status: Number(status) });
    const result = values['approve-plan'] === undefined ? plan : approveRouteRedirects(plan, values['approve-plan']);
    console.log(JSON.stringify(result, null, 2));
    if (plan.blocked) process.exitCode = 1;
  }
} catch (error) {
  console.error(`[saylo:site-routes] ${error.message}`);
  process.exitCode = 1;
}
