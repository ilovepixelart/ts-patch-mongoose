import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import mongoose from 'mongoose'
import { createMeter, median } from './measure.mjs'

// Pass --legacy only to measure a build that silently skips operator history.
const { patchHistoryPlugin, patchEventEmitter } = createRequire(import.meta.url)(resolve(process.argv[2] ?? 'dist/index.cjs'))
const legacy = process.argv.includes('--legacy')
const repl = await MongoMemoryReplSet.create({ binary: { version: '8.2.6' }, replSet: { count: 1 } })
try {
  const db = 'operator_cost'
  await mongoose.connect(repl.getUri(db), { monitorCommands: true, writeConcern: { w: 1, journal: false } })
  const schema = new mongoose.Schema({ batch: { type: Number, index: true }, ids: [Number] })
  schema.plugin(patchHistoryPlugin, { eventUpdated: 'updated' })
  const Item = mongoose.model('OperatorCost', schema)
  const History = mongoose.model('History')
  await Promise.all([Item.init(), History.init()])
  const meter = createMeter(mongoose.connection.getClient(), db)
  const events: number[][] = []
  patchEventEmitter.on('updated', ({ doc }: { doc: { ids: number[] } }) => events.push(doc.ids))
  const cases: [string, Record<string, unknown> | mongoose.UpdateWithAggregationPipeline, number[]][] = [
    ['positional', { $set: { 'ids.$': 3 } }, [1, 3]],
    ['all', { $inc: { 'ids.$[]': 1 } }, [2, 3]],
    ['pull', { $pull: { ids: { $gt: 1 } } }, [1]],
    ['push', { $push: { ids: { $each: [3], $position: 0 } } }, [3, 1, 2]],
    ['pipeline', [{ $set: { ids: { $reverseArray: '$ids' } } }], [2, 1]],
  ]
  for (const size of [1, 100]) {
    for (const [mode, update, result] of cases) {
      const times = []
      let commands: Record<string, number> | undefined
      for (let i = -3; i < 15; i++) {
        await Item.collection.deleteMany({})
        await History.collection.deleteMany({})
        await Item.collection.insertMany(Array.from({ length: size }, () => ({ batch: 1, ids: [1, 2] })))
        events.length = 0
        const { counts, ms } = await meter.during(() => Item.updateMany({ batch: 1, ids: 2 }, update, Array.isArray(update) ? { updatePipeline: true } : {}).exec())
        assert.equal(await Item.countDocuments({ ids: result }), size)
        const expected = legacy && mode !== 'push' ? 0 : size
        assert.equal(await History.countDocuments(), expected)
        assert.equal(events.length, expected)
        for (const ids of events) assert.deepEqual([...ids], legacy ? [1, 2, 3] : result)
        if (i >= 0) {
          commands ??= counts
          assert.deepEqual(counts, commands)
          times.push(ms)
        }
      }
      console.log(JSON.stringify({ size, mode, events: events.length, commands, medianMs: median(times) }))
    }
  }
} finally {
  await mongoose.disconnect()
  await repl.stop()
}
