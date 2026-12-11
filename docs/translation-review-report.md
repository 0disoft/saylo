# Review translations by source change

Save a comparison checkpoint with `saylo snapshot --out-file baseline.json` before changing the source catalog. Then run `review-report` against the current catalog. The report brings affected locales, review status, in-progress work and source references together under each relevant key.

```sh
npx --no-install saylo review-report --baseline baseline.json
npx --no-install saylo review-report --baseline baseline.json --reviews reviews.json \
  --file fr-edited.xlf --key-usage key-usage.json --json
```

The baseline can come from `saylo.config.json`. An approval ledger can come from the same config or `--reviews`. Supply a JSON, PO, or XLIFF workfile with `--file` to see source, target, and removal conflicts from the existing refresh logic. The report only reads its inputs.

The `saylo-review-report/v1` JSON result includes current source text and the old and current hashes. Baselines store hashes, so use version control for the previous source text. Rows cover source additions, changes and removals, plus unchanged keys with outstanding work. `untracked` identifies a key absent from both the current source and baseline, such as a retained orphan. `unavailable` indicates an unreadable source catalog. Each target entry includes its current translation, planned work, diagnostics, and approval or conflict details.

To attach usage evidence, run `saylo-key-usage --from src > key-usage.json` or save the result of `inspectKeyUsage()`. Use the same catalog settings, source scope, dynamic keys, and alias mapping as your Vite plugin. The report joins matching keys with project-relative file locations and forwards scan diagnostics. `reported` means a scan was supplied, `partial` means the scan has blocking diagnostics, and `not-provided` means no scan was supplied. An empty usage list by itself says nothing about whether a key can be removed. [Vite key usage options](../packages/vite/README.md)

Exit 0 means the report has no blocking catalog or workfile conflict. Missing translations and stale approvals can still appear. Exit 1 accompanies a report with a blocking catalog diagnostic or workfile conflict. Exit 2 indicates an invalid option or input, including a usage report from a different base locale.

## Assign translation work to a team

Use `--select-work` to save the review's pending add and review tasks as a `saylo-translation-selection/v1` document. Use `--locales` to choose target languages, then remove unassigned entries from the selection file. Each entry contains just `locale`, `namespace`, and `id`. A blocked review emits the regular diagnostic report and leaves the requested selection output unwritten.

```sh
saylo review-report --baseline baseline.json --locales fr --select-work --out-file fr-team.json
saylo export --selection fr-team.json --out-file fr-work.json
saylo refresh --selection fr-team.json --file fr-work.json --workfile-only --out-file fr-ready.json
saylo import --selection fr-team.json --file fr-ready.json --dry-run
```

By default, refresh outputs a report containing the new `workfile`. With `--workfile-only`, a successful refresh emits the JSON workfile itself. Use `--out-file` to save it to a new file and pass that file directly to import. If refresh is blocked, `--workfile-only` prints the full report, exits with status 1, and leaves the output path unwritten.

Export and refresh admit current tasks only for the selected identities. Refresh and import both reject workfiles containing an entry outside the selection, even if that entry has an empty draft. Import still checks each edited entry's source and translation checkpoints before `--apply`. Pass the same selection on each command to carry the assignment through the exchange.

The selection works with JSON v1–v3, PO, and XLIFF. For XLIFF export, keep the existing single target option, for example `--locales fr --format xliff`, and use a selection for that locale. Catalog validation still runs with the configured project scope. Omit `--selection` to use the existing whole-workfile workflow.

## Create a translation handoff

```sh
saylo review-report --baseline baseline.json --locales fr,ko --handoff outgoing --format xliff
```

Use a new directory whose parent exists outside the locale tree. Saylo selects pending add and review tasks from one inspection and saves the current source hashes in `baseline.json` and the assigned identities in `selection.json`. A configured message registry carries its stable IDs into the snapshot, selection and workfiles.

Each locale with work has its own `work-<locale>` file. The format defaults to JSON and accepts `po` or `xliff`. XLIFF includes a separate local checkpoint per locale. Add `--handoff-xliff-profile crowdin` to record the existing Crowdin return profile in the XLIFF batch. Use `--metadata` to include translator notes or `--with-context` to include arguments and allowed rich-text tags in JSON or PO.

`handoff.json` records the tasks and SHA-256 digests of the generated files. The same inputs produce the same file bytes. Keep the original directory to preserve those hashes and send each translator only their language's workfile. Copy the directory to `returned` and put the edited files there under their original names. Keep the selection and XLIFF checkpoints from the original handoff.

```sh
saylo import --batch-manifest returned/batch.json --selection returned/selection.json --dry-run --diff --plan-id --json
saylo import --batch-manifest returned/batch.json --selection returned/selection.json --apply --expect-plan "$PLAN_ID"
```

Use the dry run's `planId` for the apply. The generated `batch.json` uses the existing import format. Import validates the returned work against the live catalogs and the frozen selection. Use `saylo approve` or the local review editor to record approval separately.

When there are no tasks, the command exits 0 with `outcome: "no-work"` and leaves the destination uncreated. A blocked review exits 1 with its diagnostics. The batch manifest is published last, so an interrupted write can leave artifacts without an import entry point. Use a fresh output directory when regenerating a handoff.

## Merge work from multiple teams

```sh
saylo import --file fr-ready.json --file ko-ready.xlf --dry-run --diff
saylo import --file fr-ready.json --file ko-ready.xlf --apply --json
```

Repeat `--file` with `import` to plan all edits against one catalog inspection. You can mix JSON, PO, and XLIFF. Entries with the same locale, namespace, key, and checkpoints can supply one completed edit or the same edit more than once. A pending draft with matching checkpoints can accompany a completed edit. If the same entry has different checkpoints or completed edits, the whole batch is blocked and the diagnostic names the workfiles. An import selection applies to every file in the batch.

The combined plan keeps the `saylo-translation-import/v1` report and uses the existing root lock and atomic replacement per catalog file. A late write error reports completed replacements in `writtenFiles`.

### Apply a reviewed plan

```sh
saylo import --file fr-ready.json --file ko-ready.xlf --dry-run --diff --plan-id --json
saylo import --file fr-ready.json --file ko-ready.xlf --apply --expect-plan "$PLAN_ID"
```

Set `PLAN_ID` to the returned `planId`. Reuse the workfile order and selection in the same workspace. The ID covers the effective edits, exact catalog bytes checked by the writer, and selected identities. A blocked preview returns `planId: null`. If a new plan differs, the guarded apply exits 1 and reports `IMPORT_PLAN_CHANGED` before writing. After a partial apply, generate a fresh preview for any remaining work. [Local browser workflow](local-review.md#review-a-batch-of-translation-workfiles)

## Require approvals in CI

```sh
saylo review-report --selection fr-team.json --require-approved --json
```

Use the project's configured baseline and approval ledger or pass `--baseline` and `--reviews`. The `approvalGate` field in the report lists every selected locale and key in selection order. An entry passes when the ledger matches both the current source contract and the target text. The gate distinguishes missing translations, absent approvals, changed source, changed translation, removed source keys, unreadable catalogs, and locales outside the report targets.

Exit 1 means a selected entry failed the gate or the report has a blocking catalog or workfile conflict. Missing or unapproved translations outside the selection can still appear in the report and do not affect the gate. Exit 2 indicates invalid options or inputs. An empty selection passes the approval gate. Use `--select-work` in a separate command to produce a selection file.
