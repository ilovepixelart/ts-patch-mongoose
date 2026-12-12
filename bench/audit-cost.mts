// Run against a built CJS package. Seeds, resets, and outcome checks are outside the timer.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import mongoose from 'mongoose'
import { createMeter, median } from './measure.mjs'
import { makeDocs } from './operations.mjs'
import { makeSchema } from './profiles.mjs'
import { measureVersionContention } from './version-contention.mjs'

const { values } = parseArgs({
  options: {
    contention: { type: 'boolean', default: false },
    build: { type: 'string', default: 'dist/index.cjs' },
    rounds: { type: 'string', default: '15' },
  },
})
const rounds = Number(values.rounds)
assert(Number.isSafeInteger(rounds) && rounds >= 5, 'Use at least five measured rounds')
const { patchHistoryPlugin, patchEventEmitter } = createRequire(import.meta.url)(resolve(values.build))
const repl = await MongoMemoryReplSet.create({ binary: { version: '8.2.6' }, replSet: { count: 1 } })
try {
  const database = 'audit_cost'
  await mongoose.connect(repl.getUri(database), { monitorCommands: true, writeConcern: { w: 1, journal: false } })
  const schema = makeSchema(mongoose)
  schema.plugin(patchHistoryPlugin, { eventUpdated: 'changed' })
  let invalidate = false
  schema.pre('updateOne', async function () {
    if (invalidate) await this.model.collection.updateOne(this.getFilter(), { $set: { n: 5 } })
  })
  let events = 0
  patchEventEmitter.on('changed', () => {
    events++
  })
  const Item = mongoose.model('AuditCost', schema)
  const History = mongoose.model('History')
  await Promise.all([Item.init(), History.init()])
  const meter = createMeter(mongoose.connection.getClient(), database)
  const history = History.collection
  const data = Item.collection
  const counters = mongoose.connection.collection('versionCounters')
  const outbox = mongoose.connection.collection('eventOutbox')
  await counters.createIndex({ collection: 1, document: 1 }, { unique: true })
  type Case = { name: string; size: number; mode: 'plugin' | 'race' | 'primitive' | 'transaction' | 'bulk'; expectedChanges: number; expectedOutbox?: number; expectedHistory?: number; expectedVersion?: number; run: (docs: ReturnType<typeof makeDocs>) => PromiseLike<unknown> }
  const cases: Case[] = []
  const queryCase = (name: string, size: number, run: Case['run'], expectedChanges = 1) => cases.push({ name, size, run, expectedChanges, mode: 'plugin' })
  queryCase('update by id', 1, (docs) => Item.updateOne({ _id: docs[0]._id }, { $inc: { n: 1 } }))
  queryCase('collation match', 1, () => Item.updateOne({ key: 'K-0' }, { $inc: { n: 1 } }, { collation: { locale: 'en', strength: 2 } }))
  queryCase('broad updateOne (100 matches)', 100, () => Item.updateOne({}, { $inc: { n: 1 } }))
  queryCase('known-id updateOne (100 candidates seeded)', 100, (docs) => Item.updateOne({ _id: docs[0]._id }, { $inc: { n: 1 } }))
  queryCase('updateMany (100 changes)', 100, () => Item.updateMany({}, { $inc: { n: 1 } }), 100)
  cases.push({
    name: 'zero-match race',
    size: 1,
    mode: 'race',
    expectedChanges: 0,
    run: async (docs) => {
      invalidate = true
      try {
        const write = await Item.updateOne({ _id: docs[0]._id, n: 0 }, { $inc: { n: 1 } })
        assert.equal(write.matchedCount, 0)
      } finally {
        invalidate = false
      }
    },
  })
  // These probes measure database work for specific design choices, outside plugin middleware.
  // A scoped counter replaces the last-version read. Neither primitive alone commits the history row.
  for (const atomic of [false, true])
    cases.push({
      name: atomic ? 'scoped atomic counter' : 'latest-version lookup',
      size: 1,
      mode: 'primitive',
      expectedChanges: 0,
      expectedVersion: atomic ? 1 : 0,
      run: (docs) => (atomic ? counters.findOneAndUpdate({ collection: 'items', document: docs[0]._id }, { $inc: { version: 1 } }, { returnDocument: 'after' }) : history.findOne({ collectionId: docs[0]._id }, { sort: { version: -1 } })),
    })
  for (const durable of [false, true])
    cases.push({
      name: durable ? 'transaction + outbox insert' : 'transaction only',
      size: 1,
      mode: 'transaction',
      expectedChanges: 1,
      expectedOutbox: durable ? 1 : 0,
      run: async (docs) => {
        const session = await mongoose.startSession()
        try {
          await session.withTransaction(async () => {
            await data.updateOne({ _id: docs[0]._id }, { $inc: { n: 1 } }, { session })
            if (durable) await outbox.insertOne({ document: docs[0]._id, event: 'updated', value: 1 }, { session })
          })
        } finally {
          await session.endSession()
        }
      },
    })
  // Homogeneous bulk updates, known ids, single writer. This prototype is not a general bulk recorder.
  for (const capture of [false, true])
    cases.push({
      name: capture ? 'bulk + batched audit prototype' : 'bare bulk',
      size: 100,
      mode: 'bulk',
      expectedChanges: 100,
      expectedHistory: capture ? 100 : 0,
      run: async (docs) => {
        const ids = docs.map((doc) => doc._id)
        const filter = { _id: { $in: ids } }
        const before = capture ? await data.find(filter).sort({ _id: 1 }).toArray() : []
        await data.bulkWrite(ids.map((_id) => ({ updateOne: { filter: { _id }, update: { $inc: { n: 1 } } } })))
        if (capture) {
          const after = await data.find(filter).sort({ _id: 1 }).toArray()
          await history.insertMany(
            after.map((doc, i) => ({
              collectionId: doc._id,
              version: 1,
              op: 'updateOne',
              patch: [
                { op: 'test', path: '/n', value: before[i].n },
                { op: 'replace', path: '/n', value: doc.n },
              ],
            })),
          )
        }
      },
    })
  let commits = 0
  mongoose.connection.getClient().on('commandStarted', (event) => {
    if (event.commandName === 'commitTransaction') commits++
  })
  const results = new Map()
  for (let round = -2; round < rounds; round++) {
    const order = round % 2 === 0 ? cases : [...cases].reverse()
    for (const cell of order) {
      const docs = makeDocs(cell.size, 2048)
      await Promise.all([data.deleteMany({}), history.deleteMany({}), counters.deleteMany({}), outbox.deleteMany({})])
      await data.insertMany(docs)
      await history.insertMany(docs.map((doc) => ({ collectionName: data.collectionName, collectionId: doc._id, version: 0 })))
      if (cell.mode === 'primitive') await counters.insertOne({ collection: 'items', document: docs[0]._id, version: 0 })
      commits = 0
      events = 0
      const { counts, ms } = await meter.during(() => cell.run(docs))
      // The shared meter excludes admin commands, so count commitTransaction separately.
      const commands = Object.values(counts).reduce((sum, n) => sum + n, 0) + commits
      const changed = await data.countDocuments({ n: 1 })
      const historyRows = await history.countDocuments({ version: { $gt: 0 } })
      assert.equal(changed, cell.expectedChanges, cell.name)
      if (cell.mode === 'race') assert.equal(await data.countDocuments({ n: 5 }), 1)
      if (cell.mode === 'primitive') assert.equal((await counters.findOne({ document: docs[0]._id }))?.version, cell.expectedVersion)
      if (cell.mode === 'plugin' || cell.mode === 'race') assert.equal(events, historyRows, cell.name)
      if (cell.mode === 'bulk') assert.equal(historyRows, cell.expectedHistory, cell.name)
      if (cell.mode === 'transaction') assert.equal(await outbox.countDocuments(), cell.expectedOutbox, cell.name)
      if (round < 0) continue
      const observed = { commands, changed, historyRows, events }
      const result = results.get(cell.name) ?? { ...observed, samples: [] }
      for (const key of Object.keys(observed) as (keyof typeof observed)[]) assert.equal(result[key], observed[key], `${cell.name} ${key}`)
      result.samples.push(ms)
      results.set(cell.name, result)
    }
  }
  const versionContention = values.contention ? await measureVersionContention({ history, counters, meter, rounds }) : undefined
  console.log(JSON.stringify({ versionContention, build: values.build, node: process.version, mongoose: mongoose.version, mongo: '8.2.6', rounds, results: Object.fromEntries([...results].map(([name, result]) => [name, { ...result, medianMs: median(result.samples) }])) }, null, 2))
} finally {
  await mongoose.disconnect()
  await repl.stop()
}
