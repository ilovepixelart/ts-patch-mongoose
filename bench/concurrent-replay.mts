import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import mongoose from 'mongoose'
import { createMeter } from './measure.mjs'

type Change = { oldDoc: { n: number }; doc: { n: number }; patch: unknown }
type Row = { version: number; patch: { op: string; path: string; value: number }[] }
const { patchHistoryPlugin, patchEventEmitter, withPatchTransaction } = createRequire(import.meta.url)(resolve(process.argv[2] ?? 'dist/index.cjs'))
const repl = await MongoMemoryReplSet.create({ binary: { version: '8.2.6' }, replSet: { count: 1 } })
try {
  const db = 'concurrent_replay'
  await mongoose.connect(repl.getUri(db), { monitorCommands: true, writeConcern: { w: 1, journal: false } })
  const schema = new mongoose.Schema({ n: Number })
  const errors: Error[] = []
  const events: Change[] = []
  schema.plugin(patchHistoryPlugin, { eventUpdated: 'change', onError: (error: Error) => errors.push(error) })
  const Item = mongoose.model('Replay', schema)
  const History = mongoose.model<Row>('History')
  await Promise.all([Item.init(), History.init()])
  const meter = createMeter(mongoose.connection.getClient(), db)
  patchEventEmitter.on('change', (event: Change) => events.push(event))
  for (const transactional of [false, true]) {
    for (const writers of [10, 50, 100]) {
      const { _id } = await Item.create({ n: 0 })
      errors.length = events.length = 0
      let attempts = 0
      // Each increment identifies one writer, even when snapshots overlap.
      const increments = Array.from({ length: writers }, (_, i) => i + 1)
      const measured = await meter.during(() =>
        Promise.all(
          increments.map(async (n) => {
            const write = async (session?: mongoose.ClientSession) => {
              attempts++
              const result = await Item.updateOne({ _id }, { $inc: { n } }, session ? { session } : {})
              assert.equal(result.modifiedCount, 1)
            }
            if (transactional) await withPatchTransaction(mongoose.connection, write)
            else await write()
          }),
        ),
      )
      const stored = await Item.collection.findOne({ _id })
      assert.equal(stored?.n, (writers * (writers + 1)) / 2)
      const rows = await History.find({ collectionId: _id, op: 'updateOne' }).sort({ version: 1 }).lean()
      const byWriter = new Map(events.map((event) => [event.doc.n - event.oldDoc.n, event]))
      assert.equal(events.length, writers)
      assert.deepEqual(
        [...byWriter.keys()].sort((a, b) => a - b),
        increments,
      )
      let replay = 0
      let stale = 0
      const seen = new Set<number>()
      for (const [index, row] of rows.entries()) {
        assert.equal(row.version, index + 1)
        const [before, after] = row.patch
        const delta = after.value - before.value
        const event = byWriter.get(delta)
        assert(event && !seen.has(delta))
        seen.add(delta)
        assert.deepEqual(row.patch, [
          { op: 'test', path: '/n', value: event.oldDoc.n },
          { op: 'replace', path: '/n', value: event.doc.n },
        ])
        assert.deepEqual(event.patch, row.patch)
        if (before.value !== replay) stale++
        replay = after.value
      }
      const replayable = stale === 0 && replay === stored?.n
      console.log(JSON.stringify({ transactional, writers, attempts, events: events.length, rows: rows.length, errors: errors.length, stale, replayable, ms: Math.round(measured.ms), commands: measured.counts }))
      if (!process.argv[2] || transactional) {
        assert.deepEqual(errors, [])
        assert.equal(rows.length, writers)
      }
      if (transactional) assert(replayable)
    }
  }
} finally {
  await mongoose.disconnect()
  await repl.stop()
}
