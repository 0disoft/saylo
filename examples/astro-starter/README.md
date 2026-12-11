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

## Configure languages and URLs

`saylo.config.json` sets the root page's language with `baseLocale` and adds publication languages through `checkLocales`. The order is the base language followed by the configured languages. If `checkLocales` is omitted, the starter includes its original English, Korean and Japanese locales. For each language, provide a UI catalog in `locales/<locale>/common.json`. The starter derives a lowercase URL prefix from the language tag, so `pt-BR` uses `/pt-br/` by default. The HTML language and `hreflang` retain the canonical tag `pt-BR`.

To change the URL prefix or the article section, pass options to the existing `publicationRoutes` call in `astro.config.mjs`:

```js
const routes = publicationRoutes(config, {
  localePrefixes: { 'pt-BR': 'br' },
  articleSegment: 'guias',
});
```

This example places a Portuguese article at `/br/guias/<slug>/`. Prefixes must be unique across the declared locales. Each prefix and article section takes one lowercase segment made of letters, numbers and hyphens. The root stays at `/`, and a locale index is published once that locale has at least one published article. Keep the defaults for existing `/en/`, `/ko/`, `/ja/`, and `/<locale>/articles/<slug>/` URLs. Set up host redirects before changing existing public URLs.

### Preview changes to public URLs

Build with `SAYLO_ROUTE_INDEX=1` and keep `.saylo/route-index.json` from the version you deploy. Save that copy before building the next release with the same option and site origin. The private `saylo-route-index/v1` records published article IDs, locales, canonical URLs, alternate links, and a fingerprint of each article's title, description, and normalized body. It also records the home and locale index pages and, from Saylo 1.23, fingerprints the generated HTML of each page. You can enable `SAYLO_SITE_INDEX=1` in the same build to keep the v1 deployment audit index as well.

```sh
SAYLO_SITE_URL=https://www.example.com SAYLO_ROUTE_INDEX=1 npm run build
npm run --silent site:routes -- --before deployed-route-index.json --after .saylo/route-index.json
```

The preview lists added, removed, moved, and updated routes. A move suggests a direct redirect to the current canonical URL for the same article and locale. A removed translation has no automatic redirect. Conflicting targets, reused canonical paths and redirect chains block export. Use `--status 308` on both commands for 308 redirects. The default is 301.

Review the preview, then run the same comparison with `--approve-plan` and its `planId`. The command emits `saylo-route-redirects/v1` JSON to stdout. Apply those same-origin paths through your host's redirect configuration. The command itself reads local files and makes no changes to routes, redirects or site files.

```sh
npm run --silent site:routes -- --before deployed-route-index.json --after .saylo/route-index.json --approve-plan "$PLAN_ID"
```

If the deployed build only has `.saylo/site-index.json`, supply `--aliases aliases.json` with an array of `{"from":"/ko/articles/old/","to":"/ko/articles/new/"}` objects you have reviewed. The old path must be in the previous index, and the target must be a current canonical URL with the same locale and route kind. The v1 index has no article IDs, so Saylo can validate those paths but cannot verify the article identity. For later releases, use the route index as the baseline. Keep previously deployed redirect rules under review when making successive moves so that each historical path points directly to a current canonical page.

## Inspect translation keys in Astro

Run the read-only key report from the exported starter:

```sh
npm exec -- saylo-key-usage --astro --from src --dynamic-key common:siteTitle --dynamic-key common:siteDescription --dynamic-key common:languageLabel
```

The listed dynamic keys cover `src/lib/labels.ts`, which reads them from an object. The report also inspects translations in Astro frontmatter, templates and inline scripts. To use this selection in a production build, pass the same paths and dynamic keys to the plugin in `astro.config.mjs`:

```js
saylo({
  ...config,
  includeKeys: {
    from: ['src'],
    astro: true,
    dynamicKeys: ['common:siteTitle', 'common:siteDescription', 'common:languageLabel'],
  },
})
```

Include any application-owned translator modules in the scan. If an Astro expression contains a dynamic key or a script source that cannot be followed, the scanner keeps the full base set by default. When using `dynamicKeys`, list all keys those dynamic paths can use. The starter's default configuration keeps its full catalogs.

## Publish translations of an article

Create one Markdown file per translation in `src/content/articles/`. Give translations of the same article the same `articleId`. Use a declared locale from `saylo.config.json` and a language-specific slug. Slugs use Unicode letters, numbers and hyphens, with combining marks allowed after the first character of a segment.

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

The static build shares one publication index across route generation, self-canonical URLs, language switcher links and `hreflang` groups in HTML and the sitemap. A different slug is allowed for each translation.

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

## Add ads to published articles

The starter ships with ads off. Set `SAYLO_AD_PROVIDER=adsense` and supply `SAYLO_ADSENSE_CLIENT` and `SAYLO_ADSENSE_SLOT` from your AdSense unit before building. Each eligible article emits one async loader and one unit after the body. The slot reserves 250 × 250 px on smaller screens and 468 × 60 px from 600 px up. Add `ads: false` to an article's frontmatter to disable ads on that page. [AdSense responsive unit sizing](https://support.google.com/adsense/answer/9183363/how-to-modify-your-responsive-ad-code)

To use a partner's own script, set `SAYLO_AD_PROVIDER=custom` and put its supplied head markup in `src/components/ArticleAdHead.astro` under the `custom` branch. Keep the supplied attributes and use Astro's `is:inline` on scripts that should pass through unchanged. Put placement markup in `ArticleAdSlot.astro` if the partner requires a placement element. For automatic placements you can omit the slot component for that provider.

- **Raptive** supplies the head tag and its managed ads.txt location. Its self-install process can require the tag on every page, so confirm coverage with Raptive before using the article-only hook or moving the tag into the shared layout. [Raptive non-WordPress installation](https://help.raptive.com/hc/en-us/articles/44700192266651-Self-Install-Overview-Non-WordPress-sites)
- **Mediavine** supplies a script wrapper for pages where ads should appear and an ads.txt download in the dashboard. [Mediavine custom-site wrapper](https://help.mediavine.com/installing-the-mediavine-script-wrapper-on-a-custom-built-site) · [Mediavine ads.txt](https://help.mediavine.com/setting-up-your-ads-txt-file)
- **Ezoic** supplies the integration and, for managed ads.txt, the redirect destination. Configure the redirect at the host or CDN for the domain root. [Ezoic setup guide](https://support.ezoic.com/kb/article/ezoicads-getting-started-guide) · [Ezoic ads.txt](https://support.ezoic.com/kb/article/everything-you-need-to-know-about-adstxt)

Set up the provider's consent flow or a certified CMP where the provider requires it. Configure consent and ad requests through that integration. The article locale controls content and navigation. [AdSense CMP guidance](https://support.google.com/adsense/answer/13554116?hl=en)

### Check ads.txt

Place a provider-supplied file at `public/ads.txt` to copy it to the domain root when building. Use `npm run --silent ads:check` to check the file for seller records and supported referrals. When AdSense is enabled the check also looks for the configured publisher's Google `DIRECT` record. With `SAYLO_SITE_URL` set to the deployed origin, run `npm run --silent ads:check -- --live` to fetch the root `/ads.txt`, follow host redirects and check the final plain-text response. The commands report issues in JSON and exit with a nonzero status for a failed check. They leave the operator's file intact. [IAB ads.txt format](https://github.com/InteractiveAdvertisingBureau/Supply-Chain-Validation/blob/main/ads.txt%20v1.1.md) · [AdSense ads.txt setup](https://support.google.com/adsense/answer/12171612)

The standalone live check has a 10-second deadline across redirects and accepts up to 8 MiB of decoded response content.

## Audit the build and deployment

With `SAYLO_SITE_URL` set, run `npm run --silent site:audit` after building. The JSON report compares the directory-index pages in `dist/` with `sitemap.xml`, checks self-canonical links and confirms that HTML and sitemap `hreflang` targets exist and link back. With `--live` it reads the deployed sitemap and checks the listed same-origin pages for successful HTML responses. Add `--ads` to check the root `ads.txt` in the selected output, or `--strict` to return a failure status when the report has issues.

```sh
npm run --silent site:audit -- --strict
npm run --silent site:audit -- --live --ads --strict
```

### Compare a deployment with the build

For a deployment check, build with `SAYLO_SITE_INDEX=1` and keep `.saylo/site-index.json` as a CI artifact from that successful build. The build writes a `saylo-site-index/v1` inventory from the same publication index used for HTML and the sitemap. Deploy `dist/` as usual. The index stays in `.saylo/`.

```sh
SAYLO_SITE_URL=https://www.example.com SAYLO_SITE_INDEX=1 npm run build
SAYLO_SITE_URL=https://www.example.com npm run --silent site:audit -- --live --site-index .saylo/site-index.json --strict
```

The index must match the audit origin. With `--site-index`, the audit checks for missing and extra sitemap URLs, compares language tags and alternates against the build, and looks for expected pages even when their sitemap entries are absent. The same option works with the local `dist/` audit.

### Audit changed pages on a deployed site

Keep the route indexes for the previous deployment and the new build. The changed audit compares the entire live sitemap with the new index, then inspects the HTML of changed pages and their reciprocal language variants. It uses generated HTML fingerprints to detect changes from shared layouts or UI text as well as article edits. If either index lacks complete HTML fingerprints, the audit checks all indexed pages and reports the fallback in `coverage`.

```sh
SAYLO_SITE_URL=https://www.example.com npm run --silent site:audit -- --live --strict \
  --changed-from deployed-route-index.json --route-index .saylo/route-index.json
```

The audit checks moved URLs with one request and verifies a direct 301 or 308 to the current canonical URL. Add `--redirects redirects.json` to check the exact status and approved aliases from `site:routes --approve-plan`. This also verifies that the redirect export matches the two indexes. Add `--ads` for `ads.txt`.

`coverage` reports HTML selected, checked, skipped, and unverified, plus redirect counts and HTTP request and response-byte totals. A passing changed audit covers the selected HTML, redirects, and the full sitemap. Run the full audit to check all live HTML, including pages whose built HTML did not change. `--site-index` belongs to the full audit. The changed audit uses `--route-index` and `--changed-from` together.

### Verify the site and SSR catalog together

Enable deployment evidence for a release build. The build checks publication approval and records it with the route index and the SHA-256 of every generated page in `.saylo/deployment-build.json`. Save that private artifact from the successful build job and publish `dist/`.

```sh
export SAYLO_SITE_URL=https://www.example.com
SAYLO_DEPLOYMENT_EVIDENCE=1 npm run build:strict
```

Save the applied catalog receipt and the endpoint list for the same deployment. After both deployments are reachable, run this read-only CI step from the Astro starter. Trust the saved CI artifacts and the endpoint list as deployment inputs.

```sh
npm run --silent deployment:verify -- \
  --build .saylo/deployment-build.json \
  --receipt applied.json --endpoints deployment-targets.json > deployment-verification.json
```

The step exits successfully only when both audits pass. The site check compares the full live sitemap and each expected page with the build evidence. Disable any CDN feature that rewrites the HTML body if you want this exact byte comparison to pass. The catalog check compares the live pointers and route boot data with the receipt. The report includes both results and SHA-256 digests of the input artifacts. Add `--ads` to include the existing ads.txt checks.

For a CI job that receives only the evidence files, use the packaged `saylo-catalog-release verify-site-deployment` command with an explicit `--site` origin. [Verify from a separate CI job](../../docs/http-catalog-releases.md#verify-a-static-site-and-its-ssr-catalog-from-a-separate-ci-job)

To reproduce the site check by itself, run `npm run --silent site:audit -- --live --build-evidence .saylo/deployment-build.json --strict`. To reproduce the SSR check, run `npx --no-install saylo-catalog-release verify-deployment --receipt applied.json --endpoints deployment-targets.json`. Save the combined report on failure as well as success. Each audit observes its configured endpoints during the run. Your deployment system still controls cutover and rollback. [Catalog receipt and endpoint format](../../docs/http-catalog-releases.md#verify-deployed-pointers-and-route-boot-after-applying-a-receipt)

### Verify against a reviewed deployment plan

Create a plan from the intended artifacts before checking the live deployment. The command reads local files and emits `saylo-deployment-plan/v1`. Review its static origin, expected catalog release and revision, and each SSR target's URL, contract ID and route scopes. Static and SSR origins can differ. Keep the reviewed plan with the trusted CI artifacts.

```sh
npm run --silent deployment:plan -- \
  --build .saylo/deployment-build.json \
  --receipt applied.json --endpoints deployment-targets.json > deployment-plan.json
npm run --silent deployment:verify -- \
  --build .saylo/deployment-build.json \
  --receipt applied.json --endpoints deployment-targets.json \
  --plan deployment-plan.json > deployment-verification.json
```

Pass the same inputs and options to both commands, including `--ads` if used. The verifier checks the SHA-256 of each artifact and rejects a different combination before contacting the site or SSR endpoints. The verification report includes the approved plan ID and file digest.

To limit the static HTML check to changed pages, add `--previous-build previous-deployment-build.json --previous-verification previous-deployment-verification.json` to both commands. The earlier report must show a passing full verification for those exact build bytes and the same site origin. If URLs moved, also pass `--redirects redirects.json` from the approved route plan for the two builds. The verifier checks the full live sitemap, changed HTML and its language variants, approved redirects, and every listed SSR route. The report distinguishes selected, checked, skipped and unverified HTML. Use a full verification when you need to check the current live bytes of every page.

Use `--carry-html-evidence` on plan creation and verification to reuse unchanged HTML observations across several deployments. Save each passing report with its exact build evidence for the next deployment. [Consecutive deployment verification](../../docs/http-catalog-releases.md#carry-html-observations-across-consecutive-deployments)

### Bound live checks

Live audits use four concurrent page requests, up to 5,000 HTTP requests and a 120-second HTTP deadline. The read limits are 8 MiB of decoded data per response and 256 MiB across the audit. The sitemap, page reads, URL redirects, and optional ads.txt requests share those budgets, including ads.txt redirect hops. Limit failures appear in the JSON report and fail `--strict`. You can set `--concurrency`, `--max-requests`, `--max-duration-ms`, `--max-response-bytes` or `--max-total-bytes` after the npm argument separator.

Run `npm run verify:starter:astro` from the Saylo checkout to check the exported starter in an independent installation. For Chromium checks, build the Saylo packages first and run `npm run verify:pack:astro`. It uses mocked ads on mobile and desktop, exercises the language switch and measures layout shift after ad fill. The initial catalog budget uses the encoded response bytes of same-origin scripts, JSON resources, and Fetch/XHR requests started before ad fill as an upper bound for separate catalog downloads. Translations already in the initial HTML are part of the document. Override the synthetic budgets with `--max-layout-shift` and `--max-catalog-bytes` after the npm argument separator. The defaults are `0.01` and `0` bytes.
