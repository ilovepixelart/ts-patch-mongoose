import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import mongoose from 'mongoose'
import { patchEventEmitter, patchHistoryPlugin } from '../src/index'
import { HistoryModel } from '../src/model'
import server from './mongo/server'

describe('event-only omissions', () => {
  const db = server('event-omit')
  const notify = vi.fn()
  const metadata = vi.fn(() => ({}))
  const preDelete = vi.fn(async (_docs: unknown[]) => {})
  const schema = new mongoose.Schema({ internal: String, name: String, details: [{ token: String, label: String }], tags: { type: Map, of: String } })
  schema.plugin(patchHistoryPlugin, {
    eventCreated: 'filtered',
    eventDeleted: 'filtered',
    eventUpdated: 'filtered',
    omit: ['internal'],
    eventOmit: ['details.token', 'tags.a/b'],
    getMetadata: metadata,
    preDelete,
  })
  const Item = mongoose.model('FilteredItem', schema)
  beforeAll(async () => {
    await db.create()
    patchEventEmitter.on('filtered', notify)
  })
  afterAll(async () => {
    patchEventEmitter.off('filtered', notify)
    await db.destroy()
  })
  const seed = () => Item.create({ internal: 'private', name: 'a', details: [{ token: 'secret1', label: 'visible' }], tags: { 'a/b': 'secret2', public: 'keep' } })
  it('distinguishes serialized event IDs from raw snapshot IDs passed to callbacks', async () => {
    const item = await seed()
    await Item.deleteOne({ _id: item._id })
    const [created, deleted] = notify.mock.calls
    expect(created[0].doc._id).toBe(String(item._id))
    expect(deleted[0].oldDoc._id).toBe(String(item._id))
    const [candidates] = preDelete.mock.calls[0]
    expect(candidates).toHaveLength(1)
    for (const snapshot of [candidates[0], ...metadata.mock.calls.map((call) => call.at(0))]) {
      expect(snapshot).toMatchObject({ _id: item._id, internal: 'private' })
      expect(snapshot).not.toHaveProperty('save')
    }
  })

  it('filters both sides of changes and values inside added and removed objects', async () => {
    const doc = await seed()
    await Item.updateOne({ _id: doc._id }, { $set: { name: 'b', 'tags.a/b': 'secret3', 'details.0.token': 'secret4' } })
    await Item.updateOne({ _id: doc._id }, { $push: { details: { token: 'secret5', label: 'added' } } })
    await Item.updateOne({ _id: doc._id }, { $pop: { details: 1 } })
    await Item.deleteOne({ _id: doc._id })
    expect(notify).toHaveBeenCalledTimes(5)
    expect(JSON.stringify(notify.mock.calls)).not.toMatch(/secret|private|token|a~1b/)
    expect(notify.mock.calls[0][0].doc.tags).toEqual({ public: 'keep' })
    expect(notify.mock.calls[1][0].patch.map(({ path }: { path: string }) => path)).toEqual(['/name', '/name'])
    expect(notify.mock.calls[4][0].oldDoc.details[0].label).toBe('visible')
    const history = JSON.stringify(await HistoryModel.find({ collectionId: doc._id }).lean())
    for (const secret of ['secret1', 'secret3', 'secret4', 'secret5']) expect(history).toContain(secret)
    expect(history).not.toContain('private')
  })
  it('records hidden changes without emitting an empty update or filtering getters', async () => {
    const doc = await seed()
    await Item.updateOne({ _id: doc._id }, { $set: { 'details.0.token': 'changed' } })
    expect(notify).toHaveBeenCalledTimes(1)
    expect(metadata).toHaveBeenLastCalledWith(expect.objectContaining({ details: [expect.objectContaining({ token: 'changed' })] }))
    expect(await HistoryModel.countDocuments({ collectionId: doc._id })).toBe(2)
  })
})
