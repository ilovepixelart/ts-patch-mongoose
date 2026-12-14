// Run in separate processes for the candidate and an optional older build.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import mongoose from 'mongoose'
import { createMeter, median } from './measure.mjs'

const { patchHistoryPlugin, patchEventEmitter } = createRequire(import.meta.url)(resolve(process.argv[2] ?? 'dist/index.cjs'))
const repl = await MongoMemoryReplSet.create({ binary: { version: '8.2.6' }, replSet: { count: 1 } })
try {
  const db = 'hidden_arrays'
  await mongoose.connect(repl.getUri(db), { monitorCommands: true, writeConcern: { w: 1, journal: false } })
  const schema = new mongoose.Schema({ routes: { type: [String], select: false }, label: String }, { timestamps: true })
  schema.plugin(patchHistoryPlugin, { omit: ['__v', 'createdAt', 'updatedAt'], eventUpdated: 'change' })
  const Model = mongoose.model('Route', schema)
  const History = mongoose.model<{ patch: unknown[] }>('History')
  await Promise.all([Model.init(), History.init()])
  const meter = createMeter(mongoose.connection.getClient(), db)
  const events: { patch: unknown[] }[] = []
  patchEventEmitter.on('change', (event: { patch: unknown[] }) => events.push(event))
  for (const size of [1000, 10000, 28000]) {
    const routes = Array.from({ length: size }, (_, i) => `route-identifier-${i}`)
    const { insertedId: _id } = await Model.collection.insertOne({ routes, label: 'A' })
    for (const mode of ['same', 'sibling', 'control', 'changed']) {
      const ms = []
      let eventBytes = 0,
        historyBytes = 0,
        commands = 0
      for (let round = -2; round < 9; round++) {
        await History.collection.deleteMany({})
        const label = mode === 'same' ? 'A' : 'B'
        const values = mode === 'control' ? { label } : { label, routes: mode === 'changed' ? ['new'] : routes }
        if (mode !== 'same') await Model.collection.updateOne({ _id }, { $set: { label: 'A', routes } })
        events.length = 0
        const result = await meter.during(() => Model.findByIdAndUpdate(_id, { $set: values }, { returnDocument: 'after' }).exec())
        const rows = await History.find().lean()
        const stored = await Model.collection.findOne({ _id })
        assert.equal(stored?.label, label)
        assert.deepEqual(stored?.routes, mode === 'changed' ? ['new'] : routes)
        assert.equal(events.length, rows.length)
        commands = Object.values(result.counts).reduce((sum, count) => sum + count, 0)
        if (!process.argv[2]) {
          assert.equal(commands, mode === 'same' ? 2 : 4)
          assert.equal(rows.length, mode === 'same' ? 0 : 1)
          assert(!JSON.stringify(events).includes('route-identifier-'))
          if (mode !== 'same') {
            const patch = [
              { op: 'test', path: '/label', value: 'A' },
              { op: 'replace', path: '/label', value: 'B' },
            ]
            assert.deepEqual(rows[0]?.patch, mode === 'changed' ? [...patch, { op: 'add', path: '/routes', value: ['new'] }] : patch)
            assert.deepEqual(events[0]?.patch, rows[0]?.patch)
          }
        }
        if (round >= 0) ms.push(result.ms)
        eventBytes = events.reduce<number>((sum, event) => sum + Buffer.byteLength(JSON.stringify(event)), 0)
        historyBytes = rows.reduce((sum, row) => sum + Buffer.byteLength(JSON.stringify(row)), 0)
      }
      console.log(JSON.stringify({ size, mode, medianMs: median(ms), commands, eventBytes, historyBytes }))
    }
  }
} finally {
  await mongoose.disconnect()
  await repl.stop()
}
