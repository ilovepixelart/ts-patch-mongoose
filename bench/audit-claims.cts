import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import mongoose from 'mongoose'

type Claim = { _id: mongoose.Types.ObjectId; sku: string; n: number; internal: string; lines: { k: string; v: number }[] }
type Change = { doc: Claim; oldDoc: Claim; patch: { path: string; op: string; value?: unknown }[] }
type Row = { op: string; collectionId: mongoose.Types.ObjectId; modelName: string; version: number; metadata: { source: string }; patch: Change['patch'] }
const { patchHistoryPlugin, patchEventEmitter } = require(process.env.AUDIT_PACKAGE || '../../dist/index.cjs')

let repl: MongoMemoryReplSet, Item: mongoose.Model<Claim>, Twin: mongoose.Model<Claim>, History: mongoose.Model<Row>, children: mongoose.Collection
let race: boolean, rejectMetadata: boolean
const events: Change[] = [],
  errors: Error[] = []
const listener = (payload: Change) => events.push(payload)
before(async () => {
  repl = await MongoMemoryReplSet.create({ binary: { version: '8.2.6' }, replSet: { count: 1 } })
  await mongoose.connect(repl.getUri())
  children = mongoose.connection.collection('children')
  const schema = new mongoose.Schema<Claim>({ sku: { type: String, unique: true }, n: Number, internal: String, lines: [{ k: String, v: Number }] })
  schema.plugin(patchHistoryPlugin, {
    eventUpdated: 'changed',
    omit: ['internal'],
    preDelete: async (docs: Claim[]) => {
      await children.deleteMany({ parent: { $in: docs.map((d) => d._id) } })
    },
    getMetadata: () => {
      if (rejectMetadata) throw Error('metadata unavailable')
      return { source: 'test' }
    },
    onError: (error: Error) => errors.push(error),
  })
  schema.pre('updateOne', async function () {
    if (race) await this.model.collection.updateOne({ sku: 'A' }, { $set: { n: 5 } })
  })
  schema.pre('updateMany', async function () {
    if (race) await this.model.collection.updateOne({ sku: 'A' }, { $set: { sku: 'C' } })
  })
  Item = mongoose.model('ClaimItem', schema)
  Twin = mongoose.model('ClaimTwin', schema)
  History = mongoose.model<Row>('History')
  await Promise.all([Item.init(), Twin.init(), History.init()])
  patchEventEmitter.on('changed', listener)
})
after(async () => {
  patchEventEmitter.off('changed', listener)
  await mongoose.disconnect()
  if (repl) await repl.stop()
})
beforeEach(async () => {
  race = false
  rejectMetadata = false
  await Promise.all([Item.collection.deleteMany({}), Twin.collection.deleteMany({}), History.deleteMany({}), children.deleteMany({})])
  for (const sku of ['A', 'B']) await Item.create({ sku, n: 0, internal: 'sample', lines: [{ k: 'x', v: 0 }] })
  events.length = 0
  errors.length = 0
})
const rows = () =>
  History.find({ op: { $ne: 'create' } })
    .sort({ _id: 1 })
    .lean()
const get = (sku: string) => Item.findOne({ sku }).orFail()
test('broad updateOne records only the changed id', async () => {
  assert.equal((await Item.updateOne({}, { $inc: { n: 1 } })).modifiedCount, 1)
  assert.equal(await Item.countDocuments({ n: 1 }), 1)
  const ids = (await Item.find({ n: 1 })).map((x) => String(x._id)).sort()
  assert.deepEqual((await rows()).map((x) => String(x.collectionId)).sort(), ids)
  assert.deepEqual(events.map((x) => String(x.doc._id)).sort(), ids)
})
test('sorted delete cascades and records only the removed parent', async () => {
  const a = await get('A'),
    b = await get('B')
  await children.insertMany([{ parent: a._id }, { parent: b._id }])
  assert.equal((await Item.findOneAndDelete({}, { sort: { sku: -1 } }).orFail()).sku, 'B')
  assert.equal(await Item.countDocuments({ sku: 'A' }), 1)
  assert.deepEqual(
    (await children.find().toArray()).map((x) => String(x.parent)),
    [String(a._id)],
  )
  assert.deepEqual(
    (await rows()).map((x) => String(x.collectionId)),
    [String(b._id)],
  )
})
test('case-insensitive write records the matched document and patch', async () => {
  const write = await Item.updateOne({ sku: 'a' }, { $inc: { n: 1 } }, { collation: { locale: 'en', strength: 2 } })
  const changed = await get('A')
  assert.equal(write.matchedCount, 1)
  assert.equal(changed.n, 1)
  const entries = await rows()
  assert.equal(entries.length, 1)
  assert.equal(String(entries[0].collectionId), String(changed._id))
  assert.equal(entries[0].version, 1)
  assert.deepEqual(entries[0].patch, [
    { op: 'test', path: '/n', value: 0 },
    { op: 'replace', path: '/n', value: 1 },
  ])
  assert.deepEqual(
    events.map((event) => [String(event.doc._id), event.patch]),
    [[String(changed._id), entries[0].patch]],
  )
})
test('a conditional update that matches zero records no update or event', async () => {
  race = true
  assert.equal((await Item.updateOne({ sku: 'A', n: 0 }, { $inc: { n: 1 } })).matchedCount, 0)
  assert.equal((await get('A')).n, 5)
  assert.deepEqual(await rows(), [])
  assert.deepEqual(events, [])
})
test('overlapping history inserts use different versions', async (t) => {
  const create = History.create.bind(History)
  let arrivals = 0,
    release!: () => void
  const ready = new Promise<void>((resolve) => {
    release = resolve
  })
  const timer = setTimeout(release, 5000)
  t.mock.method(History, 'create', async (...args: unknown[]) => {
    if (++arrivals === 2) release()
    await ready
    return Reflect.apply(create, History, args)
  })
  try {
    await Promise.all([1, 2].map((n) => Item.updateOne({ sku: 'A' }, { $inc: { n } })))
  } finally {
    clearTimeout(timer)
  }
  assert.equal((await get('A')).n, 3)
  assert.deepEqual((await rows()).map((x) => x.version).sort(), [1, 2])
})
test('collections with the same document id have independent numbering', async () => {
  const a = await get('A')
  await Twin.create({ _id: a._id, sku: 'T', n: 0 })
  await Item.updateOne({ _id: a._id }, { $inc: { n: 1 } })
  await Twin.updateOne({ _id: a._id }, { $inc: { n: 1 } })
  assert.deepEqual(
    (await rows()).map((x) => [x.modelName, x.version]),
    [
      ['ClaimItem', 1],
      ['ClaimTwin', 1],
    ],
  )
})
for (const als of [false, true])
  test(`rollback leaves a delivered event, ALS=${als}`, async () => {
    mongoose.set('transactionAsyncLocalStorage', als)
    try {
      await assert.rejects(
        mongoose.connection.transaction(async (session) => {
          await Item.updateOne({ sku: 'A' }, { $inc: { n: 1 } }, als ? {} : { session })
          throw Error('requested rollback')
        }),
        /requested rollback/,
      )
      assert.equal((await get('A')).n, 0)
      assert.deepEqual(
        events.map((e) => e.doc.n),
        [1],
      )
      assert.equal((await rows()).length, als ? 0 : 1)
    } finally {
      mongoose.set('transactionAsyncLocalStorage', false)
    }
  })
test('omit filters history while the update event contains the omitted value', async () => {
  await Item.updateOne({ sku: 'A' }, { $set: { n: 1, internal: 'changed' } })
  const [row] = await rows()
  assert.deepEqual(
    row.patch.map((op) => op.path),
    ['/n', '/n'],
  )
  assert.deepEqual(events[0].patch, row.patch)
  assert.equal(events[0].oldDoc.internal, 'sample')
  assert.equal(events[0].doc.internal, 'changed')
})
test('throwing metadata getter preserves the row and notifies onError once', async () => {
  assert.equal((await History.findOne({ op: 'create' }).orFail()).metadata.source, 'test')
  rejectMetadata = true
  await Item.updateOne({ sku: 'A' }, { $inc: { n: 1 } })
  const changed = await rows()
  assert.equal(changed.length, 1)
  assert.equal(changed[0].metadata, undefined)
  assert.equal(errors.length, 1)
  assert.equal(errors[0].message, 'metadata unavailable')
})
test('arrayFilters records the actual changed element', async () => {
  await Item.updateOne({ sku: 'A' }, { $set: { 'lines.$[line].v': 1 } }, { arrayFilters: [{ 'line.k': 'x' }] })
  assert.equal((await get('A')).lines[0].v, 1)
  const changed = await rows()
  assert.equal(changed.length, 1)
  assert.deepEqual(changed[0].patch, [
    { op: 'test', path: '/lines/0/v', value: 0 },
    { op: 'replace', path: '/lines/0/v', value: 1 },
  ])
  assert.equal(events.length, 1)
  assert.equal(events[0].oldDoc.lines[0].v, 0)
  assert.equal(events[0].doc.lines[0].v, 1)
})
for (const operation of ['bulkWrite', 'pipeline'])
  test(`${operation} records the expected history and events`, async () => {
    if (operation === 'bulkWrite') await Item.bulkWrite([{ updateOne: { filter: { sku: 'A' }, update: { $inc: { n: 1 } } } }])
    if (operation === 'pipeline') await Item.updateOne({ sku: 'A' }, [{ $set: { n: 1 } }], { updatePipeline: true })
    const a = await get('A')
    assert.equal(a.n, 1)
    const expected = operation === 'pipeline' ? 1 : 0
    assert.equal((await rows()).length, expected)
    assert.equal(events.length, expected)
  })
for (const competingWriter of [false, true]) {
  test(`duplicate-key updateMany preserves stored state without attributing changes (competing writer=${competingWriter})`, async () => {
    race = competingWriter
    const original = await get('A')
    await assert.rejects(Item.updateMany({}, { $set: { sku: 'C' } }).exec(), { code: 11000 })
    assert.equal(await Item.countDocuments({ sku: 'C' }), 1)
    assert.equal(await Item.countDocuments(), 2)
    if (competingWriter) assert.equal((await Item.findById(original._id).orFail()).sku, 'C')
    assert.deepEqual(await rows(), [])
    assert.deepEqual(events, [])
  })
}
