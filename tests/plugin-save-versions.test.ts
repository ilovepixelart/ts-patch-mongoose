import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import mongoose from 'mongoose'
import { patchEventEmitter, patchHistoryPlugin } from '../src/index'
import { HistoryModel } from '../src/model'
import server from './mongo/server'

describe('saved version keys', () => {
  const db = server('saved-versions')
  const created = vi.fn()
  const updated = vi.fn()
  const makeModel = (name: string, versionKey: string | false, omit: string[] = []) => {
    const schema = new mongoose.Schema({ label: String, items: [String] }, { versionKey })
    schema.plugin(patchHistoryPlugin, { eventCreated: 'created', eventUpdated: 'updated', omit })
    return mongoose.model(name, schema)
  }
  const transformed = new mongoose.Schema({ label: String })
  transformed.post('save', (doc) => {
    doc.label = 'changed after save'
  })
  transformed.plugin(patchHistoryPlugin, { eventCreated: 'created' })
  const Transformed = mongoose.model('TransformedSave', transformed)
  const noVersion = new mongoose.Schema({ label: String }, { toObject: { versionKey: false } })
  noVersion.plugin(patchHistoryPlugin, { eventCreated: 'created' })
  const Suppressed = mongoose.model('SuppressedVersion', noVersion)
  const Default = makeModel('DefaultKey', '__v')
  const Custom = makeModel('CustomKey', 'revision')
  const Hidden = makeModel('HiddenKey', 'revision', ['revision'])
  const Disabled = makeModel('DisabledKey', false)
  beforeAll(async () => {
    await db.create()
    patchEventEmitter.on('created', created)
    patchEventEmitter.on('updated', updated)
  })
  afterAll(async () => {
    patchEventEmitter.off('created', created)
    patchEventEmitter.off('updated', updated)
    await db.destroy()
  })
  beforeEach(async () => {
    await HistoryModel.deleteMany({})
  })
  it.each([
    ['__v', Default],
    ['revision', Custom],
  ] as const)('uses the stored version on create and successive array saves for %s', async (key, Model) => {
    const doc = await Model.create({ label: 'a', items: [] })
    expect(created.mock.calls[0]?.[0].doc[key]).toBe(0)
    expect((await HistoryModel.findOne({ op: 'create' }).lean())?.doc).toHaveProperty(key, 0)
    for (let n = 1; n <= 2; n++) {
      doc.items.push(String(n))
      await doc.save()
      const stored = await Model.collection.findOne({ _id: doc._id })
      expect(stored?.[key]).toBe(n)
      const event = updated.mock.calls[n - 1]?.[0]
      expect(event.oldDoc[key]).toBe(n - 1)
      expect(event.doc[key]).toBe(n)
      const row = await HistoryModel.findOne({ version: n }).lean()
      expect(row?.patch).toEqual(
        expect.arrayContaining([
          { op: 'test', path: `/${key}`, value: n - 1 },
          { op: 'replace', path: `/${key}`, value: n },
        ]),
      )
    }
    await doc.save()
    expect(updated).toHaveBeenCalledTimes(2)
  })
  it('omits a custom key in stored history while exposing the saved value to update listeners', async () => {
    const doc = await Hidden.create({ items: [] })
    expect(created.mock.calls[0]?.[0].doc).not.toHaveProperty('revision')
    doc.items.push('a')
    await doc.save()
    expect(updated.mock.calls[0]?.[0].doc.revision).toBe(1)
    expect((await HistoryModel.findOne({ version: 1 }).lean())?.patch).toEqual([{ op: 'add', path: '/items/0', value: 'a' }])
  })
  it('does not capture unsaved changes from earlier post-save hooks', async () => {
    const doc = await Transformed.create({ label: 'stored' })
    expect(doc.label).toBe('changed after save')
    expect(await Transformed.collection.findOne({ _id: doc._id })).toMatchObject({ label: 'stored', __v: 0 })
    expect(created.mock.calls[0]?.[0].doc).toMatchObject({ label: 'stored', __v: 0 })
  })

  it('honors schema-level version suppression on creation', async () => {
    const doc = await Suppressed.create({ label: 'stored' })
    expect(await Suppressed.collection.findOne({ _id: doc._id })).toHaveProperty('__v', 0)
    expect(created.mock.calls[0]?.[0].doc).not.toHaveProperty('__v')
  })

  it('does not synthesize a version when versioning is disabled', async () => {
    const doc = await Disabled.create({ items: [] })
    doc.items.push('a')
    await doc.save()
    expect(created.mock.calls[0]?.[0].doc).not.toHaveProperty('__v')
    expect(updated.mock.calls[0]?.[0].doc).not.toHaveProperty('__v')
    expect((await HistoryModel.findOne({ version: 1 }).lean())?.patch).toEqual([{ op: 'add', path: '/items/0', value: 'a' }])
  })
})
