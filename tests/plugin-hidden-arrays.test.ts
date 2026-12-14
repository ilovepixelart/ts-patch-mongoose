import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { connection, model, Schema, Types } from 'mongoose'
import { patchEventEmitter, patchHistoryPlugin, withPatchTransaction } from '../src/index'
import { HistoryModel } from '../src/model'
import server from './mongo/server'

describe('whole-array writes to schema-hidden route keys', () => {
  const db = server('hidden-array')
  const notify = vi.fn()
  const metadata = vi.fn(() => ({}))
  const schema = new Schema(
    {
      routes: { type: [String], select: false, default: () => ['default'] },
      secret: { type: String, select: false },
      label: String,
    },
    { timestamps: true },
  )
  schema.plugin(patchHistoryPlugin, { omit: ['__v', 'createdAt', 'updatedAt'], eventUpdated: 'route-change', getMetadata: metadata })
  const Route = model('HiddenRoute', schema)
  const _id = new Types.ObjectId()
  beforeAll(async () => {
    await db.create()
    patchEventEmitter.on('route-change', notify)
  })
  afterAll(async () => {
    patchEventEmitter.off('route-change', notify)
    await db.destroy()
  })
  beforeEach(async () => {
    await Route.collection.deleteMany({})
    await HistoryModel.deleteMany({})
    await Route.collection.insertOne({ _id, routes: ['old'], secret: 'private', label: 'A' })
  })
  it.each(['save', 'findByIdAndUpdate', 'updateMany'])('skips an identical array assigned by %s', async (method) => {
    if (method === 'save') {
      const route = await Route.findById(_id).orFail()
      route.routes = ['old']
      await route.save()
      await route.save()
    } else if (method === 'updateMany') await Route.updateMany({}, { $set: { routes: ['old'] } })
    else await Route.findByIdAndUpdate(_id, { $set: { routes: ['old'] } }, { returnDocument: 'after' })
    expect(await HistoryModel.countDocuments()).toBe(0)
    expect(notify).not.toHaveBeenCalled()
    expect(metadata).not.toHaveBeenCalled()
  })
  it.each(['save', 'query'])('records just a sibling change on %s without forwarding hidden values', async (method) => {
    if (method === 'save') {
      const route = await Route.findById(_id).orFail()
      route.routes = ['old']
      route.label = 'B'
      await route.save()
    } else await Route.findByIdAndUpdate(_id, { $set: { routes: ['old'], label: 'B' } }, { returnDocument: 'after' })
    expect((await HistoryModel.findOne().orFail()).patch).toEqual([
      { op: 'test', path: '/label', value: 'A' },
      { op: 'replace', path: '/label', value: 'B' },
    ])
    expect(notify).toHaveBeenCalledTimes(1)
    for (const snapshot of [notify.mock.calls[0][0].oldDoc, notify.mock.calls[0][0].doc, metadata.mock.calls[0]?.at(0)]) {
      expect(snapshot).not.toHaveProperty('routes')
      expect(snapshot).not.toHaveProperty('secret')
    }
  })
  it('compares each document independently in one batch', async () => {
    const changed = new Types.ObjectId()
    await Route.collection.insertOne({ _id: changed, routes: ['other'], label: 'A' })
    await Route.updateMany({}, { $set: { routes: ['old'] } })
    const history = await HistoryModel.find().lean()
    expect(history.map((row) => String(row.collectionId))).toEqual([String(changed)])
    expect(notify).toHaveBeenCalledTimes(1)
    expect(notify.mock.calls[0][0].oldDoc).not.toHaveProperty('routes')
  })
  it('does not cast an identical large array a second time for the simulated document', async () => {
    const cast = vi.spyOn(schema.path('routes'), 'cast')
    const routes = Array.from({ length: 1000 }, (_, i) => String(i))
    await Route.collection.updateOne({ _id }, { $set: { routes } })
    await Route.updateOne({ _id }, { $set: { routes, label: 'B' } })
    expect(cast.mock.calls.filter(([value]) => Array.isArray(value) && value.length === routes.length)).toHaveLength(1)
    expect((await Route.collection.findOne({ _id }))?.routes).toEqual(routes)
    expect(notify.mock.calls[0][0].doc).not.toHaveProperty('routes')
  })
  it('preserves distinct values and order for same-length assignments', async () => {
    await Route.collection.updateOne({ _id }, { $set: { routes: ['one', 'two'] } })
    await Route.updateOne({ _id }, { $set: { routes: ['two', 'one'] } })
    expect((await Route.collection.findOne({ _id }))?.routes).toEqual(['two', 'one'])
    expect((await HistoryModel.findOne().orFail()).patch).toEqual([{ op: 'add', path: '/routes', value: ['two', 'one'] }])
  })
  it('compares cast values separately for each row and records the actual stored types', async () => {
    const typed = new Schema({ codes: { type: [Number], select: false }, label: String })
    typed.plugin(patchHistoryPlugin, { eventUpdated: 'route-change' })
    const Typed = model('TypedRoutes', typed)
    const first = new Types.ObjectId()
    const second = new Types.ObjectId()
    await Typed.collection.insertMany([
      { _id: first, codes: [1], label: 'A' },
      { _id: second, codes: [2], label: 'A' },
    ])
    await Typed.updateMany({}, { $set: { codes: ['1'], label: 'B' } })
    const rows = await HistoryModel.find().lean()
    expect(rows).toHaveLength(2)
    for (const id of [first, second]) {
      const stored = await Typed.collection.findOne({ _id: id })
      expect(stored?.codes).toEqual([1])
      const row = rows.find((entry) => entry.collectionId.equals(id))
      const event = notify.mock.calls.find(([e]) => String(e.doc._id) === String(id))?.[0]
      const ops = row?.patch?.filter((op) => op.path === '/codes')
      expect(ops).toEqual(id === first ? [] : [{ op: 'add', path: '/codes', value: stored?.codes }])
      expect(event.patch).toEqual(row?.patch)
      expect(event.oldDoc).not.toHaveProperty('codes')
      expect(event.doc.codes).toEqual(id === first ? undefined : stored?.codes)
    }
  })

  it('honors a query setter when the raw array equals the stored value', async () => {
    const setter = vi.fn((values: string[]) => values.map((v) => v.toUpperCase()))
    const normalized = new Schema({ routes: { type: [String], select: false, set: setter } })
    normalized.plugin(patchHistoryPlugin, { eventUpdated: 'route-change' })
    const Normalized = model('NormalizedRoutes', normalized)
    await Normalized.collection.insertOne({ _id, routes: ['old'] })
    await Normalized.findByIdAndUpdate(_id, { $set: { routes: ['old'] } })
    const stored = await Normalized.collection.findOne({ _id })
    expect(stored?.routes).toEqual(['OLD'])
    expect(setter).toHaveBeenCalledTimes(1)
    expect(notify).toHaveBeenCalledTimes(1)
    expect(notify.mock.calls[0][0].doc.routes).toEqual(stored?.routes)
    expect((await HistoryModel.findOne().orFail()).patch).toEqual([{ op: 'add', path: '/routes', value: stored?.routes }])
  })

  it('does not mistake a matching prefix for a full match after a setter expands its input', async () => {
    const expanded = new Schema({ routes: { type: [String], select: false, set: (value: string[]) => [...value, 'two'] } })
    expanded.plugin(patchHistoryPlugin, { eventUpdated: 'route-change' })
    const Expanded = model('ExpandedRoutes', expanded)
    await Expanded.collection.insertOne({ _id, routes: ['one', 'two', 'three'] })
    await Expanded.updateOne({ _id }, { $set: { routes: ['one'] } })
    const stored = await Expanded.collection.findOne({ _id })
    expect(stored?.routes).toEqual(['one', 'two'])
    expect((await HistoryModel.findOne().orFail()).patch).toEqual([{ op: 'add', path: '/routes', value: stored?.routes }])
  })
  it('records only the actual winner of a broad single-row assignment', async () => {
    const other = new Types.ObjectId()
    await Route.collection.insertOne({ _id: other, routes: ['different'], label: 'A' })
    await Route.updateOne({ label: 'A' }, { $set: { routes: ['new'] } })
    const winner = await Route.collection.findOne({ routes: 'new' })
    expect(winner).not.toBeNull()
    expect(await HistoryModel.countDocuments()).toBe(1)
    expect((await HistoryModel.findOne().orFail()).collectionId).toEqual(winner?._id)
    expect(notify).toHaveBeenCalledTimes(1)
    expect(notify.mock.calls[0][0].oldDoc).not.toHaveProperty('routes')
  })
  it('tolerates a non-list omit option on an existing document save', async () => {
    const legacy = new Schema({ routes: { type: [String], select: false }, tags: [String] })
    legacy.plugin(patchHistoryPlugin, { omit: { secret: true } as unknown as string[] })
    const Legacy = model('LegacyRouteOptions', legacy)
    await Legacy.collection.insertOne({ _id, routes: ['old'], tags: ['one'] })
    const doc = await Legacy.findById(_id).orFail()
    doc.routes = ['old']
    doc.tags.push('two')
    await doc.save()
    expect((await Legacy.collection.findOne({ _id }))?.tags).toEqual(['one', 'two'])
    const row = await HistoryModel.findOne().orFail()
    expect(row.patch).toContainEqual({ op: 'add', path: '/tags/1', value: 'two' })
    expect(row.patch?.some((op) => op.path === '/routes')).toBe(false)
  })
  it.each([['routes'], 'routes', 'routesBackup'].map((omit) => ({ omit })))('honors exact omit paths for $omit without expanding unrelated projections', async ({ omit }) => {
    const scoped = new Schema({ routes: { type: [String], select: false }, label: String })
    scoped.plugin(patchHistoryPlugin, { omit: omit as string[], eventUpdated: 'route-change' })
    const name = Array.isArray(omit) ? 'List' : omit
    const Scoped = model(`ScopedRoute${name}`, scoped)
    await Scoped.collection.insertOne({ _id, routes: ['old'], label: 'A' })
    const read = vi.spyOn(Scoped.collection, 'find')
    await Scoped.updateOne({ _id }, { $set: { routes: ['old'], label: 'B' } })
    expect(read.mock.calls[0][1]?.projection?.routes).toEqual(omit === 'routesBackup' ? { $slice: 2 } : 0)
    expect((await HistoryModel.findOne().orFail()).patch).toEqual([
      { op: 'test', path: '/label', value: 'A' },
      { op: 'replace', path: '/label', value: 'B' },
    ])
  })

  it('keeps hidden ObjectId arrays out of the comparison projection', async () => {
    const schema = new Schema({ refs: { type: [Schema.Types.ObjectId], select: false } })
    schema.plugin(patchHistoryPlugin, { eventUpdated: 'route-change' })
    const Links = model('HiddenLinks', schema)
    const previous = new Types.ObjectId()
    const next = new Types.ObjectId()
    await Links.collection.insertOne({ _id, refs: [previous] })
    const read = vi.spyOn(Links.collection, 'find')
    await Links.updateOne({ _id }, { $set: { refs: [next] } })
    expect(read.mock.calls[0][1]?.projection?.refs).toBe(0)
    expect(notify.mock.calls[0][0].oldDoc).not.toHaveProperty('refs')
    expect((await Links.collection.findOne({ _id }))?.refs).toEqual([next])
    expect(JSON.stringify((await HistoryModel.findOne().orFail()).patch)).not.toContain(String(previous))
  })

  it('releases snapshots when later middleware disables recording', async () => {
    const schema = new Schema({ routes: { type: [String], select: false } })
    schema.plugin(patchHistoryPlugin, { eventUpdated: 'route-change', eventDeleted: 'route-change' })
    schema.pre(['updateMany', 'deleteMany'], function () {
      this.setOptions({ ignoreHook: true })
    })
    const Silent = model('SilentRoutes', schema)
    await Silent.collection.insertOne({ _id, routes: ['old'] })
    const update = Silent.updateMany({ _id }, { $set: { routes: ['new'] } })
    expect((await update).modifiedCount).toBe(1)
    const remove = Silent.deleteMany({ _id })
    expect((await remove).deletedCount).toBe(1)
    expect(remove).not.toHaveProperty('_context.deletedDocs')
    expect(update).not.toHaveProperty('_context.pendingUpdates')
    expect(notify).not.toHaveBeenCalled()
    expect(await HistoryModel.countDocuments()).toBe(0)
  })

  it('keeps hidden document arrays outside primitive comparisons', async () => {
    const leg = new Schema({ key: String }, { _id: false })
    const nested = new Schema({ legs: { type: [leg], select: false } })
    nested.plugin(patchHistoryPlugin, { eventUpdated: 'route-change' })
    const Nested = model('NestedRoutes', nested)
    await Nested.collection.insertOne({ _id, legs: [{ key: 'private' }] })
    const read = vi.spyOn(Nested.collection, 'find')
    await Nested.updateOne({ _id }, { $set: { legs: [{ key: 'new' }] } })
    expect(read.mock.calls[0][1]?.projection?.legs).toBe(0)
    expect(notify.mock.calls[0][0].oldDoc).not.toHaveProperty('legs')
    expect((await Nested.collection.findOne({ _id }))?.legs).toEqual([{ key: 'new' }])
    await Nested.updateOne({ _id }, { $set: { legs: [] } })
    expect(read.mock.calls[1][1]?.projection?.legs).toBe(0)
    expect((await Nested.collection.findOne({ _id }))?.legs).toEqual([])
  })

  it('keeps an unchanged hidden array out of unrelated save reads', async () => {
    const route = await Route.findById(_id).orFail()
    const read = vi.spyOn(Route.collection, 'findOne')
    route.label = 'B'
    await route.save()
    expect(read).toHaveBeenCalledTimes(1)
    expect(read.mock.calls[0][1]?.projection).toMatchObject({ routes: 0, secret: 0 })
  })
  it('compares against the session snapshot and publishes only committed assignments', async () => {
    await withPatchTransaction(connection, async (session) => {
      await Route.updateOne({ _id }, { $set: { routes: ['new'] } }, { session })
      await Route.findByIdAndUpdate(_id, { routes: ['new'] }, { session, returnDocument: 'after' })
      expect(notify).not.toHaveBeenCalled()
    })
    expect(notify).toHaveBeenCalledTimes(1)
    expect(await HistoryModel.countDocuments()).toBe(1)
  })
  it('does not expand event visibility when the array is redacted', async () => {
    const redacted = new Schema({ routes: { type: [String], select: false }, label: String })
    redacted.plugin(patchHistoryPlugin, { eventUpdated: 'route-change', eventOmit: ['routes'] })
    const Private = model('RedactedRoute', redacted)
    await Private.collection.insertOne({ _id, routes: ['old'], label: 'A' })
    await Private.updateOne({ _id }, { $set: { routes: ['new'], label: 'B' } })
    expect(notify).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(notify.mock.calls[0][0])).not.toContain('routes')
    expect((await HistoryModel.findOne().orFail()).patch).toContainEqual({ op: 'add', path: '/routes', value: ['new'] })
  })
  it('keeps a changed assignment visible without disclosing its previous contents', async () => {
    await Route.updateOne({ _id }, { $set: { routes: ['new'] } })
    expect((await Route.collection.findOne({ _id }))?.routes).toEqual(['new'])
    expect((await HistoryModel.findOne().orFail()).patch).toEqual([{ op: 'add', path: '/routes', value: ['new'] }])
    expect(notify.mock.calls[0][0].oldDoc).not.toHaveProperty('routes')
    expect(notify.mock.calls[0][0].doc.routes).toEqual(['new'])
  })
  it('reads only one extra element to distinguish a matching prefix from the entire array', async () => {
    await Route.collection.updateOne({ _id }, { $set: { routes: ['old', 'other', 'third'] } })
    const read = vi.spyOn(Route.collection, 'find')
    await Route.updateOne({ _id }, { $set: { routes: ['old'] } })
    expect(read).toHaveBeenCalledTimes(1)
    expect(read.mock.calls[0][1]?.projection).toMatchObject({ routes: { $slice: 2 }, secret: 0 })
    expect((await HistoryModel.findOne().orFail()).patch).toEqual([{ op: 'add', path: '/routes', value: ['old'] }])
  })
  it('distinguishes an absent array from an assignment equal to the schema default', async () => {
    await Route.collection.updateOne({ _id }, { $unset: { routes: 1 } })
    await Route.updateOne({ _id }, { $set: { routes: ['default'] } })
    expect((await HistoryModel.findOne().orFail()).patch).toEqual([{ op: 'add', path: '/routes', value: ['default'] }])
  })
  it('tracks clearing a hidden array once, including an empty-to-empty retry', async () => {
    for (let i = 0; i < 2; i++) await Route.findByIdAndUpdate(_id, { $set: { routes: [] } })
    expect((await Route.collection.findOne({ _id }))?.routes).toEqual([])
    expect(notify).toHaveBeenCalledTimes(1)
    const rows = await HistoryModel.find().lean()
    expect(rows.map((row) => row.patch)).toEqual([[{ op: 'add', path: '/routes', value: [] }]])
  })
  it('discards a failed cast and compares the next write against stored values', async () => {
    const query = Route.updateOne({ _id }, { $set: { routes: ['new'], label: { bad: true } } } as never)
    await expect(query.exec()).rejects.toThrow(/cast/i)
    expect(query).not.toHaveProperty('_context.pendingUpdates')
    expect(await HistoryModel.countDocuments()).toBe(0)
    expect(notify).not.toHaveBeenCalled()
    expect((await Route.collection.findOne({ _id }))?.routes).toEqual(['old'])
    await Route.updateOne({ _id }, { $set: { routes: ['new'] } })
    expect(notify).toHaveBeenCalledTimes(1)
    expect((await HistoryModel.findOne().orFail()).version).toBe(0)
  })
  it.each(['old', 'new'])('compares hidden assignments alongside a server-evaluated field (%s)', async (value) => {
    const mixed = new Schema({ routes: { type: [String], select: false, default: () => ['invented'] }, extra: Schema.Types.Mixed })
    mixed.plugin(patchHistoryPlugin, { eventUpdated: 'route-change', getMetadata: metadata })
    const Mixed = model(`MixedRoute${value}`, mixed)
    await Mixed.collection.insertOne({ _id, routes: ['old'], extra: 1 })
    await Mixed.updateOne({ _id }, { $set: { routes: [value], extra: 2 } })
    const stored = await Mixed.collection.findOne({ _id })
    expect(stored?.routes).toEqual([value])
    const row = await HistoryModel.findOne().orFail()
    expect(row.patch?.filter((op) => op.path === '/routes')).toEqual(value === 'old' ? [] : [{ op: 'add', path: '/routes', value: stored?.routes }])
    const event = notify.mock.calls[0][0]
    expect(event.oldDoc).not.toHaveProperty('routes')
    expect(event.doc.routes).toEqual(value === 'old' ? undefined : stored?.routes)
    expect(event.patch).toEqual(row.patch)
  })
  it('keeps a changed hidden assignment alongside an array-filtered update', async () => {
    const scoped = new Schema({ routes: { type: [String], select: false }, legs: [new Schema({ n: Number }, { _id: false })] })
    scoped.plugin(patchHistoryPlugin, { eventUpdated: 'route-change' })
    const Scoped = model('ArrayFilteredRoute', scoped)
    await Scoped.collection.insertOne({ _id, routes: ['old'], legs: [{ n: 1 }, { n: 2 }] })
    await Scoped.updateMany({}, { $set: { routes: ['new'], 'legs.$[leg].n': 3 } }, { arrayFilters: [{ 'leg.n': 1 }] })
    const stored = await Scoped.collection.findOne({ _id })
    expect(stored?.legs).toEqual([{ n: 3 }, { n: 2 }])
    expect((await HistoryModel.findOne().orFail()).patch).toContainEqual({ op: 'add', path: '/routes', value: stored?.routes })
    expect(notify.mock.calls[0][0].oldDoc).not.toHaveProperty('routes')
  })
  it('identifies the real winner on readback when a non-winner has a longer matching prefix', async () => {
    const schema = new Schema({ routes: { type: [String], select: false }, extra: Schema.Types.Mixed })
    schema.plugin(patchHistoryPlugin, { eventUpdated: 'route-change' })
    const Broad = model('ReadbackRoute', schema)
    const other = new Types.ObjectId()
    await Broad.collection.insertMany([
      { _id, routes: ['A', 'B', 'C'], extra: 1 },
      { _id: other, routes: ['A', 'B', 'D'], extra: 1 },
    ])
    await Broad.updateOne({}, { $set: { routes: ['A'], extra: 2 } })
    const winner = await Broad.collection.findOne({ extra: 2 })
    expect(winner?.routes).toEqual(['A'])
    const rows = await HistoryModel.find().lean()
    expect(rows.map((row) => String(row.collectionId))).toEqual([String(winner?._id)])
    expect(rows[0].patch).toContainEqual({ op: 'add', path: '/routes', value: ['A'] })
    expect(notify).toHaveBeenCalledTimes(1)
    expect(notify.mock.calls[0][0].oldDoc).not.toHaveProperty('routes')
  })
  it('keeps partially matching private arrays distinct and delivers independent readback arrays', async () => {
    const schema = new Schema({ routes: { type: [String], select: false }, extra: Schema.Types.Mixed })
    schema.plugin(patchHistoryPlugin, { eventUpdated: 'route-change' })
    const Mixed = model('PartialRoutes', schema)
    const routes = Array.from({ length: 1000 }, (_, i) => String(i))
    const positions = [undefined, 0, Math.floor(routes.length / 2), routes.length - 1]
    const docs = positions.map((position) => {
      const previous = routes.slice()
      if (position !== undefined) previous[position] = 'private'
      return { _id: new Types.ObjectId(), routes: previous, extra: 0 }
    })
    await Mixed.collection.insertMany(docs)
    await Mixed.updateMany({}, { $set: { routes, extra: 1 } })

    const rows = await HistoryModel.find().lean()
    expect(rows).toHaveLength(docs.length)
    expect(notify).toHaveBeenCalledTimes(docs.length)
    const payloads = new Set()
    for (const { _id, routes: previous } of docs) {
      const changed = previous.includes('private')
      const row = rows.find((entry) => String(entry.collectionId) === String(_id))
      const event = notify.mock.calls.find(([event]) => String(event.doc._id) === String(_id))?.[0]
      expect(row?.patch?.filter((op) => op.path === '/routes')).toEqual(changed ? [{ op: 'add', path: '/routes', value: routes }] : [])
      expect(event?.patch).toEqual(row?.patch)
      expect(event.oldDoc).not.toHaveProperty('routes')
      if (changed) {
        expect(event.doc.routes).toEqual(routes)
        payloads.add(event.doc.routes)
      } else expect(event.doc).not.toHaveProperty('routes')
    }
    expect(payloads.size).toBe(3)
  })

  it('keeps equal before-images private and isolates changed payloads across a readback batch', async () => {
    const mixed = new Schema({ routes: { type: [String], select: false }, extra: Schema.Types.Mixed })
    mixed.plugin(patchHistoryPlugin, { eventUpdated: 'route-change' })
    const Batch = model('RepeatedHiddenBatch', mixed)
    const ids = Array.from({ length: 501 }, () => new Types.ObjectId())
    await Batch.collection.insertMany(ids.map((_id, i) => ({ _id, routes: [i === 0 || i === 500 ? 'different' : 'same'], extra: 1 })))
    await Batch.updateMany({}, { $set: { routes: ['same'], extra: 2 } })
    expect(notify).toHaveBeenCalledTimes(ids.length)
    const events = notify.mock.calls.map(([event]) => event)
    expect(events.every((event) => !Object.hasOwn(event.oldDoc, 'routes'))).toBe(true)
    const changed = events.filter((event) => event.doc.routes)
    expect(changed.map((event) => String(event.doc._id)).sort()).toEqual([String(ids[0]), String(ids[500])].sort())
    expect(changed[0].doc.routes).not.toBe(changed[1].doc.routes)
    expect(await HistoryModel.countDocuments({ 'patch.path': '/routes' })).toBe(2)
  })
  it('keeps unrelated snapshots projected and uses one read', async () => {
    const read = vi.spyOn(Route.collection, 'find')
    await Route.updateOne({ _id }, { $set: { label: 'B' } })
    expect(read).toHaveBeenCalledTimes(1)
    expect(read.mock.calls[0][1]?.projection).toMatchObject({ routes: 0, secret: 0 })
    expect(notify.mock.calls[0][0].doc).not.toHaveProperty('routes')
  })
})
