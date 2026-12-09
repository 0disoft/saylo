# Astro multilingual content starter

This starter uses Astro to build static article pages and Saylo to translate the site UI. The exported directory includes the Saylo packages as local tarballs and can be used independently of this repository.

## Export and build

Run the exporter from the Saylo checkout with Node 24. Choose an empty directory outside the checkout.

```sh
npm ci --ignore-scripts
npm run prepare:starter:astro -- --out-dir ../my-content-site
cd ../my-content-site
npm install --ignore-scripts
SAYLO_SITE_URL=https://www.example.com npm run build
```

In PowerShell, set `$env:SAYLO_SITE_URL = 'https://www.example.com'` before running `npm run build`. Use the site's actual HTTP(S) origin without a path, query or fragment. For local preview use `npm run preview` after building. Set the same variable before running `npm run dev`.

Publish `dist/` at the origin root with directory-index routing. The starter writes a sitemap at `/sitemap.xml` and uses trailing slashes for page URLs.

## Publish translations of an article

Create one Markdown file per translation in `src/content/articles/`. Give translations of the same article the same `articleId`. Use a declared locale from `src/lib/locales.ts` and a language-specific slug. Slugs use Unicode letters, numbers and hyphens, with combining marks allowed after the first character of a segment.

```yaml
---
articleId: kyoto-morning
locale: en
slug: kyoto-morning
title: A morning walk in Kyoto
description: A short walk along the Kamo River with time to stop.
draft: false
---
```

The locale and slug produce `/en/articles/kyoto-morning/`. Set `draft: false` once the translation is ready. Drafts and missing translations have no public URL, language switcher link, or sitemap entry. The article title, description, and body are rendered to static HTML. Saylo's `locales/<locale>/common.json` holds the shared UI messages.

The article inventory generates page routes, self-canonical URLs, language switcher links and `hreflang` groups for both HTML and the sitemap. A different slug is allowed for each translation. When changing an already public address, configure its redirection on your host.

## Review before publishing

With the same `SAYLO_SITE_URL` set, run `npm run --silent publication:report` to get a JSON report. Each article row identifies its `articleId`, locale and Markdown file. The report flags missing bodies, unavailable source articles and missing or stale reviews. Draft rows are visible for editorial work and excluded from the build gate. The report leaves the Markdown, approval ledger and existing `dist/` intact.

The base-locale article is the default source for a group. A sole published article without a base-locale counterpart can be its own source. Set `sourceLocale` when a group has several published languages and uses a different original. Use the same source locale on any published entries that specify it.

Review the translation against its source, then copy that row's `reviewRevision` into the translation's `reviewedRevision` frontmatter field. Changes to the title, description or body of either article require a fresh review. Slugs and draft flags are outside the revision digest.

The report also checks the shared UI keys declared in `src/lib/labels.ts` for each published locale other than the catalog base locale. It uses the Saylo approval ledger at `reviews.json` by default, or the `reviews` path already configured in `saylo.config.json`. Export the workfile, review the UI translations and record the approval using the existing CLI.

```sh
npm exec -- saylo export --reviews reviews.json --out-file ui-work.json
npm exec -- saylo approve --reviews reviews.json --file ui-work.json --apply
```

Run `npm run build:strict` in publishing CI to fail the build for unresolved published article or required UI reviews. The regular `npm run build` keeps using the existing draft and catalog rules.

Run `npm run verify:starter:astro` from the Saylo checkout to check the exported starter in an independent installation.
