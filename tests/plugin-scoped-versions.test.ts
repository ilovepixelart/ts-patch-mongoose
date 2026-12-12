import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { setTimeout as delay } from 'node:timers/promises'
import { model, Schema, Types } from 'mongoose'
import { patchEventEmitter, patchHistoryPlugin } from '../src/index'
import { HistoryModel, versionIndex } from '../src/model'
import server from './mongo/server'

// Inspect scheduled delays without slowing down the forced collision tests.
vi.mock('node:timers/promises', async (original) => ({
  ...(await original<typeof import('node:timers/promises')>()),
  setTimeout: vi.fn(async () => {}),
}))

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
    const delays = vi.mocked(delay).mock.calls
    expect(delays).toHaveLength(14)
    for (const [index, [ms]] of delays.entries()) {
      expect(ms).toBeGreaterThanOrEqual(1)
      expect(ms).toBeLessThanOrEqual(Math.min(2 ** (index + 1), 32))
    }
    expect(onError).toHaveBeenCalledExactlyOnceWith(collision)
    const unrelated = Object.assign(new Error('index: other dup key: conflict'), { code: 11000 })
    create.mockRejectedValue(unrelated)
    await A.updateOne({ _id: ids[0] }, { $inc: { n: 1 } })
    expect(create).toHaveBeenCalledTimes(17)
    expect(delay).toHaveBeenCalledTimes(14)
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
    expect(delay).toHaveBeenCalledTimes(14)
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
  it('preserves both rows per bulk writer when all first attempts race', async () => {
    const writers = 50
    const insert = HistoryModel.insertMany.bind(HistoryModel)
    let release!: () => void
    const ready = new Promise<void>((resolve) => {
      release = resolve
    })
    let arrivals = 0
    const batches = vi.spyOn(HistoryModel, 'insertMany').mockImplementation((async (...args: Parameters<typeof insert>) => {
      if (++arrivals === writers) release()
      await ready
      return insert(...args)
    }) as never)
    await Promise.all(Array.from({ length: writers }, () => A.updateMany({}, { $inc: { n: 1 } }).exec()))
    expect(await A.countDocuments({ n: writers })).toBe(ids.length)
    expect(onError).not.toHaveBeenCalled()
    for (const id of ids) expect(await versions(A.collection.name, id)).toEqual(Array.from({ length: writers }, (_, i) => i))
    expect(batches.mock.calls.length).toBeLessThanOrEqual(2 * writers)
    expect(notify).toHaveBeenCalledTimes(writers * ids.length)
    expect(metadata).toHaveBeenCalledTimes(writers * ids.length)
  }, 30000)

  it('keeps one history row per writer when the same version loses a burst of races', async () => {
    const writers = 50
    const create = HistoryModel.create.bind(HistoryModel)
    let release!: () => void
    const ready = new Promise<void>((resolve) => {
      release = resolve
    })
    let arrivals = 0
    const inserts = vi.spyOn(HistoryModel, 'create').mockImplementation((async (...args: Parameters<typeof create>) => {
      if (++arrivals === writers) release()
      await ready
      return create(...args)
    }) as never)
    await Promise.all(
      Array.from({ length: writers }, (_, i) => {
        const filter = { _id: ids[0] }
        const update = { $inc: { n: i + 1 } }
        return i % 2 ? A.updateOne(filter, update).exec() : A.findOneAndUpdate(filter, update, { returnDocument: 'after', upsert: true }).exec()
      }),
    )
    expect((await A.findById(ids[0]).orFail()).n).toBe((writers * (writers + 1)) / 2)
    expect(await versions(A.collection.name)).toEqual(Array.from({ length: writers }, (_, i) => i))
    expect(inserts).toHaveBeenCalledTimes(2 * writers - 1)
    expect(delay).not.toHaveBeenCalled()
    expect(notify).toHaveBeenCalledTimes(writers)
    expect(metadata).toHaveBeenCalledTimes(writers)
    expect(onError).not.toHaveBeenCalled()
  }, 30000)

  it('releases the next retry when the first error handler throws', async () => {
    const collision = Object.assign(new Error('index: unique_update_version dup key: conflict'), { code: 11000 })
    const failure = new Error('history unavailable')
    onError.mockImplementationOnce(() => {
      throw failure
    })
    let release!: () => void
    const ready = new Promise<void>((resolve) => {
      release = resolve
    })
    const inserts = vi
      .spyOn(HistoryModel, 'create')
      .mockImplementationOnce(async () => {
        await ready
        throw collision
      })
      .mockImplementationOnce(async () => {
        release()
        throw collision
      })
      .mockRejectedValueOnce(failure)
    const results = await Promise.allSettled([1, 2].map((n) => A.updateOne({ _id: ids[0] }, { $inc: { n } }).exec()))
    expect(results.filter((r) => r.status === 'rejected')).toEqual([{ status: 'rejected', reason: failure }])
    expect(inserts).toHaveBeenCalledTimes(4)
    expect(await versions(A.collection.name)).toEqual([0])
    expect(onError).toHaveBeenCalledExactlyOnceWith(failure)
  })

  it('keeps all history from eight parallel writers starting without a create row', async () => {
    await Promise.all(Array.from({ length: 8 }, () => A.updateOne({ _id: ids[0] }, { $inc: { n: 1 } })))
    expect(await versions(A.collection.name)).toEqual([0, 1, 2, 3, 4, 5, 6, 7])
    expect(notify).toHaveBeenCalledTimes(8)
    expect(metadata).toHaveBeenCalledTimes(8)
    expect(onError).not.toHaveBeenCalled()
  })
})
