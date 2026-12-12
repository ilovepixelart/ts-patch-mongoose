import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import mongoose from 'mongoose'
import { patchEventEmitter, patchHistoryPlugin } from '../src/index'
import { HistoryModel } from '../src/model'
import server from './mongo/server'

describe('history and live snapshots after each write', () => {
  const db = server('replay-fields')
  const updated = vi.fn()
  const metadata = vi.fn((_doc: unknown) => ({}))
  const schema = new mongoose.Schema({ sku: String, count: Number, note: String, label: String })
  schema.plugin(patchHistoryPlugin, { eventUpdated: 'snapshot', getMetadata: metadata })
  const Item = mongoose.model('ReplayItem', schema)
  const timedSchema = new mongoose.Schema({ count: Number }, { timestamps: true })
  timedSchema.plugin(patchHistoryPlugin, { eventUpdated: 'snapshot' })
  const Timed = mongoose.model('ReplayTimed', timedSchema)
  beforeAll(async () => {
    await db.create()
    patchEventEmitter.on('snapshot', updated)
  })
  afterAll(async () => {
    patchEventEmitter.off('snapshot', updated)
    await db.destroy()
  })
  it.each([
    ['matched upsert', { $inc: { count: 1 } }, true],
    ['insert-only values', { $inc: { count: 1 }, $setOnInsert: { label: 'ignored' } }, true],
    ['unset', { $unset: { note: 1 } }, false],
    ['rename', { $rename: { note: 'label' } }, false],
  ] as const)('keeps missing fields absent for %s', async (sku, update, upsert) => {
    const { insertedId: _id } = await Item.collection.insertOne({ sku, count: 1, note: 'before' })
    await Item.updateOne({ _id }, update, { upsert })
    const stored = await Item.collection.findOne({ _id })
    expect(updated).toHaveBeenCalledTimes(1)
    expect(updated.mock.calls[0][0].doc).toStrictEqual(stored)
    expect(metadata.mock.calls.at(-1)?.[0]).toStrictEqual(stored)
  })
  it('leaves createdAt absent on a legacy document while updating updatedAt', async () => {
    const { insertedId: _id } = await Timed.collection.insertOne({ count: 0 })
    await Timed.updateOne({ _id }, { $inc: { count: 1 } })
    const stored = await Timed.collection.findOne({ _id })
    expect(stored).not.toHaveProperty('createdAt')
    expect(stored?.updatedAt).toBeInstanceOf(Date)
    expect(updated.mock.calls[0][0].doc).toStrictEqual(stored)
  })
  it('replays a sequence from the stored create snapshot through each version', async () => {
    const { _id } = await Item.create({ sku: 'chain', count: 0, note: 'first' })
    const first = await HistoryModel.findOne({ collectionId: _id }).lean()
    const state = { ...first?.doc } as Record<string, unknown>
    expect(state).toStrictEqual(await Item.collection.findOne({ _id }))
    const steps = [
      () => Item.updateOne({ _id }, { $inc: { count: 2 }, $setOnInsert: { label: 'ignored' } }, { upsert: true }),
      () => Item.updateOne({ _id }, { $rename: { note: 'label' } }),
      () => Item.updateOne({ _id }, { $unset: { label: 1 } }),
      () => Item.findOneAndUpdate({ _id }, { $set: { note: 'again' } }),
      () => Item.replaceOne({ _id }, { sku: 'replacement', count: 9, __v: 0 }),
    ]
    for (const [index, write] of steps.entries()) {
      await write()
      const rows = await HistoryModel.find({ collectionId: _id, version: index + 1 }).lean()
      expect(rows).toHaveLength(1)
      for (const op of rows[0].patch ?? []) {
        expect(op.path).toMatch(/^[/]\w+$/)
        const key = op.path.slice(1)
        expect(Object.hasOwn(state, key)).toBe(op.op !== 'add')
        if (op.op === 'test') expect(state[key]).toStrictEqual(op.value)
        else if (op.op === 'remove') expect(Reflect.deleteProperty(state, key)).toBe(true)
        else state[key] = op.value
      }
      const stored = await Item.collection.findOne({ _id })
      expect(state).toStrictEqual(stored)
      expect(updated.mock.calls[index][0].doc).toStrictEqual(stored)
    }
  })
})
