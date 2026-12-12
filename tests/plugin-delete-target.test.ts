import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { model, Schema } from 'mongoose'
import { patchEventEmitter, patchHistoryPlugin } from '../src/index'
import { HistoryModel } from '../src/model'
import { isMongooseLessThan8 } from '../src/version'
import server from './mongo/server'

describe('delete target', () => {
  const db = server('delete-target')
  const event = vi.fn()
  const preDelete = vi.fn(async () => {})
  const schema = new Schema({ label: String, rank: Number, deletedCount: Number })
  let stripCount = false
  schema.post('deleteMany', (result) => {
    if (stripCount) Reflect.deleteProperty(result, 'deletedCount')
  })
  schema.plugin(patchHistoryPlugin, { eventDeleted: 'gone', preDelete })
  let compete = false
  schema.pre(['findOneAndDelete', 'deleteMany', 'deleteOne'], async function () {
    if (compete) await this.model.collection.updateOne({ rank: 1 }, { $set: { label: 'moved' } })
  })
  const Item = model('DeleteTarget', schema)
  beforeAll(async () => {
    await db.create()
    patchEventEmitter.on('gone', event)
  })
  afterAll(async () => {
    patchEventEmitter.off('gone', event)
    await db.destroy()
  })
  beforeEach(async () => {
    stripCount = false
    compete = false
    await Item.collection.deleteMany({})
    await HistoryModel.deleteMany({})
    await Item.collection.insertMany([
      { label: 'A', rank: 1, deletedCount: 0 },
      { label: 'a', rank: 2 },
    ])
  })
  it.each(['deleteOne', 'deleteMany', 'findOneAndDelete'] as const)('suppresses phantom history if %s loses its only match', async (method) => {
    compete = true
    const filter = { rank: 1, label: 'A' }
    const writes = { deleteOne: () => Item.deleteOne(filter).exec(), deleteMany: () => Item.deleteMany(filter).exec(), findOneAndDelete: () => Item.findOneAndDelete(filter).exec() }
    await writes[method]()
    expect(preDelete).toHaveBeenCalledOnce()
    expect(await Item.countDocuments()).toBe(2)
    expect(event).not.toHaveBeenCalled()
    expect(await HistoryModel.countDocuments()).toBe(0)
  })
  it.each([true, false])('uses the actual returned document when the first candidate loses eligibility (lean=%s)', async (lean) => {
    compete = true
    const removed = await Item.findOneAndDelete({ label: 'A' }, { sort: { rank: 1 }, collation: { locale: 'en', strength: 2 } })
      .lean(lean)
      .orFail()
    expect(removed.rank).toBe(2)
    expect(event).toHaveBeenCalledExactlyOnceWith({ oldDoc: expect.objectContaining({ rank: 2 }) })
    expect(await HistoryModel.find().lean()).toMatchObject([{ collectionId: removed._id, doc: { rank: 2 } }])
  })
  it('skips a projected replacement when the original target survives', async () => {
    compete = true
    const removed = await Item.findOneAndDelete({ label: 'A' }, { sort: { rank: 1 }, collation: { locale: 'en', strength: 2 } })
      .select({ rank: 1, _id: 1 })
      .lean()
      .orFail()
    expect(removed.rank).toBe(2)
    expect(event).not.toHaveBeenCalled()
    expect(await HistoryModel.countDocuments()).toBe(0)
  })
  it('retains confirmed deletes when earlier middleware removes the count', async () => {
    stripCount = true
    await Item.deleteMany({ rank: 1 })
    expect(await Item.countDocuments({ rank: 1 })).toBe(0)
    expect(event).toHaveBeenCalledExactlyOnceWith({ oldDoc: expect.objectContaining({ rank: 1 }) })
    expect(await HistoryModel.countDocuments()).toBe(1)
  })
  it('avoids attributing a partial batch to all original matches', async () => {
    compete = true
    const result = await Item.deleteMany({ label: 'A' }, { collation: { locale: 'en', strength: 2 } })
    expect(result.deletedCount).toBe(1)
    expect(event).not.toHaveBeenCalled()
    expect(await HistoryModel.countDocuments()).toBe(0)
  })
  it('reads an uncommitted candidate in the delete session with the requested hint', async () => {
    const session = await Item.startSession()
    try {
      session.startTransaction()
      const { insertedId } = await Item.collection.insertOne({ label: 'private', rank: 3 }, { session })
      const result = await Item.deleteOne({ _id: insertedId }, { session, hint: { _id: 1 }, ignorePatchHistory: true })
      expect(result.deletedCount).toBe(1)
      expect(preDelete).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ rank: 3 })])
      expect(event).toHaveBeenCalledExactlyOnceWith({ oldDoc: expect.objectContaining({ rank: 3 }) })
      await session.abortTransaction()
    } finally {
      await session.endSession()
    }
  })

  it('passes the entire collated batch to preDelete', async () => {
    await Item.deleteMany({ label: 'a' }, { collation: { locale: 'en', strength: 2 } })
    expect(preDelete).toHaveBeenCalledExactlyOnceWith(expect.arrayContaining([expect.objectContaining({ rank: 1 }), expect.objectContaining({ rank: 2 })]))
    expect(event).toHaveBeenCalledTimes(2)
    expect(await HistoryModel.countDocuments()).toBe(2)
  })
  it.each([true, false])('distinguishes a document field named deletedCount from a delete result (raw=%s)', async (raw) => {
    const options = raw ? (isMongooseLessThan8 ? { rawResult: true } : { includeResultMetadata: true }) : {}
    await Item.findOneAndDelete({ rank: 1 }, options)
    expect(event).toHaveBeenCalledExactlyOnceWith({ oldDoc: expect.objectContaining({ rank: 1, deletedCount: 0 }) })
  })
})
