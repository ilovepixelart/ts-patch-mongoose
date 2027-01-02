import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import * as fc from 'fast-check'
import mongoose from 'mongoose'
import { patchEventEmitter, patchHistoryPlugin } from '../src/index'
import { compare } from '../src/json-patch'
import { HistoryModel } from '../src/model'
import server from './mongo/server'

describe('stored array snapshots', () => {
  const db = server('array-modifiers')
  const event = vi.fn()
  const schema = new mongoose.Schema({ tags: [String], items: [{ name: String, qty: { type: Number, default: 1 } }] })
  schema.plugin(patchHistoryPlugin, { eventUpdated: 'modifier-updated' })
  const Item = mongoose.model('ArrayModifier', schema)
  beforeAll(async () => {
    await db.create()
    await Item.collection.insertOne({ tags: [], items: [] })
    patchEventEmitter.on('modifier-updated', event)
  })
  afterAll(async () => {
    patchEventEmitter.off('modifier-updated', event)
    await db.destroy()
  })
  it('matches MongoDB for push modifiers and pull predicates, including no-ops', async () => {
    const tags = fc.array(fc.constantFrom('a', 'b', 'c'), { maxLength: 6 })
    const update = fc.oneof(
      fc.record({ $each: tags, $position: fc.integer({ min: -5, max: 5 }), $slice: fc.integer({ min: -6, max: 6 }), $sort: fc.constantFrom(1, -1) }).map((value) => ({ $push: { tags: value } })),
      tags.map((values) => ({ $pull: { tags: { $in: values } } })),
    )
    await fc.assert(
      fc.asyncProperty(tags, update, async (before, operation) => {
        event.mockClear()
        await HistoryModel.deleteMany({})
        await Item.collection.updateOne({}, { $set: { tags: before } })
        await Item.updateOne({}, operation)
        const after = (await Item.collection.findOne({}))?.tags as string[]
        const expected = compare({ tags: before }, { tags: after }, true)
        const rows = await HistoryModel.find().lean()
        expect(rows.map((row) => row.patch)).toEqual(expected.length ? [expected] : [])
        expect(event).toHaveBeenCalledTimes(rows.length)
        if (expected.length) expect(event.mock.calls[0][0].doc.tags).toEqual(after)
      }),
      { numRuns: 50 },
    )
  }, 30000)
})
