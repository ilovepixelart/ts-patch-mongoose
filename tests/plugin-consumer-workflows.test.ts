import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { model, Schema, Types } from 'mongoose'
import { patchEventEmitter, patchHistoryPlugin } from '../src/index'
import { HistoryModel } from '../src/model'
import { isMongooseLessThan8 } from '../src/version'
import server from './mongo/server'

describe('consumer workflows', () => {
  const db = server('consumer-workflows')
  const jobs: unknown[] = []
  const listeners = ['leaf removed', 'parent removed', 'child removed', 'created', 'updated'].map((name) => {
    const receive = (payload: unknown) => jobs.push(JSON.parse(JSON.stringify({ name, payload })))
    return { name, receive }
  })
  const leaf = new Schema({ childKey: Number })
  leaf.plugin(patchHistoryPlugin, { eventDeleted: 'leaf removed' })
  const Leaf = model('WorkflowLeaf', leaf)
  const cascade = vi.fn(async (docs: { key: number }[]) => {
    await Leaf.deleteMany({ childKey: { $in: docs.map((d) => d.key) } }, { ignoreHook: true })
  })
  type ChildRow = { key: number; parent?: Types.ObjectId }
  const child = new Schema<ChildRow>({ parent: Schema.Types.ObjectId, key: Number })
  child.plugin(patchHistoryPlugin<ChildRow>, { patchHistoryDisabled: true, preDelete: cascade })
  const Child = model('WorkflowChild', child)
  const sibling = new Schema({ parent: Schema.Types.ObjectId })
  sibling.plugin(patchHistoryPlugin, { eventDeleted: 'child removed' })
  const Sibling = model('WorkflowSibling', sibling)
  const parent = new Schema({ key: { type: Number, unique: true }, label: String, ids: [Number], week: Number, legs: [{ code: String, active: Boolean }] })
  parent.plugin(patchHistoryPlugin, {
    eventDeleted: 'parent removed',
    eventCreated: 'created',
    eventUpdated: 'updated',
    getUser: () => ({ id: 7 }),
    getReason: () => 'sync',
    preDelete: async (docs: { _id: Types.ObjectId }[]) => {
      const filter = { parent: { $in: docs.map((d) => d._id) } }
      await Child.deleteMany(filter)
      await Sibling.deleteMany(filter)
    },
  })
  let competingWrite: (() => Promise<unknown>) | undefined
  parent.pre(['findOneAndUpdate', 'findOneAndDelete'], async () => {
    await competingWrite?.()
  })
  const Parent = model('WorkflowParent', parent)
  Parent.discriminator('DraftWorkflow', new Schema({ draftNote: String }))
  Parent.discriminator('LiveWorkflow', new Schema({ published: Boolean }))
  beforeAll(async () => {
    await db.create()
    for (const { name, receive } of listeners) patchEventEmitter.on(name, receive)
  })
  afterAll(async () => {
    for (const { name, receive } of listeners) patchEventEmitter.off(name, receive)
    await db.destroy()
  })
  beforeEach(async () => {
    jobs.length = 0
    competingWrite = undefined
    cascade.mockClear()
    await Promise.all([Parent, Child, Sibling, Leaf, HistoryModel].map((m) => m.collection.deleteMany({})))
  })

  it.each([1, 2])('awaits nested cleanup for %i parents even with child history disabled', async (count) => {
    const rows = [1, 2, 3].map((key) => ({ _id: new Types.ObjectId(), key }))
    await Parent.collection.insertMany(rows)
    await Child.collection.insertMany(rows.map((r) => ({ parent: r._id, key: r.key + 10 })))
    await Sibling.collection.insertMany(rows.map((r) => ({ parent: r._id })))
    await Leaf.collection.insertMany(rows.map((r) => ({ childKey: r.key + 10 })))
    if (count === 1) await Parent.findOneAndDelete({ key: 1 })
    else await Parent.deleteMany({ key: { $lte: count } })
    expect(cascade).toHaveBeenCalledOnce()
    const remaining = rows.slice(count)
    expect((await Parent.distinct('key')).sort()).toEqual(remaining.map((r) => r.key))
    expect((await Leaf.distinct('childKey')).sort()).toEqual(remaining.map((r) => r.key + 10))
    for (const collection of [Child.collection, Sibling.collection]) {
      expect((await collection.find().sort({ parent: 1 }).toArray()).map((d) => String(d.parent))).toEqual(remaining.map((r) => String(r._id)))
    }
    expect(jobs).toHaveLength(count * 2)
    for (const row of rows.slice(0, count)) {
      expect(jobs).toContainEqual(expect.objectContaining({ name: 'child removed', payload: { oldDoc: expect.objectContaining({ parent: String(row._id) }) } }))
      expect(jobs).toContainEqual(expect.objectContaining({ name: 'parent removed', payload: { oldDoc: expect.objectContaining({ key: row.key }) } }))
    }
    expect((await HistoryModel.find().lean()).map((h) => h.modelName).sort()).toEqual([...Array(count).fill('WorkflowParent'), ...Array(count).fill('WorkflowSibling')])
  })

  it('cascades once and records the final parent fields when another writer updates it', async () => {
    const { _id } = await Parent.create({ key: 1, label: 'original' })
    await Child.collection.insertOne({ parent: _id, key: 11 })
    await Leaf.collection.insertOne({ childKey: 11 })
    await HistoryModel.deleteMany({})
    jobs.length = 0
    competingWrite = () => Parent.collection.updateOne({ _id }, { $set: { label: 'changed' } })
    await Parent.findByIdAndDelete(_id).orFail()
    expect(cascade).toHaveBeenCalledOnce()
    expect(await Child.countDocuments()).toBe(0)
    expect(await Leaf.countDocuments()).toBe(0)
    expect(jobs).toMatchObject([{ name: 'parent removed', payload: { oldDoc: { label: 'changed' } } }])
    expect(await HistoryModel.find().lean()).toMatchObject([{ collectionId: _id, doc: { label: 'changed' } }])
  })

  it('cascades only the highest ranked collated match even with an excluded ID', async () => {
    const rows = [1, 2, 3].map((key) => ({ _id: new Types.ObjectId(), key, label: key === 3 ? 'other' : 'SHIP' }))
    await Parent.collection.insertMany(rows)
    await Child.collection.insertMany(rows.map(({ _id, key }) => ({ parent: _id, key })))
    await Leaf.collection.insertMany(rows.map(({ key }) => ({ childKey: key })))
    const removed = await Parent.findOneAndDelete({ label: 'ship' }, { collation: { locale: 'en', strength: 2 }, sort: { key: -1 } })
      .select({ _id: 0, key: 1 })
      .lean()
    expect(removed).toEqual({ key: 2 })
    expect(await Parent.distinct('key')).toEqual([1, 3])
    expect((await Child.distinct('key')).sort()).toEqual([1, 3])
    expect((await Leaf.distinct('childKey')).sort()).toEqual([1, 3])
    expect(jobs).toMatchObject([{ name: 'parent removed', payload: { oldDoc: { key: 2, label: 'SHIP' } } }])
    expect(await HistoryModel.find().lean()).toMatchObject([{ collectionId: rows[1]?._id, doc: { key: 2, label: 'SHIP' } }])
  })

  it('propagates a rejected nested hook before deleting the parent or publishing', async () => {
    const { _id } = await Parent.create({ key: 1 })
    await Child.collection.insertOne({ parent: _id, key: 11 })
    await HistoryModel.deleteMany({})
    jobs.length = 0
    cascade.mockRejectedValueOnce(new Error('cleanup failed'))
    await expect(Parent.findOneAndDelete({ key: 1 }).exec()).rejects.toThrow('cleanup failed')
    expect(await Parent.countDocuments({ _id })).toBe(1)
    expect(await Child.countDocuments({ parent: _id })).toBe(1)
    expect(jobs).toEqual([])
    expect(await HistoryModel.countDocuments()).toBe(0)
  })

  it('skips nested cleanup only for the explicitly ignored delete', async () => {
    await Child.collection.insertMany([{ key: 1 }, { key: 2 }])
    await Leaf.collection.insertMany([{ childKey: 1 }, { childKey: 2 }])
    await Child.deleteMany({ key: 1 }, { ignoreHook: true })
    expect(cascade).not.toHaveBeenCalled()
    await Child.deleteMany({ key: 2 })
    expect(cascade).toHaveBeenCalledOnce()
    expect(await Child.countDocuments()).toBe(0)
    expect(await Leaf.distinct('childKey')).toEqual([1])
    expect(jobs).toEqual([])
    expect(await HistoryModel.countDocuments()).toBe(0)
  })

  it('publishes a discriminator transition with both states', async () => {
    await Parent.collection.insertOne({ key: 1, __t: 'DraftWorkflow' })
    await Parent.findOneAndUpdate({ key: 1 }, { $set: { __t: 'LiveWorkflow', published: true } }, { overwriteDiscriminatorKey: true, returnDocument: 'after' })
    // Mongoose 6 and 7 strip the new subtype's field when casting through the base model.
    const stored = await Parent.findOne().lean().orFail()
    expect(stored).toMatchObject({ __t: 'LiveWorkflow' })
    expect(Reflect.get(stored, 'published')).toBe(isMongooseLessThan8 ? undefined : true)
    expect(jobs).toMatchObject([{ name: 'updated', payload: { oldDoc: { __t: 'DraftWorkflow' }, doc: { __t: 'LiveWorkflow' } } }])
    if (isMongooseLessThan8) expect(jobs[0]).not.toHaveProperty('payload.doc.published')
    else expect(jobs[0]).toHaveProperty('payload.doc.published', true)
    expect(await HistoryModel.find().lean()).toMatchObject([{ modelName: 'WorkflowParent', op: 'findOneAndUpdate' }])
  })

  it('tracks business-key upserts with request attribution and serialized before/after values', async () => {
    for (const label of ['a', 'b']) await Parent.findOneAndUpdate({ key: 1 }, { key: 1, label }, { upsert: true, returnDocument: 'after' })
    const id = (await Parent.findOne({ key: 1 }).orFail())._id
    expect(jobs).toMatchObject([
      { name: 'created', payload: { doc: { _id: String(id), label: 'a' } } },
      { name: 'updated', payload: { oldDoc: { label: 'a' }, doc: { _id: String(id), label: 'b' } } },
    ])
    expect(await HistoryModel.find().sort({ version: 1 }).lean()).toMatchObject([0, 1].map((version) => ({ collectionId: id, version, user: { id: 7 }, reason: 'sync' })))
  })

  it('leaves unordered imports to the explicit publisher and suppresses maintenance writes', async () => {
    await Parent.bulkWrite([{ insertOne: { document: { key: 1, label: 'a' } } }], { ordered: false })
    const doc = await Parent.findOne({ key: 1 }).lean().orFail()
    expect(jobs).toEqual([])
    patchEventEmitter.emit('created', { doc })
    await Parent.updateMany({ key: 1 }, { $set: { label: 'b' } }).setOptions({ ignoreHook: true })
    expect((await Parent.findById(doc._id).orFail()).label).toBe('b')
    expect(jobs).toMatchObject([{ name: 'created', payload: { doc: { label: 'a' } } }])
    expect(await HistoryModel.countDocuments()).toBe(0)
  })

  it('reports only changed rows when pulling IDs outside the allowed set', async () => {
    await Parent.collection.insertMany([
      { key: 1, ids: [1, 2] },
      { key: 2, ids: [2, 3] },
      { key: 3, ids: [1, 1] },
    ])
    const pull = () => Parent.updateMany({}, { $pull: { ids: { $nin: [1] } } })
    await pull()
    const rows = await Parent.find().sort({ key: 1 }).lean()
    expect(rows.map((row) => row.ids)).toEqual([[1], [], [1, 1]])
    await pull()
    expect(jobs).toHaveLength(2)
    const history = await HistoryModel.find().lean()
    expect(history).toHaveLength(2)
    for (const row of rows.slice(0, 2)) {
      const entry = history.find((h) => String(h.collectionId) === String(row._id))
      expect(entry?.patch).toContainEqual(expect.objectContaining({ op: 'remove', path: '/ids/1' }))
      expect(jobs).toContainEqual({
        name: 'updated',
        payload: expect.objectContaining({
          oldDoc: expect.objectContaining({ key: row.key, ids: row.key === 1 ? [1, 2] : [2, 3] }),
          doc: expect.objectContaining({ key: row.key, ids: row.ids }),
          patch: entry?.patch,
        }),
      })
    }
  })

  it('reports the stored scalar and every matching element in a mixed filtered update', async () => {
    const legs = [
      { code: ' A ', active: false },
      { code: 'B', active: false },
      { code: 'a', active: false },
    ]
    await Parent.collection.insertMany([
      { key: 1, week: 1, legs },
      { key: 2, week: 1, legs: [{ code: 'B', active: false }] },
    ])
    await Parent.updateMany({ week: 1 }, { $set: { week: 2, 'legs.$[leg].active': true } }, { arrayFilters: [{ 'leg.code': { $regex: /^\s*a\s*$/i }, 'leg.active': false }] })
    const stored = await Parent.find().sort({ key: 1 }).lean()
    expect(stored.map((row) => row.legs.map((leg) => leg.active))).toEqual([[true, false, true], [false]])
    expect(jobs).toHaveLength(2)
    const history = await HistoryModel.find().lean()
    expect(history).toHaveLength(2)
    for (const row of stored) {
      const entry = history.find((h) => String(h.collectionId) === String(row._id))
      const changed = entry?.patch
        ?.filter((p) => p.op === 'replace')
        .map((p) => p.path)
        .sort()
      expect(changed).toEqual(row.key === 1 ? ['/legs/0/active', '/legs/2/active', '/week'] : ['/week'])
      expect(jobs).toContainEqual({ name: 'updated', payload: expect.objectContaining({ oldDoc: expect.objectContaining({ week: 1 }), doc: expect.objectContaining({ key: row.key, week: 2, legs: JSON.parse(JSON.stringify(row.legs)) }), patch: entry?.patch }) })
    }
  })

  it('records just the modified document for a broad filtered updateOne and skips a no-op', async () => {
    await Parent.collection.insertMany([1, 2].map((key) => ({ key, legs: [{ code: 'B', active: false }] })))
    for (const code of ['A', 'B']) await Parent.updateOne({}, { $set: { 'legs.$[leg].active': true } }, { arrayFilters: [{ 'leg.code': code }] })
    const updated = await Parent.findOne({ 'legs.active': true }).orFail()
    expect(jobs).toMatchObject([{ name: 'updated', payload: { doc: { key: updated.key, legs: [{ active: true }] } } }])
    expect(await HistoryModel.find().lean()).toMatchObject([{ collectionId: updated._id, op: 'updateOne' }])
  })

  it('does not guess when multiple filtered candidates change without a returned ID', async () => {
    await Parent.collection.insertMany([1, 2].map((key) => ({ key, legs: [{ code: 'A', active: false }] })))
    competingWrite = () => Parent.collection.updateOne({ key: 1 }, { $set: { 'legs.0.active': true } })
    const result = await Parent.findOneAndUpdate({}, { $set: { 'legs.$[leg].active': true } }, { sort: { key: -1 }, arrayFilters: [{ 'leg.code': 'A' }] })
      .select({ key: 1, _id: 0 })
      .lean()
    expect(result).toEqual({ key: 2 })
    expect(await Parent.countDocuments({ 'legs.active': true })).toBe(2)
    expect(jobs).toEqual([])
    expect(await HistoryModel.countDocuments()).toBe(0)
  })

  it('keeps unrelated concurrent writes out of filtered history and handles a removed field', async () => {
    await Parent.collection.insertOne({ key: 1, label: 'old', week: 1, legs: [{ code: 'A', active: false }] })
    competingWrite = () => Parent.collection.updateOne({ key: 1 }, { $set: { label: 'other' } })
    await Parent.findOneAndUpdate({ key: 1 }, { $unset: { week: 1 }, $set: { 'legs.$[leg].active': true } }, { arrayFilters: [{ 'leg.code': 'A' }] })
    expect(await Parent.findOne().lean()).toMatchObject({ label: 'other', legs: [{ active: true }] })
    const entry = await HistoryModel.findOne().lean().orFail()
    expect(entry.patch?.map((p) => p.path).sort()).toEqual(['/legs/0/active', '/legs/0/active', '/week', '/week'])
    expect(jobs).toMatchObject([{ payload: { doc: { label: 'old', legs: [{ active: true }] } } }])
  })

  it('reads across batches and skips a document deleted by a competing write', async () => {
    await Parent.collection.insertMany(Array.from({ length: 501 }, (_, key) => ({ key, legs: [{ code: key === 500 ? 'A' : 'B', active: false }] })))
    competingWrite = () => Parent.collection.deleteOne({ key: 0 })
    const result = await Parent.findOneAndUpdate({}, { $set: { 'legs.$[leg].active': true } }, { sort: { key: -1 }, arrayFilters: [{ 'leg.code': 'A' }] })
      .select({ key: 1, _id: 0 })
      .lean()
    expect(result).toEqual({ key: 500 })
    expect(jobs).toMatchObject([{ payload: { doc: { key: 500, legs: [{ active: true }] } } }])
    expect(await HistoryModel.countDocuments()).toBe(1)
  })
})
