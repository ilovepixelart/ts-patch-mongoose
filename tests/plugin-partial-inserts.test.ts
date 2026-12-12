import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import mongoose from 'mongoose'
import { patchEventEmitter, patchHistoryPlugin } from '../src/index'
import { HistoryModel } from '../src/model'
import server from './mongo/server'

describe('insertMany and bulkWrite outcomes', () => {
  const db = server('partial-inserts')
  const event = vi.fn()
  const onError = vi.fn()
  const schema = new mongoose.Schema({ sku: { type: String, required: true, unique: true } })
  schema.plugin(patchHistoryPlugin, { eventCreated: 'inserted', onError })
  const Item = mongoose.model('InsertOutcome', schema)
  beforeAll(async () => {
    await db.create()
    patchEventEmitter.on('inserted', event)
  })
  afterAll(async () => {
    patchEventEmitter.off('inserted', event)
    await db.destroy()
  })
  beforeEach(async () => {
    await Item.collection.deleteMany({})
    await HistoryModel.deleteMany({})
    await Item.collection.insertOne({ sku: 'duplicate' })
  })
  const input = () => ['first', 'duplicate', 'last'].map((sku) => ({ sku }))
  const stored = async () => (await Item.collection.find({}).sort({ sku: 1 }).toArray()).map((row) => row.sku)
  for (const ordered of [true, false]) {
    it.each([true, false])(`records only stored rows from rejected inserts (ordered=${ordered}, lean=%s)`, async (lean) => {
      const expected = ordered ? ['first'] : ['first', 'last']
      await expect(Item.insertMany(input(), { ordered, lean })).rejects.toMatchObject({ code: 11000, result: { insertedCount: expected.length }, insertedDocs: expected.map((sku) => expect.objectContaining({ sku })) })
      expect(await stored()).toEqual(['duplicate', ...expected])
      const ids = (
        await Item.collection
          .find({ sku: { $ne: 'duplicate' } })
          .sort({ sku: 1 })
          .toArray()
      ).map((row) => String(row._id))
      expect(event.mock.calls.map(([{ doc }]) => [doc.sku, String(doc._id)])).toEqual(expected.map((sku, i) => [sku, ids[i]]))
      const rows = await HistoryModel.find().sort({ _id: 1 }).lean()
      expect(rows.map((row) => [row.op, String(row.collectionId), (row.doc as { sku: string }).sku])).toEqual(expected.map((sku, i) => ['create', ids[i], sku]))
      expect(onError).not.toHaveBeenCalled()
    })
    it.each([true, false])(`does not publish reported successes when the transaction aborts (ordered=${ordered}, lean=%s)`, async (lean) => {
      const session = await Item.startSession()
      try {
        session.startTransaction()
        await expect(Item.insertMany(input(), { ordered, session, lean })).rejects.toMatchObject({ code: 11000, result: { insertedCount: 1 }, insertedDocs: expect.arrayContaining([expect.objectContaining({ sku: 'first' })]) })
        await session.abortTransaction()
      } finally {
        await session.endSession()
      }
      expect(await stored()).toEqual(['duplicate'])
      expect(event).not.toHaveBeenCalled()
      expect(await HistoryModel.countDocuments()).toBe(0)
    })
  }
  it('preserves the original write error when verification fails', async () => {
    const failure = new Error('lookup failed')
    const find = vi.spyOn(Item.collection, 'find').mockImplementationOnce(() => {
      throw failure
    })
    try {
      await expect(Item.insertMany(input())).rejects.toMatchObject({ code: 11000 })
      expect(onError).toHaveBeenCalledWith(failure)
      expect(event).not.toHaveBeenCalled()
      expect(await HistoryModel.countDocuments()).toBe(0)
    } finally {
      find.mockRestore()
    }
  })
  it('does no verification for a rejected first row or a successful batch', async () => {
    const find = vi.spyOn(Item.collection, 'find')
    try {
      await expect(Item.insertMany([{ sku: 'duplicate' }, { sku: 'later' }])).rejects.toMatchObject({ code: 11000 })
      await Item.insertMany([{ sku: 'accepted' }])
      expect(find).not.toHaveBeenCalled()
      expect(event).toHaveBeenCalledTimes(1)
    } finally {
      find.mockRestore()
    }
  })
  it('cannot reconstruct intermediate writes to the same key from bulk snapshots', async () => {
    const result = await Item.bulkWrite([{ updateOne: { filter: { sku: 'duplicate' }, update: { $set: { sku: 'temporary' } } } }, { updateOne: { filter: { sku: 'temporary' }, update: { $set: { sku: 'duplicate' } } } }])
    expect(result.modifiedCount).toBe(2)
    expect(await Item.distinct('sku')).toEqual(['duplicate'])
    expect(await HistoryModel.countDocuments()).toBe(0)
  })
  it('leaves mixed unordered bulk successes untracked after a duplicate', async () => {
    await Item.collection.insertOne({ sku: 'independent' })
    await expect(Item.bulkWrite([{ insertOne: { document: { sku: 'duplicate' } } }, { insertOne: { document: { sku: 'accepted' } } }, { updateOne: { filter: { sku: 'independent' }, update: { $set: { sku: 'renamed' } } } }], { ordered: false })).rejects.toMatchObject({ code: 11000 })
    expect((await Item.distinct('sku')).sort()).toEqual(['accepted', 'duplicate', 'renamed'])
    expect(event).not.toHaveBeenCalled()
    expect(await HistoryModel.countDocuments()).toBe(0)
  })
  it('records every accepted document after an unordered insert succeeds', async () => {
    const accepted = await Item.insertMany([{ sku: 'first' }, { sku: 'last' }], { ordered: false })
    const ids = accepted.map((doc) => String(doc._id)).sort()
    expect(event.mock.calls.map(([payload]) => String(payload.doc._id)).sort()).toEqual(ids)
    expect((await HistoryModel.find().lean()).map((row) => String(row.collectionId)).sort()).toEqual(ids)
  })
})
