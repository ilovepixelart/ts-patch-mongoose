import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { model, Schema, Types } from 'mongoose'
import { patchEventEmitter, patchHistoryPlugin } from '../src/index'
import { HistoryModel, versionIndex } from '../src/model'
import server from './mongo/server'

describe('collection-scoped update versions', () => {
  const db = server('scoped-versions')
  const notify = vi.fn()
  const metadata = vi.fn(() => ({ source: 'test' }))
  const onError = vi.fn()
  const schema = new Schema({ n: Number })
  schema.plugin(patchHistoryPlugin, { eventUpdated: 'change', getMetadata: metadata, onError })
  const A = model('VersionA', schema)
  const B = model('VersionB', schema)
  const ids = [new Types.ObjectId(), new Types.ObjectId()]
  const versions = async (collectionName: string, collectionId = ids[0]) => (await HistoryModel.find({ collectionName, collectionId }).sort({ version: 1 }).lean()).map((h) => h.version)
  beforeAll(async () => {
    await db.create()
    patchEventEmitter.on('change', notify)
  })
  afterAll(async () => {
    patchEventEmitter.off('change', notify)
    await db.destroy()
  })
  beforeEach(async () => {
    await Promise.all([A.collection.deleteMany({}), B.collection.deleteMany({}), HistoryModel.deleteMany({})])
    for (const M of [A, B]) await M.collection.insertMany(ids.map((_id) => ({ _id, n: 0 })))
  })
  it('builds the partial index over pre-existing duplicate history', async () => {
    await HistoryModel.collection.dropIndex(versionIndex)
    const row = { collectionName: A.collection.name, modelName: A.modelName, collectionId: ids[0], op: 'updateOne', version: 7 }
    await HistoryModel.collection.insertMany([{ ...row }, { ...row }])
    await HistoryModel.createIndexes()
    await A.updateOne({ _id: ids[0] }, { $inc: { n: 1 } })
    const update = await HistoryModel.collection.findOne({ version: 8 })
    expect(update).toMatchObject({ versioned: true })
    await expect(HistoryModel.collection.insertOne({ ...row, version: 8, versioned: true })).rejects.toMatchObject({ code: 11000 })
    expect(await versions(A.collection.name)).toEqual([7, 7, 8])
  })
  it('limits conflict retries and reports an unrelated duplicate key immediately', async () => {
    const collision = Object.assign(new Error('index: unique_update_version dup key: conflict'), { code: 11000 })
    const create = vi.spyOn(HistoryModel, 'create').mockRejectedValue(collision)
    await A.updateOne({ _id: ids[0] }, { $inc: { n: 1 } })
    expect(create).toHaveBeenCalledTimes(16)
    expect(onError).toHaveBeenCalledExactlyOnceWith(collision)
    const unrelated = Object.assign(new Error('index: other dup key: conflict'), { code: 11000 })
    create.mockRejectedValue(unrelated)
    await A.updateOne({ _id: ids[0] }, { $inc: { n: 1 } })
    expect(create).toHaveBeenCalledTimes(17)
    expect(onError).toHaveBeenLastCalledWith(unrelated)
    expect(notify).toHaveBeenCalledTimes(2)
    expect(metadata).toHaveBeenCalledTimes(2)
  })
  it('requires both the duplicate code and version index before retrying', async () => {
    const create = vi.spyOn(HistoryModel, 'create').mockRejectedValue(Object.assign(new Error('index: unique_update_version dup key: conflict'), { code: 91 }))
    await A.updateOne({ _id: ids[0] }, { $inc: { n: 1 } })
    expect(create).toHaveBeenCalledTimes(1)
    expect(onError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ code: 91 }))
    const batch = vi.spyOn(HistoryModel, 'insertMany').mockRejectedValue(Object.assign(new Error('missing details'), { writeErrors: [{ index: 0, code: 11000 }] }))
    await A.updateMany({}, { $inc: { n: 1 } })
    expect(batch).toHaveBeenCalledTimes(1)
    expect(onError).toHaveBeenLastCalledWith(expect.objectContaining({ message: 'missing details', code: 11000 }))
  })
  it('retains the default version for unversioned legacy rows', async () => {
    await HistoryModel.collection.insertOne({ collectionName: A.collection.name, collectionId: ids[0] })
    await A.updateOne({ _id: ids[0] }, { $inc: { n: 1 } })
    expect(await versions(A.collection.name)).toEqual([undefined, 1])
  })
  it('reports an exhausted batch conflict once without repeating callbacks', async () => {
    const writeErrors = [{ index: 0, code: 11000, errmsg: 'index: unique_update_version dup key: conflict' }]
    const insert = vi.spyOn(HistoryModel, 'insertMany').mockRejectedValue(Object.assign(new Error(), { writeErrors }))
    await A.updateMany({}, { $inc: { n: 1 } })
    expect(insert).toHaveBeenCalledTimes(16)
    expect(onError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ code: 11000, collectionId: (insert.mock.calls[0][0] as { collectionId: Types.ObjectId }[])[0].collectionId }))
    expect(notify).toHaveBeenCalledTimes(2)
    expect(metadata).toHaveBeenCalledTimes(2)
  })
  it('scopes single and batch lookups and continues after legacy duplicates', async () => {
    const legacy = { collectionName: A.collection.name, modelName: A.modelName, collectionId: ids[0], op: 'updateOne', version: 7 }
    await HistoryModel.collection.insertMany([{ ...legacy }, { ...legacy }])
    for (const M of [A, B]) {
      await M.updateOne({ _id: ids[0] }, { $inc: { n: 1 } })
      await M.updateMany({}, { $inc: { n: 1 } })
    }
    expect(await versions(A.collection.name)).toEqual([7, 7, 8, 9])
    expect(await versions(B.collection.name)).toEqual([0, 1])
    for (const M of [A, B]) expect(await versions(M.collection.name, ids[1])).toEqual([0])
  })
  it('retries just the conflicting batch row without repeating events or getters', async () => {
    const insert = HistoryModel.insertMany.bind(HistoryModel)
    vi.spyOn(HistoryModel, 'insertMany').mockImplementationOnce((async (...args: Parameters<typeof insert>) => {
      await A.updateOne({ _id: ids[0] }, { $inc: { n: 1 } })
      return insert(...args)
    }) as never)
    await A.updateMany({}, { $inc: { n: 1 } })
    expect(await versions(A.collection.name)).toEqual([0, 1])
    expect(await versions(A.collection.name, ids[1])).toEqual([0])
    expect(notify).toHaveBeenCalledTimes(3)
    expect(metadata).toHaveBeenCalledTimes(3)
    expect(onError).not.toHaveBeenCalled()
  })
  it('retries multiple version conflicts together without replaying successful rows', async () => {
    const extra = new Types.ObjectId()
    await A.collection.insertOne({ _id: extra, n: 0 })
    const insert = HistoryModel.insertMany.bind(HistoryModel)
    const batches = vi.spyOn(HistoryModel, 'insertMany').mockImplementationOnce((async (...args: Parameters<typeof insert>) => {
      await HistoryModel.collection.insertMany(ids.map((collectionId) => ({ collectionId, collectionName: A.collection.name, modelName: A.modelName, op: 'updateOne', version: 0, versioned: true })))
      return insert(...args)
    }) as never)
    await A.updateMany({}, { $inc: { n: 1 } })
    for (const id of ids) expect(await versions(A.collection.name, id)).toEqual([0, 1])
    expect(await versions(A.collection.name, extra)).toEqual([0])
    expect(notify).toHaveBeenCalledTimes(3)
    expect(metadata).toHaveBeenCalledTimes(3)
    expect(onError).not.toHaveBeenCalled()
    expect(batches).toHaveBeenCalledTimes(2)
    expect(batches.mock.calls[1]?.[0]).toHaveLength(2)
  })
  it('keeps all history from eight parallel writers starting without a create row', async () => {
    await Promise.all(Array.from({ length: 8 }, () => A.updateOne({ _id: ids[0] }, { $inc: { n: 1 } })))
    expect(await versions(A.collection.name)).toEqual([0, 1, 2, 3, 4, 5, 6, 7])
    expect(notify).toHaveBeenCalledTimes(8)
    expect(metadata).toHaveBeenCalledTimes(8)
    expect(onError).not.toHaveBeenCalled()
  })
})
