// Exercise both sides of the 500-row history batch boundary and large hidden
// arrays. An explicit reference build reports its mismatches for comparison.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import mongoose from 'mongoose'
import { median, peakHeap } from './measure.mjs'

const gc = globalThis.gc
assert(gc, 'Run with --expose-gc')
const { patchHistoryPlugin, patchEventEmitter } = createRequire(import.meta.url)(resolve(process.argv[2] ?? 'dist/index.cjs'))
const repl = await MongoMemoryReplSet.create({ binary: { version: '8.2.6' }, replSet: { count: 1 } })
try {
  await mongoose.connect(repl.getUri('hidden_bulk'), { writeConcern: { w: 1, journal: false } })
  const schema = new mongoose.Schema({ routes: { type: [String], select: false }, label: Number, extra: mongoose.Schema.Types.Mixed })
  schema.plugin(patchHistoryPlugin, { eventUpdated: 'changed' })
  const Item = mongoose.model('HiddenBulk', schema)
  type Patch = { path: string; op: string; value: unknown }[]
  const History = mongoose.model<{ collectionId: mongoose.Types.ObjectId; patch: Patch }>('History')
  await Promise.all([Item.init(), History.init()])
  for (const [rows, width] of [
    [501, 1000],
    [1001, 1000],
    [100, 28000],
  ] as const) {
    const routes = Array.from({ length: width }, (_, i) => `route-identifier-${i}`)
    const ids = Array.from({ length: rows }, () => new mongoose.Types.ObjectId())
    const changed = new Set(ids.filter((_, i) => i % 100 === 0).map(String))
    await Item.collection.deleteMany({})
    for (let i = 0; i < rows; i += 16) await Item.collection.insertMany(ids.slice(i, i + 16).map((_id) => ({ _id, routes, label: 0, extra: 0 })))
    for (const mode of ['control', 'assignment', 'readback'] as const) {
      const field = mode === 'readback' ? 'extra' : 'label'
      const durations: number[] = [],
        peaks: number[] = [],
        retained: number[] = []
      let incorrect = 0
      for (let round = 0; round < 4; round++) {
        await History.collection.deleteMany({})
        await Item.collection.updateMany({}, { $set: { label: 0, extra: 0 } })
        if (mode !== 'control') await Item.collection.updateMany({ _id: { $in: ids.filter((id) => changed.has(String(id))) } }, { $set: { routes: ['different'] } })
        const events = new Set<string>()
        const history = new Set<string>()
        const valid = (id: string, patch: Patch) => {
          const expected = mode !== 'control' && changed.has(id)
          const array = patch.find((p) => p.path === '/routes')
          return (
            patch.length === (expected ? 3 : 2) &&
            patch.some((p) => p.op === 'test' && p.path === `/${field}` && p.value === 0) &&
            patch.some((p) => p.op === 'replace' && p.path === `/${field}` && p.value === 1) &&
            (expected ? array?.op === 'add' && Array.isArray(array.value) && array.value.length === width && array.value.every((v, i) => v === routes[i]) : !array)
          )
        }
        const listener = ({ doc, oldDoc, patch }: { doc: { _id: unknown }; oldDoc: object; patch: Patch }) => {
          const id = String(doc._id)
          if (events.has(id) || 'routes' in oldDoc || !valid(id, patch)) incorrect++
          events.add(id)
        }
        patchEventEmitter.on('changed', listener)
        let before = 0
        const { value, growth } = await peakHeap(async () => {
          before = process.memoryUsage().heapUsed
          const start = performance.now()
          const result = await Item.updateMany({}, { $set: mode === 'control' ? { label: 1 } : { [field]: 1, routes } })
          return { result, ms: performance.now() - start }
        })
        patchEventEmitter.off('changed', listener)
        await setImmediate()
        gc()
        const live = process.memoryUsage().heapUsed - before
        assert.equal(value.result.modifiedCount, rows)
        assert.equal(await Item.collection.countDocuments({ [field]: 1, routes }), rows)
        for await (const entry of History.find().lean().cursor()) {
          const id = String(entry.collectionId)
          if (history.has(id) || !valid(id, entry.patch)) incorrect++
          history.add(id)
        }
        assert.deepEqual(events, new Set(ids.map(String)))
        assert.deepEqual(history, events)
        if (!process.argv[2]) assert.equal(incorrect, 0)
        if (round) {
          durations.push(value.ms)
          peaks.push(growth)
          retained.push(live)
        }
      }
      console.log(JSON.stringify({ rows, width, mode, ms: Math.round(median(durations)), sampledPeakMiB: Math.round(median(peaks) / 1048576), afterGcMiB: Math.round(median(retained) / 1048576), incorrect }))
    }
  }
} finally {
  await mongoose.disconnect()
  await repl.stop()
}
