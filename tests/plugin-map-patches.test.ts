import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import mongoose from 'mongoose'
import { patchEventEmitter, patchHistoryPlugin } from '../src/index'
import { HistoryModel } from '../src/model'
import server from './mongo/server'

describe('Map patches', () => {
  const db = server('map-patches')
  const schema = new mongoose.Schema({ label: String, metrics: { type: Map, of: Number } })
  const listener = vi.fn()
  schema.plugin(patchHistoryPlugin, { eventUpdated: 'metrics-updated', omit: ['__v', 'metrics.private'] })
  const Item = mongoose.model('MapSnapshot', schema)
  const before = { label: 'same', metrics: { 'a/b~': 3, private: 8 } }
  beforeAll(async () => {
    await db.create()
    patchEventEmitter.on('metrics-updated', listener)
  })
  afterAll(async () => {
    patchEventEmitter.off('metrics-updated', listener)
    await db.destroy()
  })
  beforeEach(async () => {
    await Item.collection.deleteMany({})
    await HistoryModel.deleteMany({})
    await Item.collection.insertOne(structuredClone(before))
  })
  it.each(['replaceOne', 'findOneAndReplace'] as const)('retains the original value in the %s removal test', async (method) => {
    if (method === 'replaceOne') await Item.replaceOne({}, { label: 'same' })
    else await Item.findOneAndReplace({}, { label: 'same' })
    expect(await Item.collection.findOne({})).not.toHaveProperty('metrics')
    const patch = [
      { op: 'test', path: '/metrics', value: { 'a/b~': 3 } },
      { op: 'remove', path: '/metrics' },
    ]
    expect((await HistoryModel.find().lean()).map((row) => row.patch)).toEqual([patch])
    expect(listener).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ patch }))
  })
  it('escapes Map keys and preserves the cast value on replacement', async () => {
    await Item.replaceOne(
      {},
      {
        label: 'same',
        metrics: new Map([
          ['a/b~', 5],
          ['private', 12],
        ]),
      },
    )
    expect(await Item.collection.findOne({})).toMatchObject({ metrics: { 'a/b~': 5, private: 12 } })
    expect((await HistoryModel.findOne().lean())?.patch).toEqual([
      { op: 'test', path: '/metrics/a~1b~0', value: 3 },
      { op: 'replace', path: '/metrics/a~1b~0', value: 5 },
    ])
  })
  it('does not publish a second event for an omitted-only Map change', async () => {
    const doc = await Item.findOne().orFail()
    doc.metrics?.set('a/b~', 4)
    await doc.save()
    doc.metrics?.set('private', 12)
    await doc.save()
    expect((await Item.collection.findOne({}))?.metrics).toEqual({ 'a/b~': 4, private: 12 })
    expect(listener).toHaveBeenCalledTimes(1)
    expect(await HistoryModel.countDocuments()).toBe(1)
  })

  it('records no change for an untouched Map on save', async () => {
    const doc = await Item.findOne().orFail()
    await doc.save()
    expect(await HistoryModel.countDocuments()).toBe(0)
    expect(listener).not.toHaveBeenCalled()
  })
})
