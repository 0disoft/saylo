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
- The `notes` include the message key, argument types and rich text tags. With `--metadata`, they can also include descriptions, glossary entries, screenshot references and length guidance. Notes are advisory. The Metadata module carries the required Saylo checkpoint separately, including the source hash and the original translation.
- `import` validates the current source and existing target before writing. If either changed since export, inspect the conflict with `saylo refresh --file fr-edited.xlf` or [review-report](translation-review-report.md). A refresh produces a JSON report whose `workfile` can be extracted for the next operation.
- Saylo approvals still require an explicit `approve`. Before approving, leave only units whose targets you have reviewed, or set unreviewed segments back to `initial`. XLIFF state alone does not update the ledger.

## Supported profile

The format uses one flat file and one segment per message. Editors must preserve the unit IDs, checkpoints and source text. Import rejects stripped checkpoints, changed identities, additional files or segments, and XML inline codes such as `<ph>` and `<pc>`. This profile does not accept arbitrary XLIFF documents or translate XLIFF 1.2. Use JSON or PO for catalog strings containing characters outside the XML 1.0 character set.

A local roundtrip with Translate Toolkit 3.21.2 exercised a French ICU plural through export, external editing and save, dry-run diff, import, and explicit approval. The exported and edited files both passed the OASIS Core and Metadata schemas. Other editors need to preserve the same profile. [OASIS XLIFF 2.0](https://docs.oasis-open.org/xliff/xliff-core/v2.0/os/xliff-core-v2.0-os.html) · [Translate Toolkit 3.21.2](https://pypi.org/project/translate-toolkit/3.21.2/)
