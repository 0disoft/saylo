# Live update benchmark

Measures the latency from editing a catalog message during development to its reflection on the screen. The targets are the actual Vite watcher and the actual browser DOM commit.

Paraglide's separate comparison runner is in [../paraglide/README.md](../paraglide/README.md). It optionally installs benchmark-only dependencies in a separate directory and does not add them to the Saylo product packages. Condition differences and results follow [../../docs/13-paraglide-comparison.md](../../docs/13-paraglide-comparison.md).

## Running

Run from the repository root. Build the workspace first, then the Node harness runs.

```sh
npm run bench:live
```

Uses an installed Chrome or Edge in headless mode and creates a separate temporary user-data profile. No additional npm dependencies are required. If no browser is found, specify an executable with `--browser <executable>`.

| Option | Default | Description |
| --- | --- | --- |
| `--scenario` | `all` | One of `1k-3-locales`, `10k-20-locales`, or `all` |
| `--mode` | `edit` | Edit an existing message (`edit`) or add, select, and delete a new locale (`locale-add`) |
| `--samples` | `50` | Number of measurement samples per scenario |
| `--warmup` | `5` | Number of warmups discarded from the measurement |
| `--calibrations` | `25` | Number of control round-trip measurements |
| `--browser` | auto-detect | Chrome or Edge executable path |
| `--out` | `benchmarks/results/live-update.json` | Result JSON path |
| `--no-typegen` | off | Run with typegen disabled |
| `--cpu-profile` | off | Enable a CPU profile of the edit loop during the measurement interval with `node:inspector` and add `cpuProfile` to the results |
| `--browser-stages` | off | Benchmark-only Vite transform. edit collects patch, freeze, and snapshot; locale-add collects full decode, Vite freeze, core acceptOutcome validation and freeze, and snapshot for the first selection, and also distinguishes translator and signature |
| `--server-file-stages` | off | Benchmark-only Node module transform that measures path checks, UTF-8 reads, and catalog parsing separately |
| `--reply-stages` | off | locale-add only. Keeps the default prebundle and collects the server full lookup, encoding, and send, plus the browser hot event receive→DOM time. Do not use together with `--browser-stages` |
| `--client-stages` | off | locale-add only. Keeps the normal prebundle and separately measures client receive→first publication→DOM commit, plus the Vite freeze, core acceptance, and snapshot intervals. Requires `--reply-stages` |
| `--timeout-ms` | `30000` | Per-stage wait timeout |

In `edit` mode, the wire receipt accepts both `saylo:catalog` requests and `saylo:catalog-push` pushes without a separate option. The push receipt starts when it enters the hot listener that Vite registered after parsing the JSON.

Use `--transport lazy` (the default), `--transport eager` for whole-registry updates, or `--transport eager-delta` for negotiated eager updates. Run each in a separate browser session using the same `--scenario`, sample count and warmup. The React view, edit fixture, readiness handshake, timing and acknowledgement are shared. Every acknowledged edit checks the same input element, its entered value, focus and component state. `wire.editBytes` sums the uncompressed UTF-8 catalog and manifest event JSON addressed to this one browser. It excludes WebSocket headers, handshake and HTTP control traffic. For the 10k × 20 fixture, eager preload and the full snapshot on connection can take longer than the default 30 seconds. Use `--timeout-ms 90000` for this comparison.

For 1k keys × 3 locales on Windows, Node 24.23.0 and headless Chrome 158, two runs per transport with 25 edits and five warmups gave these p95s.

| Transport | Edit bytes | Save to DOM acknowledgement |
| --- | ---: | ---: |
| Eager full | 1,311,846 B | 190.39 ms / 170.53 ms |
| Eager delta | 1,726 B | 52.29 ms / 42.60 ms |
| Lazy | 2,487 B / 2,486 B | 50.01 ms / 44.64 ms |

The measured window ends when the server receives the acknowledgement over HTTP following the DOM commit. The eager delta experiment uses a full registry for the initial connection and for recovery.

For 10k keys × 20 locales, the full update sent 88,418,024 B per edit. A three-edit run after one warmup recorded a median of 4,349 ms. Two delta runs with 25 measured edits each sent 5,233 B per edit at p95 and recorded p95s of 103 ms and 303 ms. The eager delta client took 21–22 seconds to become ready in these runs, including its initial full snapshot.

## Fixtures and measurement

### Locale-add mode

```sh
npm run bench:live -- --mode locale-add --out benchmarks/results/locale-add.json
```

`locale-app.jsx` and `locale-channel.mjs` add a new en-GB directory and bench.json each round, and confirm the select option appearing, automatic setLocale, the first translation, the return to en, and deletion of the file and directory with option removal. The initial size is the same 1k×3 or 10k×20 as edit, with 1 namespace. There must be 0 catalog transfers before selecting the target. Because receipts count both `saylo:catalog` requests and `saylo:catalog-push` pushes, a push before selection is counted as a transfer instead of being folded into the 0 count, and fails the check. After selection, it requires 1 full response without a known baseline. The schema does not change, so the generated type file must not be rewritten again.

This mode supports `--server-file-stages`, `--browser-stages`, `--reply-stages`, and `--client-stages`, and does not accept `--cpu-profile`. `--client-stages` requires `--reply-stages`, and neither option can be combined with `--browser-stages`. The defaults are warmup 5, 50 measurements, and 25 controls. It separates Node save→list or first-translation ack, and Node selection preparation→translation ack from the browser setter→commit, without mixing clocks. Directory creation and content preparation are excluded from the file save latency. Definitions, results, bytes, and limits follow [../../docs/12-locale-add-measurements.md](../../docs/12-locale-add-measurements.md). The inputs and interval definitions for the default edit mode are below.

```sh
node benchmarks/live-update/run.mjs --mode locale-add --server-file-stages --scenario 10k-20-locales --samples 10 --warmup 2 --calibrations 10 --out benchmarks/results/locale-add-server-files.json
```

Locale-addition instrumentation starts immediately before saving the new file and ends at the list DOM ack. The result's `profiledPhase` is `catalog-addition-before-list-ack`. Each sample stores the existing `serverStages` and the `fileStages` inside it. Initial boot, the full response after selection, the return to en, and deletion are not included in this interval. Therefore `catalogDeltaMs` being 0 does not mean the post-selection load is free; it means it is outside the collection interval. Path checks, reads, and parsing must occur exactly once per round, and multiple file events may be merged in the quiet window. Results and interpretation follow [../../docs/14-locale-add-server-measurements.md](../../docs/14-locale-add-server-measurements.md).
- `1k-3-locales` is 1,000 messages per locale × 3 locales, and `10k-20-locales` is 10,000 per locale × 20. There is 1 namespace.
- The app loads base `ko` and target `en` and renders 1 changed key and 1 unchanged key from `en`'s `bench` namespace. Each save edits only 1 body key in `en`.
- warm means the formatter for unchanged messages is ready. The formatter cost of the modified message is included in the edit cost.
- End-to-end values are measured on a single Node `performance.now` clock, from `writeFile` completion to receiving the HTTP ack body sent after the browser's DOM commit. The time the server broadcasts the manifest and the time the browser receives the catalog and commits it are recorded as separate stages.
- The server stage ends just before the manifest's `ws.send` call. The browser stage runs from when Vite decodes the JSON and it enters the request `saylo:catalog` or push `saylo:catalog-push` hot listener until the DOM check in `useLayoutEffect`. Stringification, transport, and Vite JSON decode costs are included in the end-to-end value but not in the two stage values.
- Ack delivery cost is included in the end-to-end value. Do not add per-stage p95s together, or subtract the server and browser clocks from each other, to construct an end-to-end value.
- The no-op control round trip is also recorded separately and is not subtracted from total latency.
- Statistics use sorted nearest-rank `ceil(n * p) - 1`.
- After an edit that changes only text, confirm that the mtime and size of the generated `.d.ts` are unchanged. typegen is enabled by default and creates the initial `generated.d.ts`.
- Captures the hot event the server passed to `client.send` to timestamp the ack, then computes `wire.catalogReplyBytes` as the UTF-8 size of `JSON.stringify`. This value is the entire event JSON: push includes both manifest and outcomes, and request includes that event's result. Therefore push bytes are not directly comparable to the old single-lookup response. WS headers and compression are not included, and this is not the total physical network bytes. `wire.pushReplies` and `wire.requestReplies` are response counts by transport path, and `wire.patchReplies` and `wire.fullReplies` are response counts by state. `wire.maxChangedMessages` is the patch upsert count (message count for a full response), and `wire.maxPositionUpdates` is `messageCount - upsert` for positionShift, otherwise the positions count.
- When the run ends, delete temporary fixtures and profiles and terminate the browser process and its children together with Vite.

## Server stage instrumentation

`profile.mjs` is a benchmark-only prototype wrapper. Because the library has no clock or profiling API, during the run it temporarily wraps `enqueue`, `startBatch`, `processBatch`, `prepareTranslations`, and `validate` on `LiveRegistry.prototype` and `replace` and `loadDelta` on `CatalogRegistry.prototype` to collect stage times, then restores the original methods. The result's `serverStages` holds these values.

The current result is `boundaryVersion: 3`. v3 starts at the `startBatch` entry of a batch that enters actual serial processing, ends normal batches at `prepareTranslations` entry, and ends superseded or error batches when `processBatch` settles. A drain timer fired while running is not a new batch, so v3 does not use it as a batch start. After a superseded batch, the next `startBatch` may start directly without a drain call, so v3 anchors on `startBatch` entry.

- `queueToDrainMs` is a historical field name kept for continuity. In v3 it runs from the first file event to the first actual `startBatch` entry and includes the quiet window and serialization wait.
- `readAndCandidateMs` is the union of the actual batch intervals in v3. Each batch runs from `startBatch` entry to `prepareTranslations` entry; superseded or error batches run to `processBatch` settle. It includes path validation, file read, parsing, candidate cleanup, and base stat, and is not a separately measured read and parse.
- `translationPreparationMs` is the schema lookup, translation validation, and quarantine preparation time in `LiveRegistry.prepareTranslations`. Normal text edits do not actually quarantine invalid translations, so it is not a measure of quarantine error handling performance.
- `validationMs` is the final `LiveRegistry.validate` of the active catalog after preparation, `registryReplaceMs` is `CatalogRegistry.replace`, and `catalogDeltaMs` is `CatalogRegistry.loadDelta`.
- In results before the quarantine implementation, `readAndCandidateMs` ran to `validate` entry and `translationPreparationMs` did not exist. Translation validation at that time was included in `validationMs`. Do not compare new interval numbers directly with past interval numbers. The save→DOM ack clock and interval definitions are unchanged.
- The v2 boundary was the drain callback. A drain timer fired while running could be mistaken for a batch, and a direct `startBatch` after a superseded batch could be missed. Therefore do not compare `candidateIntervals`, `queueToDrainMs`, or `readAndCandidateMs` from `boundaryVersion` 2 or lower directly with v3 values. Existing result numbers are kept as historical records.
- Do not add stage p95s together or convert them into an end-to-end value.

## Server file stage instrumentation

`--server-file-stages` registers a Node 24 module hook before importing Saylo. `server-file-profile.mjs` wraps the `readCatalogFile` call boundary of the actual typegen `dist/catalog-files.js` only in memory. It does not modify source or dist files, and confirms that the transform was applied. Path check, read, and parse calls must each be observed exactly once per edit, and startup and warmup are excluded from the measurement summary. The hook is removed on exit.

- `pathCheckMs`: realpath-based path confirmation in `assertInside`. It is asynchronous wall time.
- `fileReadMs`: until the actual `read()` (UTF-8 readFile) Promise completes. It mixes disk, OS cache, decoding, and scheduling waits and is not a value for disk I/O or CPU alone.
- `catalogParseMs`: the synchronous `parseCatalog` call and argument construction such as sourceName. It includes JSON processing, ICU, reuse of previous messages, positions, and freezing, and is not a CPU profiler value.
- `candidateOtherMs`: the remainder after subtracting the three intervals above from each sample's `readAndCandidateMs`. It may include the candidate map, filtering, base stat, and clock wrapper overhead. It is computed per raw sample before summarizing, and per-interval p95s are not subtracted from or added to each other.

All four values are inside `readAndCandidateMs`. Because of clock and extra Promise wrapper costs, it does not claim a performance change or optimization effect compared with a run without this instrumentation. This option does not change the browser prebundle settings. Deletion, error paths, and multi-file edits are outside this single-file normal-edit measurement.

```sh
node benchmarks/live-update/run.mjs --server-file-stages --out benchmarks/results/live-update-server-files.json
```

The measurement results are in [../results/live-update-server-files.json](../results/live-update-server-files.json). The run options are also recorded in `instrumentation`. The conditions are warmup 5, 50 measurements, and 25 controls, with detailed CPU and browser instrumentation off.
## Browser stage instrumentation

`--browser-stages` uses a Vite transform in `browser-profile.mjs` to wrap `applyCatalogPatch`, `freezeCatalogs`, `createLoadedSnapshot`, and `createBoundTranslator` in the client module, along with the signature construction. Library source and dist are not modified. `browser-probe.mjs` sums the synchronous time of each function from just before the edit through the DOM commit and records the call counts. Every interval must be observed for each sample, and the 4 transformed modules are confirmed. Startup, initial boot, and control round trips are excluded from the interval summary.

The snapshot time includes the translator and signature. Do not add nested values or per-interval p95s together. receive→commit also includes asynchronous coordination and the React commit outside the functions. This instrumentation is not a browser CPU profiler and includes clock call costs.

So that the transform does not hide inside the Vite dependency prebundle, this option disables prebundling of Saylo core, the React adapter, and the Vite client. React and ReactDOM remain prebundled. Therefore do not compare directly with a run without the option; compare **before and after under the same option**. Check the end-to-end change under normal development settings separately with a run that omits the option.

```sh
node benchmarks/live-update/run.mjs --browser-stages --out benchmarks/results/live-update-browser-before.json
```

The baseline measurement is in [../results/live-update-browser-before.json](../results/live-update-browser-before.json), and the measurement under the same option after reusing the immutable signature is in [../results/live-update-browser-after.json](../results/live-update-browser-after.json). The post-optimization result under normal settings with prebundling is [../results/live-update-signature.json](../results/live-update-signature.json), produced with `node benchmarks/live-update/run.mjs --out benchmarks/results/live-update-signature.json`. Each run used warmup 5, 50 measurements, and 25 controls, with the CPU profiler off. Load differed at run time, so do not attribute the entire end-to-end decrease to the signature change.

## CPU profile

With `--cpu-profile`, a `node:inspector` Session profiles only the edit loop during measurement and puts `cpuProfile` in the result. Startup, calibration, and warmup are excluded; fixture preparation, HTTP, and waiting are included, and this is not browser CPU. `topSelf` is self time, and `sayloInclusive` is inclusive time for frames from `packages/core|vite|typegen/dist`.

The summary mixes profiler control overhead (`node:inspector:post`) and OS scheduling delays, and absolute values differ between runs even for the same code. Do not compare profiler numbers between runs directly. `inclusiveMs` overlaps across nested frames, so do not sum it as a total.

## Parser cost comparison

Measure parser internal intervals with `node benchmarks/live-update/parser-stages.mjs`. The optional first argument is the output path, and the default is `benchmarks/results/parser-stages-before.json`. The default `incremental` mode uses a Node hook to wrap JSON processing, strict parsing, token scanning, position indexing, the message loop, and final freezing. It does not modify source or dist and confirms 2 transformed modules. It runs warmup 10 and 50 measurements, and does not attach a clock to each message. Detailed definitions and past baseline results are in [../../docs/11-parser-measurements.md](../../docs/11-parser-measurements.md).

The second optional argument, `cold`, runs warmup 5 and 20 measurements without a previous catalog. It confirms 3 transformed modules (catalog, json, and schema) and records AST construction, argument inference, argument schema freezing, and message freezing separately. GC is correlated with the parse interval using `PerformanceObserver` occurrence times, and overlapping GC time is counted as a union. It does not force GC, treat the heapUsed difference as total allocation, or subtract GC time from parse time. Both modes write `saylo-parser-stages-v2` results with raw samples separated into the file named by `samplesFile`. Results that include the overlapping JSON, message loop, and argument inference metrics and instrumentation overhead follow [../../docs/17-cold-parser-measurements.md](../../docs/17-cold-parser-measurements.md).

```sh
node benchmarks/live-update/parser-stages.mjs benchmarks/results/parser-stages-cold-final.json cold
```

The key-decoding trial files `parser-stages-key-after.json`, `parse-compare-key.json`, and `live-update-key.json` are results from experimental code that was reverted. The final position indexing optimization is kept separate in `parser-stages-position-after.json` and `live-update-position.json`. Do not mix normal screen update numbers with parser-only numbers.

`parse-compare.mjs` alternates calls to the baseline parser and the current parser in one process to compare only the parser's own cost. It extracts the baseline `packages/core/src` from git into a temporary directory and compiles it with `tsc`, so the current `packages/core/dist` build must exist. It edits one value to the same length, then calls both parsers alternately and excludes `JSON.stringify`, the equality check, disk, the watcher, validation, and the browser from measurement. It deletes the temporary directory when finished.

```sh
node benchmarks/live-update/parse-compare.mjs 4d1f6fc benchmarks/results/parse-compare.json
```

The first argument is the baseline revision and the second is the result path. After warmup, the result contains `beforeMs`, `afterMs`, and `afterMinusBeforeMs` per pair, `before` and `after` summaries, `pairedDifference`, and `currentCodeHashes`.

The optional third argument, `cold`, compares parses that run every time without a previous catalog. The current parser shares the same argument schema within one call but builds the AST and message positions separately. It keeps warmup 50 and 100 pairs for the default `incremental` mode, and cold runs warmup 5 and 20 pairs. Source preparation and the equality check are excluded from timing, and the entire parsed catalog is compared for each pair. The simple-message optimization was checked with `node benchmarks/live-update/parse-compare.mjs a7367b9 benchmarks/results/parse-compare-simple-cold.json cold`. The locale-add remeasurement under the same settings and the result with no p95 improvement are also recorded in [../../docs/15-simple-message-parser.md](../../docs/15-simple-message-parser.md).

Argument schema sharing was compared with `node benchmarks/live-update/parse-compare.mjs 4b69398 benchmarks/results/parse-compare-schema-sharing-cold.json cold`. Run the internal instrumentation with `node benchmarks/live-update/parser-stages.mjs benchmarks/results/parser-stages-schema-sharing-cold.json cold`; this fixture records 2 argument freezing calls, one for the empty contract and one for the name contract. It improved in 17 of 20 pairs and in the median, but p95 increased. Run conditions, raw results, and the remaining message freezing cost follow [../../docs/18-shared-argument-schemas.md](../../docs/18-shared-argument-schemas.md).

## Results

The locale-add remeasurement after applying compact development transport is in [../results/locale-add-compact-server-files.json](../results/locale-add-compact-server-files.json). `status: 'compact'` is also counted as a full response without a baseline, and its encoding is recorded in `wire.catalogReplyEncodings`. For the large response, JSON p95 is 1,241,402 B, selection preparation→first translation ack p95 is 400.42 ms, and list display p95 is 1,128.04 ms. The small edit smoke test is in [../results/live-update-compact-edit-smoke.json](../results/live-update-compact-edit-smoke.json) and checks patch and state preservation over 2 measurements. For code hashes, raw samples, conditions, and limits, see [../../docs/16-compact-catalog-transport.md](../../docs/16-compact-catalog-transport.md).

Results are written to the default path [../results/live-update.json](../results/live-update.json), and `--out` changes the path. Post-optimization remeasurement is in [../results/live-update-optimized.json](../results/live-update-optimized.json). The first run after applying request-scoped patches and the rerun of the same code and fixtures are in [../results/live-update-patch.json](../results/live-update-patch.json) and [../results/live-update-patch-repeat.json](../results/live-update-patch-repeat.json). Both run results are preserved. The patch result's `gitRevision` 793d94f points to the core and Vite code change under measurement, while the patch wire observation instrumentation (app.jsx, channel.mjs, and run.mjs) and raw results went into a separate measurement commit. Each file contains the environment (Node, OS, CPU, memory, Vite, React, and browser UA), git revision, UTC `measuredAt`, scenario dimensions and file bytes, per-scenario summaries, and raw control round-trip values. Raw samples per scenario (55 by default, including warmup) are kept separately in `live-update.<case>.samples.json`, which the result file points to with `samplesFile`.

Parser optimization measurements are in [../results/live-update-profile-before.json](../results/live-update-profile-before.json), [../results/live-update-profile-context-trial.json](../results/live-update-profile-context-trial.json), and [../results/live-update-profile-after.json](../results/live-update-profile-after.json) (profiler on), plus [../results/live-update-parser.json](../results/live-update-parser.json) (profiler off, 2 scenarios). Parser-only comparison is in [../results/parse-compare.json](../results/parse-compare.json).

Remeasurement of the current code after the quarantine implementation is in [../results/live-update-quarantine.json](../results/live-update-quarantine.json). Both scenarios ran with `npm run bench:live -- --out benchmarks/results/live-update-quarantine.json` under the default options (warmup 5, 50 measurements, 25 controls, CPU profiler off). The new server interval boundaries follow the instrumentation definitions above. Only valid text was edited, so actual quarantine and restore handling latency was not measured.

Result files identify the files relevant to a measurement with `codeHashes`. They contain sha256 hashes for the core, vite, and typegen `dist` plus `profile.mjs`, `channel.mjs`, and `run.mjs`. Starting with the remeasurement after the quarantine implementation, they also record `translation-quarantine.js`, `app.jsx`, the fixtures, the statistics function, the lockfile, and `workingTreeStatus`. Optimization trials are usually uncommitted changes on the same `gitRevision`, so the revision alone does not distinguish which runtime was measured. `codeHashes` preserves that distinction, and [../results/live-update-profile-after.json](../results/live-update-profile-after.json) and [../results/live-update-parser.json](../results/live-update-parser.json) have the same hashes, meaning the same runtime. Older results without `codeHashes` are distinguished by their `gitRevision` and change contents.

## Wire size reconstruction

Compare manifest frame sizes with [manifest-size.mjs](manifest-size.mjs). The values reconstruct the update envelope JSON of the old v1 and current v2 and measure UTF-8 bytes only; they are not a live network measurement. These reconstructed values differ from the `wire.catalogReplyBytes` captured in a run. Results are in [../results/live-update-wire-sizes.json](../results/live-update-wire-sizes.json). Small (1k×3) goes from 162,256 B to 871 B, and large (10k×20) goes from 10,980,273 B to 4,373 B. The fingerprint strings go from 45,886 to 87 characters and from 468,886 to 87 characters. Run `node benchmarks/live-update/manifest-size.mjs`.

Parser-owned literal and argument AST freezing was compared against `6e67555`. The cold result is `parse-compare-ast-freeze-cold.json`, the incremental result is `parse-compare-ast-freeze-incremental.json`, and the internal instrumentation raw samples share the same stem as `parser-stages-ast-freeze-cold.json`. Cold p50 and p95 were observed lower, but the incremental median improvement was not confirmed. The current messageFreeze instrumentation also includes AST freezing plus message construction and position generation. `parse-compare-freeze-traversal-cold.json` is a reverted general freeze traversal experiment and is not a result for the final code. Repro commands, scope, and limits follow [../../docs/19-ast-freeze-measurements.md](../../docs/19-ast-freeze-measurements.md).

End-to-end remeasurement after the AST freeze optimization ran with `node benchmarks/live-update/run.mjs --mode locale-add --out benchmarks/results/locale-add-ast-freeze.json`. Conditions matched the initial 50-measurement record: warmup 5, 50 measurements, 25 controls, detailed instrumentation off, and typegen on. List display p95 was 153.98 ms for small and 1,056.40 ms for large; selection→first translation commit p95 was 44.40 ms and 360.20 ms. At both scales, state was preserved, the declaration file was retained, there were 0 responses before selection, and there was 1 compact full response after selection. The 250 ms target for large failed to meet the target, because the measured latency was higher. Because of several intermediate changes and run-time load, do not attribute the entire decrease to the AST change. For raw results, current measurement conditions, and the next instrumentation candidates, see [../../docs/20-locale-add-remeasurement.md](../../docs/20-locale-add-remeasurement.md).

Current large-server remeasurement ran with `node benchmarks/live-update/run.mjs --mode locale-add --server-file-stages --scenario 10k-20-locales --samples 10 --warmup 2 --calibrations 10 --out benchmarks/results/locale-add-ast-freeze-server-files.json`. Parsing was the largest individual collected interval in all 10 runs. At p50, parsing was 191.37 ms, translation preparation was 13.06 ms, and final validation was 0.04 ms; list p95 was 1,092.85 ms, exceeding the target. For detailed boundaries, raw samples, cache interpretation, and the next candidates, see [../../docs/21-locale-add-server-remeasurement.md](../../docs/21-locale-add-server-remeasurement.md).

Relative position sharing was recorded against `0a1beb2` in `parse-compare-position-pool-final-cold.json` and `parse-compare-position-pool-final-incremental.json`. Internal instrumentation raw files share the same stem as `parser-stages-position-pool-cold.json`. Pool construction and initial coordinate and interval freezing are included in the AST interval, and account for freeze cost moving from the historical message interval. `parse-compare-position-pool-cold.json` is an early experiment that shared coordinates only. The cold median was observed lower, but the longest time and incremental p95 did not improve. Repro commands, object counts, raw data, and limits follow [../../docs/22-relative-position-sharing.md](../../docs/22-relative-position-sharing.md).

End-to-end remeasurement after relative position sharing ran with `node benchmarks/live-update/run.mjs --mode locale-add --out benchmarks/results/locale-add-position-pool.json`. Conditions were warmup 5, 50 measurements, 25 controls, detailed instrumentation off, and typegen on. List p95 was 109.68 ms for small and 878.98 ms for large; selection→first translation commit p95 was 48.00 ms and 486.80 ms. For the large list, only 15 of 50 runs finished within 250 ms, so the p95 target failed to meet the target. Selection p95 was observed higher than in the previous run, so the overall improvement and its cause are not established. For state preservation, raw data, hash checks, and the next full-response browser instrumentation candidate, see [../../docs/23-position-sharing-locale-add.md](../../docs/23-position-sharing-locale-add.md).

The first language selection measurement for locale-add ran with `node benchmarks/live-update/run.mjs --mode locale-add --browser-stages --scenario 10k-20-locales --samples 10 --warmup 2 --calibrations 10 --out benchmarks/results/locale-add-browser-stages.json`. It collects only from just before selection through the first translated DOM commit, excluding boot, list addition, return, and deletion. Full decoding, Vite freezing, and snapshot p50 were 7.60, 39.60, and 18.00 ms. The snapshot includes the translator and signature, and snapshotOther and selectionOther are per-sample remainders. Do not interpret a large selection remainder as network cost. Because Saylo prebundling is off, do not compare directly with a run without instrumentation. For the full, patch, and instrumentation-off smoke tests, verification with `node --test benchmarks/live-update/browser-profile.test.mjs`, raw data, and detailed definitions, see [../../docs/24-full-selection-browser-stages.md](../../docs/24-full-selection-browser-stages.md).

The core response acceptance interval was instrumented with `node benchmarks/live-update/run.mjs --mode locale-add --browser-stages --scenario 10k-20-locales --samples 10 --warmup 2 --calibrations 10 --out benchmarks/results/locale-add-accept-stages.json`. acceptMs includes acceptCheckMs and acceptFreezeMs, and acceptOtherMs is the per-sample remainder. selectionOtherMs also subtracts acceptMs, so its definition differs from the previous remainder. Core freeze p50/p95 was 66.00/341.90 ms, and validation p95 was 0.10 ms. There is no product change; for run conditions, verification, and the next duplicate traversal optimization candidate, see [../../docs/25-core-outcome-acceptance-stages.md](../../docs/25-core-outcome-acceptance-stages.md).

Vite and core deep-freeze path sharing ran 10 times before and after under the same large locale-add browser instrumentation conditions. After summing Vite freeze and core acceptFreeze per sample, p50 went from 119.60 to 84.80 ms and p95 from 368.10 to 308.60 ms. Part of the cost moved into the first Vite freeze, and the p95 values are not added together. Selection p50 went from 247.80 to 237.90 ms, and list p95 went from 462.08 to 556.27 ms. For the limits of a sequential single-machine comparison, raw data, and the next normal-settings remeasurement, see [../../docs/26-shared-catalog-freeze.md](../../docs/26-shared-catalog-freeze.md).

Normal-settings remeasurement after deep-freeze path sharing ran with `node benchmarks/live-update/run.mjs --mode locale-add --scenario all --samples 50 --warmup 5 --calibrations 25 --out benchmarks/results/locale-add-shared-freeze.json`. Conditions were the default prebundle and typegen on, with detailed instrumentation off. List p95 was 112.42 ms for small and 621.18 ms for large; selection→first translation commit p95 was 74.20 ms and 631.70 ms. For the large list, 9 of 50 runs finished within 250 ms, so the target failed to meet the target. Selection p95 was observed higher than in the previous normal-settings run, so the overall improvement is not established. For raw data, state preservation, hash checks, and the next full-response interval instrumentation, see [../../docs/27-shared-freeze-locale-add.md](../../docs/27-shared-freeze-locale-add.md).

Full-response intervals under the default prebundle were measured with `node benchmarks/live-update/run.mjs --mode locale-add --reply-stages --scenario 10k-20-locales --samples 50 --warmup 5 --calibrations 25 --out benchmarks/results/locale-add-reply-stages.json`. Node request processing p50/p95 was 44.07/85.92 ms, and browser receive event→DOM commit was 143.10/557.80 ms; the latter was larger than the interval before receive on every run. The receive reference point is after Vite parses the WS JSON and before Saylo processing, and the server and browser clocks are not subtracted from each other. The send call includes JSON serialization and socket enqueue but is not a transmission-complete time. For boundaries, regression verification, and the next client interval instrumentation, see [../../docs/28-full-reply-stages.md](../../docs/28-full-reply-stages.md).

`--client-stages` uses a Vite and optimizer transform that keeps the normal prebundle and separates receive→first store publication→DOM commit. The same Vite-frozen catalog reference reached core acceptance 50 times out of 50, but core's deep-freeze trust was shared 0 times out of 50. Helper state sharing is instrumentation-only and does not change the product freeze cache. For run commands, interval definitions, raw results, and verification, see [../../docs/29-prebundle-client-stages.md](../../docs/29-prebundle-client-stages.md).

After switching the Vite freeze import to the core root, deep-freeze trust was shared in all 50 runs under the same normal prebundle and client instrumentation conditions. Core acceptFreeze p50/p95 was 0.00/0.00 ms, and the per-sample freeze sum was 75.20/92.80 ms. For raw data and the limits of comparing separate runs, see [../../docs/30-prebundle-freeze-sharing.md](../../docs/30-prebundle-freeze-sharing.md).

A 50-run remeasurement per scale with detailed instrumentation off after root freeze sharing is in [../../docs/31-prebundle-freeze-locale-add.md](../../docs/31-prebundle-freeze-locale-add.md). List p95 was 152.13 ms for small and 268.54 ms for large; selection→first translation commit p95 was 54.60 ms and 284.40 ms. The 250 ms target for the large list failed to meet the target; the next step is remeasuring the current list server intervals.

Current large-scale server file interval remeasurement is in [../../docs/32-prebundle-server-measurements.md](../../docs/32-prebundle-server-measurements.md). `--server-file-stages` collected 10 measurements, 2 warmups, and 10 controls, and parsing was the largest individual interval in 10 of 10 runs (p50 133.78 ms). The core hash was also checked against the existing internal parser instrumentation to choose the next message and position freezing experiment candidates.

The cold and incremental cross-comparison of the direct message and position freezing experiment is in [../../docs/33-owned-message-freeze-trial.md](../../docs/33-owned-message-freeze-trial.md). No improvement was confirmed, so the product and probe were reverted and the patch was preserved. The detailed pre-experiment snapshot and the experiment comparison's code hashes are kept distinct.

The parser interval v3 cold detailed instrumentation added `messagePositionMs`, `messageAstFreezeMs`, `messageRecordFreezeMs`, and per-sample `messageFreezeOtherMs`. AST freezing runs after position generation to preserve the product's evaluation order. Record construction is outside the record-freeze timer, and absolute position freezing is inside record-freeze. For run commands, raw data, verification, and the next candidates, see [../../docs/34-message-freeze-stages.md](../../docs/34-message-freeze-stages.md). Because the timers and evaluation order differ from the past v2, do not use it for a total before-and-after improvement comparison.

The cold and incremental cross-comparison of modularizing the AST freeze helper ran against baseline `cbd6871`. Results are in [../results/parse-compare-shared-ast-seal-cold.json](../results/parse-compare-shared-ast-seal-cold.json) and [../results/parse-compare-shared-ast-seal-incremental.json](../results/parse-compare-shared-ast-seal-incremental.json). Parsing p50 and p95 were observed lower in both comparisons, but the p95 paired difference is positive and the incremental longest time increased. No stable tail improvement is claimed. For repro commands, conditions, and boundaries, see [../../docs/35-shared-ast-seal.md](../../docs/35-shared-ast-seal.md).

Large-scale remeasurement with detailed instrumentation off after modularizing AST freezing into the `seal` module ran with `node benchmarks/live-update/run.mjs --mode locale-add --scenario 10k-20-locales --samples 50 --warmup 5 --calibrations 25 --out benchmarks/results/locale-add-shared-ast-seal.json`. Conditions were the default prebundle and typegen on, with detailed instrumentation off. List p95 was 767.54 ms, so the 250 ms target failed to meet the target, and 11 of 50 runs finished within 250 ms. The broadcast→list ack remainder on the same Node clock had p50/p95 of 21.47/42.50 ms, and the save→broadcast interval was larger than the later interval in 50 of 50 runs. p50 and p95 were observed much higher than in run 31, but the time differs and load and GC were not controlled, so the cause is not established. Raw comparison is in [../results/locale-add-shared-ast-seal-analysis.json](../results/locale-add-shared-ast-seal-analysis.json), and conditions and boundaries are in [../../docs/36-shared-ast-seal-locale-add.md](../../docs/36-shared-ast-seal-locale-add.md).

The end-to-end comparison before and after seal sharing ran with `node benchmarks/live-update/locale-compare.mjs --baseline cbd6871 --current 4f6b5cd --out benchmarks/results/locale-add-seal-comparison.json`. The tool checks product differences limited to `diagnostics.ts` between the two refs, shares external dependencies through junctions while linking the `@0disoft/saylo-*` aliases to each snapshot package, and builds both with the same tsc. The order was before/after/after/before, with large (10k×20) per run at 25 measured, 5 warmups, and 10 controls, totaling 120 raw, 100 measured, and 40 control samples across 4 runs. Pooled list p50/p95 went from 208.81/547.74 to 252.49/682.94 ms, and runs within 250 ms went from 38 of 50 to 23 of 50, so both variants failed to meet the target. Pooled browser selection p95 went from 236.40 to 293.50 ms, while Node selection ack p95 went from 320.33 to 296.96 ms, so the directions differ. Pooled quantiles are computed over the raw measured samples and are not an average of per-run p95 values. The samples are not paired and the order was not randomized on a fixed single machine, so this is not causal proof. Results are in [../results/locale-add-seal-comparison.json](../results/locale-add-seal-comparison.json), and conditions, limits, and the revert decision are in [../../docs/37-seal-locale-add-comparison.md](../../docs/37-seal-locale-add-comparison.md). The product was reverted at `d408500`, so the current core source is in the `cbd6871` state, and the same command can be run again after the revert.

## Actual before-and-after comparison of the message map optimization
`locale-compare.mjs` supports `--experiment owned-map` in addition to the existing `ast-seal` scope. This scope permits only changes to the two core sources `catalog.ts` and `diagnostics.ts` plus the related catalog tests. It rejects changes that mix in other product sources, public entries, or package changes. Select `--mode edit` or the default `locale-add`, and use `--server-file-stages` to enable file interval instrumentation for both variants.

```sh
node benchmarks/live-update/locale-compare.mjs --experiment owned-map --mode edit --baseline 49fe1eb --current 8046a31 --server-file-stages --out benchmarks/results/owned-map-edit-comparison.json
node benchmarks/live-update/locale-compare.mjs --experiment owned-map --mode locale-add --baseline 49fe1eb --current 8046a31 --server-file-stages --out benchmarks/results/owned-map-locale-comparison.json
```

Defaults are 25 measured, 5 warmups, and 10 controls per run, in the order before/after/after/before. Each run uses fresh fixtures, the Vite optimizer, and a browser, shares external dependencies, and links workspace aliases to variant-specific copies. It restores the two selected sources from the Git refs and builds core with the same TypeScript. The original checkout dist is not modified, and on exit it verifies hashes and cleans up the temporary directory. The result's `snapshotSourceRevision` is the product source ref, and `gitRevision` is the common harness checkout. The comparison runner and policy hashes are also recorded.

`--smoke` runs only small once before and once after and deletes the results after keeping them temporarily. Do not use it for performance judgments. The policy check is `node --test benchmarks/live-update/comparison-policy.test.mjs`. Pooled quantiles combine the raw samples from both runs and are not an average of per-run p95 values. A fixed-order run on a single machine does not establish per-sample pairing, random assignment, or causality.

## Parser-only CPU profile

Build core first, then run the two commands below in sequence. They target a single file with 10k messages and do not start a browser or Vite. The last argument is the number of measured calls (default 100, range 1 to 1000).

```sh
node benchmarks/live-update/parser-cpu.mjs incremental benchmarks/results/parser-cpu-incremental.json 100
node benchmarks/live-update/parser-cpu.mjs cold benchmarks/results/parser-cpu-cold.json 100
```

Text and input JSON are prepared before profiling, and incremental warmup 50 and cold warmup 5 are excluded. `parser-cpu.mjs` requests an inspector sampling interval of 1000 µs and stores the actual original `.cpuprofile`, per-function summaries, line ticks at dist locations, call wall times, and code hashes. There is no detailed parser clock conversion or forced GC. Negative timeDelta values are kept in the original as they are, and shares are computed from sample counts instead of time weights.

Attributable samples from `parserStack` plus `coreWithoutParserStack` form the denominator for per-function shares. GC, idle/program, and unassignable samples are separate. When a caller is omitted from a core stack, the sample is not discarded and missing parents are not joined arbitrarily. Samples from the anonymous runner may hide actual parser cost, so they are not confirmed as runner overhead. V8 inlining, native attribution, and JIT state can affect the function and line distribution. Inclusive shares overlap and are not exact CPU time or allocation. All JSON strings are retained in advance, so the heap state also differs from a real watcher.

The summary check is `node --test benchmarks/live-update/parser-cpu-summary.test.mjs`. The current collection results and next candidates are in [48-parser-cpu-profile.md](../../docs/48-parser-cpu-profile.md). Do not claim a performance improvement or achievement of the screen update target from wall-time p95 with the profiler enabled.

## Limits

- The numbers are headless Chromium/Edge development-mode values from a single local run in a warm state. They are not a general guarantee and vary with hardware and load.
- In most recorded runs, the save→DOM ack p95 for both scenarios exceeded the target p95 of ≤ 100 ms. Before optimization, small (1k×3) p95 was 191.25 ms and large (10k×20) p95 was 1693.98 ms; after optimization they were 131.27 ms and 819.55 ms, and both exceeded the target. The first run after applying request-scoped patches was 224.31 ms for small and 229.43 ms for large, and the rerun was 76.65 ms for small and 241.18 ms for large. The parser run with the profiler off was 69.82 ms for small and 200.63 ms for large. Although some runs brought small within the target, values differ between runs of the same code, so no stable achievement is claimed. In every large-scenario run listed up to that point, p95 exceeded the 100 ms target. A later JSON leaf edit run had large p95 of 95.25 ms (24 of 25 within 100 ms) and met the target, while the locale-add large run had p95 of 268.58 ms (23 of 25 within 250 ms) and failed to meet the 250 ms target; see [../../docs/59-json-leaf-edits.md](../../docs/59-json-leaf-edits.md) for details.
- Before-and-after values come from separate single runs with the same fixtures and options (warmup 5, 50 samples, 25 controls). The control round-trip p95 also decreased, from 10.51 to 6.21 ms for small and from 39.69 to 11.53 ms for large, so the entire decrease cannot be attributed to the code change, and it is not a general guarantee.
- In the first request-scoped patch run, fileWrite p95 (61.51 ms versus 8.92 ms) and server broadcast p95 (199.82 ms versus 64.99 ms) were larger than in the rerun. There is no independent load profile, so the cause is not determined.
- Runs with the CPU profiler enabled mix in overhead and OS scheduling delays and may include large delays. The save→DOM ack p95 of 1074.94 ms in [../results/live-update-profile-after.json](../results/live-update-profile-after.json) differs from [../results/live-update-parser.json](../results/live-update-parser.json) (large p95 200.63 ms) for the same code with the profiler off, and the cause of the large delay is not determined.
- The `readAndCandidateMs` in `serverStages` is a combined read and parse value. The two costs are not split and confirmed separately.
- `parse-compare.json` compares only parser cost for editing one file with 10,000 messages. It is not extended to end-to-end latency or a claim of p95 improvement.
- Startup timing measures the Vite server boot and browser boot separately. Paint timing is not instrumented.
- Locale add and delete latency, paint, virtualization comparisons, comparisons with other libraries, and bundle size measurement are outside this scope.
