# Review translations by source change

Save a comparison checkpoint with `saylo snapshot --out-file baseline.json` before changing the source catalog. Then run `review-report` against the current catalog. The report brings affected locales, review status, in-progress work and source references together under each relevant key.

```sh
npx --no-install saylo review-report --baseline baseline.json
npx --no-install saylo review-report --baseline baseline.json --reviews reviews.json \
  --file fr-edited.xlf --key-usage key-usage.json --json
```

The baseline can come from `saylo.config.json`. An approval ledger can come from the same config or `--reviews`. Supply a JSON, PO, or XLIFF workfile with `--file` to see source, target, and removal conflicts from the existing refresh logic. The command only reads its inputs.

The `saylo-review-report/v1` JSON result includes current source text and the old and current hashes. Baselines store hashes, so use version control for the previous source text. Rows cover source additions, changes and removals, plus unchanged keys with outstanding work. `untracked` identifies a key absent from both the current source and baseline, such as a retained orphan. `unavailable` indicates an unreadable source catalog. Each target entry includes its current translation, planned work, diagnostics, and approval or conflict details.

To attach usage evidence, run `saylo-key-usage --from src > key-usage.json` or save the result of `inspectKeyUsage()`. Use the same catalog settings, source scope, dynamic keys, and alias mapping as your Vite plugin. The report joins matching keys with project-relative file locations and forwards scan diagnostics. `reported` means a scan was supplied, `partial` means the scan has blocking diagnostics, and `not-provided` means no scan was supplied. An empty usage list by itself says nothing about whether a key can be removed. [Vite key usage options](../packages/vite/README.md)

Exit 0 means the report has no blocking catalog or workfile conflict. Missing translations and stale approvals can still appear. Exit 1 accompanies a report with a blocking catalog diagnostic or workfile conflict. Exit 2 indicates an invalid option or input, including a usage report from a different base locale.
