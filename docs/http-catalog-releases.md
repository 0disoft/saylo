# HTTP catalog releases

An app can ship a fixed catalog contract and load compatible translations from a separate HTTP origin. Vite's default production source uses bundled dynamic imports. Set `emitCatalogRelease: true` to generate an additional set of deployable artifacts from the same validated production catalogs and resolved `includeKeys` selection.

```js
import saylo from '@0disoft/saylo-vite';

export default {
  plugins: [saylo({ localesDir: 'locales', baseLocale: 'en', emitCatalogRelease: true })],
};
```

The Vite client output contains `saylo-catalogs/contract.json` and a seed release under `saylo-catalogs/releases/<sha256>/`. The contract records the base locale, available locales, selected keys and base namespace fingerprints. A fingerprint covers key IDs, accepted argument types and rich-text tags. The contract also carries the build's completeness and review requirements. Existing locale and namespace topology and the contracts of the selected keys must match. Adding a translation for an existing locale and namespace pair is compatible. Removing or changing a selected base key's contract requires a new app build.

## Publish a translation revision

Keep the app build's `contract.json` as an input to the catalog release job. Run the release job against the edited source catalogs. Pass the app's `richText` configuration if it uses one and its current `reviews` ledger if the contract requires approval.

```js
import { readFile } from 'node:fs/promises';
import { writeCatalogRelease } from '@0disoft/saylo-vite';

const contract = JSON.parse(await readFile('dist/saylo-catalogs/contract.json', 'utf8'));
const { manifestPath } = await writeCatalogRelease({ localesDir: 'locales', outDir: 'catalog-output', contract });
console.log(manifestPath);
```

This job writes `catalog-output/releases/<sha256>/manifest.json` and the matching SHA-256 named catalog JSON files. It verifies the app contract before writing and can repeat an identical publication. Upload the whole release directory to a public HTTPS origin, allow CORS for the app origin when it differs, and serve successful release files as immutable. Preserve previous releases for open browsers and rollback. A mutable deployment pointer should use a separate uncached URL. Change that pointer after upload, and point it at the prior manifest to roll back. The pointer is a trusted deployment input and controls which schema-compatible text the app presents.

### Check catalog readiness before writing a release

```sh
saylo-catalog-release check-build --contract dist/saylo-catalogs/contract.json --locales-dir locales --reviews reviews.json
```

`check-build` performs the same input checks as `writeCatalogRelease` and prepares the candidate in memory. It reads local files and writes no release artifacts, approval records, or deployment pointers. The contract supplies the locale, completeness, review, and schema requirements.

```sh
saylo-catalog-release check-build --contract dist/saylo-catalogs/contract.json --config saylo.config.json \
  --explain-config --vite-report .saylo-vite-config.json
```

`--explain-config` includes the effective settings, their sources, the release format and whether the check uses a review ledger. Use `--config saylo.config.json` to reuse catalog and policy paths and rich-text rules. Configured paths are relative to the JSON config. Explicit `--locales-dir`, `--reviews`, and `--message-registry` paths override config values and are relative to the working directory. The catalog directory defaults to `locales`. Use `--release-format` for the same format as the writer. The defaults are v1 for ordinary contracts and v3 for managed contracts.

With `--vite-report`, check-build accepts either Vite report version and compares only settings shared with the release writer. Pass the report at its original location so relative paths can be compared. A mismatch or a missing or invalid report blocks the check. Redacted paths are reported as unverified and can be compared locally.

The JSON report uses `saylo-catalog-build-check/v1`. A `ready` outcome exits 0 and reports the predicted `releaseId` and `manifestPath` for the checked inputs. A `blocked` outcome exits 1 and lists diagnostics from the first failing validation stage. Catalog and approval diagnostics include locale, namespace, and message ID when available. Readiness covers the catalog inputs. Writing the candidate and verifying its storage and deployment remain separate steps.

### Share unchanged catalog data across releases

Add `catalogReleaseFormat: 'v2'` alongside `emitCatalogRelease: true` for a v2 seed. Pass `releaseFormat: 'v2'` to `writeCatalogRelease` for standalone v2 revisions. Both writers default to v1. The app contract and pointer formats are the same for both.

A v2 manifest under `releases/<sha256>/manifest.json` pins the release session, pair stamps, and SHA-256 of each compact locale/namespace payload. The payload lives at `blobs/<sha256>.json` beside `releases/`. Unchanged payload bytes keep the same URL across releases. The standalone writer publishes shared objects before the manifest and rejects a conflicting file at an existing digest.

Upload missing shared objects and the new release manifest under the same origin and path prefix before planning a promotion. Plan and apply read and verify every referenced blob, including reused objects. Keep shared blobs reachable for every retained manifest so older sessions and rollback can still load them. The current runtime reads both formats. Keep serving v1 on the existing pointer until all consumers can read v2, or use a separate pointer and prefix for v2 consumers.

### List files to upload

```sh
saylo-catalog-release inventory --store catalog-output --manifest "$MANIFEST"
saylo-catalog-release inventory --store catalog-output --manifest "$MANIFEST" --against "$PREVIOUS_MANIFEST"
```

The JSON response lists store-relative artifact paths and SHA-256 digests, with the manifest last. Comparison marks a catalog `reuse-candidate` when its path and digest also appear in the previous manifest. The previous manifest must be readable from the same store. Upload the entries marked `upload` and any reuse candidates that are absent from the destination. Use the upload list with the same destination prefix as the previous release.

Inventory checks the manifest bytes and structure. It reads no catalog payloads, writes no files, and does not change the deployment pointer. Run promotion after transfer to verify that all referenced objects are intact and satisfy the app contract. Deployment jobs can call `readCatalogReleaseInventory(store, manifest, { against })` from `@0disoft/saylo-vite/catalog-promotion` with either a local or S3 store.

### Report which artifacts to retain

Use `retention` to explain which releases still reference each object and which objects need further investigation. Use a fresh listing of the same store prefix and pass each manifest still pinned by a rollback, another deployment, or an older browser session. The minimum age protects recent release manifests and their objects, including v2 blobs uploaded before those manifests.

For a coordinated v3 rollout, pass its saved apply receipt with `--retain-rollout-receipt`, or include it in `retainedRolloutReceipts` when calling `planCatalogRetention`. Each receipt pins the applied root and its prior root when one exists, including indexes and catalogs for all profiles. You can repeat the option and combine it with `--retain-manifest` for sessions pinned to other roots. Receipts must belong to the same store ID used during apply. A mismatched or malformed receipt fails the command. Missing objects or incomplete listing evidence defer unreferenced candidates using the existing report.

```sh
saylo-catalog-release storage-list --store catalog-origin > listing.json
saylo-catalog-release retention --store catalog-origin --listing listing.json --minimum-age-ms 604800000 --retain-rollout-receipt receipt.json --fail-on-incomplete
```

```sh
saylo-catalog-release storage-list --store catalog-output > storage.json
saylo-catalog-release retention --store catalog-output --listing storage.json --minimum-age-ms 604800000 --retain-manifest "$PRIOR_MANIFEST" --retain-manifest "$BROWSER_MANIFEST" --fail-on-incomplete > retention.json
```

The listing uses `format: "saylo-catalog-storage-list/v1"`, `asOf` (the start of collection), `complete`, and an `objects` array of `{ "path": "...", "modifiedAt": "..." }` records. Paths are relative to the store prefix with forward slashes. Timestamps use UTC ISO format, such as `2026-12-01T12:00:00Z`. Use `null` or omit `modifiedAt` if the storage service does not provide it. You can still supply a listing produced by your own tooling. Set `complete` to `true` only after all catalog object paths and all listing pages are included.

`storage-list` reads regular-file metadata only under the catalog layout. A linked release directory, unreadable catalog path, or detected directory change yields `complete: false` with the metadata from successful reads. Both collection and retention output their JSON report for incomplete evidence. With `--fail-on-incomplete`, retention exits 1 if the report has any issues or defers an unprotected object due to unknown age or incomplete evidence. A known object inside the minimum age window is a normal deferral and does not fail the check.

- `protected` includes the active manifest, the explicitly retained manifests, recent manifests, and manifests of unknown age. Each protected object identifies the manifests that reference it.
- `deferred` covers unreferenced objects with unknown age, objects younger than the minimum, and objects whose status depends on missing evidence. An incomplete listing, unreadable protected manifest, missing protected object in the listing, or unavailable or changed pointer suppresses all candidate labels.
- `unreferenced-candidate` means an old-enough object has no reference from the protected manifests in this report. The report reflects the supplied snapshot, retention window, and explicit pins. An active deployment, rollback process, or open browser outside that scope can still need the object.

Applications can call `planCatalogRetention(store, { listing, minimumAgeMs, retainedManifests })` from `@0disoft/saylo-vite/catalog-promotion` with a local or S3 store. Planning reads the pointer and checks each protected manifest's digest and structure. The listing supplies the object existence and age evidence. Catalog payloads, the pointer, and objects remain untouched by report generation.

### Collect catalog metadata from S3

`collectS3CatalogStorageListing` follows `ListObjectsV2` pages from your authenticated client. Pass the raw key prefix for the same store that reads the pointer. When the prefix is nonempty, include the trailing slash. For a local directory, use `collectFileCatalogStorageListing(directory, { signal })`.

```js
import { ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import { collectS3CatalogStorageListing, planCatalogRetention } from '@0disoft/saylo-vite/catalog-promotion';

const client = new S3Client({});
const listing = await collectS3CatalogStorageListing({
  prefix: 'catalogs/',
  listPage: (request, abortSignal) => client.send(new ListObjectsV2Command({
    Bucket: 'my-bucket',
    ...request,
  }), { abortSignal }),
});
// Use the S3 promotion store configured for the same bucket and prefix.
const report = await planCatalogRetention(store, { listing, minimumAgeMs: 604800000, retainedManifests });
```

Use normal object pages with no delimiter. The collector passes continuation tokens unchanged. A failed page, duplicate catalog key, broken pagination, or mismatched key prefix leaves the listing incomplete. A complete traversal is evidence for the supplied prefix at collection time. Coordinate listing with uploads and pin the releases still served to browsers or needed for rollback. [Amazon S3 object listing](https://docs.aws.amazon.com/AmazonS3/latest/API/API_ListObjectsV2.html)

## Plan and apply a promotion

For a catalog origin backed by a local directory, use `saylo-catalog-release` from `@0disoft/saylo-vite`. The store contains `releases/` and the optional `current.json` pointer. Set `MANIFEST` to the relative `manifestPath` returned by `writeCatalogRelease`.

```sh
saylo-catalog-release plan --store catalog-output --contract dist/saylo-catalogs/contract.json --manifest "$MANIFEST" > promotion.json
saylo-catalog-release apply --store catalog-output --contract dist/saylo-catalogs/contract.json --plan promotion.json > receipt.json
```

The plan records the candidate and the exact pointer revision it expects. Both steps verify the release manifest, all present pairs and the app contract. For a contract that requires reviews, pass `--reviews <file.json>` at both steps. Use the ledger appropriate for the candidate release. Apply takes a local lock and atomically replaces `current.json` with the existing `{ "manifest": "releases/…/manifest.json" }` format when the pointer still matches. A stale plan fails and should be regenerated against the current state. Keep the JSON receipt to record the prior manifest and the revision that was applied.

```sh
saylo-catalog-release rollback --store catalog-output --contract dist/saylo-catalogs/contract.json --receipt receipt.json > rollback.json
saylo-catalog-release apply --store catalog-output --contract dist/saylo-catalogs/contract.json --plan rollback.json
```

`rollback` creates a read-only plan to restore the previous manifest. It requires an earlier manifest in the receipt and the receipt's applied revision must still be current. An approval-enforcing app can supply the previous release's saved ledger. The local adapter coordinates Saylo writers that share the directory. Keep manual edits separate from concurrent applies. Remote or shared stores can implement atomic compare-and-swap through `CatalogPromotionStore` from `@0disoft/saylo-vite/catalog-promotion`.

For the local store, `CATALOG_POINTER_WRITE_UNKNOWN` means replacement completed but the new revision could not be confirmed. `CATALOG_POINTER_CLEANUP` reports whether the pointer changed before staging or lock cleanup failed. Inspect the current pointer and resolve any leftover lock before making a new plan.

### Promote on S3

In the deployment job, point `createS3CatalogPromotionStore` at the S3 bucket and key prefix containing `releases/` and `current.json`. Use the S3 data endpoint with a trailing slash, and pass the job's SigV4-authenticated fetch. The transport must preserve conditional headers and send each pointer PUT at most once. Here is an example with `aws4fetch` and temporary AWS credentials supplied to the job.

```js
import { AwsClient } from 'aws4fetch';
import {
  applyCatalogPromotion,
  createS3CatalogPromotionStore,
  planCatalogPromotion,
} from '@0disoft/saylo-vite/catalog-promotion';

const aws = new AwsClient({
  accessKeyId: process.env.AWS_ACCESS_KEY_ID,
  secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
  sessionToken: process.env.AWS_SESSION_TOKEN,
  region: process.env.AWS_REGION,
  service: 's3',
  retries: 0,
});
const store = createS3CatalogPromotionStore({
  baseUrl: 'https://my-bucket.s3.us-east-1.amazonaws.com/catalogs/',
  fetch: aws.fetch.bind(aws),
});
const options = { store, contract };
const plan = await planCatalogPromotion(options, manifestPath);
const receipt = await applyCatalogPromotion(options, plan);
```

Upload the immutable release objects before planning. The job needs read access to the release objects and the pointer, write access to the pointer, and an HTTP 404 for a missing pointer. On Amazon S3, the response for a missing object depends on `s3:ListBucket` permission. Pass `reviews` in the options for contracts that require approval.

The first write uses `If-None-Match: *`. Replacements use `If-Match` with the exact ETag read from S3. The pointer retains its `manifest` field and includes an operation ID to identify the write if its response is lost. A stale plan fails with `CATALOG_POINTER_CHANGED`. If a write cannot be confirmed, the adapter reports `CATALOG_POINTER_WRITE_UNKNOWN`. Read the current pointer before making another plan. Roll back with `planCatalogRollback(options, receipt)` and apply the returned plan through the same store. [Amazon S3 conditional writes](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html)

## Catalog revisions in 1.0

Use `catalogReleaseFormat: 'v3'` for a content-addressed release root with independent namespace indexes and scoped SSR boot. Legacy release formats remain available for migration. See the [1.0 migration guide](./migration-1.0.md) for the revision API, persistent message IDs, and rollback.

For server deployments and pointer managers on 1.1, set `incrementalVerification: {}` to reuse verified v3 artifacts at the same immutable URLs. The cache retains at most 64 artifacts and 4 MiB of encoded bytes per release by default. Set `maxEntries` or `maxEncodedBytes` to adjust those bounds. The limits apply to retained encoded data. Decoded payloads and working memory are additional, and pinned older requests can keep their own release cache alive.

The first activation reads and verifies the full release. Later activations verify the new root, reuse unchanged indexes when their verified body is retained, and validate changed pairs. A changed base catalog invalidates the translation checks for its namespace even when the translation bytes are identical. When required bytes have left the cache, activation reads and checks them again. A failed attempt leaves the last verified release and its cache active. The activation metrics expose `reusedRevisionArtifacts`, `reusedRevisionPairs`, and `cachedRevisionBytes` when applicable.

For SSR, an opened v3 release indexes its verified manifest by namespace. Repeated route scopes reuse immutable scoped manifests within the same release and app contract. Each release handle retains at most 32 scoped manifests and 2,048 combined catalog, locale and namespace entries. Requests keep separate locale state, lifetimes and cancellation. Browsers continue to open the namespace indexes they need on demand.

Enable reuse for origins that retain immutable release artifacts for pinned clients. A warm server can serve a retained artifact without contacting the origin. Use the default `incrementalVerification: false` or restart with an empty cache to verify origin availability on each release activation. Promotion planning and apply continue to verify the destination independently.

## Roll out multiple app contracts from one pointer

In 1.2, `writeCatalogRevision` publishes one v3 root with a profile for each app build. Use each build's generated contract and a catalog source that fits that contract. If a key or ICU argument changes, keep the older build's compatible source alongside the newer one. A profile can supply its own rich-text rules, review ledger and message registry. Paths are relative to `root`. Identical content-addressed catalogs and namespace indexes are written once.

```js
import { writeCatalogRevision } from '@0disoft/saylo-vite';
import current from './contracts/current.json' with { type: 'json' };
import next from './contracts/next.json' with { type: 'json' };

const release = await writeCatalogRevision({
  outDir: 'catalog-origin',
  profiles: [
    { contract: current, localesDir: 'locales-current' },
    { contract: next, localesDir: 'locales-next', messageRegistry: 'next-ids.json', reviews: 'next-reviews.json' },
  ],
});
console.log(release.manifestPath);
```

Use `prepareCatalogRevision({ root, profiles })` to validate the same inputs and obtain the predicted `releaseId`, `manifestPath` and sorted `contractIds` without writing files. It throws `CatalogRevisionProfileError` with a zero-based `profileIndex` and the original error as its cause when a profile fails. Each run shares a parsed catalog snapshot only among profiles with the same resolved source directory and rich-text policy. Contract, catalog completeness, review ledger and registry checks still run separately for each profile.

For CI, run `saylo-catalog-release check-build --profiles build-profiles.json` with a build profiles document:

```json
{
  "format": "saylo-catalog-revision-build-profiles/v1",
  "profiles": [
    { "contract": "./contracts/current.json", "localesDir": "./locales-current" },
    { "contract": "./contracts/next.json", "config": "./next/saylo.config.json", "reviews": "./next-reviews.json" }
  ]
}
```

Manifest paths are relative to the manifest. Explicit `localesDir`, `reviews` and `messageRegistry` override those from the optional per-profile config. The config supplies rich-text rules and resolves its own paths relative to itself. The default catalog directory is `locales` next to the manifest. App contracts supply locale and translation requirements. The CLI exits 0 on `ready` and 1 on `blocked` using `saylo-catalog-revision-build-check/v1`. Profile-specific diagnostics include the zero-based input index. The command reads local inputs and writes no release artifacts or pointers.

Upload the immutable files in `blobs/` and `releases/` before planning. Use `planCatalogRollout`, `applyCatalogRollout` and `planCatalogRolloutRollback` from `@0disoft/saylo-vite/catalog-promotion` with a file or S3 store and a `profiles` array. Each profile must provide the same app contract used during generation and any required review ledger or registry. Planning and apply independently check the exact set of contracts and verify every profile against destination artifacts and its policies. Apply compares the pointer revision before committing a single change.

For the file store, create a rollout profiles JSON document with paths relative to that document:

```json
{
  "format": "saylo-catalog-rollout-profiles/v1",
  "profiles": [
    { "contract": "./contracts/current.json" },
    { "contract": "./contracts/next.json", "messageRegistry": "./next-ids.json", "reviews": "./next-reviews.json" }
  ]
}
```

```sh
saylo-catalog-release plan --store catalog-origin --profiles profiles.json --manifest "$manifest" > plan.json
saylo-catalog-release apply --store catalog-origin --profiles profiles.json --plan plan.json > receipt.json
saylo-catalog-release rollback --store catalog-origin --profiles profiles.json --receipt receipt.json > rollback.json
saylo-catalog-release apply --store catalog-origin --profiles profiles.json --plan rollback.json
```

Each server uses its own `createHttpCatalogPointer(appContract, pointerUrl)` against the shared pointer. SSR and browser hydration use the selected profile and immutable root. Keep the shared pointer's cache lifetime compatible with the intended rollout speed. Pointer commits are atomic in the store, while servers discover them on their own refresh schedules. Use the 1.2 promotion tooling for coordinated pointers. Existing 1.0 and 1.1 readers can select a profile from the shared v3 root.

Activate a verified root containing both profiles before sending traffic to the next build. Use it as the rollback baseline. Coordinated rollback verifies the same contract set at the prior root. If you need to undo the bootstrap while only the original app is serving traffic, you can explicitly promote its previous single-profile release through the single-contract API. Leave both profiles' artifacts and browser-pinned roots available throughout rollout. Retention protects references across all profiles, including those in each `--retain-manifest` supplied for rollback.

On staging, test both app builds against the same origin and pointer. Repeat with one new-profile artifact omitted and confirm that apply rejects the change and both apps retain the active root. After a successful apply and rollback, check both SSR responses and navigate in a browser opened before the switch to confirm that its original root remains available.

### Add and retire an app contract without interrupting live traffic

Use `planCatalogTransition`, `applyCatalogTransition` and `planCatalogTransitionRollback` from `@0disoft/saylo-vite/catalog-promotion` when the contract set changes. They use the same file or S3 store interfaces as coordinated rollouts. Use `getCatalogRevisionContractId(appContract)` to obtain the ID from a generated contract. Start from an active v3 root and publish each target and all of its immutable objects before running a transition.

1. **Expand** from the old root to a bridge containing both app contracts. Declare the old app live. Only route traffic to the new app after the bridge is active and your servers have refreshed the pointer.
2. **Drain** the old app in your deployment system. Plan the move from the bridge to the new app's root with the new app live and the old app explicitly confirmed drained.
3. **Roll back** with the receipt from the active transition. Rolling back the drain restores the bridge while the new app is live. Rolling back the expansion removes the new app from the catalog root and requires confirmation that the new app itself has drained.

The planner and apply each verify the exact contract sets and policy inputs of both roots. Every declared live contract must exist at both roots. Supply all profile inputs together, or pass `currentProfiles` (`--current-profiles` for the CLI) if the active root requires a different policy snapshot. Traffic declarations come from your deployment process. Apply requires the same declarations as the plan and atomically compares the pointer before changing it.

For the file store, save the following fields as `expand.json` with the actual v3 contract IDs, target manifest path, and future UTC timestamp for your browser retention window.

```json
{
  "format": "saylo-catalog-transition-input/v1",
  "phase": "expand",
  "manifest": "releases/<bridge-digest>/manifest.json",
  "currentContractIds": ["<old-contract-id>"],
  "targetContractIds": ["<old-contract-id>", "<new-contract-id>"],
  "liveContractIds": ["<old-contract-id>"],
  "confirmedDrainedContractIds": [],
  "retainUntil": "<future-utc-timestamp>"
}
```

```sh
saylo-catalog-release transition-plan --store catalog-origin --profiles profiles.json --transition expand.json > expand-plan.json
saylo-catalog-release transition-apply --store catalog-origin --profiles profiles.json --transition expand.json --plan expand-plan.json > expand-receipt.json
```

For drain, use `phase: "drain"`, the bridge's contract IDs as the current set, only the new ID in the target and live sets, and the old ID in `confirmedDrainedContractIds`. For rollback, pass `transition-rollback --receipt drain-receipt.json` with a fresh transition input containing the format, traffic declarations and a new `retainUntil`. Use `transition-apply` to commit the resulting plan. Keep the receipts and pass each to retention with a repeatable `--retain-transition-receipt` flag. Each receipt protects both referenced roots and their objects through its `retainUntil`, preserving access for browsers pinned to those roots. For longer rollback windows, retain the roots explicitly.

## Use a release for SSR and hydration

The server can import its `CatalogReleaseContract` from `virtual:saylo/catalog-release-contract`. `createHttpCatalogDeployment(contract)` provides `activate(manifestUrl)` and `readActive()`. Activation and promotion verify the same release and pair data, loading base catalogs before translations with bounded concurrency. Activation publishes the new source after every present pair passes verification. A failed, timed-out or superseded activation leaves the prior source available. Set `activationTimeoutMs` for an optional whole-activation deadline in addition to the existing per-request `timeoutMs`.

Pass `verificationOrder: 'namespace'` to the deployment or pointer manager to make a namespace's translations eligible for verification as soon as its base catalog passes. Independent translations can use a free slot while an unrelated base is still loading. Both orders use a single activation budget and require every present pair before switching releases.

Set `verificationConcurrency` to an integer from 1 through 32 on a deployment, pointer manager or promotion. It defaults to 8 concurrent pair loads. The manifest is fetched first with its own request deadline. For the local promotion CLI, use `--verification-concurrency 4` with `plan`, `apply` or `rollback`. This setting controls verification work outside the saved plan and receipt, so the apply job can choose its own limit. Promotion checks all bases before translations. Timeouts, aborts, integrity checks and compare-and-swap rules apply at every limit.

### Verify deployed pointers and route boot after applying a receipt

Save the receipt from `apply` or `transition-apply`. List the public HTTP endpoints that serve the deployment. Each app or location needs an ID, its pointer URL and one or more route boot endpoints. For a coordinated rollout or transition, supply the app's v3 `contractId` from the receipt's contract set. Use distinct targets to sample the same app in multiple locations.

```json
{
  "format": "saylo-catalog-deployment-targets/v1",
  "targets": [
    {
      "id": "storefront",
      "pointerUrl": "https://cdn.example.com/store/current.json",
      "routes": [
        { "url": "https://shop.example.com/en/products/catalog-boot", "locale": "en", "namespaces": ["common", "products"] }
      ]
    }
  ]
}
```

Serve each route's boot as a JSON object with `manifestUrl` and `boot`. Use the same selected release, route scope and serialized boot that the app sends to its browser. For example, an SSR handler can expose that data from its existing `prepareRequestBoot` call.

The SvelteKit and Nuxt examples expose this response on public page GET requests with `__saylo_audit=1` when the server runs with `SAYLO_CATALOG_BOOT_AUDIT=1`. The Astro starter can check these endpoints and the static site's build evidence in one CI step. [Combined verification](../examples/astro-starter/README.md#verify-the-site-and-ssr-catalog-together)

```js
return Response.json({
  manifestUrl: selectedRelease?.manifestUrl ?? null,
  boot: prepared.boot
});
```

Use `null` for a bundled fallback. Boot v1 and v2 are supported for snapshot releases. Revision boot carries its v3 release and contract IDs. The verifier decodes the served boot, checks its locale and exact namespace scope, and compares its manifest and loaded catalogs with the immutable HTTP artifacts. It verifies only the catalog pairs used by the listed route boots. The pointer must resolve on its own origin, and the boot must reference that exact immutable URL.

```sh
npx --no-install saylo-catalog-release verify-deployment --receipt applied.json --endpoints deployment-targets.json
```

The command prints a JSON report with the receipt's release ID and store pointer revision, what each pointer and route returned, failure codes, request counts and downloaded bytes. It exits 1 when any target is stale, invalid or unavailable. A route can report a stale boot even if its pointer has already caught up. If the pointer is unavailable or stale and the route reports matching metadata, the route result stays unavailable until its immutable release can be checked. This is a read-only command. Use the existing promotion or rollback commands to change the pointer.

An observation with `CATALOG_HTTP_STATUS` includes the numeric `httpStatus` returned by the endpoint or catalog artifact request.

The defaults are four concurrent targets, 128 GETs, 4 MiB per response, 16 MiB of response bodies and 15 seconds per target. Set `--verification-concurrency`, `--verification-max-requests`, `--verification-max-artifact-bytes`, `--verification-max-total-bytes` or `--verification-timeout-ms` to change those limits. Requests omit credentials and refuse redirects. They use ordinary request caching semantics so a stale CDN response can be observed. Supply trusted, token-free URLs. Run from the network locations you want to sample. The report covers those URLs and responses at the time of the check. Browser hydration and caches at other locations require their own observations.

For v3 targets with a `contractId`, overlapping route scopes share verified namespace indexes and decoded catalogs during that target's audit. The cache retains up to 32 indexes or 1 MiB of their encoded bytes and up to 64 catalogs or 3 MiB of their encoded bytes. Each route's boot response is still fetched and checked. The report's request and byte counts measure network reads. A new target or audit takes fresh observations.

Use `--verification-route-concurrency <1-32>` to overlap route checks within each target when route responses are slow. The default is one route at a time. Parallel v3 route checks share an in-flight read of the same immutable artifact within their target and contract. Each route still fetches and validates its own boot. The routes share the target's request, byte, and time limits, and results stay in input order. Node callers can pass `routeConcurrency` to `verifyCatalogDeployment`.

Use `--verification-request-concurrency <count>` to cap concurrent HTTP GETs across all SSR targets in one verification. Each pointer, boot, and artifact GET occupies a slot through response body reading or cancellation. Queue time counts toward the active target's timeout, and cancelled queued requests use none of its request budget. The setting is optional. Node callers can pass a positive safe integer as `requestConcurrency`.

Node applications can use the same check with `verifyCatalogDeployment(receipt, targets, options)` from `@0disoft/saylo-vite/catalog-promotion`.

### Generate SSR verification targets from build contracts

Merge your build contracts and route catalog scopes with the URLs that your deployment exposes. Save the following map as `deployment-map.json`.

```json
{
  "format": "saylo-catalog-deployment-map/v1",
  "apps": [
    {
      "id": "storefront",
      "contract": "dist/saylo-catalogs/contract.json",
      "releaseFormat": "v3",
      "origin": "https://shop.example.com",
      "pointerUrl": "https://cdn.example.com/store/current.json",
      "routeCatalogScopesFile": "route-scopes.json",
      "routes": [
        { "routeId": "/products", "path": "/en/products?__saylo_audit=1", "locale": "en" },
        { "routeId": "/products", "path": "/ko/products?__saylo_audit=1", "locale": "ko" }
      ]
    }
  ]
}
```

```sh
npx --no-install saylo-catalog-release create-deployment-targets --deployment-map deployment-map.json > deployment-targets.json
npx --no-install saylo-catalog-release verify-deployment --receipt applied.json --endpoints deployment-targets.json
```

File references are relative to the map. Set `releaseFormat` to the format actually deployed. The generator derives the v3 contract ID from the build and omits it for v1 or v2. The locale defaults to the build contract's initial locale. Route IDs match your application scopes, including framework-specific route group names. Supply an explicit empty array for a route that uses only shared namespaces. Each request path can include the query your server expects.

Keep the approved `saylo-route-catalog-scopes/v1` document with the build. Point both the Vite plugin and the deployment map at the same approved file. The generator checks its base locale and namespaces against the build contract, then reads the mapped routes from the document.

Existing maps can supply inline `routeCatalogScopes` or use `"routeRecommendations": "route-recommendations.json"` to use the suggested scopes from [route analysis](../packages/vite/README.md#route-catalog-scopes--prefetch). Use this when the deployed build uses those scopes. Only mapped routes must be ready in the report. Generation rejects unknown route IDs, locales or namespaces and does not contact either origin. Run the verifier after deployment to check the actual response.

### Bind route scopes to deployment approval

Enable `emitRouteScopeEvidence: true` together with `emitCatalogRelease: true` and reviewed route scopes in Vite. For a separate SSR build, enable `build.emitAssets: true` so Vite retains the server asset. Keep each build's output in its own directory. Add these fields to each app in the map above, adjusting paths relative to the map.

```json
{
  "routeScopeEvidenceFile": "client/saylo-catalogs/route-scope-evidence.json",
  "ssrRouteScopeEvidenceFile": "server/saylo-catalogs/route-scope-evidence.ssr.json"
}
```

Omit the server file for client-only checks. Use the emitted client contract and either reviewed inline scopes or a scopes file. Recommendations must first be reviewed and converted to explicit scopes. The generator compares each supplied `saylo-route-scope-evidence/v1` artifact with the contract, shared fallback and all effective routes, including routes without probes. Errors identify missing and added namespaces relative to the map. The contract digest covers compact JSON in emitted field order. The scope digest covers the base locale, normalized shared list and effective route lists. The v3 revision ID and generated target format stay unchanged.

```sh
npx --no-install saylo-catalog-release create-deployment-targets --deployment-map deployment-map.json > deployment-targets.json
npx --no-install saylo-catalog-release verify-site-deployment --site https://example.org --build build.json --receipt applied.json --endpoints deployment-targets.json --deployment-map deployment-map.json --create-plan > plan.json
npx --no-install saylo-catalog-release verify-site-deployment --site https://example.org --build build.json --receipt applied.json --endpoints deployment-targets.json --deployment-map deployment-map.json --plan plan.json
```

Review the plan between the last two commands. Supplying the map requires client evidence for every app and produces a `saylo-deployment-plan/v2` with SHA-256 hashes of the exact map, contracts, scope files and supplied evidence. Verification rebuilds the targets, checks the receipt and compares the plan before HTTP requests. Even whitespace edits require fresh approval. Matrix entries accept `deploymentMap` relative to the matrix. Without a map the site planner continues to produce v1 plans. Evidence records build configuration. Live probes still cover only the mapped requests.

Node callers can pass the parsed JSON as `routeCatalogScopesDocument` alongside the contract to `createCatalogDeploymentTargets(apps)` from `@0disoft/saylo-vite/catalog-promotion`. The result uses the same `saylo-catalog-deployment-targets/v1` format as a manually written file.

### Generate evidence for a static build

After building the site, supply its passing `saylo-publication-report/v1`, a `saylo-route-index/v1` for the public origin, and the directory containing the emitted HTML.

```sh
npx --no-install saylo-catalog-release create-deployment-build \
  --site https://www.example.com --publication publication-report.json \
  --route-index route-index.json --output-dir dist > deployment-build.json
```

Each route uses the v1 directory-index layout. For example, `/en/` maps to `dist/en/index.html`. The command validates the publication report and index, hashes the emitted bytes for every page, and prints `saylo-deployment-build/v1` only after all pages are read. Missing HTML or a page that resolves outside the output directory fails the command. Save the output from a successful run as a private CI artifact.

Node callers can pass `{ origin, publication, routeIndex, outputDirectory }` to `createDeploymentBuildEvidence` from `@0disoft/saylo-vite/site-deployment`. The Astro starter calls the same function and saves its result to `.saylo/deployment-build.json`.

### Verify a static site and its SSR catalog from a separate CI job

Install `@0disoft/saylo-vite` in the verification job and bring the trusted build evidence, applied catalog receipt, and SSR target list. The site URL must be an HTTP(S) origin and match the origin in the build evidence. SSR targets can run on other origins. [Generate build evidence](#generate-evidence-for-a-static-build)

```sh
npx --no-install saylo-catalog-release verify-site-deployment \
  --site https://www.example.com --build deployment-build.json \
  --receipt applied.json --endpoints deployment-targets.json --create-plan > deployment-plan.json

npx --no-install saylo-catalog-release verify-site-deployment \
  --site https://www.example.com --build deployment-build.json \
  --receipt applied.json --endpoints deployment-targets.json --plan deployment-plan.json > deployment-verification.json
```

`--create-plan` reads the local files and emits a `saylo-deployment-plan/v1` without contacting the deployments. Supply the approved plan with `--plan` and the same inputs to verify it. A mismatched plan is rejected before either audit starts. Omit both options for a full audit without plan approval. Verification emits `saylo-deployment-verification/v1` with the static HTML and sitemap audit and the SSR catalog audit. Exit status 0 means both passed. Exit status 1 indicates a failed audit or rejected input.

The combined command applies `--verification-route-concurrency` and `--verification-request-concurrency` to the SSR portion. The settings leave the plan ID and static site audit unchanged.

For changed-page verification, pass `--previous-build` and `--previous-verification` to both commands. If routes moved, include the approved `--redirects` file. Add `--ads` to both commands to check live ads.txt syntax and seller entries. The Astro starter's `deployment:verify -- --ads` also checks the configured AdSense publisher.

### Verify a matrix of site deployments

Write a `saylo-deployment-matrix/v1` JSON file with a nonempty `sites` array. Give each site a unique `id`, an HTTP(S) `origin`, and its own `build`, `receipt`, `endpoints` and `plan` files. Relative file paths start at the matrix file's directory.

```json
{
  "format": "saylo-deployment-matrix/v1",
  "sites": [
    { "id": "guide", "origin": "https://guide.example", "build": "guide/build.json",
      "receipt": "guide/receipt.json", "endpoints": "guide/targets.json", "plan": "guide/plan.json" },
    { "id": "news", "origin": "https://news.example", "build": "news/build.json",
      "receipt": "news/receipt.json", "endpoints": "news/targets.json", "plan": "news/plan.json" }
  ]
}
```

Create the plans offline from the same matrix. Plan creation accepts site entries without a `plan` path and does not read any existing plan files.

```sh
npx --no-install saylo-catalog-release plan-site-deployments \
  --matrix deployments.json --concurrency 2 > draft-plans.json
```

The `saylo-deployment-plan-matrix/v1` report includes the matrix SHA-256 and each site's `planned` or `plan-rejected` result in input order. Exit 1 indicates at least one site's evidence was rejected. Review each successful row's `plan` and save that object to the site's `plan` file before verification. Each object has the same `saylo-deployment-plan/v1` format as the output of `verify-site-deployment --create-plan`.

```sh
npx --no-install saylo-catalog-release verify-site-deployments \
  --matrix deployments.json --concurrency 2 > deployment-matrix-report.json
```

For a scoped plan, supply `previousBuild`, `previousVerification` and any approved `redirects` for that site. Set `ads` or `carryHtmlEvidence` to match the site's approved plan. Optional numeric `routeConcurrency` and `requestConcurrency` set that site's SSR limits. The matrix's `--concurrency` controls how many sites can run at once and defaults to 1.

Set `--request-concurrency <count>` to limit simultaneous HTTP requests across every static and SSR audit in the matrix. The positive integer limit includes HTML, sitemap, ads.txt, redirect hops, and catalog requests. Each request holds its slot through body consumption or cancellation. Waiting counts toward the existing audit deadlines, and an expired queued request sends no GET. Site-level limits continue to apply. Omit the option to use the existing site and SSR scheduling.

Use `verify-site-deployments --matrix deployments.json --share-catalog-artifacts` when sites share a catalog origin. Within this run, matching absolute URLs and expected SHA-256 digests can reuse verified manifest, namespace index and catalog bytes. Concurrent readers wait for a verified result and can retry independently after a failed download. Each target still checks its own contract, decodes its own data and fetches its pointer and SSR responses directly. Static requests are never shared. Reuse counts toward the target's request and byte limits and waiting counts toward its deadline.

The optional `catalogMetrics` reports actual catalog audit GET attempts (`networkRequests`) and body bytes (`receivedBytes`), including pointers and SSR boots, plus `cacheHits`, `reusedBytes`, `peakCacheBytes` and elapsed matrix verification time (`durationMs`, including plan checks). The least recently used entries are evicted to retain at most 256 artifacts and 16 MiB of encoded bytes. The peak excludes in-flight downloads and decoded objects. Omit the flag for independent downloads and the original report shape.

All plans and evidence are checked before any live requests. If a plan is rejected, its row reports `plan-rejected`, and the other approved rows report `skipped`. When preflight passes, all sites run independently, even if one audit fails. The `saylo-deployment-verification-matrix/v1` report preserves input order and includes the exact matrix SHA-256, an overall `passed` flag and each site's report under `verification`. Exit status 0 requires every site to pass. For the next scoped run, save each passing site's nested `verification` object as its own previous verification file.

### Carry HTML observations across consecutive deployments

Add `--carry-html-evidence` to both plan creation and verification. Start with a full verification. Save its build evidence and verification report as trusted CI artifacts. For each subsequent deployment, pass the preceding deployment's files as `--previous-build` and `--previous-verification`. Include the same approved redirects in both commands when URLs move. The Astro starter's `deployment:plan` and `deployment:verify` accept the same option.

A passing combined verification records `htmlEvidence` in the report. Its format is `saylo-html-verification-evidence/v1` and it binds the site origin and exact build digest to each URL's HTML hash and `verifiedAt` timestamp in Unix milliseconds. The plan binds the exact prior evidence files and the evidence policy. The next verification checks changed pages and their language alternates, plus pages without matching observations younger than seven days. Inherited observations keep their original timestamps. The verifier checks the full sitemap, approved redirects, and all specified SSR routes every time.

The report counts this run's HTML checks in `site.report.coverage.html.checked` and reused observations in `site.report.coverage.html.inherited`. A full report produced without `--carry-html-evidence` can start a new chain by checking every page. Use a new full plan when the origin changes or when you need fresh measurements for every URL. An out-of-band change to an inherited page can remain unobserved until its next live check.

### Set promotion read limits and inspect verification

Coordinated promotion reads and verifies the v3 root once per attempt. Shared indexes and catalog payloads reuse SHA-256-verified data in a cache capped at 128 entries and 8 MiB of encoded content. A cache miss reads the object from the destination again. Each app still validates its namespace and locale pairs, schema, completeness, reviews, and message registry under its own contract. Plan, apply, and rollback use separate caches, so a saved plan provides no proof of a later destination read.

```sh
saylo-catalog-release plan --store catalog-origin --profiles profiles.json --manifest <release-manifest> --verification-max-artifact-bytes 2097152 --verification-max-total-bytes 10485760 --verification-timeout-ms 30000 --verification-report > plan.json
```

The API options are `verificationReadLimits` with `maxArtifactBytes` and `maxTotalBytes`, and `verificationTimeoutMs`. The limits count physical artifact reads, including the descriptor and bytes observed in the chunk or buffered result that exceeded a limit. Cached reads use no byte budget. The file and S3 stores stream bodies when limits are set, and verification cancels reads on excess. Existing adapters that only implement `readArtifact` enforce limits once the buffer arrives. Adapters can optionally implement `openArtifact` to support cancellation during the read. An exceeded limit reports `CATALOG_ARTIFACT_LIMIT` for one object or `CATALOG_PROMOTION_LIMIT` for the attempt. The verification deadline covers catalog and policy checks and excludes the pointer read and compare-and-swap.

A caller's `signal` also cancels the wait for pointer reads during planning, apply, rollback planning and retention. Store adapters can accept it as an optional `readPointer(signal)` argument to cancel their underlying read.

`--verification-report` writes a versioned JSON event to stderr for each attempted verification. The CLI still writes its saved plan or receipt to stdout, and failures keep their existing exit behavior. The API's `onVerification` receives the same event. It contains the root and per-profile counts for destination reads, reused objects and received bytes, and the stage, error code and relative artifact path when available. It reports verification outcome even if a later pointer write conflicts, and observer errors have no effect on the operation.

For v2 activation, the deployment can reuse immutable decoded catalogs from the last verified release when the full blob URL matches. Every candidate blob still goes through fetch and SHA-256 verification, and the candidate's catalog pairs and schema contracts are checked before the switch. An absent or corrupted shared blob still blocks activation.

The index uses weak references, with a default limit of 64 entries and 4 MiB of encoded input per verified release. These limits are separate from the active source's `maxCachedCatalogs`. Use `decodedCatalogCache: { maxEntries, maxEncodedBytes }` on the deployment or pointer manager to tune the index. Set `decodedCatalogCache: false`, or set either limit to zero, to disable reuse. Standalone release opens and promotion use their own verification paths.

### Bound server activation downloads

Set either or both limits on `createHttpCatalogDeployment` or `createHttpCatalogPointer`.

```js
const deployment = createHttpCatalogDeployment(contract, {
  activationReadLimits: { maxArtifactBytes: 2 * 1024 ** 2, maxTotalBytes: 10 * 1024 ** 2 },
  onActivationMetrics(metrics) {
    console.log(metrics.receivedBytes, metrics.readLimitExceeded)
  },
})
```

`maxArtifactBytes` caps one body, including the release manifest. `maxTotalBytes` shares a budget across the manifest and concurrent catalog reads in one activation. Both accept nonnegative integers in bytes. The limits are unset by default. Saylo counts the bytes delivered by Fetch after any HTTP decompression. It enforces the limits on each stream chunk even when a server omits `Content-Length`. Bytes acknowledged by a verified `304` come from the retained cache and use no download budget. A full GET after an unusable `304` consumes the budget normally.

On excess, Saylo cancels the read and aborts sibling verification work. The deployment keeps its last verified release, and a retry gets a fresh budget. Use `CATALOG_ARTIFACT_LIMIT` or `CATALOG_ACTIVATION_LIMIT` for alerts. With metrics enabled, `readLimitExceeded` identifies the limit and `receivedBytes` includes the detected excess chunk. The pointer body, browser lazy reads, promotion and cache retention have their own paths. Process RSS also includes buffers, decoded catalogs and the runtime.

The HTTP pointer manager and S3 promotion store have a separate 64 KiB limit for the decoded pointer response. Both accept a positive `maxPointerBytes` option. An oversized pointer stops being read before JSON parsing and produces `CATALOG_POINTER_LIMIT`. Invalid pointer JSON produces `CATALOG_POINTER_FORMAT` without including the response body in the error.

### Conditional revalidation for v2 blobs

For server-side deployment or pointer refresh, set `conditionalBlobCache: {}` to retain up to 64 verified v2 blob bodies and 4 MiB of their encoded bytes from the last successful activation. Adjust the limits with `maxEntries` or `maxEncodedBytes`. The default is `false`, and either limit set to zero disables the cache. The active and staged caches can each reach the configured limits during a switch. The limit measures retained artifact bytes and excludes decoded catalogs and request working memory.

For an identical blob URL with a stored strong ETag, the next activation sends `If-None-Match`. A `304` with the same strong ETag lets Saylo hash the retained body again before validating the catalog, pair and schema. An unusable `304` triggers one unconditional GET. Saylo retains cacheable `200` bodies with strong ETags, honoring `no-store` and skipping responses with `Vary` fields other than `Accept-Encoding`. Failed or superseded activations keep the prior release and its cache. Pointer revalidation is configured separately with `conditionalRequests`. Manifest reads, v1, browser release opens and promotion keep their existing verification paths. [HTTP 304 semantics](https://www.rfc-editor.org/rfc/rfc9110.html#name-304-not-modified)

The optional metrics fields `notModifiedResponses` and `cachedBlobBytes` report 304 responses (including those requiring a fallback GET) and encoded bytes retained by a successful activation. Use `--conditional-blobs` on the benchmark to compare with the default. Both runs hash the same 64 catalogs and use the same simulated request delay. Build the workspace before running the benchmark.

```sh
node benchmarks/http-catalog-activation.mjs --format v2 --samples 20 --delay-ms 8
node benchmarks/http-catalog-activation.mjs --format v2 --samples 20 --delay-ms 8 --conditional-blobs
```

For a mutable JSON pointer, create a server-side manager from `@0disoft/saylo-vite/http-server` and keep one instance for that pointer URL and contract.

```ts
import contract from 'virtual:saylo/catalog-release-contract';
import { createHttpCatalogPointer } from '@0disoft/saylo-vite/http-server';
import { catalogSource, createRequestI18n } from 'virtual:saylo/server';

const url = process.env.SAYLO_CATALOG_RELEASE_POINTER;
const pointer = contract && url ? createHttpCatalogPointer(contract, url, {
  refreshIntervalMs: 5_000,
  conditionalRequests: true,
  onError: error => console.warn('Catalog release check failed', error),
  onRefresh: event => console.info('Catalog pointer result', event),
}) : undefined;

export async function requestI18n(locale: string, signal: AbortSignal) {
  const release = await pointer?.select();
  const instance = await createRequestI18n({ locale, signal }, release?.catalogSource ?? catalogSource);
  return { instance, manifestUrl: release?.manifestUrl };
}
```

Serve a `manifest` URL relative to the pointer or on the same origin. `select()` shares concurrent checks and uses the last verified release on failure. By default it checks on each selection. With conditional requests enabled, a successful `304` reuses the verified release without reloading it. The manager remembers an ETag after the candidate activates successfully. `refresh()` forces a check even during the configured interval. When no HTTP release is available, serve the bundled catalogs.

For SSR integrations that need revision boot, set `requiredReleaseFormat: 'v3'` on the pointer manager or on `createHttpCatalogDeployment`. The deployment verifies the manifest digest and rejects other formats with `CATALOG_RELEASE_FORMAT` before reading their catalog pairs. A pointer manager keeps its prior verified release and ETag. Without this option, the existing formats supported by the app contract remain available.

`onRefresh` receives one event per completed check, shared across coalesced selections. The outcome is `unchanged` for an unchanged pointer, `activated` for a newly verified release or rollback, `retained` after a failure with a last verified release, or `unavailable` after a failure without one. Times are reported in milliseconds as `pointerMs`, `durationMs`, and `activationMs` when the check reached activation. A Saylo error can also supply `errorCode`. Use `onError` for the original exception. The manager does not await `onRefresh`.

Set `activationMetrics: true` with `onRefresh` to receive an immutable `event.activationMetrics` for each activation attempt. Direct deployments can supply `onActivationMetrics` to receive the same measurements. Observer return values and failures do not affect verification. An unchanged ETag or the same active manifest URL has no activation work to report.

| Field | What it measures |
| --- | --- |
| `requests` | Manifest and catalog requests started during the activation. |
| `receivedBytes` | Successful HTTP bodies fully read before settlement, including bodies rejected by the integrity check. This counts bytes exposed by Fetch after any HTTP decoding. |
| `notModifiedResponses`, `cachedBlobBytes` | Optional when the conditional blob cache is enabled. Counts HTTP 304 responses and reports body bytes retained on success. |
| `decodedCatalogs`, `reusedCatalogs` | Successful catalog decodes and decoded v2 cache hits after SHA-256 verification. |
| `downloadMs`, `integrityMs` | Accumulated Fetch and body-read time and SHA-256 verification time. |
| `decodeMs`, `validationMs` | Accumulated text, JSON and catalog decoding time, and manifest, pair and schema checks. |

Stage times can overlap. Use `activationMs` for elapsed time. A failed activation reports work recorded by the time it settles, and a pending abort can leave an incomplete stage. The counters exclude the pointer fetch and later lazy reads from already selected releases.

### Compare two server instances over HTTP

Build the Vite and Core workspaces first. The loopback test starts two independent Node processes for each profile. Both load the same immutable releases using real HTTP. It covers cold activation, unchanged pointer, update, incomplete upload and rollback. The report includes each process's p50 and p95, peak RSS, request counts, delivered artifact bytes and the number of incomplete uploads that retained the last verified release.

```sh
node benchmarks/http-catalog-staging.mjs --format v2 --samples 12
node benchmarks/http-catalog-staging.mjs --format v2 --samples 12 --validators absent
node benchmarks/http-catalog-staging.mjs --format v2 --samples 12 --validators changed
```

The first loopback command uses strong ETags. The other two exercise an origin without artifact validators and a `304` with a mismatched validator. The latter falls back to a full GET. Set `--concurrency` to compare verification settings.

To run the same comparison on a staging CDN, generate a fixture directory and upload it to a dedicated prefix on that CDN. Preserve the relative paths and serve missing files as HTTP 404. Use a fresh prefix if replacing a previous run's fixtures. The runner selects immutable pointer files for each scenario, so it can assess correctness without repeatedly overwriting a shared staging pointer.

```sh
node benchmarks/http-catalog-staging.mjs --format v2 --prepare .release/staging-v2
node benchmarks/http-catalog-staging.mjs --format v2 --samples 12 --origin https://staging.example/saylo-fixtures/
```

The trailing slash identifies the fixture directory. The report records cache status headers if the CDN provides them. Keep the sample count, concurrency, fixture format and client location fixed when comparing runs. A local cache simulation measures client behavior. CDN hit rates and cross-region latency depend on the staging setup.

### Verify a coordinated v3 rollout over HTTP

Run the v3 scenario from the repository with the directory containing the integrity-verified candidate tarballs and their `manifest.json`. The runner installs those bytes into a temporary consumer and starts two SSR servers with distinct app contracts. Chromium checks hydration and lazy navigation in tabs opened before rollout and rollback. Use `--browser <executable>` to select a local Chromium browser instead of the default Chrome channel.

```sh
npm run --silent bench:http-catalog:staging -- --format v3 --tarballs-dir <verified-candidate-dir>
npm run --silent bench:http-catalog:staging -- --format v3 --tarballs-dir <verified-candidate-dir> --prepare .release/staging-v3
npm run --silent bench:http-catalog:staging -- --format v3 --tarballs-dir <verified-candidate-dir> --origin https://staging.example/saylo-v3/
```

The first command uses loopback. For an external run, upload only the prepared directory's contents to a fresh prefix on the test CDN. Preserve relative paths, enable CORS for the catalog files, and return HTTP 404 for the omitted artifact. Use the same tarballs to prepare and verify. The second command prints the omitted path for the intentionally incomplete candidate. Keep that path absent on the test origin.

The JSON report records the candidate version and tarball manifest digest, both contract IDs, cold and warm selections, rejection of the incomplete candidate, rollout, rollback, and navigation from the pinned browser tabs. It includes request status and cache headers, activation bytes and time, and promotion read evidence. The runner performs compare-and-swap against its local fixture pointer and reads pointer snapshots and catalog objects through the configured HTTP origin. Propagation of a mutable CDN pointer and the remote storage provider's compare-and-swap require separate deployment checks.

### Compare verification concurrency locally

Build the workspace, then run the same fixture with a fresh Node process for each setting.

```sh
npm run build
node benchmarks/http-catalog-activation.mjs --format v2 --concurrency 2 --samples 20 --delay-ms 8
node benchmarks/http-catalog-activation.mjs --format v2 --concurrency 8 --samples 20 --delay-ms 8
node benchmarks/http-catalog-activation.mjs --format v2 --concurrency 16 --samples 20 --delay-ms 8
```

The fixture exercises 64 catalog pairs and one changed pair. It reports p50 and p95 for cold activation, 304, an update, a rejected candidate and rollback, along with peak concurrent requests, buffered fixture bytes and process peak RSS. The mock Fetch adds a fixed delay per artifact. Its measurements describe this local fixture and depend on the host, workload and garbage collection.

One Windows run on Node 24.23.0 used the commands above with 20 measured samples per setting.

| v2 concurrency | Cold p95 | Update p95 | Peak buffered fixture bytes during update | Process peak RSS |
| --- | ---: | ---: | ---: | ---: |
| 2 | 625 ms | 611 ms | 21,570 | 198,056 KiB |
| 8 | 274 ms | 211 ms | 39,346 | 220,860 KiB |
| 16 | 289 ms | 190 ms | 78,290 | 219,664 KiB |

Each v2 update made 65 artifact requests, decoded one catalog and reused 63. In this run, raising concurrency from 8 to 16 used about twice the buffered fixture bytes for a smaller update p95 and a higher cold p95. Process peak RSS includes fixture preparation, allocation and garbage collection. Use the measured peak buffered bytes to isolate the mock transfer's contribution.

Use `backgroundRefresh: true` on the pointer manager to return the current release immediately when a check is due or already in flight on a long-lived Node server. An individual `select({ background: true })` or `select({ background: false })` overrides this default. The first selection still waits for verification and keeps the bundled fallback on failure. Background selections share the same check and honor `refreshIntervalMs`. On a request-scoped host, pass `waitUntil: task => context.waitUntil(task)` to register each newly started background check with the host. If the host callback throws, that selection waits for the check. Apps that already schedule their own refresh can continue to call `refresh()` and use `readActive()`.

The SvelteKit demo and the SvelteKit preset generated by `saylo init --framework sveltekit` use `SAYLO_CATALOG_RELEASE_POINTER` at server startup. Set `SAYLO_CATALOG_REFRESH_MODE=background` on a long-lived Node deployment to opt into background selection. For a generated app, enable `emitCatalogRelease: true` in the options passed to Saylo in `saylo.vite.mjs` before building. The demo already sets it. [SvelteKit example](../examples/sveltekit/README.md)

Serialize the ordinary Saylo boot snapshot and send the chosen immutable manifest URL alongside it. Hydrate from the boot and attach the source returned by `openHttpCatalogRelease(manifestUrl, { initialSnapshot: boot })` from `@0disoft/saylo-vite/http`. It verifies that the release matches the boot manifest and reuses the boot pairs. Later locale or namespace loads verify the file's SHA-256 and the expected session, pair version and schema stamp. Both boot v1 and boot v2 use the same API. The browser requires a secure context for SHA-256, including HTTPS and loopback during local verification.

The example keeps a mounted layout on its boot release. A new request and hydration can adopt a later release or a rollback without changing the JavaScript bundle. If a lazy catalog declared present becomes unavailable, the load fails and the mounted instance keeps its committed snapshot. Pairs declared absent in the manifest use the configured fallback.
