import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { model, Schema, Types } from 'mongoose'
import { patchEventEmitter, patchHistoryPlugin } from '../src/index'
import { HistoryModel } from '../src/model'
import server from './mongo/server'

describe('mixed delete cascades', () => {
  const db = server('mixed-delete')
  const jobs: unknown[] = []
  const enqueue = (payload: object) => jobs.push(Object.assign(payload, { jobName: 'removed' }))
  const row = new Schema({ parent: Schema.Types.ObjectId, route: Schema.Types.ObjectId })
  row.plugin(patchHistoryPlugin, { eventDeleted: 'removed' })
  const Row = model('CascadeRow', row)
  const removeRows = vi.fn(async (docs: { _id: Types.ObjectId }[]) => {
    await Row.deleteMany({ route: { $in: docs.map((d) => d._id) } }, { ignoreHook: true }).exec()
  })
  const route = new Schema({ parent: Schema.Types.ObjectId, links: [Number], paths: { type: [String], select: false } })
  route.plugin(patchHistoryPlugin, { eventDeleted: 'removed', preDelete: removeRows })
  const Route = model('CascadeRoute', route)
  const Sale = model('CascadeSale', new Schema({ freightId: Number }))
  type FreightRow = { purchase: number; id: number }
  const freight = new Schema<FreightRow>({ purchase: Number, id: Number })
  const removeSales = vi.fn(async (docs: { id: number }[]) => {
    await Sale.deleteMany({ freightId: { $in: docs.map((d) => d.id) } }).exec()
  })
  freight.plugin(patchHistoryPlugin<FreightRow>, { patchHistoryDisabled: true, preDelete: removeSales })
  const Freight = model('CascadeFreight', freight)
  const group = new Schema({ parent: Schema.Types.ObjectId })
  group.plugin(patchHistoryPlugin, { eventDeleted: 'removed' })
  const Group = model('CascadeGroup', group)
  type ParentRow = { refId: number; owner: number }
  const parent = new Schema<ParentRow>({ refId: Number, owner: Number })
  parent.plugin(patchHistoryPlugin<ParentRow>, {
    eventDeleted: 'removed',
    preDelete: async (docs: { _id: Types.ObjectId; refId: number }[]) => {
      const filter = { parent: { $in: docs.map((d) => d._id) } }
      await Row.deleteMany(filter, { ignoreHook: true }).exec()
      await Route.deleteMany(filter, { ignoreHook: true }).exec()
      await Freight.deleteMany({ purchase: { $in: docs.map((d) => d.refId) } }).exec()
      await Group.deleteMany(filter).exec()
    },
  })
  const Parent = model('CascadeParent', parent)

  const readGuard = vi.fn(async () => {})
  const guarded = new Schema({ key: Number })
  guarded.pre('find', async () => {
    await readGuard()
  })
  guarded.plugin(patchHistoryPlugin, { patchHistoryDisabled: true })
  const Guarded = model('CascadeGuarded', guarded)

  const seed = async (refId: number, owner: number) => {
    const { insertedId: parent } = await Parent.collection.insertOne({ refId, owner })
    const { insertedId: route } = await Route.collection.insertOne({ parent, links: [refId], paths: ['hidden'] })
    await Row.collection.insertOne({ parent, route })
    await Group.collection.insertOne({ parent })
    await Freight.collection.insertOne({ purchase: refId, id: refId + 100 })
    await Sale.collection.insertOne({ freightId: refId + 100 })
    return { parent, route }
  }
  beforeAll(async () => {
    await db.create()
    patchEventEmitter.on('removed', enqueue)
  })
  afterAll(async () => {
    patchEventEmitter.off('removed', enqueue)
    await db.destroy()
  })
  beforeEach(async () => {
    jobs.length = 0
    await Promise.all([Parent, Route, Row, Group, Freight, Sale, Guarded, HistoryModel].map((m) => m.collection.deleteMany({})))
  })

  it.each(['single', 'batch'])('keeps database IDs and business keys separate for a %s cascade', async (mode) => {
    const first = await seed(10, 1)
    const second = await seed(20, 1)
    const untouched = await seed(30, 2)
    const deleted = mode === 'single' ? [first] : [first, second]
    if (mode === 'single') expect((await Parent.findOneAndDelete({ refId: 10 }).exec())?._id).toEqual(first.parent)
    else expect((await Parent.deleteMany({ owner: 1 }).exec()).deletedCount).toBe(2)
    expect(removeRows).not.toHaveBeenCalled()
    expect(removeSales).toHaveBeenCalledOnce()
    const keep = mode === 'single' ? [second, untouched] : [untouched]
    const ids = keep.map((d) => String(d.parent)).sort()
    expect((await Parent.distinct('_id')).map(String).sort()).toEqual(ids)
    for (const collection of [Route.collection, Row.collection, Group.collection]) {
      expect((await collection.find().toArray()).map((d) => String(d.parent)).sort()).toEqual(ids)
    }
    const sales = mode === 'single' ? [120, 130] : [130]
    expect((await Freight.distinct('id')).sort()).toEqual(sales)
    expect((await Sale.distinct('freightId')).sort()).toEqual(sales)
    const queued = JSON.parse(JSON.stringify(jobs))
    expect(queued).toHaveLength(deleted.length * 2)
    for (const { parent } of deleted) {
      expect(queued).toContainEqual({ jobName: 'removed', oldDoc: expect.objectContaining({ parent: String(parent) }) })
      expect(queued).toContainEqual({ jobName: 'removed', oldDoc: expect.objectContaining({ _id: String(parent), owner: 1 }) })
    }
    const history = await HistoryModel.find().lean()
    expect(history.map((h) => h.modelName).sort()).toEqual([...deleted.map(() => 'CascadeGroup'), ...deleted.map(() => 'CascadeParent')])
    for (const h of history) expect(h.doc).not.toHaveProperty('jobName')
  })

  it('keeps hidden arrays out of route cleanup and queued snapshots while bypassing row hooks', async () => {
    const { route, parent } = await seed(10, 1)
    const other = await seed(20, 2)
    const result = await Route.deleteMany({ $or: [{ links: 10 }, { links: 11 }] }).exec()
    expect(result.deletedCount).toBe(1)
    expect(removeRows).toHaveBeenCalledExactlyOnceWith([{ _id: route, parent, links: [10] }])
    expect(await Row.distinct('route')).toEqual([other.route])
    expect(jobs).toEqual([{ jobName: 'removed', oldDoc: { _id: route, parent, links: [10] } }])
    expect(await HistoryModel.countDocuments()).toBe(1)
    expect((await HistoryModel.findOne().lean().orFail()).doc).not.toHaveProperty('paths')
  })

  it('preserves earlier nontransactional cleanup but stops later branches on a nested veto', async () => {
    await seed(10, 1)
    const error = new Error('blocked')
    removeSales.mockRejectedValueOnce(error)
    await expect(Parent.findOneAndDelete({ refId: 10 }).exec()).rejects.toBe(error)
    for (const m of [Row, Route]) expect(await m.collection.countDocuments()).toBe(0)
    for (const m of [Parent, Freight, Sale, Group]) expect(await m.collection.countDocuments()).toBe(1)
    expect(jobs).toEqual([])
    expect(await HistoryModel.countDocuments()).toBe(0)
  })

  it('releases a cascade-only snapshot after awaiting the nested delete', async () => {
    await seed(10, 1)
    const query = Freight.deleteMany({ purchase: 10 })
    await query.exec()
    expect(removeSales).toHaveBeenCalledOnce()
    expect(await Sale.countDocuments()).toBe(0)
    expect(query).not.toHaveProperty('_context.deletedDocs')
    expect(jobs).toEqual([])
    expect(await HistoryModel.countDocuments()).toBe(0)
  })

  it('honors a rejected internal find even when history and events are disabled', async () => {
    await Guarded.collection.insertOne({ key: 1 })
    const failure = new Error('read blocked')
    readGuard.mockRejectedValueOnce(failure)
    await expect(Guarded.deleteMany({ key: 1 }).exec()).rejects.toBe(failure)
    expect(readGuard).toHaveBeenCalledOnce()
    expect(await Guarded.countDocuments()).toBe(1)
  })

  it('returns chunk counts without launching cascades for ignored maintenance deletes', async () => {
    const parents = Array.from({ length: 1001 }, () => new Types.ObjectId())
    await Route.collection.insertMany(parents.map((parent) => ({ parent })))
    await Row.collection.insertOne({ parent: parents[0] })
    const counts = []
    for (const ids of [parents.slice(0, 1000), parents.slice(1000)]) {
      const result = await Route.deleteMany({ parent: { $in: ids } }, { ignoreHook: true }).exec()
      counts.push(result.deletedCount)
    }
    expect(counts).toEqual([1000, 1])
    expect(removeRows).not.toHaveBeenCalled()
    expect(await Row.countDocuments()).toBe(1)
    expect(jobs).toEqual([])
    expect(await HistoryModel.countDocuments()).toBe(0)
  })
})
