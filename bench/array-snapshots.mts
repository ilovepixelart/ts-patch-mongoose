// Run with node --expose-gc. Keep fixture setup, validation and forced GC outside the timer.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import mongoose from 'mongoose'
import { createMeter, median, peakHeap } from './measure.mjs'

const { values } = parseArgs({ options: { build: { type: 'string', default: 'dist/index.cjs' }, legacy: { type: 'boolean' }, large: { type: 'boolean' }, redact: { type: 'boolean' } } })
assert(globalThis.gc, 'Use node --expose-gc')
const { patchEventEmitter, patchHistoryPlugin } = createRequire(import.meta.url)(resolve(values.build))
const repl = await MongoMemoryReplSet.create({ binary: { version: '8.2.6' }, replSet: { count: 1 } })
try {
  const db = 'array_snapshots'
  await mongoose.connect(repl.getUri(db), { monitorCommands: true, writeConcern: { w: 1, journal: false } })
  const schema = new mongoose.Schema({ payload: String, tags: [String], items: [{ qty: { type: Number, default: 1 }, name: String }] })
  schema.plugin(patchHistoryPlugin, { eventUpdated: 'updated', eventOmit: values.redact ? ['payload'] : undefined })
  const Item = mongoose.model('ArrayCost', schema)
  const History = mongoose.model<{ collectionId: mongoose.Types.ObjectId; patch: { value: unknown }[] }>('History')
  await Promise.all([Item.init(), History.init()])
  const meter = createMeter(mongoose.connection.getClient(), db)
  const delivered = new Map()
  patchEventEmitter.on('updated', ({ doc }: { doc: { _id: unknown; items: { _id?: unknown }[]; tags: string[] } }) => {
    if (values.redact) assert(!('payload' in doc))
    delivered.set(String(doc._id), doc.items.length ? doc.items[0]._id?.toString() : doc.tags[0])
  })
  const verify = async (size: number, mode: string) => {
    assert.equal(delivered.size, size)
    const rows = await History.find().select('collectionId patch').lean()
    assert.equal(rows.length, size)
    const docs = await Item.collection.find({}, { projection: { payload: 0 } }).toArray()
    const stored = new Map(docs.map((doc) => [String(doc._id), doc]))
    for (const row of rows) {
      const id = String(row.collectionId)
      const doc = stored.get(id)
      assert(doc && delivered.has(id))
      stored.delete(id)
      const op = row.patch.at(-1)
      assert(op)
      if (mode === 'unset') {
        assert.deepEqual(doc.tags, [null, 'b'])
        assert.equal(delivered.get(id), values.legacy ? undefined : null)
        assert.equal(op.value, null)
      } else {
        const item = doc.items[0]
        assert.equal(item.qty, 1)
        assert.equal(delivered.get(id), values.legacy ? undefined : String(item._id))
        assert.deepEqual(op.value, values.legacy ? { name: 'new' } : JSON.parse(JSON.stringify(item)))
      }
    }
  }
  for (const size of values.large ? [1000, 5000] : [1, 100]) {
    for (const mode of ['unset', 'push', 'addToSet']) {
      const times = []
      const heap = []
      let commands: Record<string, number> | undefined
      const rounds = values.large ? 3 : 15
      for (let i = -2; i < rounds; i++) {
        await Item.collection.deleteMany({})
        await History.collection.deleteMany({})
        delivered.clear()
        await Item.collection.insertMany(Array.from({ length: size }, () => ({ payload: 'x'.repeat(2048), tags: ['a', 'b'], items: [] })))
        const update = mode === 'unset' ? { $unset: { 'tags.0': 1 } } : { [`$${mode}`]: { items: { name: 'new' } } }
        const {
          value: { ms, counts },
          growth,
        } = await peakHeap(() => meter.during(() => Item.updateMany({}, update).exec()))
        await verify(size, mode)
        if (i >= 0) {
          commands ??= counts
          assert.deepEqual(counts, commands)
          times.push(ms)
          heap.push(growth)
        }
      }
      // A single new read per 500 documents is sufficient. Leave timing and GC noise out of CI gates.
      const batches = Math.ceil(size / 500)
      const budget = 2 + 2 * batches + (mode === 'unset' || values.legacy ? 0 : batches)
      assert(commands)
      const requests = Object.values(commands).reduce((total, count) => total + count, 0) - (commands.getMore ?? 0)
      assert((commands.getMore ?? 0) <= (size <= 100 ? 0 : 1), 'unexpected cursor round trips')
      assert(requests <= budget, `${mode} on ${size} documents used ${requests} commands before cursor batches, budget ${budget}`)
      console.log(JSON.stringify({ mode, size, rounds, commands, medianMs: median(times), medianPeakHeapBytes: median(heap) }))
    }
  }
} finally {
  await mongoose.disconnect()
  await repl.stop()
}
