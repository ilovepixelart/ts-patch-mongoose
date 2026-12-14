# Contributing

## Getting Started

```bash
git clone https://github.com/ilovepixelart/ts-patch-mongoose.git
cd ts-patch-mongoose
npm install
npx simple-git-hooks    # install pre-commit + pre-push hooks (one-time)
```

## Development

```bash
npm run type:check     # type check
npm run build && npm run type:check:consumer  # verify both built entry points with strict TypeScript
npm run biome          # lint check
npm run biome:fix      # lint + auto-fix
npm test               # run tests with coverage
npm run build          # build with pkgroll
```

The build keeps the CommonJS implementation and both declaration formats from pkgroll. A small ESM entry re-exports the same runtime objects. When adding public exports, update `tools/esm-entry.mts` and `e2e/consumer/mixed.mts`. The packed consumer tests check both load orders in fresh processes.

## Before Submitting a PR

1. Run the full check: `npm run type:check && npm run type:check:tests && npm run biome && npm test && npm run test:e2e:tools && npm run build && npm run type:check:consumer`
2. Ensure no test regressions
3. Follow the existing code style (Biome handles formatting)
4. Keep changes focused: one feature or fix per PR

## Code Style

- ESM (`"type": "module"`)
- Strict TypeScript
- Biome formatting: no semicolons, single quotes, 2-space indent
- Arrow functions for standalone functions (no `this`)
- No unnecessary comments or docstrings

## Testing

- Framework: vitest
- Database: mongodb-memory-server
- Write tests for new features and bug fixes
- Test behavior, not implementation details
- `npm run test:shuffle` runs the tests in random order: run it on a new test to check it does not depend on another. CI runs them in an order shuffled by the run's id, and prints the seed; `npm test -- --sequence.shuffle --sequence.seed=<seed>` runs that order again (test files still run in parallel, so a race between files may not repeat)
- A test fails when it calls `console.error` without expecting it (`tests/setup/console.ts`): the plugin's default `onError` writes a lost history entry there. A test that expects one spies on `console.error` itself
- `npm test` fails when coverage falls below the thresholds in `vite.config.mts`, the coverage every mongoose major reaches now
- Property tests (fast-check) use a fixed seed (`tests/setup/fast-check.ts`). A failure prints the seed and path to replay; `FC_SEED=<seed>` picks another seed and `FC_SEED=random` draws fresh inputs

## End-to-end check of the packed package

```bash
npm run test:e2e                            # mongoose from devDependencies
npm run test:e2e -- --mongoose 6.12.2       # another mongoose version
```

`npm run test:e2e` builds, packs the package with `npm pack`, and installs the tarball and the latest published version into two fresh consumer projects in the system temp directory. Each project runs the scenarios in `e2e/consumer/` twice, through `require` and through `import`, against its own in-memory replica set: every hooked operation and update operator in every session mode, under plugin option profiles defined in `e2e/consumer/scenarios.cts`, with the history entries, events, getter calls and `onError` calls each one produces, plus the TTL index after each `setPatchHistoryTTL` call and a batch larger than one history bulk write. The run fails when:

- a consumer project installed another mongoose version than the exact one requested
- `require` or `import` of the package fails, or the two disagree on any scenario
- any scenario differs from the published version at a path that no `e2e/allowlist.json` entry for that scenario allows
- an `e2e/allowlist.json` entry allows no difference (remove entries once their change is published)
- what a scenario recorded disagrees with what MongoDB stored, by any of the store oracles in `e2e/store-oracle.mts`, at a path no `e2e/known-defects.json` entry for that oracle and scenario excuses:
  - `updated-doc`: outside a rolled back transaction, the last updated event of a stored document does not carry that document as mongoose reads it back
  - `recorded`: a document's stored state changed, and no event and no history entry names it
  - `replay`: where the operation writes history, a changed document has no history entry, or its patches, applied to the document as it was, fail an op or do not give the document as it is
  - `created-doc`: a created event's doc is not the document as stored
  - `deleted-doc`: a deleted event's document is still stored
  - `rolled-back`: a transaction async local storage rolled back changed the store or wrote history
  - `quiet`: an operation marked `silent` recorded an event or history, or one that writes no history wrote some
- an `e2e/known-defects.json` entry excuses no violation (remove it with the fix)
- any manual transaction of the cold-start check fails

An intended behaviour change goes into `e2e/allowlist.json` with the scenarios it changes, the difference paths it changes in them (for example `$.events[*].payload.doc.**`, where `*` matches one key or index and `**` any rest of the path) and the reason. The store oracles need no baseline, so they also fail on a defect the published version shares; a defect they find that a later change fixes goes into `e2e/known-defects.json` with the oracle, the scenario, the paths it excuses and the reason. They judge a change only where no omit entry of the profile may cover it. `recorded` and `replay` do not judge a scenario that called `onError`, and rolled back transactions are judged by `rolled-back` and `quiet` only. An operation marked `silent` (it switches the hook off, or is not hooked) must record nothing, and one marked `history: false` must write no history. The tooling's own tests run with `npm run test:e2e:tools`. `--candidate <version|file.tgz>` and `--baseline <version>` replace the packed build or the published version; `--known-defects <file>` replaces `e2e/known-defects.json`; `--keep` keeps the consumer projects and their outputs (they are always kept when the run fails). CI runs it for every mongoose major.

### Reading the remaining replay exceptions

The entries in `e2e/known-defects.json` count version and oracle combinations. One behavior can account for several entries. Use the raw stored document, the hydrated read and the actual event separately when investigating these cases.

| Cases | What to check |
| --- | --- |
| Lean inserts with an explicit undefined field | The default driver stores null. With `ignoreUndefined` it drops the key. The event can retain an undefined key and history can omit it. Test both driver settings before changing serialization. |
| Rejected unordered inserts | Other rows may persist. A transaction can also roll back reported successes. The plugin records successful calls only. |
| Empty snapshots after omission | Three transitions each trigger both the recorded and replay checks. They exercise the documented empty-snapshot rule. Keep the law and check both directions. |
| Save changing only an omitted quantity | The oracle compares the previous event with the final document. The second save has no visible change and emits no event. |
| Mongoose 6 replacements | Raw storage can lack array defaults present in a hydrated read. Check both replay and the event before changing either snapshot. |
| Document deletion on older versions | On Mongoose 6, `doc.deleteOne()` can bypass recording. On 7, verify the actual stored document after async-local rollback. Use a query delete with an explicit session when testing the alternative. |

## Mutation testing

Mutation testing changes `src/` one small edit at a time and checks that a test fails for each. It runs
locally, not in CI: a full run of either suite takes hours.

- `npm run test:mutation` runs it against the unit and integration suite (`stryker.config.mts`).
  To check the rules for rereading updates in isolation, run `npm run test:mutation -- --mutate src/hooks/update-readback.ts --testFiles tests/update-readback.test.ts --coverageAnalysis off --concurrency 3`. This runs every focused test against each mutation, including changes evaluated when the module loads.
- `npm run test:mutation:snapshots` checks array unsets, JSON serialization, empty patch suppression, version conflicts, delete counts and transaction delivery
  against eight focused suites. It fails if a mutation survives or lacks coverage. The configuration resolves
  line ranges from source markers so they follow edits to the surrounding code.
- `npm run test:mutation:e2e` runs it against the end-to-end suite on the packed package
  (`stryker.e2e.config.mts`, `e2e/mutation/mutant.mts`). A mutant counts as killed when any scenario's
  record differs from the unmutated build. A full run takes hours, so scope it while working on
  one area: `npm run test:mutation:e2e -- --mutate src/assign-update.ts` or `--mutate src/patch.ts:40-90`.
  The record that killed each mutant is saved in `reports/mutation/e2e-kills/`. Code that only older mongoose
  majors run is mutation tested on them with `MUTANT_MONGOOSE=7.8.14 npm run test:mutation:e2e -- --mutate src/index.ts`.
- Reports are written to `reports/mutation/`. A surviving mutant needs a test or scenario (`e2e/consumer/operations/`,
  grouped by hook), or, when no input can tell it apart from the original, a
  `// Stryker disable next-line <mutator>: <reason>` comment.

## Bench

```bash
npm run bench          # build, measure, print the table, fail on a command count above the baseline
npm run bench:write    # regenerate bench/baseline.json from this run
npm run test:bench:tools
```

`bench/bench.mts` runs each operation against a model without the plugin and models with it, on a replica set, importing the plugin from `dist/`. The operations are in `bench/operations.mts`: every method the hooks register (`updateMethods` in `src/hooks/update-hooks.ts`, `deleteMethods` in `src/hooks/delete-hooks.ts`), save, insertMany, a document's deleteOne, upserts and an update with `ignoreHook`. A method the installed mongoose no longer has is skipped with a printed note; `bench/operations.test.mts` fails when a hooked method has no operation and is not listed with a reason in `NOT_BENCHED`. The profiles are in `bench/profiles.mts`: `default` (history and events), `history-only`, `events-only`, `omit`, `getters`, `ignore` (per-call ignore options) and `transaction` (one committed transaction, its session passed to every call). The default profile runs every operation at sizes 1, 100 and 1000, the other profiles at size 100 and print the change in commands against `default`. The default profile then runs `save update`, `updateOne`, `updateMany` and `deleteMany` at 100 documents of 0.2, 2, 20 and 200 KiB.

For each cell it prints the MongoDB commands sent (driver command monitoring, counted by name, on the bench database only), the extra commands per document the plugin sends, the median wall time ratio and, for `updateMany` and `deleteMany`, the peak heap growth.

Only the command counts are gated: they do not depend on the machine. A run fails when the repetitions of a cell differ, when the counts of a payload size differ from another's (not checked where one request carries more than 16 MiB, which the server splits into more commands), or when `bench/compare.mts` finds a count above `bench/baseline.json` (cells are keyed `profile/operation/size`), a command the baseline does not list, or a cell on one side only. A count below the baseline passes; commit the lower one with `npm run bench:write` so it cannot rise again. Time and memory vary between machines and runs, so they are reported and never gated. A change that adds commands on purpose regenerates the baseline in the same pull request. The comparison and the operation coverage have their own tests (`npm run test:bench:tools`), and CI runs both in the `bench` job.

### Audit correctness costs

After building, run `npm run bench:arrays` to check array events and patches against MongoDB for 1 and 100 documents. Add `-- --redact` to measure the same workload with event payload filtering. Use `npm run bench:arrays -- --large` to sample peak heap growth for 1,000 and 5,000 documents with 2 KiB payloads. The benchmark samples the Node.js heap every millisecond, so short peaks can be missed. It reports elapsed time, heap growth and command counts. CI enforces command budgets and checks the recorded values. To measure the previous behavior, pass `--build /path/to/4.1.3/dist/index.cjs --legacy`.

Run `npm run bench:bson` to compare Number, Decimal128 and BigInt increments with Date and Buffer assignments on 1 and 100 documents. Each case checks stored values, events and history and reports command counts and median latency over 25 runs after five warmups. Pass `-- /path/to/dist/index.cjs` to measure an older build and report mismatches without failing on incorrect event or patch values.

Run `npm run bench:bulk-memory` to profile successful `updateMany` calls on 10,000 and 25,000 rows with independent 4 KiB strings. Pass `-- /path/to/dist/index.cjs` to compare a build extracted inside the repository. After a 100-row warmup, three runs per size measure median elapsed time and sampled peak heap growth. A separate run forces garbage collection at the first, middle and last update events to estimate how much live heap remains above the starting level. The listener checks values without keeping the events. Transaction queues or application listeners that retain payloads can keep more data live. The initial read still holds all matching snapshots.

Run `npm run bench:delete-retention` to measure heap use while holding a completed `deleteMany` query. To compare another build, pass `-- /path/to/dist/index.cjs` from a package extracted inside the repository so it shares the same Mongoose installation. After a warmup, each profile deletes 5,000 independent 4 KiB payloads three times. The benchmark checks hook, event and history counts, then reports median sampled peak growth, median heap growth after garbage collection and the number of snapshots still referenced by each query. Heap measurements vary by machine. The regression tests check the references directly.

After building, run `npm run bench:retention` to measure retained heap across alternating commits and rollbacks. Each attempt writes 20 independent 4 KiB payloads and keeps an async resource alive. The benchmark checks event counts, listener counts and committed data. It compares median heap samples after forced garbage collection at the beginning and end. Set `RETENTION_ROUNDS=1000` for a longer run. Ten warmup attempts are excluded from the round count.

Run `npm run bench:concurrent` to exercise 10, 50 and 100 writers on a single document with and without `withPatchTransaction`. Each increment has a unique amount so the benchmark can match writers to events and history rows. It checks version continuity, final state and transactional replay. Outside a transaction, `stale` counts patches whose test value differs from the preceding result in version order. The benchmark reports elapsed time, callback attempts and database commands for each burst. Pass `-- /path/to/dist/index.cjs` to measure an older build under the repository and report missing nontransactional history without failing the comparison.

Use `npm run bench:concurrent -- --processes 8 --rounds 3` to split each burst across eight independent Node processes with separate connections to the same replica set. The total writer count stays fixed. Choose 1–10 processes. Each round uses fresh documents and checks events and history across all processes. Timing excludes worker startup and includes message delivery. CI exercises one and four processes.

Run `npm run bench:queue` to stall one key with 1,000 and 5,000 waiting callbacks, each holding an independent 4 KiB string. A stand-in connection isolates queue retention from driver and server memory. The benchmark compares plain waits, a shared signal and cancellation before the first callback finishes. CI checks callback order, rejection reasons, session counts, independent keys, listener removal and weak references after forced garbage collection. Heap sizes are diagnostic. Pass `-- /path/to/dist/index.cjs` for a build that supports `serializeBy` but predates cancellation.

Run `npm run bench:transactions -- --processes 4 --rounds 3` to compare native driver writes, native writes with a minimal versioned history log, ordinary `withPatchTransaction` calls and calls using the same `serializeBy` key per document. All four modes run transactions on the same replica set. The native log reads the original, increments it, reads the latest version and inserts a row. It checks the version sequence and replays the increments. The write-only control has no history to replay. Plugin cases also verify events, and each keyed worker checks that writes never overlap. `attempts` includes initial callbacks and retries. `conflicts` counts failed update commands with MongoDB error 112. Compare repeated runs on the same driver version. CI checks correctness with four processes and leaves timing and conflict counts ungated.

Run `npm run bench:hidden-bulk` after building to stress hidden arrays in bulk writes. It measures median latency, sampled peak heap growth and heap growth after garbage collection across three runs after a warmup. In each case a scalar changes on every row. The assignment and readback cases also change one array per 100 rows. The benchmark checks database state, history and events. Pass `-- /path/to/dist/index.cjs` for a reference build that reports incorrect events and patches instead of failing on them. Heap figures are workload measurements, not hard limits.

Use `npm run bench:hidden-bulk -- --concurrent` to measure four concurrent writers updating disjoint groups of 48 documents. Each document starts with 28,000 strings. In the partial case only the first string differs per document. In the distinct case every starting string differs per document. Both cases replace every array with the same target and verify each writer's modified count. Allow at least 1 GiB of Node heap for this workload.

Run `npm run bench:hidden-arrays` after building to compare whole-array assignments with ordinary label edits at 1,000, 10,000 and 28,000 strings. The benchmark reports median write latency over nine timed samples after two warmups, database commands and serialized JSON bytes for history and events. Pass `-- /path/to/dist/index.cjs` to measure an older build in a separate process without enforcing the new no-op behavior.

Run `npm run bench:version-writers` after building to check parallel writers and a forced collision between two 100-document updates. CI allows ten commands for the collision, including the competing write and one batched retry. Use `--build /path/to/dist/index.cjs` to measure a comparison build without applying that budget.

Build the working tree with `npm run build`, then run `npm run --silent bench:audit -- --contention > audit-results.json`. To measure a release, pass `--build /path/to/package/dist/index.cjs` to the same command. Extract the package under this project so both builds resolve the same Mongoose installation. Use `--rounds 30` to change the measured sample count. Run builds sequentially in alternating order on an idle machine.

Run `npm run test:audit:claims` after building to check database state, history and events on the same operations. These tests describe the observed behavior, including known defects. A fix updates the corresponding assertion and measures the affected operation before and after.

The benchmark reports command counts, wall times per operation, and history rows alongside stored changes. The version, transaction and bulk probes measure candidate designs independently. The contention probe also counts duplicate versions. Setup and verification run outside the timer. Timings are informational.

## Laws

```bash
npm run laws         # the gate: proofs (with --verdict), claims, generated modules
npm run laws:fast    # the same without --verdict, when Lean is not installed
npm run laws:write   # regenerate laws/generated/ after changing a model
```

The repository uses TypeScript for handwritten tools. `npm run tools:build` compiles them into the ignored `.tool-build/` directory. The consumer fixtures emit both CommonJS and ES modules so the packed package exercises both entry points. The laws job uses Node 24 to run `laws/check.mts` directly without installing dependencies.

`npm run test:tools` checks the source inventory, model imports and failure handling. Regeneration compiles all models into a temporary directory before copying outputs. The generated declarations list each exported function and its argument count. Oracle tests supply the value shapes. A change to the Bend export format stops regeneration until the checker understands it. Remove obsolete generated files explicitly when retiring a model.

`laws/` states the library's contract in [Bend](https://bend-lang.com) and proves it. Each model (`laws/*.bend`, lowercase filenames discovered by `laws/check.mts`) mirrors a part of `src/`. `SPEC.bend` holds the predicates the laws use, `LAWS.bend` the proven laws, `PROOF.bend` their proofs and lemmas, and `CLAIMS.bend` any law stated but not yet proven. The tests in `tests/laws/` import the models as compiled ES modules (`laws/generated/`) and hold the TypeScript to them on random inputs; each model and each `tests/laws/*.laws.test.ts` says what it covers in its header. A known defect the model does not share is left out of the random sequences and pinned by a characterization test next to them.

A change to `src/` needs no Bend: the law tests run on the committed `laws/generated/` modules, and one that fails means the change departs from the model. Either the change is wrong, or the model must change with it; say which in the pull request, and the model, `npm run laws:write` and the proofs can follow in a separate change. The `laws` CI job checks the proofs and that `laws/generated/` is current; the CI check requires it, and a pull request that changes nothing under `laws/`, in `.github/workflows/pr-check.yaml` (which pins Bend and Lean) or in the `laws` scripts skips it, since none depends on `src/`. When changing a model, run `npm run laws:write` and `npm run laws`; a proof that fails means the change breaks a law. A claim moves from `CLAIMS.bend` to `LAWS.bend` with its proof. `--verdict` rechecks the proofs with BendTT's kernel, which has a proof in Lean; it needs Bend 2.0.40 and Lean v4.34.0 (`leanprover/lean4:v4.34.0` through elan), the versions CI pins in the `laws` job. Bend's guide (`bend guide`) and the demos in its repository show the conventions followed here: a `LAWS.bend` that states only the contract, a `SPEC.bend` kept apart from the models, constructor arms rather than fallback arms in anything a proof splits on, and no `@unsafe`.
