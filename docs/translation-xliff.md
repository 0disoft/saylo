# XLIFF 2.0 translation exchange

Use a Saylo export to exchange translation work with an XLIFF editor. Each UTF-8 `.xlf` or `.xliff` file contains the base language and one target language. Run a separate export for each target language.

```sh
npx --no-install saylo export --format xliff --locales fr --out-file fr.xlf
npx --no-install saylo import --file fr-edited.xlf --dry-run --diff
npx --no-install saylo import --file fr-edited.xlf --apply
npx --no-install saylo approve --reviews reviews.json --file fr-edited.xlf --dry-run
npx --no-install saylo approve --reviews reviews.json --file fr-edited.xlf --apply
```

`export` writes XML to stdout when you omit `--out-file`. For a file output, supply a new path outside the catalogs. The command prints a JSON receipt. If the locale has no open work, the command exits 2 without creating a file. Add `--baseline` or `--reviews` to include review tasks under the same rules as JSON or PO exports.

## Editing a workfile

- Edit the target in each unit and keep the source and unit ID intact. ICU arguments, plural branches, rich text tags and whitespace are plain text inside the segment. Use `translated`, `reviewed` or `final` for a completed target. A completed empty target represents an intentional empty translation. A segment in `initial` state is pending, even if the editor retains draft text.
- The `notes` include the message key, argument types and rich text tags. With `--metadata`, they can also include descriptions, glossary entries, screenshot references and length guidance. Notes are advisory. The default profile embeds the Saylo checkpoint in the Metadata module, including the source hash and original translation.
- `import` validates the current source and existing target before writing. If either changed since export, inspect the conflict with `saylo refresh --file fr-edited.xlf` or [review-report](translation-review-report.md). A refresh produces a JSON report whose `workfile` can be extracted for the next operation.
- Saylo approvals still require an explicit `approve`. Before approving, set unreviewed segments back to `initial`. XLIFF state alone does not update the ledger.

## Supported profile

The format uses one flat file and one segment per message. Editors must preserve the unit IDs, checkpoints and source text. Import rejects stripped checkpoints, changed identities, additional files or segments, and XML inline codes such as `<ph>` and `<pc>`. This profile does not accept arbitrary XLIFF documents or translate XLIFF 1.2. Use JSON or PO for catalog strings containing characters outside the XML 1.0 character set.

A local roundtrip with Translate Toolkit 3.21.2 exercised a French ICU plural through export, external editing and save, dry-run diff, import, and explicit approval. The exported and edited files both passed the OASIS Core and Metadata schemas. Other editors need to preserve the same profile. [OASIS XLIFF 2.0](https://docs.oasis-open.org/xliff/xliff-core/v2.0/os/xliff-core-v2.0-os.html) · [Translate Toolkit 3.21.2](https://pypi.org/project/translate-toolkit/3.21.2/)

## Keeping review data in a local checkpoint

Add `--xliff-checkpoint` to exchange a plain XLIFF file with an editor. Keep the JSON file locally and send only the XLIFF. Keep the returned XLIFF paired with the original checkpoint. Without this flag, Saylo still uses the inline Metadata profile.

```sh
npx --no-install saylo export --format xliff --locales fr --out-file fr.xlf --xliff-checkpoint fr.checkpoint.json
npx --no-install saylo import --file fr-edited.xlf --xliff-checkpoint fr.checkpoint.json --dry-run --diff --plan-id --json
npx --no-install saylo import --file fr-edited.xlf --xliff-checkpoint fr.checkpoint.json --apply --expect-plan "$PLAN_ID"
npx --no-install saylo approve --reviews reviews.json --file fr-edited.xlf --xliff-checkpoint fr.checkpoint.json --dry-run
npx --no-install saylo approve --reviews reviews.json --file fr-edited.xlf --xliff-checkpoint fr.checkpoint.json --apply
```

Set the `PLAN_ID` shell variable to the `planId` from the dry run. Repeat the preview if the catalogs or the proposed changes have changed. The JSON checkpoint contains the base text, source hashes, original targets and review context. Its digest binds the XLIFF file to that export. Saylo checks the file ID, languages, exact unit set and source text before planning import. Editors may reorder units and change notes. Keep every unit and mark work that is not ready for import or approval as `initial`. The checkpoint is required when using this profile with `refresh` or `review-report` as well. Use `--file` and `--xliff-checkpoint` for a single pair, or use a batch manifest to import several pairs together.

Both output paths must be new files outside the catalogs. Saylo stages both and publishes the checkpoint first. If publishing the second file fails, the JSON error receipt lists the file already written under `error.writtenFiles`. Use fresh output paths for a retry.

### Weblate 2026.12.1

A local roundtrip used the Docker image `weblate/weblate:2026.12.1.0` with Translate Toolkit 3.21.2. To repeat it, create a bilingual Weblate component that reads a local Git repository containing the exported `translations/fr.xlf`. Set the source language to English, the file mask to `translations/*.xlf`, the format to XLIFF 2.0 (`xliff2`) and placeables to Plain text (`xliff_placeables: plain`). In the fixture, the base catalog had one ICU plural, one slot with an empty French translation and one slot missing its French translation. Use the component editor or the units API to change the plural and download the original French file. Pass that file to the preview, plan-checked apply and explicit approval commands above. The [downloaded test fixture](../packages/typegen/test/fixtures/weblate-2026.12.1-fr.xlf) is used in the offline CLI regression. [Weblate XLIFF 2.0](https://docs.weblate.org/en/weblate-2026.12.1/formats/xliff2.html)

The downloaded file retained the existing explicit empty target and the pending state, and only the ICU change appeared in the import diff. Weblate's API reports both empty and pending as untranslated in this profile and rejects saving a new empty target as translated. Use a Saylo-supported editor to set new intentional empty targets. Approval is a separate Saylo step. [Weblate units API](https://docs.weblate.org/en/weblate-2026.12.1/api.html#units)

### Crowdin

Export one plain `.xliff` per target language and keep the paired checkpoint locally. In a file-based Crowdin project, upload the XLIFF as a source file. To seed an existing target, also upload it as translations for that language. In the editor, use **Download** to retrieve the original file format. Keep the full unit set in the download and match the languages to the original export. [Crowdin XLIFF 2.0](https://store.crowdin.com/xliff2.0) · [Upload files and translations](https://support.crowdin.com/uploading-files/) · [Download in the editor](https://support.crowdin.com/online-editor/)

```sh
npx --no-install saylo export --format xliff --locales fr --out-file fr.xliff --xliff-checkpoint fr.checkpoint.json
npx --no-install saylo import --file fr-returned.xliff --xliff-checkpoint fr.checkpoint.json --xliff-profile crowdin --dry-run --diff --plan-id --json
npx --no-install saylo import --file fr-returned.xliff --xliff-checkpoint fr.checkpoint.json --xliff-profile crowdin --apply --expect-plan "$PLAN_ID"
```

Set `PLAN_ID` to the preview's `planId`. The opt-in profile reads file-level notes and recognizes states on the segment or target. Saylo still requires the same file ID, unit IDs, languages and source text, and checks for stale source and target data against the current catalogs. Pending targets are skipped. A target filled with the source is skipped unless the original target already matched the source. Use a regular Saylo workfile to intentionally add a translation identical to the source. Crowdin's `final` state completes a translation for importing. Record Saylo approval separately with `saylo approve` using the same pair and profile, or through the local review editor. [Crowdin offline translation](https://support.crowdin.com/offline-translation/) · [Crowdin export settings](https://support.crowdin.com/project-settings/export/)

For a batch entry, set `"xliffProfile": "crowdin"` alongside `"xliffCheckpoint"`. A checkpointed review can resume an interrupted apply while the returned document and its export checkpoint still match the reviewed inputs. See [local batch review](./local-review.md#review-a-batch-of-translation-workfiles).

#### Check a returned file before import

```sh
saylo crowdin-check --file returned.xliff --xliff-checkpoint outgoing/work-fr.checkpoint.json --json
```

Use the corresponding checkpoint from a single-file export or a [translation handoff](translation-review-report.md#create-a-translation-handoff). The command can run outside the project and reads only the two files. The `saylo-crowdin-return/v1` report records their SHA-256 hashes and lists each expected unit by catalog key.

- `pending` includes absent targets and drafts in the normalized `initial` state. Target shape is reported as `absent`, `empty`, or `text`.
- `source-copy` is a completed-looking target that matches the source and will be skipped by the existing Crowdin import profile. A target that already matched the source at export can still be `completed`.
- `completed` includes explicit empty targets with a completion state. The summary counts empty targets and completed empty targets separately.
- `missing`, `invalid` and `source-changed` identify blocked units. Extra and duplicate unit IDs appear in diagnostics. The report collects these issues across a matched pair.

Exit 0 means the pair passes the Crowdin exchange checks, including when some units are pending or skipped. Exit 1 indicates blocking diagnostics, including a checkpoint mismatch or a changed source in the return. Exit 2 indicates invalid options, unreadable files or invalid UTF-8. Use the existing import dry run to check completed targets against live catalog text, ICU contracts and saved translations. Approval remains a separate step.

#### Check a batch of Crowdin returns

```sh
saylo crowdin-check --batch-manifest handoff/batch.json --json
```

Use the same `saylo-translation-batch/v1` manifest as the import dry run. Paths are relative to the manifest. Set `"xliffProfile": "crowdin"` and `"xliffCheckpoint"` for each Crowdin return. Entries for other formats or profiles are listed as skipped. The manifest must contain at least one Crowdin entry.

The `saylo-crowdin-return-batch/v1` report records the manifest SHA-256 and lists the files in manifest order. Each readable pair includes the single-file report with both input hashes. An unreadable or invalid UTF-8 pair is reported alongside the remaining files. Exit 2 takes precedence for input errors, exit 1 means at least one checked pair is blocked, and exit 0 means all checked pairs are compatible. Use the import dry run and explicit approval when applying translations.

#### Preview a Crowdin import

Run from a project with `saylo.config.json` or supply `--config`. Use the same optional `--locales` override when applying the plan.

```sh
saylo crowdin-check --batch-manifest handoff/batch.json --preview-import --json
saylo crowdin-check --batch-manifest handoff/batch.json --preview-import --emit-review-selection > recheck.json
```

The read-only `saylo-crowdin-preview/v1` JSON includes the original return diagnostics in `checks`. When all Crowdin pairs pass, `importPreview` evaluates the entire manifest, including other workfile formats. It contains the proposed changes, changeCount, diagnostics, managed relocations and planId. A blocked plan has a null ID. A failed return check leaves importPreview null.

Exit 0 means the plan is ready, even if some units are pending. Inspect the changes before using `saylo import --batch-manifest handoff/batch.json --apply --expect-plan <planId>`. For one file use `--file returned.xlf --xliff-checkpoint original.json` in both commands and add `--xliff-profile crowdin` to import. Use the standard import dry run for checkpoint resume or a restricted import selection. Approval remains a separate action.

Exit 1 means review is required. The selection includes pending, source-copy and disputed Crowdin units plus identifiable import conflicts. Missing current keys or targets appear in `unresolved`. File-level issues and unknown units remain in the diagnostics. With `--emit-review-selection`, stdout contains only the selection (v1 or managed v2), suitable for `saylo export --selection recheck.json`. On exit 1 the report goes to stderr and the selection may be partial. Exit 2 means invalid input or a project error. Discard redirected output on exit 2.

#### Reproduce the Crowdin exchange

From a Saylo source checkout, build the CLI and create a synthetic English-to-French probe.

```sh
npm run build
npm run verify:crowdin -- simulate
npm run verify:crowdin -- prepare .release/crowdin-probe
```

In an authorized file-based Crowdin test project with English source and French target, upload `saylo-crowdin-probe.xliff` as the source file. Upload `saylo-crowdin-translations.xliff` as French translations for that file. It proposes one ICU translation and one intentional empty target. Leave `Draft not ready` and `Copy of source text` untranslated. Download the original-format French file with the full unit set, and keep `saylo-crowdin-probe.checkpoint.json` locally. [Uploading translations](https://support.crowdin.com/uploading-translations/) · [Original-format downloads](https://support.crowdin.com/offline-translation/)

```sh
npm run verify:crowdin -- verify returned.xliff .release/crowdin-probe/saylo-crowdin-probe.checkpoint.json
```

The command uses a disposable local catalog. It compares single-file and batch previews, applies the guarded batch, checks the saved catalogs and verifies separate approval. Its report includes SHA-256 digests of the returned file and checkpoint. The expected changes are the ICU translation and the completed empty target. If Crowdin leaves the empty target pending, fills it from the source, or omits it, the probe fails and reports the mismatch. Preserve the downloaded file as-is when recording the result.

The simulated exchange covers pending draft text, a source-filled target, a completed empty target and an approved ICU translation. It runs the pair diagnosis before the guarded import. Authenticated Crowdin upload and download remain unverified.

## Import several workfiles together

Keep a local JSON manifest with each workfile and its optional checkpoint. Paths can be absolute or relative to the manifest. A separate checkpoint is only valid for an XLIFF workfile. Inline XLIFF, JSON and PO use just the workfile path.

```json
{
  "format": "saylo-translation-batch/v1",
  "files": [
    { "file": "fr/edited.xliff", "xliffCheckpoint": "fr/export.checkpoint.json", "xliffProfile": "crowdin" },
    { "file": "de/edited.xlf", "xliffCheckpoint": "de/export.checkpoint.json" },
    { "file": "ja/edited.po" },
    { "file": "ko/edited.json" }
  ]
}
```

```sh
npx --no-install saylo import --batch-manifest exchange/batch.json --dry-run --diff --plan-id --json
npx --no-install saylo import --batch-manifest exchange/batch.json --apply --expect-plan "$PLAN_ID"
```

Set `PLAN_ID` to the preview's `planId`. Preview again whenever the catalogs or input bytes change, including formatting in the manifest or checkpoints. Saylo validates each pair before planning and reports conflicting workfiles together. Pending XLIFF targets are skipped, and an explicit empty target can still be imported. Apply writes catalog files individually and reports completed writes if a later write fails. Approval is separate. Use the [local review editor](./local-review.md#review-a-batch-of-translation-workfiles) with `--batch-checkpoint` to preview and resume an interrupted apply and approve the whole batch when complete.
