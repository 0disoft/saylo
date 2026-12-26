# @0disoft/saylo-typegen

TypeScript declaration generator (`AppSchema`, `AppRichTextSchema`) and `saylo` catalog workflow CLI (initialization, validation, migration, PO/XLIFF exchange, workfiles, and review approvals).

## Translation review workspace

Run `saylo review --config saylo.config.json` and open the full local link printed by the CLI. The first message opens automatically. Search by key or text and narrow the queue by language, namespace or review state. Identical diagnostics are grouped with their occurrence count.

Compare the source and saved translation before editing the draft. Placeholder types, permitted tags, glossary entries and suggested length limits appear when supplied. **Validate draft** checks the text without saving it. **Save translation** writes the edit locally. Select the saved entry and confirm the reviewer before using **Approve saved translation**. **View report** shows the complete action response. Use **Refresh catalogs** to reread changes made outside the editor.

## Refresh route impact in the review UI

Save the entire result of `routeReviewImpact(current, currentEvidence, previous, previousEvidence)` from `@0disoft/saylo-typegen/v2` as JSON. Build the current project with the same managed registry, catalogs and approval file used for review.

```sh
saylo review --config saylo.config.json --impact impact.json
```

Regenerate the report externally at the same path, then choose **Refresh catalogs**. The server reads the selected report during refresh. Searches and filters reuse the in-memory view. The review server does not watch files or regenerate comparisons.

Reports with `saylo-impact-inputs/v1` provenance include fingerprints of message content, effective approvals and route evidence for both builds. **Matched** covers the local catalog and effective approvals only. The server has no independent copy of the previous release or original route inputs. Fingerprints detect mismatches and do not authenticate the author.

The file must be readable JSON at startup. During refresh, a missing or incomplete replacement produces a read warning. A mismatched report produces a validation warning. The UI keeps the last verified result marked stale, or reports that impact is unavailable on first validation. Restore or regenerate the file and refresh. Reports without provenance at launch remain static until restart. Refreshing impact alone does not change the catalog revision used for saves and approvals.

Approval comparison covers every compiled locale, including those outside the review queue selected by `checkLocales`. New route starters configure `reviews` as `.saylo-reviews.json` so builds see the same approvals as the review server. In an older project using the default review file, set `reviews` to that existing managed ledger in your project config before regenerating reports. Keep the ledger and registry together.

## Route demo for Vite

In an existing Vite app with a static ESM config and an unused Saylo integration path, preview the changes first. Use the project-local CLI and Vite binaries.

```sh
saylo init --v2 --routes --preview
saylo init --v2 --routes --apply
saylo bindings --v2 --check
vite build --config saylo.demo.config.mjs
vite preview --config saylo.demo.config.mjs
```

Install the dependencies listed by the CLI before building. Open `/saylo.html`. The default demo uses English and Korean. Korean base locales get English as the alternate. Other base locales start with English sample copy and a Korean alternate. Replace sample text with your own translations.

The Vite dev server uses live updates and prepares the active page from the development bundle. **Prefetch detail** extends the current selection without leaving home. In the production preview, open the network panel with browser caching disabled. Home should request the route index, home descriptor and shared and home translations. Choose **Prefetch detail**, then **Detail**. The second action should reuse the prefetched assets. Switch language and return home. The static estimates in `dist-saylo-demo/saylo/delivery-report.json` include resolver metadata and segments.

The demo uses logical pages from `src/saylo/routes.ts` and leaves the app router intact. Both client and server scopes use the same list. The generated page runs on the client. The production resolver caches four descriptors. Call `dispose()` on the object returned by `createAppI18n()` when unmounting.

## Vite v2 declaration sync

For a project created by `saylo init --v2`, run these commands from the app root.

```sh
saylo bindings --v2 --write
saylo bindings --v2 --check
```

Use exactly one mode. Add `--config path/to/saylo.config.json` to select a project or `--json` for machine-readable output. The target is always `src/saylo/generated.d.ts` relative to the config directory. Register new keys before regenerating. Reload the app after a message signature change.

Check mode never writes. It exits 0 for current declarations, 1 for missing, stale or unmarked declarations, and 2 on errors. For existing files, check mode reports the first difference as a one-based line and column (JSON `difference.line` and `difference.column`). It skips the generated checksum when comparing body changes. Write mode creates missing declarations and atomically replaces intact generated files. An older starter file can be adopted when its body matches the current generator. If an old file differs or a managed file was edited, move it aside first, regenerate and review the diff. Keep custom types in a separate file. Neither command updates the registry or standalone migration outputs.

## Installation

```sh
npm install -D @0disoft/saylo-typegen
npm install @0disoft/saylo-core
```

Requires Node.js 24.x. `@0disoft/saylo-core` is needed when consuming generated types in app code.

## Generating types (`saylo-typegen`)

Generate `.d.ts` declarations from your base locale (`locales/<locale>/<namespace>.json`):

```sh
npx saylo-typegen --locales-dir locales --base-locale en --out-file generated.d.ts
```

When a base message defines a `richText` tag allowlist, `AppRichTextSchema` is emitted alongside `AppSchema`:

```ts
export type AppRichTextSchema = {
  'demo:terms': 'link' | 'strong';
  'demo:empty': never;
};
```

See [strict rich text types](../../docs/rich-text-types.md) for renderer validation.

Connect `AppSchema` to `@0disoft/saylo-core` in TypeScript (or via JSDoc `Store<AppSchema>` in JavaScript):

```ts
import { readFile } from 'node:fs/promises';
import { parseCatalog, createStore } from '@0disoft/saylo-core';
import type { AppSchema } from './generated.js';

const read = async (locale: string) => parseCatalog(
  await readFile(`locales/${locale}/demo.json`, 'utf8'),
  { locale, namespace: 'demo', sourceName: `locales/${locale}/demo.json` },
);

const store = createStore<AppSchema>({
  baseLocale: 'en',
  locale: 'fr',
  timeZone: 'UTC',
  catalogs: [await read('en'), await read('fr')],
});
console.log(store.t('demo:greeting', { name: 'Saylo' }));
store.dispose();
```

- All catalogs under `--locales-dir` are validated before writing; invalid catalogs leave the existing `.d.ts` untouched.
- In TypeScript projects using Vite, run `saylo-typegen` (or `vite dev` with `typegen`) before `tsc` and `vite build`.

## Shared project config (`saylo.config.json`)

Both `@0disoft/saylo-vite` (`loadProjectConfig()`) and the `saylo` CLI read `saylo.config.json`:

```json
{
  "format": "saylo-project/v1",
  "localesDir": "locales",
  "baseLocale": "en",
  "checkLocales": ["fr", "ko"],
  "typegen": { "outFile": "generated.d.ts" }
}
```

## Catalog workflow CLI (`saylo`)

### Project setup & migration

- **Diagnose a project**: `npx --no-install saylo doctor` checks the Node.js version, the Saylo versions visible from the project, the shared JSON config, catalog contracts and completeness, and the configured declaration file. Add `--json` for a single `saylo-doctor/v1` report.
- **Initialize a Vite app**: `npx saylo init --base-locale en` previews changes; add `--apply` to write files. See [init guide](../../docs/init.md) ([React](../../docs/init-react.md), [SvelteKit](../../docs/init-sveltekit.md)).
- **Migrate from i18next**: `npx saylo migrate --from i18next --file namespace.json --locale en --namespace common --out-file out.json` (also exported programmatically as `migrateI18next` from `@0disoft/saylo-typegen/migrate`). See [migration guide](../../docs/migration.md) and [directory migration](../../docs/migration-directory.md).

Doctor reads `saylo.config.json` in the current directory by default. Use `--config path/to/saylo.config.json` for another project config. Paths inside that config resolve from the config's directory. Doctor inspects local package manifests and compares the existing declaration to an in-memory render. It makes no changes and executes no app or Vite configuration. An optional `typegen` section is reported as `not-configured`.

Exit codes are `0` for a healthy report, `1` for findings, and `2` for invalid command usage. Use `saylo check` for source baselines and review approvals. For browser and Vite sync diagnostics, see the [runtime support report](../../docs/support-report.md).

### Validation & baselines

```sh
npx saylo check --config saylo.config.json --json
npx saylo sync --config saylo.config.json --dry-run --json
npx saylo snapshot --config saylo.config.json --out-file saylo-baseline.json
```

- `check` validates JSON, ICU syntax, argument contracts, rich text tags, extra translation keys, and missing entries across `checkLocales`.
- `sync --dry-run` reports `add`, `review`, and `retain` actions without modifying files.
- `snapshot` writes SHA-256 source checkpoints (`saylo-baseline.json`) for detecting `SOURCE_CHANGED` and `SOURCE_ADDED` across edits.

### Translation exchange & approvals

#### Export a workfile

```sh
npx saylo export --with-context --config saylo.config.json --out-file translation-work.json
npx saylo export --format xliff --locales fr --out-file fr.xlf --config saylo.config.json
```

See [PO exchange](../../docs/translation-po.md) and [XLIFF 2.0 exchange](../../docs/translation-xliff.md) for format details.

Use `npx saylo review-report --baseline baseline.json --handoff outgoing --format xliff` to create per-locale workfiles, local checkpoints and an import batch from pending review tasks. [Translation handoff workflow](../../docs/translation-review-report.md#create-a-translation-handoff)

Use `npx saylo crowdin-check --file returned.xliff --xliff-checkpoint outgoing/work-fr.checkpoint.json --json` to check a Crowdin return before the import dry run. [Crowdin return checks](../../docs/translation-xliff.md#check-a-returned-file-before-import) For several returns, use `npx saylo crowdin-check --batch-manifest handoff/batch.json --json`. [Batch diagnostics](../../docs/translation-xliff.md#check-a-batch-of-crowdin-returns)

Add `--preview-import` to compare the checked returns with the current project and obtain a guarded plan ID. Add `--emit-review-selection` to save the entries needing attention. [Preview and recheck Crowdin work](../../docs/translation-xliff.md#preview-a-crowdin-import)

#### Preview & apply imports

```sh
npx saylo import --file translation-work.json --dry-run --diff
npx saylo import --file translation-work.json --apply --json
```

Use `--plan-id` with `--dry-run --json` and `--expect-plan <id>` with `--apply` to guard CI applies against stale workfiles, or pass multiple `--file` flags to batch team imports. See [change-driven review](../../docs/translation-review-report.md).

#### Refresh an in-progress workfile

```sh
npx saylo refresh --file translation-work.json --out-file refresh-report.json --config saylo.config.json
# Extract the merged workfile after verifying exit 0
jq '.workfile' refresh-report.json > refreshed-work.json
```

#### Approval ledger (`reviews`) & CI report

```sh
npx saylo approve --reviews saylo-reviews.json --file review-work.json --apply --json
npx saylo review-report --baseline saylo-baseline.json --require-approved --json
```

When `requireReviewedTranslations: true` and `reviews` are set in `saylo.config.json`, Vite production builds also enforce review approvals.

### Exit codes

- `0`: success (`check` clean, `refresh` without conflicts, `import`/`approve` valid).
- `1`: validation diagnostics, conflicts, or blocked apply.
- `2`: invalid options, config, or filesystem errors (`130` / `143` on `SIGINT` / `SIGTERM`).

## Related packages

- [@0disoft/saylo-core](https://github.com/0disoft/saylo/tree/main/packages/core#readme) — consumes `AppSchema`
- [@0disoft/saylo-vite](https://github.com/0disoft/saylo/tree/main/packages/vite#readme) — automatic background typegen in Vite dev
- [@0disoft/saylo-react](https://github.com/0disoft/saylo/tree/main/packages/react#readme) · [@0disoft/saylo-svelte](https://github.com/0disoft/saylo/tree/main/packages/svelte#readme) · [@0disoft/saylo-vue](https://github.com/0disoft/saylo/tree/main/packages/vue#readme) — typed framework adapters

## Support and license

- Support & security: see [SUPPORT.md](../../SUPPORT.md) and [SECURITY.md](../../SECURITY.md)
- License: Apache-2.0 (`LICENSE` and `NOTICE` included in tarball)
