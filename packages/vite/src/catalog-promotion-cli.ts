#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { applyCatalogPromotion, createFileCatalogPromotionStore, planCatalogPromotion, planCatalogRollback,
  readCatalogReleaseInventory } from './catalog-promotion.js';
import { readCatalogVerificationConcurrency } from './catalog-release-preflight.js';

const help = `Usage: saylo-catalog-release <plan|apply|rollback> --store <directory> --contract <file.json> [options]
       saylo-catalog-release inventory --store <directory> --manifest <path> [--against <path>]

  inventory --manifest <path> [--against <path>]    List immutable files and optional reuse candidates as JSON.
  plan --manifest <releases/<sha256>/manifest.json>  Verify a candidate and print a promotion plan.
  apply --plan <file.json>                          Revalidate and apply a saved plan. Prints a receipt.
  rollback --receipt <file.json>                    Verify and print a plan to restore the prior manifest.
  --reviews <file.json>                             Approval ledger for an app that requires reviews.
  --verification-concurrency <1-32>                Concurrent catalog reads for plan, apply or rollback (default 8).
  --help, -h                                        Show this help.

The local store uses current.json and immutable files under releases/ and, for v2, blobs/.
The inventory reads only manifests. Promotion verifies object availability and integrity before apply changes the pointer.`;

const readJson = async (file: string) => JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));

async function main(args: readonly string[]) {
  const { positionals, values } = parseArgs({ args: [...args], allowPositionals: true, options: {
    store: { type: 'string' }, contract: { type: 'string' }, reviews: { type: 'string' }, manifest: { type: 'string' },
    against: { type: 'string' }, 'verification-concurrency': { type: 'string' },
    plan: { type: 'string' }, receipt: { type: 'string' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) { console.log(help); return; }
  const [command] = positionals;
  if (positionals.length === 1 && command === 'inventory') {
    if (!values.store || !values.manifest ||
        (['contract', 'reviews', 'plan', 'receipt', 'verification-concurrency'] as const).some(name => values[name] !== undefined))
      throw new TypeError('inventory requires --store and --manifest, with optional --against.');
    const store = await createFileCatalogPromotionStore(values.store);
    console.log(JSON.stringify(await readCatalogReleaseInventory(store, values.manifest,
      values.against === undefined ? {} : { against: values.against })));
    return;
  }
  if (positionals.length !== 1 || (command !== 'plan' && command !== 'apply' && command !== 'rollback'))
    throw new TypeError('Choose inventory, plan, apply or rollback. Run saylo-catalog-release --help for options.');
  if (values.against !== undefined) throw new TypeError('--against is only supported by inventory.');
  const input = command === 'plan' ? 'manifest' : command === 'apply' ? 'plan' : 'receipt';
  if (!values.store || !values.contract || !values[input] ||
      (['manifest', 'plan', 'receipt'] as const).some(name => name !== input && values[name] !== undefined))
    throw new TypeError(`${command} requires --store, --contract and --${input}.`);
  const limit = values['verification-concurrency'];
  if (limit !== undefined && !/^\d+$/.test(limit))
    throw new TypeError('--verification-concurrency must be an integer between 1 and 32.');
  const verificationConcurrency = limit === undefined ? undefined : readCatalogVerificationConcurrency(Number(limit));
  const options = { store: await createFileCatalogPromotionStore(values.store), contract: await readJson(values.contract),
    ...(values.reviews === undefined ? {} : { reviews: values.reviews }),
    ...(verificationConcurrency === undefined ? {} : { verificationConcurrency }) };
  const result = command === 'plan' ? await planCatalogPromotion(options, values.manifest!)
    : command === 'apply' ? await applyCatalogPromotion(options, await readJson(values.plan!))
    : await planCatalogRollback(options, await readJson(values.receipt!));
  console.log(JSON.stringify(result));
}

try { await main(process.argv.slice(2)); }
catch (error) {
  console.error(`[saylo:catalog-release] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
