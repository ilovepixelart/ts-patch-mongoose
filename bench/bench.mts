import type { Matrix } from './compare.mjs'
import type { Cell, Measure } from './measure.mjs'
import type { BenchModel, makeDocs, Operation } from './operations.mjs'
import type { Profile } from './profiles.mjs'
import type { Row, Scaling } from './report.mjs'

type Fixture = ReturnType<typeof makeDocs>[number]

// Performance layer (npm run bench). Runs each operation against a model without the plugin and models
// with it under several option profiles (profiles.mts), on a real replica set, and reports the MongoDB
// commands sent by name (driver command monitoring), the median wall time and the peak heap growth.
// Default profile: every operation at sizes 1, 100 and 1000. Other profiles: size 100. Then the default
// profile's cost against the size of the documents. Command counts do not depend on the machine, so they
// are gated against bench/baseline.json: the run fails when a count rises above it, or when counts
// change with the size of the documents. Time and memory are reported only.
// The plugin is imported from dist/, which npm run bench builds first.
//
//   npm run bench                 measure, print the tables, fail on a count above the baseline
//   npm run bench:write           regenerate bench/baseline.json from this run
//   BENCH_BASELINE=<file>         read or write that file instead of bench/baseline.json
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import mongoose from 'mongoose'
import { cellKey, compareCounts, payloadCountFailures } from './compare.mjs'
import { createMeter, measureCell } from './measure.mjs'
import { DEFAULT_PAYLOAD, missingMethods, OPERATIONS } from './operations.mjs'
import { changesPlainSide, EVENTS, makeSchema, PROFILES } from './profiles.mjs'
import { printHeap, printMatrix, printScaling } from './report.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../..')
const BASELINE = process.env.BENCH_BASELINE ?? join(root, 'bench', 'baseline.json')
const DATABASE = 'bench'
const SIZES = [1, 100, 1000]
const PROFILE_SIZE = 100
// A reply or write batch carries at most 16 MiB (the server's maximum BSON message), so more bytes than that
// in one request add getMore and insert commands that no plugin work causes.
const WIRE_BATCH_BYTES = 16 * 1024 * 1024
const SCALING = { operations: ['save update', 'updateOne', 'updateMany', 'deleteMany'], payloads: { '0.2 KiB': 205, '2 KiB': DEFAULT_PAYLOAD, '20 KiB': 20 * 1024, '200 KiB': 200 * 1024 } }

const { values: args } = parseArgs({ options: { write: { type: 'boolean', default: false } } })
const started = performance.now()

const { patchHistoryPlugin, patchEventEmitter } = await import(join(root, 'dist', 'index.mjs'))

const rootPackage = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
process.env.MONGOMS_VERSION ??= rootPackage.config.mongodbMemoryServer.version
process.env.MONGOMS_DOWNLOAD_DIR ??= join(homedir(), '.cache', 'mongodb-binaries')

const connect = async () => {
  // launchTimeout is mongodb-memory-server's instance option (default 10 s); a loaded machine can need longer.
  const replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 }, instanceOpts: [{ launchTimeout: 60_000 }] })
  // The write concern keeps the journal flush out of the timings: with the default, 100 sequential saves take seconds.
  await mongoose.connect(replSet.getUri(DATABASE), { monitorCommands: true, writeConcern: { w: 1, journal: false } })
  return replSet
}

const createModels = async () => {
  const models: Record<string, BenchModel> = { plain: mongoose.model<Fixture>('BenchPlain', makeSchema(mongoose)) }
  for (const name of Object.values(EVENTS)) patchEventEmitter.on(name, () => {})
  for (const profile of PROFILES) {
    const schema = makeSchema(mongoose)
    schema.plugin(patchHistoryPlugin, profile.plugin)
    models[profile.name] = mongoose.model<Fixture>(`Bench_${profile.name}`, schema)
  }
  await Promise.all([...Object.values(models).map((Model) => Model.init()), mongoose.model('History').init()])
  return models
}

// Skips an operation the installed mongoose cannot run, with a note.
const runnable = (Model: BenchModel) =>
  OPERATIONS.filter((operation) => {
    const missing = missingMethods(Model, operation)
    if (missing.length > 0) console.log(`[bench] skipped ${operation.name}: mongoose ${mongoose.version} has no Model.${missing.join(', Model.')}`)
    return missing.length === 0
  })

const main = async () => {
  const replSet = await connect()
  try {
    const models = await createModels()
    const history = mongoose.connection.collection('history')
    const meter = createMeter(mongoose.connection.getClient(), DATABASE)
    const reset = async (Model: BenchModel) => {
      await Promise.all([Model.collection.deleteMany({}), history.deleteMany({})])
    }
    const measure = (name: string, Model: BenchModel, cell: Omit<Cell, 'mongoose' | 'Model' | 'meter' | 'reset' | 'payload'> & { payload?: number }) => {
      const result = measureCell({ mongoose, meter, reset, Model, payload: DEFAULT_PAYLOAD, ...cell })
      return result.then((value) => {
        console.error(`[bench] ${name} (${((performance.now() - started) / 1000).toFixed(0)}s)`)
        return value
      })
    }

    const operations = runnable(models.plain)
    const rows: Row[] = []
    const plain = new Map<string, Measure>()
    const run = async (profile: Profile, operation: Operation, size: number) => {
      const plainKey = changesPlainSide(profile) ? profile.name : 'default'
      const cell = { operation, size, options: profile.callOptions, transaction: profile.transaction ?? false }
      const label = cellKey(profile.name, operation.name, size)
      const without = plain.get(`${plainKey}/${operation.name}/${size}`) ?? (await measure(`${label} plain`, models.plain, cell))
      plain.set(`${plainKey}/${operation.name}/${size}`, without)
      const withPlugin = await measure(label, models[profile.name], cell)
      if (profile.transaction && operation.name === 'upsert insert') {
        const stored = await models[profile.name].collection.distinct('_id')
        const recorded = await history.distinct('collectionId')
        assert.equal(stored.length, size)
        assert.equal(await history.countDocuments(), size)
        assert.deepEqual(recorded.map(String).sort(), stored.map(String).sort())
      }
      rows.push({ profile: profile.name, operation: operation.name, size, without, with: withPlugin })
    }

    for (const profile of PROFILES) {
      for (const operation of operations) {
        for (const size of profile.name === 'default' ? SIZES : [PROFILE_SIZE]) await run(profile, operation, size)
      }
    }

    const scaling = []
    const failures = []
    for (const name of SCALING.operations) {
      const operation = operations.find((entry) => entry.name === name)
      assert(operation)
      const counts: Matrix = {}
      for (const [label, payload] of Object.entries(SCALING.payloads)) {
        const cell = { operation, size: PROFILE_SIZE, payload }
        const [without, withPlugin] = [await measure(`scaling ${name} ${label} plain`, models.plain, cell), await measure(`scaling ${name} ${label}`, models.default, cell)]
        const batched = !!operation.bulk && PROFILE_SIZE * payload > WIRE_BATCH_BYTES
        if (!batched) counts[label] = { without: without.counts, with: withPlugin.counts }
        scaling.push({ payload: label, operation: name, without, with: withPlugin, batched })
      }
      failures.push(...payloadCountFailures(`scaling ${name}/${PROFILE_SIZE}`, counts))
    }

    report(rows, scaling)
    return { rows, failures }
  } finally {
    await mongoose.disconnect()
    await replSet.stop()
  }
}

const report = (rows: Row[], scaling: Scaling[]) => {
  const defaults = new Map(rows.filter((row) => row.profile === 'default').map((row) => [`${row.operation}/${row.size}`, row]))
  printMatrix(
    'Default profile',
    rows.filter((row) => row.profile === 'default'),
  )
  printMatrix(
    `Profiles at size ${PROFILE_SIZE}, delta in commands with the plugin against default`,
    rows.filter((row) => row.profile !== 'default'),
    defaults,
  )
  printHeap(rows)
  printScaling(scaling, PROFILE_SIZE)
}

const gate = (rows: Row[], failures: string[]) => {
  const cells = Object.fromEntries(rows.map((row) => [cellKey(row.profile, row.operation, row.size), { without: row.without.counts, with: row.with.counts }]))
  if (args.write) {
    writeFileSync(BASELINE, `${JSON.stringify({ description: 'MongoDB commands by name per profile, operation and size, without and with the plugin. Regenerate with npm run bench:write.', cells }, null, 2)}\n`)
    console.log(`[bench] wrote bench/baseline.json (${Object.keys(cells).length} cells)`)
  } else {
    failures.push(...compareCounts(JSON.parse(readFileSync(BASELINE, 'utf8')).cells, cells))
  }
  if (failures.length > 0) {
    console.error(`[bench] FAILED:\n${failures.map((failure) => `- ${failure}`).join('\n')}`)
    process.exitCode = 1
  } else if (!args.write) console.log('[bench] command counts within the baseline')
}

const { rows, failures } = await main()
gate(rows, failures)
console.log(`[bench] total ${((performance.now() - started) / 1000 / 60).toFixed(1)} min`)
