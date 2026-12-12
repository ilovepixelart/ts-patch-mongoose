import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import mongoose from 'mongoose'
import { createMeter, median } from './measure.mjs'

// Pass --legacy only to measure a build that predicts field changes before casting.
const { patchHistoryPlugin, patchEventEmitter } = createRequire(import.meta.url)(resolve(process.argv[2] ?? 'dist/index.cjs'))
const legacy = process.argv.includes('--legacy')
const repl = await MongoMemoryReplSet.create({ binary: { version: '8.2.6' }, replSet: { count: 1 } })
try {
  const db = 'field_cost'
  await mongoose.connect(repl.getUri(db), { monitorCommands: true, writeConcern: { w: 1, journal: false } })
  const schema = new mongoose.Schema({ batch: { type: Number, index: true }, n: Number, extra: mongoose.Schema.Types.Mixed })
  schema.plugin(patchHistoryPlugin, { eventUpdated: 'updated' })
  const Item = mongoose.model('FieldCost', schema)
  const History = mongoose.model('History')
  await Promise.all([Item.init(), History.init()])
  const meter = createMeter(mongoose.connection.getClient(), db)
  type Updated = { n: number; extra: { n: number }; unknown?: number }
  const events: Updated[] = []
  patchEventEmitter.on('updated', ({ doc }: { doc: Updated }) => events.push(doc))
  const cases: [string, Record<string, unknown>][] = [
    ['ordinary', { $inc: { n: 1 } }],
    ['strict', { $set: { unknown: 1 } }],
    ['mixed', { $inc: { 'extra.n': 1 } }],
  ]
  for (const size of [1, 100]) {
    for (const [mode, update] of cases) {
      const times = []
      let commands: Record<string, number> | undefined
      for (let i = -3; i < 15; i++) {
        await Item.collection.deleteMany({})
        await History.collection.deleteMany({})
        await Item.collection.insertMany(Array.from({ length: size }, () => ({ batch: 1, n: 0, extra: { n: 0, constructor: { x: 1 } } })))
        events.length = 0
        const { counts, ms } = await meter.during(() => Item.updateMany({ batch: 1 }, update).exec())
        assert.equal(await Item.countDocuments({ n: Number(mode === 'ordinary'), 'extra.n': Number(mode === 'mixed'), unknown: { $exists: false } }), size)
        const expected = mode === 'ordinary' || (legacy ? mode === 'strict' : mode === 'mixed') ? size : 0
        assert.equal(await History.countDocuments(), expected)
        assert.equal(events.length, expected)
        for (const doc of events) assert.equal(mode === 'ordinary' ? doc.n : mode === 'mixed' ? doc.extra.n : doc.unknown, 1)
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
