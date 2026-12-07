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
