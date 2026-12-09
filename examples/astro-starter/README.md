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

Run `npm run verify:starter:astro` from the Saylo checkout to check the exported starter in an independent installation.
