// Use a separate process for each built package. --legacy permits duplicate versions.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import mongoose from 'mongoose'
import { createMeter, median } from './measure.mjs'

const { values } = parseArgs({ options: { build: { type: 'string', default: 'dist/index.cjs' }, legacy: { type: 'boolean', default: false } } })
const { patchHistoryPlugin, patchEventEmitter } = createRequire(import.meta.url)(resolve(values.build))
const repl = await MongoMemoryReplSet.create({ binary: { version: '8.2.6' }, replSet: { count: 1 } })
try {
  const db = 'version_writers'
  await mongoose.connect(repl.getUri(db), { monitorCommands: true, writeConcern: { w: 1, journal: false } })
  const schema = new mongoose.Schema({ n: Number })
  const errors: Error[] = []
  schema.plugin(patchHistoryPlugin, { eventUpdated: 'change', onError: (error: Error) => errors.push(error) })
  const Item = mongoose.model('Writer', schema)
  const History = mongoose.model<{ collectionId: mongoose.Types.ObjectId; version: number }>('History')
  await Promise.all([Item.init(), History.init()])
  const meter = createMeter(mongoose.connection.getClient(), db)
  let events = 0
  patchEventEmitter.on('change', () => events++)
  for (const [writers, documents] of [
    [1, 1],
    [8, 8],
    [8, 1],
  ]) {
    const ms = [],
      commands = []
    let duplicates = 0
    for (let round = -3; round < 15; round++) {
      await Promise.all([Item.collection.deleteMany({}), History.collection.deleteMany({})])
      const docs = await Item.insertMany(Array.from({ length: documents }, () => ({ n: 0 })))
      events = 0
      const time = await meter.during(() => Promise.all(Array.from({ length: writers }, (_, i) => Item.updateOne({ _id: docs[i % documents]._id }, { $inc: { n: 1 } }))))
      const rows = await History.find({ op: 'updateOne' }).lean()
      assert.equal(await Item.countDocuments({ n: writers / documents }), documents)
      assert.equal(events, writers)
      assert.equal(rows.length, writers)
      assert.deepEqual(errors, [])
      const keys = new Set(rows.map((row) => JSON.stringify([row.collectionId, row.version])))
      if (!values.legacy) for (const doc of docs) for (let i = 1; i <= writers / documents; i++) assert(keys.has(JSON.stringify([doc._id, i])))
      if (round >= 0) {
        duplicates += writers - keys.size
        ms.push(time.ms)
        commands.push(Object.values(time.counts).reduce((n, c) => n + c, 0))
      }
    }
    console.log(JSON.stringify({ writers, documents, duplicates, updates: writers * ms.length, medianMs: median(ms), medianCommands: median(commands) }))
  }
  // Place a second writer between version lookup and insertion, forcing all 100 conflicts.
  if (!values.legacy) {
    const ms = []
    for (let round = -1; round < 5; round++) {
      await Promise.all([Item.collection.deleteMany({}), History.collection.deleteMany({})])
      await Item.collection.insertMany(Array.from({ length: 100 }, () => ({ n: 0 })))
      events = 0
      const insert = History.insertMany
      Reflect.set(History, 'insertMany', async function (this: typeof History, ...args: unknown[]) {
        History.insertMany = insert
        await Item.updateMany({}, { $inc: { n: 1 } })
        return Reflect.apply(insert, this, args)
      })
      const time = await meter.during(() => Item.updateMany({}, { $inc: { n: 1 } }))
      assert.equal(await Item.countDocuments({ n: 2 }), 100)
      assert.equal(events, 200)
      assert.deepEqual(errors, [])
      const rows = await History.aggregate([{ $group: { _id: '$collectionId', versions: { $push: '$version' } } }])
      assert.equal(rows.length, 100)
      for (const row of rows) assert.deepEqual(row.versions.sort(), [0, 1])
      const commands = Object.values(time.counts).reduce((n, c) => n + c, 0)
      if (values.build === 'dist/index.cjs') assert(commands <= 10, JSON.stringify(time.counts))
      if (round >= 0) ms.push(time.ms)
      if (round === 4) console.log(JSON.stringify({ conflicts: 100, commands, medianMs: median(ms) }))
    }

    // Measure retry amplification separately from snapshot replay correctness.
    const writers = 50
    const documents = 12
    const durations = []
    const commandCounts = []
    for (let round = -1; round < 5; round++) {
      await Promise.all([Item.collection.deleteMany({}), History.collection.deleteMany({})])
      await Item.collection.insertMany(Array.from({ length: documents }, () => ({ n: 0 })))
      events = 0
      const time = await meter.during(() => Promise.all(Array.from({ length: writers }, () => Item.updateMany({}, { $inc: { n: 1 } }).exec())))
      assert.equal(await Item.countDocuments({ n: writers }), documents)
      assert.equal(events, writers * documents)
      assert.equal(errors.length, 0)
      const rows = await History.aggregate([{ $sort: { version: 1 } }, { $group: { _id: '$collectionId', versions: { $push: '$version' } } }])
      assert.equal(rows.length, documents)
      const expected = Array.from({ length: writers }, (_, i) => i)
      for (const row of rows) assert.deepEqual(row.versions, expected)
      if (round >= 0) {
        durations.push(time.ms)
        commandCounts.push(Object.values(time.counts).reduce((n, c) => n + c, 0))
      }
    }
    console.log(JSON.stringify({ bulkWriters: writers, documents, medianMs: median(durations), medianCommands: median(commandCounts) }))
  }
} finally {
  await mongoose.disconnect()
  await repl.stop()
}
