import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import mongoose from 'mongoose'
import { createMeter, median } from './measure.mjs'

const { patchHistoryPlugin, patchEventEmitter } = createRequire(import.meta.url)(resolve(process.argv[2] ?? 'dist/index.cjs'))
const repl = await MongoMemoryReplSet.create({ binary: { version: '8.2.6' }, replSet: { count: 1 } })
try {
  const db = 'bson_cost'
  await mongoose.connect(repl.getUri(db), { monitorCommands: true, writeConcern: { w: 1, journal: false } })
  const schema = new mongoose.Schema({ n: Number, price: mongoose.Schema.Types.Decimal128, total: BigInt, at: Date, bytes: Buffer })
  schema.plugin(patchHistoryPlugin, { eventUpdated: 'changed' })
  const Item = mongoose.model('BsonCost', schema)
  const History = mongoose.model<{ patch: { op: string; value: unknown }[] }>('History')
  await Promise.all([Item.init(), History.init()])
  const meter = createMeter(mongoose.connection.getClient(), db)
  const events: Record<string, unknown>[] = []
  patchEventEmitter.on('changed', ({ doc }: { doc: Record<string, unknown> }) => events.push(doc))
  const date = '2025-01-02T01:02:03.456+02:00'
  const cases = [
    { key: 'n', update: { $inc: { n: 1 } }, expected: 2 },
    { key: 'price', update: { $inc: { price: 2.5 } }, expected: '4.0' },
    { key: 'total', update: { $inc: { total: 1n } }, expected: '9007199254740994' },
    { key: 'at', update: { $set: { at: date } }, expected: new Date(date).toISOString() },
    { key: 'bytes', update: { $set: { bytes: Buffer.from([255, 1]) } }, expected: '/wE=' },
  ]
  for (const size of [1, 100]) {
    for (const { key, update, expected } of cases) {
      const times: number[] = []
      let counts: Record<string, number> | undefined
      let correct = 0
      for (let i = -5; i < 25; i++) {
        await History.collection.deleteMany({})
        await Item.collection.deleteMany({})
        await Item.collection.insertMany(Array.from({ length: size }, () => ({ n: 1, price: mongoose.Types.Decimal128.fromString('1.5'), total: 9007199254740993n, at: new Date(0), bytes: Buffer.from([0, 254]) })))
        events.length = 0
        const measured = await meter.during(() => Item.updateMany({}, update).exec())
        const history = await History.find().lean()
        assert.equal(events.length, size)
        assert.equal(history.length, size)
        const normalize = (v: unknown) => (key === 'price' || key === 'total' ? String(v) : JSON.parse(JSON.stringify(v)))
        const stored = await Item.collection.find({}, { promoteLongs: false }).toArray()
        assert.equal(stored.length, size)
        assert(stored.every((doc) => normalize(doc[key]) === expected))
        const accurate = events.every((doc) => normalize(doc[key]) === expected) && history.every((row) => row.patch.find((op) => op.op === 'replace')?.value === expected)
        if (i >= 0) {
          counts ??= measured.counts
          assert.deepEqual(measured.counts, counts)
          times.push(measured.ms)
          if (accurate) correct++
        }
      }
      console.log(JSON.stringify({ key, size, counts, medianMs: median(times), correct, runs: times.length }))
      if (!process.argv[2]) assert.equal(correct, times.length)
    }
  }
} finally {
  await mongoose.disconnect()
  await repl.stop()
}
