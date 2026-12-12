import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { model, Schema } from 'mongoose'
import em from '../src/em'
import { patchHistoryPlugin } from '../src/index'
import { HistoryModel } from '../src/model'
import server from './mongo/server'

vi.mock('../src/em', () => ({ default: { emit: vi.fn() } }))

describe('rejected update queries', () => {
  const instance = server('plugin-rejected-update')
  const schema = new Schema({ sku: { type: String, unique: true }, count: { type: Number, max: 10 } })
  schema.plugin(patchHistoryPlugin, { eventUpdated: 'updated' })
  const Item = model('Item', schema)

  beforeAll(async () => {
    await instance.create()
    await Item.init()
  })
  afterAll(() => instance.destroy())
  afterEach(() => {
    vi.clearAllMocks()
  })

  it.each(['updateOne', 'updateMany', 'findOneAndUpdate', 'findByIdAndUpdate', 'replaceOne', 'findOneAndReplace'] as const)('%s records only the subsequent successful write', async (method) => {
    const item = await Item.create({ sku: method, count: 1 })
    const duplicate = await Item.create({ sku: `${method}-taken`, count: 1 })
    const filter = { _id: item._id }
    const options = { runValidators: true }
    const write = (change: Record<string, unknown>) => {
      switch (method) {
        case 'updateOne':
          return Item.updateOne(filter, change, options).exec()
        case 'updateMany':
          return Item.updateMany(filter, change, options).exec()
        case 'findOneAndUpdate':
          return Item.findOneAndUpdate(filter, change, options).exec()
        case 'findByIdAndUpdate':
          return Item.findByIdAndUpdate(item._id, change, options).exec()
        case 'replaceOne':
          return Item.replaceOne(filter, change, options).exec()
        case 'findOneAndReplace':
          return Item.findOneAndReplace(filter, change, options).exec()
      }
    }

    await expect(write({ sku: duplicate.sku, count: 1 })).rejects.toMatchObject({ code: 11000 })
    await expect(write({ sku: method, count: 11 })).rejects.toMatchObject({ name: 'ValidationError' })
    if (method !== 'replaceOne' && method !== 'findOneAndReplace') {
      await expect(write({ $set: { count: 2 }, $inc: { count: 1 } })).rejects.toMatchObject({ code: 40 })
    }

    expect(await Item.findById(item._id).lean()).toMatchObject({ sku: method, count: 1 })
    expect.soft(await HistoryModel.countDocuments({ collectionId: item._id })).toBe(1)
    expect.soft(em.emit).not.toHaveBeenCalled()

    await write({ sku: method, count: 2 })
    const entries = await HistoryModel.find({ collectionId: item._id }).sort('version')
    expect(entries.map((entry) => entry.version)).toEqual([0, 1])
    expect(entries[1]?.patch).toContainEqual({ op: 'replace', path: '/count', value: 2 })
    expect(em.emit).toHaveBeenCalledOnce()
  })
})
