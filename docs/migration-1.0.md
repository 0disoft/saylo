# Migrate a Saylo project to 1.0

Migrate the application code and translation files in a branch. Keep the 0.x application image, configuration, approval ledger, and release files available throughout the switch. The versioned formats let old artifacts remain on disk and on the CDN throughout the rollout.

## Persistent message identities

Choose a unique, permanent project name. Create the initial registry from the current base catalogs.

```sh
saylo registry --project company/storefront
saylo registry --project company/storefront --out-file messages.registry.json
```

The first command prints a preview. Reproducing the command from the same inputs generates the same IDs. Save the registry outside the locale directory and add `"messageRegistry": "messages.registry.json"` to `saylo.config.json`. The message registry changes the live input contract for that workspace. Managed exports use workfile v4, snapshots use baseline v2, selections use v2, and review writes use ledger v2. PO and XLIFF carry the same ID, including the separate XLIFF checkpoint profile. Runtime message strings and `t('namespace:key')` retain their existing form.

Convert legacy files separately. Run the command without `--out-file` first to inspect `requiresReview`, then write each result to a new path. Switch the configured baseline and ledger paths only after reviewing those results.

```sh
saylo registry --convert approvals --file reviews.json --confirm-current-keys
saylo registry --convert approvals --file reviews.json --confirm-current-keys --out-file reviews.v2.json
saylo registry --convert work --file external.xlf --xliff-checkpoint external.checkpoint.json --confirm-current-keys --out-file returned.v4.json
```

`--confirm-current-keys` confirms that the legacy keys refer to the same messages as the migration snapshot. Approval conversion also requires both current hashes to match. Work conversion checks the original source and saved target. For uncertain lineage, keep the legacy file as a record and review the current message again. In 1.0, re-export in-flight managed work when a key moves. In 1.1, use the preview below to continue that work from its existing checkpoint.

When retiring or moving a base key, move or delete the catalog entries in the relevant locales and prepare the new registry before switching the config path.

```sh
saylo registry --from messages.registry.json --move checkout:pay=payment:confirm --out-file messages.next.json
saylo registry --from messages.next.json --retire payment:confirm --out-file messages.retired.json
```

Retired entries remain in the registry with a null key. Recreating a key after retirement allocates a different ID. Keep the registry in source control and update it in the same change as the base catalog. Managed imports require a fresh dry-run plan ID; saving changes is separate from approving them.

### Continue an exported task after a move in 1.1

Keep the original v4 exchange file and its XLIFF checkpoint, if present. After updating the registry and moving the source and existing target entries, preview the return at the current key.

```sh
saylo import --file returned.xlf --xliff-checkpoint returned.checkpoint.json --dry-run --plan-id --diff --json
saylo import --file returned.xlf --xliff-checkpoint returned.checkpoint.json --apply --expect-plan <plan-id>
```

Preview exposes `relocations` with the former and current keys. The same applies to JSON, PO, inline XLIFF and batch imports. `saylo refresh` and local review use the current key and surface source or saved-translation conflicts. Expired, retired, or ambiguous identities need a fresh export or explicit review. When the former key is occupied by another message, export again from the current keys.

Keep the preview diff or commit just the resulting catalog edits. For rollback, review and reverse that change against the current catalog before applying the reverse edits. If the translation was separately approved, restore or reconcile the corresponding ledger change while preserving later reviews.

## Pinned HTTP releases and scoped boot

For Vite apps set `emitCatalogRelease: true` and `catalogReleaseFormat: 'v3'`. A managed app contract with a message registry defaults to v3. Use the generated contract and `writeCatalogRelease({ ..., releaseFormat: 'v3' })` to publish follow-up translations. Supply the same message registry when generating or promoting a managed release. Serve the immutable `releases/` and `blobs/` paths before changing the pointer. Use `saylo-catalog-release inventory` to list namespace indexes as well as catalog files.

A v3 root contains app contract IDs and namespace index digests. The 1.0 writer emits one app contract. The root reader selects that contract explicitly when more than one is present. Each selected namespace index pins catalog bytes, and a v3 promotion still checks all its required catalogs before switching the pointer. Body and activation limits apply to root, index and catalog fetches. The SvelteKit demo and generated layout understand both boot formats.

```ts
const revision = await openHttpCatalogRevision(manifestUrl, { contract })
const requestI18n = await createRevisionI18n({ revision, locale, initialNamespaces, signal })
const bootText = serializeRevisionBootSnapshot(requestI18n.getRevisionBootSnapshot())
```

In the browser decode the boot with `decodeRevisionBootSnapshot`, bind its immutable URL with `connectHttpCatalogRevision`, and create the instance with `hydrateRevisionI18n`. Dispose the server instance after rendering and the browser instance when its layout unmounts. The boot includes the namespace directory and only the loaded scopes' pair metadata and rendered catalogs. Later reads use the URL chosen by SSR. A URL or contract from another deployment fails before it can supply the requested scope.

Custom providers implement `CatalogRevision.openScope(namespaces, signal)`. They must return exactly the requested namespaces from the named release and app contract, and may return an existing immutable source for a fixed scope. The runtime checks the returned session, scope and pair metadata. The previous `CatalogSource` APIs and v1/v2 serializers are available for migration and for existing dev transports. Use the revision entry points when the release must stay pinned across navigation.

## Verify and roll back

Before moving traffic, smoke-test an old bundle with its old HTML and artifacts, and a 1.0 bundle with its new HTML and v3 artifacts. Keep separate asset paths and old pointer values until no clients need them. Confirm that a missing index or pair leaves the last verified release active.

For an HTTP-only rollback, point the deployment at its previously verified release for that app contract. For a full rollback to 0.x, restore the old app, pointer and configuration together. Restore the original review and selection files. Keep new managed work and approval files for later reconciliation; IDs without a confirmed reverse mapping need to be reviewed again.
