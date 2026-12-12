import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { model, Schema } from 'mongoose'
import em from '../src/em'
import { patchHistoryPlugin } from '../src/index'
import { HistoryModel } from '../src/model'
import { isMongooseLessThan8 } from '../src/version'
import server from './mongo/server'

vi.mock('../src/em', () => ({ default: { emit: vi.fn() } }))

describe('zero-match update history', () => {
  const instance = server('zero-match')
  const schema = new Schema({ sku: { type: String, unique: true }, n: Number, matchedCount: Number })
  schema.plugin(patchHistoryPlugin, { eventUpdated: 'updated', eventCreated: 'created' })
  let removeFirst = false
  let competingUpdate: { n: number } | undefined
  schema.pre(['updateOne', 'updateMany', 'replaceOne', 'findOneAndUpdate', 'findOneAndReplace'], async function () {
    if (removeFirst) await this.model.collection.deleteOne({ sku: 'A' })
    if (competingUpdate) await this.model.collection.updateOne({ sku: 'A' }, { $set: competingUpdate })
  })
  const Item = model('OutcomeItem', schema)
  const changes = () => HistoryModel.find({ op: { $ne: 'create' } }).lean()

  beforeAll(() => instance.create())
  afterAll(() => instance.destroy())
  beforeEach(async () => {
    removeFirst = false
    competingUpdate = undefined
    await Item.collection.deleteMany({})
    await HistoryModel.deleteMany({})
    await Item.create({ sku: 'A', n: 0, matchedCount: 0 })
    await Item.create({ sku: 'B', n: 0 })
    vi.mocked(em.emit).mockClear()
  })

  it.each(['updateOne', 'updateMany', 'replaceOne', 'findOneAndUpdate', 'findOneAndReplace'] as const)('skips stale snapshots when %s loses its predicate', async (method) => {
    competingUpdate = { n: 5 }
    const filter = { sku: 'A', n: 0 }
    const update = { sku: 'A', n: 1 }
    const operations = {
      updateOne: () => Item.updateOne(filter, update).exec(),
      updateMany: () => Item.updateMany(filter, update).exec(),
      replaceOne: () => Item.replaceOne(filter, update).exec(),
      findOneAndUpdate: () => Item.findOneAndUpdate(filter, update).exec(),
      findOneAndReplace: () => Item.findOneAndReplace(filter, update).exec(),
    }
    const result = await operations[method]()
    if (method.startsWith('find')) expect(result).toBeNull()
    else expect(result).toMatchObject({ matchedCount: 0 })
    expect((await Item.findOne({ sku: 'A' }).orFail()).n).toBe(5)
    expect(await changes()).toEqual([])
    expect(em.emit).not.toHaveBeenCalled()
  })

  it.each([false, true])('respects the raw find-and-modify result (lost predicate=%s)', async (lost) => {
    if (lost) competingUpdate = { n: 5 }
    const options = isMongooseLessThan8 ? { rawResult: true } : { includeResultMetadata: true }
    const result = await Item.findOneAndUpdate({ sku: 'A', n: 0 }, { $inc: { n: 1 } }, options)
    expect(result).toMatchObject({ value: lost ? null : expect.objectContaining({ sku: 'A' }) })
    expect(await changes()).toHaveLength(lost ? 0 : 1)
    expect(em.emit).toHaveBeenCalledTimes(lost ? 0 : 1)
  })

  it.each(['updateOne', 'replaceOne', 'findOneAndUpdate', 'findOneAndReplace'] as const)('follows the actual %s target after a competitor changes eligibility', async (method) => {
    competingUpdate = { n: 5 }
    const filter = { n: 0 }
    const update = { sku: 'B', n: 1 }
    const operations = {
      updateOne: () => Item.updateOne(filter, update).exec(),
      replaceOne: () => Item.replaceOne(filter, update).exec(),
      findOneAndUpdate: () => Item.findOneAndUpdate(filter, update).exec(),
      findOneAndReplace: () => Item.findOneAndReplace(filter, update).exec(),
    }
    await operations[method]()
    const target = await Item.findOne({ sku: 'B', n: 1 }).orFail()
    expect(await changes()).toMatchObject([{ collectionId: target._id, version: 1 }])
    expect(em.emit).toHaveBeenCalledExactlyOnceWith('updated', expect.objectContaining({ oldDoc: expect.objectContaining({ sku: 'B', n: 0 }), doc: expect.objectContaining({ sku: 'B', n: 1 }) }))
  })

  it.each([true, false])('resolves a sorted raw result with projected ID excluded=%s', async (exclude) => {
    const options = isMongooseLessThan8 ? { rawResult: true } : { includeResultMetadata: true }
    const result = await Item.findOneAndUpdate({}, { $inc: { n: 1 } }, { ...options, sort: { sku: -1 } }).select({ _id: exclude ? 0 : 1, sku: 1 })
    expect(Boolean((result as unknown as { value: { _id?: unknown } }).value._id)).toBe(!exclude)
    const target = await Item.findOne({ sku: 'B', n: 1 }).orFail()
    expect(await changes()).toMatchObject([{ collectionId: target._id }])
    expect(em.emit).toHaveBeenCalledOnce()
  })

  it('skips a broad no-op even when another candidate differs', async () => {
    await Item.collection.updateOne({ sku: 'B' }, { $set: { n: 2 } })
    const result = await Item.updateOne({ n: { $in: [0, 2] } }, { $set: { n: 0 } })
    expect(result.modifiedCount).toBe(0)
    expect(await changes()).toEqual([])
    expect(em.emit).not.toHaveBeenCalled()
  })

  it('does not guess when a concurrent writer makes both rows look like the target', async () => {
    competingUpdate = { n: 1 }
    await Item.updateOne({ n: 0 }, { $set: { n: 1 } })
    expect(await Item.countDocuments({ n: 1 })).toBe(2)
    expect(await changes()).toEqual([])
    expect(em.emit).not.toHaveBeenCalled()
  })

  it('ignores a candidate removed before the native update', async () => {
    removeFirst = true
    await Item.updateOne({}, { $inc: { n: 1 } })
    const target = await Item.findOne({ sku: 'B', n: 1 }).orFail()
    expect(await changes()).toMatchObject([{ collectionId: target._id }])
    expect(em.emit).toHaveBeenCalledOnce()
  })

  it('records a returned document even if it has a matchedCount field of zero', async () => {
    await Item.findOneAndUpdate({ sku: 'A' }, { $inc: { n: 1 } })
    expect(await changes()).toHaveLength(1)
    expect(em.emit).toHaveBeenCalledOnce()
  })
})
