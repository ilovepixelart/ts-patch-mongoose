import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import mongoose from 'mongoose'
import { median, peakHeap } from './measure.mjs'

const { patchHistoryPlugin, patchEventEmitter } = createRequire(import.meta.url)(resolve(process.argv[2] ?? 'dist/index.cjs'))
const gc = globalThis.gc
assert(gc, 'Run with --expose-gc')
const settledHeap = async () => {
  for (let i = 0; i < 3; i++) {
    await setImmediate()
    gc()
  }
  return process.memoryUsage().heapUsed
}
const repl = await MongoMemoryReplSet.create({ binary: { version: '8.2.6' }, replSet: { count: 1 } })
let events = 0
const listener = () => events++
try {
  await mongoose.connect(repl.getUri('delete_retention'))
  patchEventEmitter.on('removed', listener)
  for (const cascadeOnly of [false, true]) {
    const schema = new mongoose.Schema({ payload: String })
    let selected = 0
    schema.plugin(patchHistoryPlugin, {
      patchHistoryDisabled: cascadeOnly,
      eventDeleted: cascadeOnly ? undefined : 'removed',
      preDelete: async (docs: unknown[]) => {
        selected += docs.length
      },
    })
    const Item = mongoose.model(cascadeOnly ? 'CascadeOnly' : 'Recorded', schema)
    const History = mongoose.model('History')
    await Promise.all([Item.init(), History.init()])
    const samples = []
    for (const size of [50, 5000, 5000, 5000]) {
      await History.collection.deleteMany({})
      for (let offset = 0; offset < size; offset += 250) {
        await Item.collection.insertMany(Array.from({ length: Math.min(250, size - offset) }, () => ({ payload: randomBytes(3072).toString('base64') })))
      }
      selected = events = 0
      const before = await settledHeap()
      const query = Item.deleteMany({})
      const { value, growth } = await peakHeap(() => query.exec())
      const retained = (await settledHeap()) - before
      // Read the query after GC so V8 cannot discard it before the measurement.
      const snapshots = (query as { _context?: { deletedDocs?: unknown[] } })._context?.deletedDocs?.length ?? 0
      assert.equal(value.deletedCount, size)
      assert.equal(selected, size)
      assert.equal(events, cascadeOnly ? 0 : size)
      assert.equal(await History.countDocuments(), events)
      if (size === 5000) samples.push({ retained, growth, snapshots })
    }
    console.log(JSON.stringify({ cascadeOnly, medianRetainedBytes: median(samples.map((s) => s.retained)), medianPeakBytes: median(samples.map((s) => s.growth)), snapshots: samples.map((s) => s.snapshots) }))
  }
} finally {
  patchEventEmitter.off('removed', listener)
  await mongoose.disconnect()
  await repl.stop()
}
