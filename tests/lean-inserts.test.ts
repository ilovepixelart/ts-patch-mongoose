import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest'

import mongoose from 'mongoose'
import { patchEventEmitter, patchHistoryPlugin } from '../src/index'
import { insertSnapshot, observeLeanInserts } from '../src/lean-inserts'
import { HistoryModel } from '../src/model'
import server from './mongo/server'

describe('lean insertMany BSON snapshots', () => {
  const db = server('lean-inserts')
  const event = vi.fn()
  const schema = new mongoose.Schema({ name: String, info: Object, values: [mongoose.Schema.Types.Mixed], at: Date, note: String })
  schema.plugin(patchHistoryPlugin, { eventCreated: 'lean-created', omit: ['__v'] })
  const Item = mongoose.model('LeanInsert', schema)
  beforeAll(async () => {
    await db.create()
    patchEventEmitter.on('lean-created', event)
  })
  afterAll(async () => {
    patchEventEmitter.off('lean-created', event)
    await db.destroy()
  })
  const check = async (model: typeof Item, ignoreUndefined?: boolean) => {
    const _id = new mongoose.Types.ObjectId()
    const input = { _id, name: String(_id), note: undefined, info: { ok: 1, missing: undefined }, values: [undefined, null, { ok: 2, missing: undefined }], at: new Date() }
    const options = { lean: true, ...(ignoreUndefined !== undefined && { ignoreUndefined }) }
    await model.insertMany([input], options)
    const stored = await model.collection.findOne({ _id }, { projection: { __v: 0 } })
    const entry = await HistoryModel.collection.findOne({ collectionId: _id })
    const payload = event.mock.calls.find(([{ doc }]) => String(doc._id) === String(_id))?.[0]
    expect(payload?.doc).toStrictEqual(stored)
    expect(entry?.doc).toStrictEqual(stored)
    expect(Object.hasOwn(input, 'note')).toBe(true)
    expect(input.note).toBeUndefined()
    expect(input.info.missing).toBeUndefined()
    expect(input.values[0]).toBeUndefined()
  }
  it('matches stored nested fields and array slots under concurrent overrides', async () => {
    await Promise.all([check(Item), check(Item, true), check(Item, false)])
  })
  it('normalizes a partial success and registers only one observer per connection', async () => {
    const id = new mongoose.Types.ObjectId()
    const duplicate = new mongoose.Types.ObjectId()
    await Item.collection.insertOne({ _id: duplicate })
    const options = { lean: true, ignoreUndefined: true }
    await Item.insertMany([{ name: 'initial' }], options)
    const listeners = Item.db.listenerCount('operation-start')
    await expect(Item.insertMany([{ _id: id, name: 'stored', note: undefined, values: [undefined] }, { _id: duplicate }], options)).rejects.toMatchObject({ code: 11000 })
    expect(Item.db.listenerCount('operation-start')).toBe(listeners)
    const stored = await Item.collection.findOne({ _id: id }, { projection: { __v: 0 } })
    const entry = await HistoryModel.collection.findOne({ collectionId: id })
    expect(entry?.doc).toStrictEqual(stored)
    expect(event.mock.calls.at(-1)?.[0].doc).toStrictEqual(stored)
  })
  it('respects connection defaults and explicit false', async () => {
    const connection = await mongoose.createConnection(inject('mongoUri'), { dbName: 'lean-defaults', ignoreUndefined: true }).asPromise()
    try {
      const Other = connection.model('OtherLeanInsert', schema)
      await Other.init()
      await check(Other)
      await check(Other, false)
    } finally {
      await connection.dropDatabase()
      await connection.close()
    }
  })
})

describe('lean snapshot option tracking', () => {
  it('uses BSON defaults without a connected database and copies only changed containers', async () => {
    const connection = mongoose.createConnection()
    try {
      observeLeanInserts(connection)
      const unchanged = [1, new Date(), new mongoose.Types.ObjectId()]
      const doc = { unchanged, slots: [undefined, null], nested: { value: undefined } }
      connection.emit('operation-start', { method: 'insertMany', params: [[null, doc], { lean: true }] })
      const snapshot = insertSnapshot(doc, doc)
      expect(snapshot).toStrictEqual({ unchanged, slots: [null, null], nested: { value: null } })
      expect(snapshot.unchanged).toBe(unchanged)
      expect(doc.nested.value).toBeUndefined()
      connection.emit('operation-start', { method: 'insertMany', params: [[doc], { lean: true, ignoreUndefined: true }] })
      expect(insertSnapshot(doc, doc)).toStrictEqual({ unchanged, slots: [null, null], nested: {} })
    } finally {
      await connection.close()
    }
  })
})
