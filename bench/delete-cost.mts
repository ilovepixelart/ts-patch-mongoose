import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import mongoose from 'mongoose'
import { createMeter, median } from './measure.mjs'

// Pass --legacy only to measure a build that silently skips the delete sort.
const { patchHistoryPlugin, patchEventEmitter } = createRequire(import.meta.url)(resolve(process.argv[2] ?? 'dist/index.cjs'))
const legacy = process.argv.includes('--legacy')
const repl = await MongoMemoryReplSet.create({ binary: { version: '8.2.6' }, replSet: { count: 1 } })
try {
  const db = 'delete_cost'
  await mongoose.connect(repl.getUri(db), { monitorCommands: true, writeConcern: { w: 1, journal: false } })
  const schema = new mongoose.Schema({ rank: Number })
  let selected: number | undefined
  schema.plugin(patchHistoryPlugin, {
    eventDeleted: 'deleted',
    preDelete: async ([doc]: { rank: number }[]) => {
      selected = doc.rank
    },
  })
  const Item = mongoose.model('DeleteCost', schema)
  const History = mongoose.model<{ doc: { rank: number } }>('History')
  await Promise.all([Item.init(), History.init()])
  const meter = createMeter(mongoose.connection.getClient(), db)
  let emitted: number[]
  patchEventEmitter.on('deleted', ({ oldDoc }: { oldDoc: { rank: number } }) => emitted.push(oldDoc.rank))
  for (const sorted of [false, true]) {
    const times = []
    let commands: Record<string, number> | undefined
    for (let i = -3; i < 15; i++) {
      await History.collection.deleteMany({})
      await Item.collection.deleteMany({})
      const { insertedIds } = await Item.collection.insertMany(Array.from({ length: 100 }, (_, rank) => ({ rank })))
      selected = undefined
      emitted = []
      const { counts, ms } = await meter.during(() => (sorted ? Item.findOneAndDelete({}, { sort: { rank: -1 } }).exec() : Item.findByIdAndDelete(insertedIds[99]).exec()))
      const expected = sorted && legacy ? 0 : 99
      assert.equal(await Item.exists({ rank: 99 }), null)
      assert.equal(selected, expected)
      assert.deepEqual(emitted, [expected])
      assert.deepEqual(
        (await History.find().lean()).map((row) => row.doc.rank),
        [expected],
      )
      if (i >= 0) {
        commands ??= counts
        assert.deepEqual(counts, commands)
        times.push(ms)
      }
    }
    console.log(JSON.stringify({ sorted, selected, commands, medianMs: median(times) }))
  }
} finally {
  await mongoose.disconnect()
  await repl.stop()
}
