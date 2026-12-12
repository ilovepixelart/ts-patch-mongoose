import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import fc from 'fast-check'
import mongoose from 'mongoose'
import { patchEventEmitter, patchHistoryPlugin } from '../src/index'
import { compare } from '../src/json-patch'
import { HistoryModel } from '../src/model'
import server from './mongo/server'

describe('stored array snapshots', () => {
  const db = server('array-snapshots')
  const event = vi.fn()
  const schema = new mongoose.Schema({ tags: [String], items: [{ name: String, qty: { type: Number, default: 1 } }] })
  schema.plugin(patchHistoryPlugin, { eventUpdated: 'array-updated' })
  const Item = mongoose.model('ArraySnapshot', schema)
  beforeAll(async () => {
    await db.create()
    patchEventEmitter.on('array-updated', event)
  })
  afterAll(async () => {
    patchEventEmitter.off('array-updated', event)
    await db.destroy()
  })
  beforeEach(async () => {
    await Item.collection.deleteMany({})
    await HistoryModel.deleteMany({})
    await Item.collection.insertOne({ tags: ['a', 'b'], items: [] })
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
      { numRuns: 50, seed: 414 },
    )
  })
  it('retains a null slot in the live event and patch', async () => {
    await Item.updateOne({}, { $unset: { 'tags.0': 1 } })
    const actual = await Item.collection.findOne({})
    expect(actual?.tags).toStrictEqual([null, 'b'])
    expect(event).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ doc: expect.objectContaining({ tags: [null, 'b'] }), oldDoc: expect.objectContaining({ tags: ['a', 'b'] }) }))
    expect((await HistoryModel.findOne().lean())?.patch).toEqual([
      { op: 'test', path: '/tags/0', value: 'a' },
      { op: 'replace', path: '/tags/0', value: null },
    ])
  })
  it('does not manufacture slots beyond the end', async () => {
    await Item.updateOne({}, { $unset: { 'tags.9': 1 } })
    expect(event).not.toHaveBeenCalled()
    expect(await HistoryModel.countDocuments()).toBe(0)
  })
  it('keeps legacy elements without IDs intact when adding a new subdocument', async () => {
    const legacy = { name: 'legacy', qty: 4 }
    await Item.collection.updateOne({}, { $set: { items: [legacy] } })
    await Item.updateOne({}, { $push: { items: { name: 'new' } } })
    const stored = await Item.collection.findOne({})
    expect(event).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ doc: expect.objectContaining({ items: stored?.items }), oldDoc: expect.objectContaining({ items: [legacy] }) }))
    expect((await HistoryModel.findOne().lean())?.patch).toEqual([{ op: 'add', path: '/items/1', value: JSON.parse(JSON.stringify(stored?.items[1])) }])
  })

  it.each(['$push', '$addToSet'])('uses the stored IDs and defaults for %s with $each', async (op) => {
    await Item.updateOne({}, { [op]: { items: { $each: [{ name: 'first' }, { name: 'second', qty: 3 }] } } })
    const stored = await Item.collection.findOne({})
    const items: unknown[] = stored?.items
    expect(items).toHaveLength(2)
    expect(items?.[0]).toMatchObject({ _id: expect.any(mongoose.Types.ObjectId), qty: 1 })
    expect(event).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ doc: expect.objectContaining({ items }), oldDoc: expect.objectContaining({ items: [] }) }))
    const rows = await HistoryModel.find().lean()
    expect(rows).toHaveLength(1)
    expect(rows[0]?.patch).toEqual(items.map((value, i) => ({ op: 'add', path: `/items/${i}`, value: JSON.parse(JSON.stringify(value)) })))
  })
})
