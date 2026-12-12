import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import mongoose from 'mongoose'
import { patchEventEmitter, patchHistoryPlugin, withPatchTransaction } from '../src/index'
import { HistoryModel } from '../src/model'
import server from './mongo/server'

describe('transaction snapshots and history', () => {
  const db = server('session-history')
  const schema = new mongoose.Schema({ n: Number })
  schema.plugin(patchHistoryPlugin, { eventUpdated: 'session-change', eventCreated: 'session-change', eventDeleted: 'session-change' })
  const Item = mongoose.model('SessionItem', schema)
  const events = vi.fn()
  beforeAll(async () => {
    await db.create()
    patchEventEmitter.on('session-change', events)
  })
  afterAll(async () => {
    patchEventEmitter.off('session-change', events)
    await db.destroy()
  })
  it('reads previous writes during matched upserts and saves', async () => {
    const id = new mongoose.Types.ObjectId()
    await mongoose.connection.transaction(async (session) => {
      await Item.updateOne({ _id: id }, { $set: { n: 1 } }, { session, upsert: true })
      await Item.updateOne({ _id: id }, { $inc: { n: 1 } }, { session, upsert: true })
      const doc = await Item.findById(id).session(session).orFail()
      doc.n = 3
      await doc.save({ session })
    })
    expect(events.mock.calls.map(([e]) => [e.oldDoc?.n, e.doc.n])).toEqual([
      [undefined, 1],
      [1, 2],
      [2, 3],
    ])
    const rows = await HistoryModel.find({ collectionId: id }).sort({ version: 1 }).lean()
    expect(rows.map((r) => r.version)).toEqual([0, 1, 2])
  })
  it('keeps history private until commit and reads earlier versions in the same session', async () => {
    const id = new mongoose.Types.ObjectId()
    await withPatchTransaction(mongoose.connection, async (session) => {
      await new Item({ _id: id, n: 0 }).save({ session })
      await Item.updateOne({ _id: id }, { $inc: { n: 1 } }, { session })
      await Item.updateOne({ _id: id }, { $inc: { n: 1 } }, { session })
      expect(await HistoryModel.countDocuments({ collectionId: id }).session(session)).toBe(3)
      expect(await HistoryModel.countDocuments({ collectionId: id })).toBe(0)
      expect(events).not.toHaveBeenCalled()
    })
    expect(events.mock.calls.map(([e]) => e.doc.n)).toEqual([0, 1, 2])
    expect((await HistoryModel.find({ collectionId: id }).sort({ version: 1 }).lean()).map((row) => row.version)).toEqual([0, 1, 2])
  })
  it('discards batch create, update and delete history and events on rollback', async () => {
    const ids = [new mongoose.Types.ObjectId(), new mongoose.Types.ObjectId()]
    const filter = { _id: { $in: ids } }
    await expect(
      withPatchTransaction(mongoose.connection, async (session) => {
        await Item.insertMany(
          ids.map((_id) => ({ _id, n: 0 })),
          { session },
        )
        await Item.updateMany(filter, { $inc: { n: 1 } }, { session })
        await Item.deleteMany(filter, { session })
        expect(await HistoryModel.countDocuments({ collectionId: filter._id }).session(session)).toBe(6)
        throw new Error('abort writes')
      }),
    ).rejects.toThrow('abort writes')
    expect(await HistoryModel.countDocuments({ collectionId: filter._id })).toBe(0)
    expect(await Item.countDocuments(filter)).toBe(0)
    expect(events).not.toHaveBeenCalled()
  })
})
