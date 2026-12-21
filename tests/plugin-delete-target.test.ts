import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { connection, model, Schema, Types } from 'mongoose'
import { patchEventEmitter, patchHistoryPlugin, withPatchTransaction } from '../src/index'
import { HistoryModel } from '../src/model'
import { isMongooseLessThan8 } from '../src/version'
import server from './mongo/server'

describe('delete target', () => {
  const db = server('delete-target')
  const event = vi.fn()
  const onError = vi.fn()
  const preDelete = vi.fn(async () => {})
  const schema = new Schema({ label: String, rank: Number, deletedCount: Number, tags: [String], value: String })
  let stripCount = false
  schema.post('deleteMany', (result) => {
    if (stripCount) Reflect.deleteProperty(result, 'deletedCount')
  })
  schema.plugin(patchHistoryPlugin, { eventDeleted: 'gone', preDelete, onError })
  let compete = false
  let late = false
  schema.pre(['findOneAndDelete', 'deleteMany', 'deleteOne'], async function () {
    if (late) await this.model.collection.insertOne({ rank: 3, label: compete ? 'A' : 'late' })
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
    late = false
    compete = false
    await Item.collection.deleteMany({})
    await HistoryModel.deleteMany({})
    await Item.collection.insertMany([
      { label: 'A', rank: 1, deletedCount: 0 },
      { label: 'a', rank: 2 },
    ])
  })
  it.each(['deleteMany', 'deleteOne', 'findOneAndDelete'] as const)('releases snapshots on a retained %s query after recording', async (method) => {
    const query = { deleteMany: () => Item.deleteMany({}), deleteOne: () => Item.deleteOne({}), findOneAndDelete: () => Item.findOneAndDelete({}) }[method]()
    await query.exec()
    expect(query).not.toHaveProperty('_context.deletedDocs')
    const count = method === 'deleteMany' ? 2 : 1
    expect(event).toHaveBeenCalledTimes(count)
    expect(await HistoryModel.countDocuments()).toBe(count)
  })

  it('releases the original snapshot when preDelete vetoes a write', async () => {
    const veto = new Error('veto')
    preDelete.mockRejectedValueOnce(veto)
    const query = Item.deleteMany({})
    await expect(query.exec()).rejects.toBe(veto)
    expect(query).not.toHaveProperty('_context.deletedDocs')
    expect(await Item.countDocuments()).toBe(2)
    expect(event).not.toHaveBeenCalled()
  })

  it('releases snapshots without replacing a failed database write', async () => {
    const failure = new Error('delete failed')
    vi.spyOn(Item.collection, 'deleteMany').mockImplementationOnce(() => {
      throw failure
    })
    const query = Item.deleteMany({})
    await expect(query.exec()).rejects.toBe(failure)
    expect(preDelete).toHaveBeenCalledOnce()
    expect(query).not.toHaveProperty('_context.deletedDocs')
    expect(event).not.toHaveBeenCalled()
  })

  it.each([true, false])('releases snapshots before a transaction settles (commit=%s)', async (commit) => {
    const abort = new Error('rollback')
    const run = withPatchTransaction(connection, async (session) => {
      const query = Item.deleteMany({ rank: 1 }, { session })
      await query.exec()
      expect(query).not.toHaveProperty('_context.deletedDocs')
      expect(event).not.toHaveBeenCalled()
      if (!commit) throw abort
    })
    if (commit) {
      await run
      expect(event).toHaveBeenCalledExactlyOnceWith({ oldDoc: expect.objectContaining({ label: 'A' }) })
    } else {
      await expect(run).rejects.toBe(abort)
      expect(event).not.toHaveBeenCalled()
    }
    expect(await HistoryModel.countDocuments()).toBe(commit ? 1 : 0)
    expect(await Item.countDocuments()).toBe(commit ? 1 : 2)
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
  for (const lean of [true, false]) {
    it.each([true, false])(`records the final stored fields when the same ID changes after preDelete (lean=${lean}, metadata=%s)`, async (metadata) => {
      await Item.collection.updateOne({ rank: 1 }, { $set: { value: 'business value' } })
      compete = true
      const options = metadata ? (isMongooseLessThan8 ? { rawResult: true } : { includeResultMetadata: true }) : {}
      const result = await Item.findOneAndDelete({ rank: 1 }, options).lean(lean)
      const removed = metadata ? Reflect.get(result as object, 'value') : result
      expect(removed).toMatchObject({ label: 'moved', value: 'business value' })
      expect(preDelete).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ label: 'A' })])
      const oldDoc = { _id: removed._id, label: 'moved', rank: 1, deletedCount: 0, value: 'business value' }
      expect(event).toHaveBeenCalledExactlyOnceWith({ oldDoc })
      const entry = await HistoryModel.collection.findOne({ collectionId: removed._id })
      expect(entry?.doc).toStrictEqual(oldDoc)
    })
  }

  it('keeps stored fields separate from hydration defaults and caller transforms', async () => {
    const removed = await Item.findOneAndDelete({ rank: 1 })
      .transform((doc) => {
        if (doc instanceof Item) doc.label = 'caller'
        return doc
      })
      .orFail()
    expect(removed.tags).toEqual([])
    const oldDoc = { _id: removed._id, label: 'A', rank: 1, deletedCount: 0 }
    expect(event).toHaveBeenCalledExactlyOnceWith({ oldDoc })
    expect((await HistoryModel.collection.findOne({ collectionId: removed._id }))?.doc).toStrictEqual(oldDoc)
  })

  it('records a full result that first matched after the pre-read without running preDelete late', async () => {
    late = true
    const removed = await Item.findOneAndDelete({ rank: 3 }).lean().orFail()
    expect(preDelete).not.toHaveBeenCalled()
    expect(event).toHaveBeenCalledExactlyOnceWith({ oldDoc: removed })
    expect(await HistoryModel.find().lean()).toMatchObject([{ collectionId: removed._id, doc: { label: 'late' } }])
  })

  it('never attributes an ID-excluded replacement to the survivor', async () => {
    compete = true
    const removed = await Item.findOneAndDelete({ label: 'A' }, { sort: { rank: 1 }, collation: { locale: 'en', strength: 2 } })
      .select({ _id: 0, rank: 1 })
      .lean()
      .orFail()
    expect(removed).toEqual({ rank: 2 })
    expect(preDelete).toHaveBeenCalledOnce()
    expect(event).not.toHaveBeenCalled()
    expect(await HistoryModel.countDocuments()).toBe(0)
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
  it('keeps the lean result separate from listeners and preserves BSON values', async () => {
    const price = Types.Decimal128.fromString('1.25')
    await Item.collection.updateOne({ rank: 1 }, { $set: { price } })
    event.mockImplementationOnce(({ oldDoc }) => {
      oldDoc.label = 'listener'
    })
    const removed = await Item.findOneAndDelete({ rank: 1 }).lean().orFail()
    expect(removed.label).toBe('A')
    const row = await HistoryModel.collection.findOne({ collectionId: removed._id })
    expect(row?.doc).toMatchObject({ price, label: 'A' })
  })

  it('keeps schema-hidden fields private without losing concurrent changes', async () => {
    const hidden = new Schema({ rank: Number, label: String, secret: { type: String, select: false } })
    hidden.plugin(patchHistoryPlugin, {
      eventDeleted: 'gone',
      preDelete: async () => {
        await Hidden.collection.updateOne({ rank: 1 }, { $set: { label: 'updated' } })
      },
    })
    const Hidden = model('HiddenDelete', hidden)
    const { insertedId } = await Hidden.collection.insertOne({ rank: 1, label: 'old', secret: 'private' })
    await Hidden.findByIdAndDelete(insertedId)
    expect(event).toHaveBeenCalledExactlyOnceWith({ oldDoc: { _id: insertedId, rank: 1, label: 'updated' } })
  })

  it('reports a failed survivor check without changing a completed delete into a rejection', async () => {
    const failure = new Error('verification failed')
    vi.spyOn(Item, 'exists').mockImplementationOnce(() => {
      throw failure
    })
    const removed = await Item.findOneAndDelete({ rank: 1 }).select({ _id: 0, rank: 1 }).lean().orFail()
    expect(removed).toEqual({ rank: 1 })
    expect(onError).toHaveBeenCalledWith(failure)
    expect(event).not.toHaveBeenCalled()
    expect(await HistoryModel.countDocuments()).toBe(0)
  })

  it('checks a projected delete in the same transaction', async () => {
    const session = await Item.startSession()
    try {
      session.startTransaction()
      await Item.findOneAndDelete({ rank: 1 }, { session, ignorePatchHistory: true }).select({ _id: 0, rank: 1 }).lean().orFail()
      expect(event).toHaveBeenCalledExactlyOnceWith({ oldDoc: expect.objectContaining({ label: 'A' }) })
      await session.abortTransaction()
    } finally {
      await session.endSession()
    }
  })

  it.each(['deleteOne', 'deleteMany'] as const)('does not log a surviving candidate after an equal-count %s substitution', async (method) => {
    compete = true
    late = true
    const result = await Item[method]({ label: 'A' })
    expect(result.deletedCount).toBe(1)
    expect(await Item.distinct('rank')).toEqual([1, 2])
    expect(preDelete).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ rank: 1 })])
    expect(event).not.toHaveBeenCalled()
    expect(await HistoryModel.countDocuments()).toBe(0)
  })

  it('avoids a verification read for an exact ID delete or an unfiltered batch', async () => {
    const doc = await Item.findOne({ rank: 1 }).lean().orFail()
    const exists = vi.spyOn(Item, 'exists')
    await Item.deleteOne({ _id: doc._id })
    await Item.deleteMany({})
    expect(exists).not.toHaveBeenCalled()
    expect(event).toHaveBeenCalledTimes(2)
  })

  it('suppresses incomplete batch history when a late insert raises the deletion count', async () => {
    late = true
    const query = Item.deleteMany({})
    const result = await query.exec()
    expect(query).not.toHaveProperty('_context.deletedDocs')
    expect(result.deletedCount).toBe(3)
    expect(preDelete).toHaveBeenCalledExactlyOnceWith(expect.arrayContaining([expect.objectContaining({ rank: 1 }), expect.objectContaining({ rank: 2 })]))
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
