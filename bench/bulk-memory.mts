import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import mongoose from 'mongoose'
import { median, peakHeap } from './measure.mjs'

const { patchHistoryPlugin, patchEventEmitter } = createRequire(import.meta.url)(resolve(process.argv[2] ?? 'dist/index.cjs'))
const gc = globalThis.gc
assert(gc, 'Run with --expose-gc')
const repl = await MongoMemoryReplSet.create({ binary: { version: '8.2.6' }, replSet: { count: 1 } })
try {
  await mongoose.connect(repl.getUri('bulk_memory'))
  const schema = new mongoose.Schema({ n: Number, payload: String, legs: [{ active: Boolean }] })
  schema.plugin(patchHistoryPlugin, { eventUpdated: 'changed' })
  const Item = mongoose.model('BulkMemory', schema)
  const History = mongoose.model('History')
  await Promise.all([Item.init(), History.init()])
  for (const size of [100, 10000, 25000]) {
    await Item.collection.deleteMany({})
    for (let i = 0; i < size; i += 250) {
      await Item.collection.insertMany(Array.from({ length: Math.min(size - i, 250) }, () => ({ n: 0, payload: randomBytes(3072).toString('base64'), legs: [] })))
    }
    const samples = []
    for (let run = 0; run < 4; run++) {
      await History.collection.deleteMany({})
      // GC during a write changes both the timing and peak. Probe live bytes separately.
      const probe = run === 3
      const live: number[] = []
      let events = 0
      let invalid = 0
      let before = 0
      const listener = ({ oldDoc, doc }: { oldDoc: { n: number }; doc: { n: number } }) => {
        if (oldDoc.n !== run || doc.n !== run + 1) invalid++
        if (probe && (events === 0 || events === size / 2 || events === size - 1)) {
          gc()
          live.push(process.memoryUsage().heapUsed - before)
        }
        events++
      }
      patchEventEmitter.on('changed', listener)
      const { value, growth } = await peakHeap(async () => {
        before = process.memoryUsage().heapUsed
        const start = performance.now()
        const result = await Item.updateMany({}, { $inc: { n: 1 } })
        return { ms: performance.now() - start, result }
      })
      patchEventEmitter.off('changed', listener)
      assert.equal(value.result.modifiedCount, size)
      assert.equal(events, size)
      assert.equal(invalid, 0)
      assert.equal(await History.countDocuments({ op: 'updateMany' }), size)
      if (!probe) samples.push({ growth, ms: value.ms })
      else if (size > 100) {
        assert.equal(live.length, 3)
        console.log(JSON.stringify({ size, medianMs: median(samples.map((s) => s.ms)), medianSampledPeakBytes: median(samples.map((s) => s.growth)), liveBytes: { first: live[0], middle: live[1], last: live[2] } }))
      }
    }
  }
} finally {
  await mongoose.disconnect()
  await repl.stop()
}
