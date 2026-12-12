import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { model, Schema } from 'mongoose'
import em from '../src/em'
import { patchHistoryPlugin } from '../src/index'
import { HistoryModel } from '../src/model'
import server from './mongo/server'

vi.mock('../src/em', () => ({ default: { emit: vi.fn() } }))

describe('collation-sensitive updates', () => {
  const instance = server('update-collation')
  const schema = new Schema({ sku: { type: String, unique: true }, n: Number, matchedCount: Number })
  schema.plugin(patchHistoryPlugin, { eventUpdated: 'updated', eventCreated: 'created' })
  const Item = model('OutcomeItem', schema)
  const changes = () => HistoryModel.find({ version: { $gt: 0 } }).lean()

  beforeAll(() => instance.create())
  afterAll(() => instance.destroy())
  beforeEach(async () => {
    await Item.collection.deleteMany({})
    await HistoryModel.deleteMany({})
    await Item.create({ sku: 'A', n: 0, matchedCount: 0 })
    await Item.create({ sku: 'B', n: 0 })
    vi.mocked(em.emit).mockClear()
  })

  it.each([false, true])('uses the write collation for snapshots (upsert=%s)', async (upsert) => {
    const result = await Item.updateOne({ sku: 'a' }, { $inc: { n: 1 } }, { upsert, collation: { locale: 'en', strength: 2 } })
    const changed = await Item.findOne({ sku: 'A' }).orFail()
    expect(result.matchedCount).toBe(1)
    expect(changed.n).toBe(1)
    expect(await changes()).toMatchObject([{ collectionId: changed._id, version: 1 }])
    expect(em.emit).toHaveBeenCalledExactlyOnceWith('updated', expect.objectContaining({ doc: expect.objectContaining({ _id: changed._id, n: 1 }) }))
  })

  it('treats a case-insensitive findOneAndUpdate upsert as an update of the existing document', async () => {
    const changed = await Item.findOneAndUpdate({ sku: 'a' }, { $inc: { n: 1 } }, { collation: { locale: 'en', strength: 2 }, upsert: true, returnDocument: 'after' }).orFail()
    expect(changed.sku).toBe('A')
    expect(await HistoryModel.find({ collectionId: changed._id }).distinct('version')).toEqual([0, 1])
    expect(em.emit).toHaveBeenCalledExactlyOnceWith('updated', expect.anything())
  })
  it('records the inserted document when a collated upsert returns the previous value', async () => {
    const previous = await Item.findOneAndUpdate({ sku: 'missing' }, { $set: { sku: 'MISSING', n: 2 } }, { upsert: true, returnDocument: 'before', collation: { locale: 'en', strength: 2 } })
    expect(previous).toBeNull()
    const inserted = await Item.findOne({ sku: 'MISSING' }).orFail()
    expect(await HistoryModel.find({ collectionId: inserted._id }).lean()).toMatchObject([{ version: 0, doc: { sku: 'MISSING', n: 2 } }])
    expect(em.emit).toHaveBeenCalledExactlyOnceWith('created', expect.objectContaining({ doc: expect.objectContaining({ _id: inserted._id }) }))
  })
})
