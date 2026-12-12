import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import mongoose from 'mongoose'
import { patchEventEmitter, patchHistoryPlugin } from '../src/index'
import { HistoryModel } from '../src/model'
import server from './mongo/server'

// Vitest still collects skipped suites. Mongoose 6 needs a valid placeholder schema.
const supported = 'BigInt' in mongoose.Schema.Types
const big = supported ? BigInt : Number
describe.skipIf(!supported)('BSON Long values', () => {
  const db = server('save-bigint')
  const event = vi.fn()
  const schema = new mongoose.Schema({ n: Number, total: big, amounts: [big] })
  schema.plugin(patchHistoryPlugin, { eventUpdated: 'bigint' })
  const Item = mongoose.model('SaveBigInt', schema)
  const arrays = new mongoose.Schema({ amounts: [big] })
  arrays.plugin(patchHistoryPlugin, { eventUpdated: 'bigint' })
  const Arrays = mongoose.model('ArrayBigInt', arrays)
  const nested = new mongoose.Schema({ children: [new mongoose.Schema({ amounts: [big] })] })
  nested.plugin(patchHistoryPlugin, { eventUpdated: 'bigint' })
  const Nested = mongoose.model('NestedBigInt', nested)
  beforeAll(async () => {
    await db.create()
    patchEventEmitter.on('bigint', event)
  })
  afterAll(async () => {
    patchEventEmitter.off('bigint', event)
    await db.destroy()
  })
  const seed = () => Item.create({ n: 0, total: 9007199254740993n, amounts: [5n, -9007199254740993n] })
  it('detects an array without a scalar BigInt sibling', async () => {
    const doc = await Arrays.create({ amounts: [1n] })
    await doc.save()
    expect(event).not.toHaveBeenCalled()
  })
  it('detects an array in a child schema', async () => {
    const doc = await Nested.create({ children: [{ amounts: [1n] }] })
    await doc.save()
    expect(event).not.toHaveBeenCalled()
  })
  it('leaves an unchanged save silent', async () => {
    const doc = await seed()
    await doc.save()
    expect(event).not.toHaveBeenCalled()
    expect(await HistoryModel.countDocuments({ collectionId: doc._id })).toBe(1)
  })
  it('records only the unrelated change', async () => {
    const doc = await seed()
    doc.n = 1
    await doc.save()
    expect(event.mock.calls[0][0].patch).toEqual([
      { op: 'test', path: '/n', value: 0 },
      { op: 'replace', path: '/n', value: 1 },
    ])
  })
  it('preserves adjacent unsafe integers in a query assignment and its history', async () => {
    const { _id } = await seed()
    const value = 9007199254740992n
    await Item.updateOne({ _id }, { $set: { total: value } })
    const stored = await Item.collection.findOne({ _id }, { promoteLongs: false })
    expect(stored?.total.toString()).toBe(value.toString())
    const patch = [
      { op: 'test', path: '/total', value: '9007199254740993' },
      { op: 'replace', path: '/total', value: value.toString() },
    ]
    expect((await HistoryModel.findOne({ collectionId: _id, op: 'updateOne' }).lean())?.patch).toEqual(patch)
    expect(event).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ patch }))
    expect(event.mock.calls[0][0].doc.total).toBe(value)
  })

  it('preserves scalar and indexed Long arithmetic across the safe integer boundary', async () => {
    const { _id } = await seed()
    await Item.updateMany({ _id }, { $inc: { total: 1n, 'amounts.0': 1n }, $mul: { 'amounts.1': 2n } })
    const stored = await Item.collection.findOne({ _id }, { promoteLongs: false })
    expect(stored?.total.toString()).toBe('9007199254740994')
    expect(stored?.amounts.map(String)).toEqual(['6', '-18014398509481986'])
    const row = await HistoryModel.findOne({ collectionId: _id, op: 'updateMany' }).lean()
    expect(row?.patch).toEqual(
      expect.arrayContaining([
        { op: 'test', path: '/total', value: '9007199254740993' },
        { op: 'replace', path: '/total', value: '9007199254740994' },
        { op: 'test', path: '/amounts/0', value: '5' },
        { op: 'replace', path: '/amounts/0', value: '6' },
        { op: 'test', path: '/amounts/1', value: '-9007199254740993' },
        { op: 'replace', path: '/amounts/1', value: '-18014398509481986' },
      ]),
    )
    expect(event).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ patch: row?.patch }))
    expect(event.mock.calls[0][0].doc.amounts).toStrictEqual([6n, -18014398509481986n])
  })

  it('keeps native Long values in filtered positional increments', async () => {
    const { _id } = await seed()
    await Item.updateOne({ _id }, { $inc: { 'amounts.$[amount]': 1n } }, { arrayFilters: [{ amount: { $lt: 0n } }] })
    const stored = await Item.collection.findOne({ _id }, { promoteLongs: false })
    expect(stored?.amounts.map(String)).toEqual(['5', '-9007199254740992'])
    expect(event.mock.calls[0][0].doc.amounts).toEqual([5n, -9007199254740992n])
    expect((await HistoryModel.findOne({ collectionId: _id, op: 'updateOne' }).lean())?.patch).toEqual([
      { op: 'test', path: '/amounts/1', value: '-9007199254740993' },
      { op: 'replace', path: '/amounts/1', value: '-9007199254740992' },
    ])
  })

  it('uses exact decimal strings on both sides of a patch', async () => {
    const doc = await seed()
    doc.set('total', 9007199254740994n)
    doc.set('amounts.1', -9007199254740994n)
    await doc.save()
    const row = await HistoryModel.findOne({ collectionId: doc._id, version: 1 }).lean()
    expect(row?.patch).toEqual(
      expect.arrayContaining([
        { op: 'test', path: '/total', value: '9007199254740993' },
        { op: 'replace', path: '/total', value: '9007199254740994' },
        { op: 'test', path: '/amounts/1', value: '-9007199254740993' },
        { op: 'replace', path: '/amounts/1', value: '-9007199254740994' },
      ]),
    )
    expect(event.mock.calls[0][0].oldDoc.amounts).toStrictEqual([5n, -9007199254740993n])
  })
})
