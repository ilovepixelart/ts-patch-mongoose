import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import mongoose from 'mongoose'
import { patchEventEmitter, patchHistoryPlugin, withPatchTransaction } from '../src/index'
import { HistoryModel } from '../src/model'
import server from './mongo/server'

describe('history write failures', () => {
  const db = server('history-failures')
  const notify = vi.fn()
  const onError = vi.fn()
  const schema = new mongoose.Schema({ n: Number })
  schema.plugin(patchHistoryPlugin, { eventUpdated: 'failure', eventCreated: 'failure', onError })
  const Item = mongoose.model('FailedHistory', schema)
  type Row = { valid: boolean }
  const validationSchema = new mongoose.Schema<Row>({ valid: Boolean })
  validationSchema.plugin(patchHistoryPlugin<Row>, {
    // Simulate a JavaScript metadata callback returning a non-string reason.
    getReason: (doc) => (doc.valid ? 'valid' : ({} as string)),
    eventCreated: 'failure',
    eventDeleted: 'failure',
    onError,
  })
  const Validated = mongoose.model('ValidatedHistory', validationSchema)
  beforeAll(async () => {
    await db.create()
    patchEventEmitter.on('failure', notify)
  })
  afterAll(async () => {
    patchEventEmitter.off('failure', notify)
    await db.destroy()
  })
  const batch = () => [true, false, false].map((valid) => ({ _id: new mongoose.Types.ObjectId(), valid }))

  it('reports each invalid create snapshot and keeps the valid row once', async () => {
    const docs = batch()
    await Validated.insertMany(docs)
    expect(onError).toHaveBeenCalledTimes(2)
    for (const [error] of onError.mock.calls) expect(error).toBeInstanceOf(mongoose.Error.ValidationError)
    expect(notify).toHaveBeenCalledTimes(3)
    const rows = await HistoryModel.find({ collectionId: { $in: docs.map((doc) => doc._id) } }).lean()
    expect(rows).toMatchObject([{ collectionId: docs[0]._id, reason: 'valid' }])
  })

  it.each(['insert', 'delete'])('rolls back a partial %s history batch even when the caller catches the error', async (op) => {
    const docs = batch()
    const filter = { _id: { $in: docs.map((doc) => doc._id) } }
    if (op === 'delete') await Validated.collection.insertMany(docs)
    await expect(
      withPatchTransaction(mongoose.connection, async (session) => {
        try {
          if (op === 'insert') await Validated.insertMany(docs, { session })
          else await Validated.deleteMany(filter, { session })
        } catch (error) {
          expect(error).toBeInstanceOf(mongoose.Error.ValidationError)
        }
      }),
    ).rejects.toBeInstanceOf(mongoose.Error.ValidationError)
    expect(onError).toHaveBeenCalledTimes(1)
    expect(notify).not.toHaveBeenCalled()
    expect(await Validated.countDocuments(filter)).toBe(op === 'delete' ? 3 : 0)
    expect(await HistoryModel.countDocuments({ collectionId: filter._id })).toBe(0)
  })

  it('aborts a transaction when every history snapshot is invalid', async () => {
    const _id = new mongoose.Types.ObjectId()
    await expect(
      withPatchTransaction(mongoose.connection, async (session) => {
        await new Validated({ _id, valid: false }).save({ session })
      }),
    ).rejects.toThrow()
    expect(onError).toHaveBeenCalledOnce()
    expect(await Validated.countDocuments({ _id })).toBe(0)
    expect(notify).not.toHaveBeenCalled()
  })

  it('handles legacy bulk results without assuming a validation error format', async () => {
    const failure = new mongoose.Error.ValidationError()
    vi.spyOn(HistoryModel, 'bulkWrite')
      .mockResolvedValueOnce({ insertedCount: 0, mongoose: { validationErrors: [{ index: 0, error: failure }] } } as never)
      .mockResolvedValueOnce({ insertedCount: 0 } as never)
    await new Item({ n: 1 }).save()
    await new Item({ n: 2 }).save()
    expect(onError).toHaveBeenCalledTimes(2)
    expect(onError).toHaveBeenNthCalledWith(1, failure)
    expect(onError).toHaveBeenNthCalledWith(2, expect.objectContaining({ message: 'No history snapshots were inserted' }))
  })

  it.each(['create', 'insertMany', 'bulkWrite'] as const)('rolls back and does not retry an ambiguous %s failure', async (method) => {
    const ids = [new mongoose.Types.ObjectId(), new mongoose.Types.ObjectId()]
    if (method !== 'bulkWrite') await Item.collection.insertMany(ids.map((_id) => ({ _id, n: 0 })))
    const failure = new mongoose.mongo.MongoNetworkTimeoutError('history timeout')
    const insert = vi.spyOn(HistoryModel, method).mockRejectedValueOnce(failure)
    await expect(
      withPatchTransaction(mongoose.connection, async (session) => {
        if (method === 'create') await Item.updateOne({ _id: ids[0] }, { $inc: { n: 1 } }, { session })
        if (method === 'insertMany') await Item.updateMany({ _id: { $in: ids } }, { $inc: { n: 1 } }, { session })
        if (method === 'bulkWrite') await new Item({ _id: ids[0], n: 1 }).save({ session })
      }),
    ).rejects.toBe(failure)
    expect(insert).toHaveBeenCalledTimes(1)
    expect(onError).toHaveBeenCalledExactlyOnceWith(failure)
    expect(await Item.countDocuments({ _id: { $in: ids }, n: 1 })).toBe(0)
    expect(notify).not.toHaveBeenCalled()
  })
  it('cannot commit after the caller catches a history failure', async () => {
    const { insertedId: _id } = await Item.collection.insertOne({ n: 0 })
    const failure = new mongoose.mongo.MongoNetworkError('lost connection')
    vi.spyOn(HistoryModel, 'create').mockRejectedValueOnce(failure)
    await expect(
      withPatchTransaction(mongoose.connection, async (session) => {
        await expect(Item.updateOne({ _id }, { $inc: { n: 1 } }, { session }).exec()).rejects.toBe(failure)
      }),
    ).rejects.toBe(failure)
    expect(await Item.countDocuments({ _id, n: 0 })).toBe(1)
    expect(notify).not.toHaveBeenCalled()
  })
  it('retries the whole transaction for a transient history error and publishes once', async () => {
    const { _id } = await Item.create({ n: 0 })
    notify.mockClear()
    const failure = new mongoose.mongo.MongoServerError({ message: 'retry' })
    failure.addErrorLabel('TransientTransactionError')
    vi.spyOn(HistoryModel, 'create').mockRejectedValueOnce(failure)
    let attempts = 0
    await withPatchTransaction(mongoose.connection, async (session) => {
      attempts++
      await Item.updateOne({ _id }, { $inc: { n: 1 } }, { session })
    })
    expect(attempts).toBe(2)
    expect(await Item.countDocuments({ _id, n: 1 })).toBe(1)
    expect(await HistoryModel.countDocuments({ collectionId: _id, version: 1 })).toBe(1)
    expect(notify).toHaveBeenCalledTimes(1)
  })
  it('discards both history and events from a bulk retry after the first insert completed', async () => {
    const ids = [new mongoose.Types.ObjectId(), new mongoose.Types.ObjectId()]
    await Item.collection.insertMany(ids.map((_id) => ({ _id, n: 0 })))
    const failure = new mongoose.mongo.MongoServerError({ message: 'retry after insert' })
    failure.addErrorLabel('TransientTransactionError')
    const write = HistoryModel.insertMany.bind(HistoryModel)
    const insert = vi.spyOn(HistoryModel, 'insertMany').mockImplementationOnce((async (...args: Parameters<typeof write>) => {
      await write(...args)
      throw failure
    }) as never)
    let attempts = 0
    await withPatchTransaction(mongoose.connection, async (session) => {
      attempts++
      await Item.updateMany({ _id: { $in: ids } }, { $inc: { n: 1 } }, { session })
      expect(notify).not.toHaveBeenCalled()
    })
    expect(attempts).toBe(2)
    expect(insert).toHaveBeenCalledTimes(2)
    expect(onError).toHaveBeenCalledExactlyOnceWith(failure)
    expect(await Item.countDocuments({ _id: { $in: ids }, n: 1 })).toBe(2)
    const history = await HistoryModel.find({ collectionId: { $in: ids } }).lean()
    expect(history.map((row) => String(row.collectionId)).sort()).toEqual(ids.map(String).sort())
    expect(notify.mock.calls.map(([event]) => String(event.doc._id)).sort()).toEqual(ids.map(String).sort())
  })

  it('reports an ambiguous acknowledgement once outside the helper', async () => {
    const { insertedId: _id } = await Item.collection.insertOne({ n: 0 })
    const failure = new mongoose.mongo.MongoNetworkError('acknowledgement lost')
    const write = HistoryModel.create.bind(HistoryModel)
    const attempt = vi.spyOn(HistoryModel, 'create').mockImplementationOnce((async (...args: Parameters<typeof write>) => {
      await write(...args)
      throw failure
    }) as never)
    await Item.updateOne({ _id }, { $inc: { n: 1 } })
    expect(attempt).toHaveBeenCalledTimes(1)
    expect(onError).toHaveBeenCalledExactlyOnceWith(failure)
    expect(await HistoryModel.countDocuments({ collectionId: _id })).toBe(1)
    expect(notify).toHaveBeenCalledTimes(1)
  })
})
