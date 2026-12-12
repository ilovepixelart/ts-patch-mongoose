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
  beforeAll(async () => {
    await db.create()
    patchEventEmitter.on('failure', notify)
  })
  afterAll(async () => {
    patchEventEmitter.off('failure', notify)
    await db.destroy()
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
