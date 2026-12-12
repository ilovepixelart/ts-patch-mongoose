import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import mongoose from 'mongoose'
import { createMeter, median } from './measure.mjs'

// Pass --legacy only to measure a build that silently skips filtered positional updates.
const { patchHistoryPlugin, patchEventEmitter } = createRequire(import.meta.url)(resolve(process.argv[2] ?? 'dist/index.cjs'))
const legacy = process.argv.includes('--legacy')
const repl = await MongoMemoryReplSet.create({ binary: { version: '8.2.6' }, replSet: { count: 1 } })
try {
  const db = 'array_cost'
  await mongoose.connect(repl.getUri(db), { monitorCommands: true, writeConcern: { w: 1, journal: false } })
  const schema = new mongoose.Schema({ batch: { type: Number, index: true }, week: Number, legs: [{ code: String, active: Boolean }] })
  schema.plugin(patchHistoryPlugin, { eventUpdated: 'updated' })
  const Item = mongoose.model('ArrayCost', schema)
  const History = mongoose.model('History')
  await Promise.all([Item.init(), History.init()])
  const meter = createMeter(mongoose.connection.getClient(), db)
  let events = 0,
    mapped = 0
  patchEventEmitter.on('updated', ({ doc }: { doc: { legs: { active: boolean }[] } }) => {
    events++
    if (doc.legs[0].active) mapped++
  })
  for (const size of [1, 100]) {
    for (const mode of ['unchanged', 'filtered', 'mixed']) {
      const update = { $set: { 'legs.$[leg].active': true, ...(mode === 'mixed' ? { week: 2 } : {}) } }
      const options = { arrayFilters: [{ 'leg.code': { $regex: /^a$/i }, 'leg.active': false }] }
      const expected = mode === 'unchanged' || (legacy && mode === 'filtered') ? 0 : size
      const times = []
      let commands: Record<string, number> | undefined
      for (let i = -3; i < 15; i++) {
        await Item.collection.deleteMany({})
        await History.collection.deleteMany({})
        await Item.collection.insertMany(
          Array.from({ length: size }, () => ({
            batch: 1,
            week: 1,
            legs: [
              { _id: new mongoose.Types.ObjectId(), code: mode === 'unchanged' ? 'C' : 'A', active: false },
              { _id: new mongoose.Types.ObjectId(), code: 'B', active: false },
            ],
          })),
        )
        events = mapped = 0
        const { counts, ms } = await meter.during(() => Item.updateMany({ batch: 1 }, update, options).exec())
        assert.equal(events, expected)
        assert.equal(mapped, legacy ? 0 : expected)
        assert.equal(await History.countDocuments(), expected)
        assert.equal(await Item.countDocuments({ 'legs.0.active': mode !== 'unchanged', 'legs.1.active': false, week: mode === 'mixed' ? 2 : 1 }), size)
        if (i >= 0) {
          commands ??= counts
          assert.deepEqual(counts, commands)
          times.push(ms)
        }
      }
      console.log(JSON.stringify({ size, mode, events, commands, medianMs: median(times) }))
    }
  }
} finally {
  await mongoose.disconnect()
  await repl.stop()
}
