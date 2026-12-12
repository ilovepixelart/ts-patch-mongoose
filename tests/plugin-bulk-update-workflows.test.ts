import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { connection, model, Schema, Types } from 'mongoose'
import { patchEventEmitter, patchHistoryPlugin, withPatchTransaction } from '../src/index'
import { HistoryModel } from '../src/model'
import { isMongooseLessThan8 } from '../src/version'
import server from './mongo/server'

describe('bulk update consumer workflows', () => {
  const db = server('bulk-workflows')
  const notify = vi.fn()
  const reason = vi.fn(() => 'sync')
  const options = { eventUpdated: 'bulk-change', omit: ['created', 'updated', 'aggregated'], getReason: reason }
  const timestamps = { createdAt: 'created', updatedAt: 'updated' } as const
  const details = new Schema({ parent: Schema.Types.ObjectId, group: Schema.Types.ObjectId, status: String }, { timestamps })
  details.plugin(patchHistoryPlugin, options)
  const afterDetailSelection = vi.fn(async () => {})
  details.pre('updateMany', async () => {
    await afterDetailSelection()
  })
  const Detail = model('BulkDetail', details)
  const leg = new Schema({ carrier: Number, vessel: String, voyage: String, mapped: Boolean }, { _id: false })
  const schema = new Schema({ pool: Number, week: Number, aggregated: Boolean, legs: [leg] }, { timestamps, discriminatorKey: 'kind' })
  schema.plugin(patchHistoryPlugin, options)
  const afterSelection = vi.fn(async () => {})
  schema.pre('updateMany', async () => {
    await afterSelection()
  })
  const Forecast = model('BulkForecast', schema)
  const Active = Forecast.discriminator('BulkActive', new Schema({ rateGroup: Number }))
  Forecast.discriminator('BulkPending', new Schema({}))
  beforeAll(async () => {
    await db.create()
    patchEventEmitter.on('bulk-change', notify)
  })
  afterAll(async () => {
    patchEventEmitter.off('bulk-change', notify)
    await db.destroy()
  })
  beforeEach(async () => {
    await Promise.all([Detail.collection.deleteMany({}), Forecast.collection.deleteMany({}), HistoryModel.deleteMany({})])
  })

  it('releases processed snapshot pairs before the next batch without reordering events', async () => {
    await Forecast.collection.insertMany(Array.from({ length: 501 }, (_, week) => ({ week })))
    const query = Forecast.updateMany({}, { $inc: { week: 1 } })
    let pending: { original: { week: number } }[] = []
    let order: number[] = []
    afterSelection.mockImplementationOnce(async () => {
      pending = Reflect.get(query, '_context').pendingUpdates
      order = pending.map((pair) => pair.original.week)
    })
    const remaining: number[] = []
    notify.mockImplementation(() => {
      remaining.push(pending.length)
    })
    await query.exec()
    expect(order).toHaveLength(501)
    expect(notify.mock.calls.map(([event]) => event.oldDoc.week)).toEqual(order)
    expect(remaining[499]).toBe(1)
    expect(remaining[500]).toBe(0)
    expect(await HistoryModel.countDocuments()).toBe(501)
  })

  it.each([false, true])(
    'records each status transition once across overlapping transactions with serialization = %s',
    async (serialized) => {
      const parent = new Types.ObjectId()
      const ids = Array.from({ length: 18 }, () => new Types.ObjectId())
      await Detail.collection.insertMany(ids.map((_id) => ({ _id, parent, status: 'open' })))
      if (!serialized) {
        // Force both initial transactions to see open statuses. A retry must read fresh values.
        let release!: () => void
        const gate = new Promise<void>((resolve) => {
          release = resolve
        })
        afterDetailSelection.mockImplementationOnce(() => gate).mockImplementationOnce(async () => release())
      }
      await Promise.all(
        [0, 6].map((start) =>
          withPatchTransaction(
            connection,
            async (session) => {
              const filter = { parent, _id: { $in: ids.slice(start, start + 12).map(String) } }
              const result = await Detail.updateMany(filter, { $set: { status: 'ignore' } }, { session })
              expect(result.matchedCount).toBe(12)
            },
            serialized ? { serializeBy: String(parent) } : {},
          ),
        ),
      )
      if (serialized) expect(afterDetailSelection).toHaveBeenCalledTimes(2)
      else expect(afterDetailSelection.mock.calls.length).toBeGreaterThan(2)
      expect(await Detail.countDocuments({ parent, status: 'ignore' })).toBe(ids.length)
      const expected = ids.map(String).sort()
      expect(notify.mock.calls.map(([event]) => String(event.doc._id)).sort()).toEqual(expected)
      const history = await HistoryModel.find().lean()
      expect(history.map((row) => String(row.collectionId)).sort()).toEqual(expected)
      for (const row of history) {
        expect(row.version).toBe(0)
        expect(row.patch).toEqual([
          { op: 'test', path: '/status', value: 'open' },
          { op: 'replace', path: '/status', value: 'ignore' },
        ])
      }
    },
    30000,
  )

  it('keeps scoped string IDs, no-ops and per-row versions aligned across a 500-row boundary', async () => {
    const parent = new Types.ObjectId()
    const rows = Array.from({ length: 503 }, (_, index) => ({ _id: new Types.ObjectId(), parent: index === 502 ? new Types.ObjectId() : parent, status: index === 499 ? 'ignore' : 'open' }))
    await Detail.collection.insertMany(rows)
    const filter = { parent, _id: { $in: rows.map((row) => String(row._id)) } }
    const query = Detail.updateMany(filter, { $set: { status: 'ignore' } })
    expect((await query.exec()).matchedCount).toBe(502)
    expect(query).not.toHaveProperty('_context.pendingUpdates')
    await Detail.updateMany(filter, { $set: { status: 'ignore' } })
    const changed = rows.filter((row) => row.parent === parent && row.status === 'open')
    expect(reason).toHaveBeenCalledTimes(changed.length)
    expect(notify).toHaveBeenCalledTimes(changed.length)
    const stored = await Detail.collection.find().toArray()
    const expectedIds = changed.map((row) => String(row._id)).sort()
    expect(stored.filter((row) => row.status === 'open').map((row) => row._id)).toEqual([rows[502]._id])
    const events = notify.mock.calls.map(([payload]) => payload)
    expect(events.map((e) => String(e.doc._id)).sort()).toEqual(expectedIds)
    const patch = [
      { op: 'test', path: '/status', value: 'open' },
      { op: 'replace', path: '/status', value: 'ignore' },
    ]
    const history = await HistoryModel.find().lean()
    expect(history.map((h) => String(h.collectionId)).sort()).toEqual(expectedIds)
    expect(history.every((h) => h.version === 0 && h.reason === 'sync' && h.op === 'updateMany')).toBe(true)
    for (const entry of history) expect(entry.patch).toEqual(patch)
    const group = new Types.ObjectId()
    await Detail.updateMany({ parent }, { $set: { group } })
    const added = await HistoryModel.find({ 'patch.path': '/group' }).lean()
    expect(added.map((h) => String(h.collectionId)).sort()).toEqual(
      rows
        .slice(0, 502)
        .map((row) => String(row._id))
        .sort(),
    )
    expect(await Detail.countDocuments({ parent, group })).toBe(502)
    for (const entry of added) {
      expect(entry.version).toBe(entry.collectionId.equals(rows[499]._id) ? 0 : 1)
      expect(entry.patch).toEqual([{ op: 'add', path: '/group', value: String(group) }])
    }
    // Consumers can serialize queued events after the next write has completed.
    for (const event of events) {
      expect(event.oldDoc._id).toEqual(event.doc._id)
      expect(event.oldDoc.status).toBe('open')
      expect(event.doc.status).toBe('ignore')
      expect(event.doc).not.toHaveProperty('group')
      expect(event.patch).toEqual(patch)
    }
  }, 20000)

  it('records only stored subtype fields when a bulk transition invalidates its filter', async () => {
    const { insertedIds } = await Forecast.collection.insertMany([1, 1, 2, 1].map((pool) => ({ kind: 'BulkPending', pool, legs: [] })))
    await Forecast.updateMany({ $and: [{ pool: 1 }, { _id: { $nin: [String(insertedIds[3])] } }] }, { $set: { kind: 'BulkActive', pool: null, rateGroup: 42 } }, { overwriteDiscriminatorKey: true })
    const stored = await Forecast.collection.find({ kind: 'BulkActive' }).toArray()
    expect(stored).toHaveLength(2)
    expect((await Forecast.distinct('_id', { kind: 'BulkPending' })).map(String).sort()).toEqual([String(insertedIds[2]), String(insertedIds[3])].sort())
    const history = await HistoryModel.find().lean()
    expect(history).toHaveLength(2)
    expect(notify).toHaveBeenCalledTimes(2)
    for (const row of stored) {
      expect(row.pool).toBeNull()
      expect(row.rateGroup).toBe(isMongooseLessThan8 ? undefined : 42)
      const event = notify.mock.calls.find(([e]) => row._id.equals(e.doc._id))?.[0]
      expect(event.oldDoc).toMatchObject({ pool: 1, kind: 'BulkPending' })
      expect(event.doc.kind).toBe(row.kind)
      expect(event.doc.pool).toBeNull()
      expect(event.doc.rateGroup).toBe(row.rateGroup)
      const entry = history.find((h) => h.collectionId.equals(row._id))
      expect(entry?.patch).toEqual(event.patch)
      const expected = [
        { op: 'test', path: '/kind', value: 'BulkPending' },
        { op: 'replace', path: '/kind', value: row.kind },
        { op: 'test', path: '/pool', value: 1 },
        { op: 'replace', path: '/pool', value: null },
      ]
      if (row.rateGroup !== undefined) expected.push({ op: 'add', path: '/rateGroup', value: 42 })
      expect(entry?.patch).toHaveLength(expected.length)
      expect(entry?.patch).toEqual(expect.arrayContaining(expected))
    }
  })

  it('bypasses snapshot reads and callbacks for explicitly ignored aggregation maintenance', async () => {
    const { insertedIds } = await Forecast.collection.insertMany([false, false, false].map((aggregated) => ({ aggregated })))
    const read = vi.spyOn(Forecast, 'find')
    const result = await Forecast.updateMany({ _id: { $in: [insertedIds[0], insertedIds[2]] } }, { $set: { aggregated: true } }).setOptions({ ignoreHook: true })
    expect(result.modifiedCount).toBe(2)
    expect(read).not.toHaveBeenCalled()
    expect(await Forecast.distinct('_id', { aggregated: false })).toEqual([insertedIds[1]])
    expect(reason).not.toHaveBeenCalled()
    expect(notify).not.toHaveBeenCalled()
    expect(await HistoryModel.countDocuments()).toBe(0)
  })

  it('publishes nothing if the database write fails after snapshot selection', async () => {
    await Detail.collection.insertMany([{ status: 'open' }, { status: 'open' }])
    const failure = new Error('blocked after snapshot')
    const query = Detail.updateMany({}, { $set: { status: 'ignore' } })
    vi.spyOn(Detail.collection, 'updateMany').mockImplementationOnce(() => {
      throw failure
    })
    await expect(query.exec()).rejects.toBe(failure)
    expect(query).not.toHaveProperty('_context.pendingUpdates')
    expect(await Detail.countDocuments({ status: 'open' })).toBe(2)
    expect(reason).not.toHaveBeenCalled()
    expect(notify).not.toHaveBeenCalled()
    expect(await HistoryModel.countDocuments()).toBe(0)
  })

  it.each(['pendingUpdates', 'filteredOriginals'] as const)('releases %s when later middleware rejects a retained query', async (field) => {
    const rows = Array.from({ length: 501 }, () => ({ week: 1, legs: [{ mapped: false }] }))
    await Forecast.collection.insertMany(rows)
    const query = field === 'pendingUpdates' ? Forecast.updateMany({}, { $inc: { week: 1 } }) : Forecast.updateMany({}, { $set: { 'legs.$[leg].mapped': true } }, { arrayFilters: [{ 'leg.mapped': false }] })
    const failure = new Error('veto')
    afterSelection.mockImplementationOnce(async () => {
      expect(query).toHaveProperty(`_context.${field}.length`, rows.length)
      throw failure
    })
    await expect(query.exec()).rejects.toBe(failure)
    expect(query).not.toHaveProperty(`_context.${field}`)
    expect(await Forecast.countDocuments({ week: 1, 'legs.mapped': false })).toBe(rows.length)
    expect(reason).not.toHaveBeenCalled()
    expect(notify).not.toHaveBeenCalled()
    expect(await HistoryModel.countDocuments()).toBe(0)
  })

  it('preserves the rejection when an ignored update has no snapshots', async () => {
    const failure = new Error('maintenance veto')
    afterSelection.mockRejectedValueOnce(failure)
    await expect(
      Forecast.updateMany({}, { $inc: { week: 1 } })
        .setOptions({ ignoreHook: true })
        .exec(),
    ).rejects.toBe(failure)
  })

  it.each([true, false])(
    'keeps filtered readbacks and deferred events aligned across batches (commit=%s)',
    async (commit) => {
      const match = { carrier: 7, vessel: ' A ', voyage: 'v1', mapped: false }
      const miss = { ...match, carrier: 8 }
      const rows = Array.from({ length: 501 }, (_, i) => ({ _id: new Types.ObjectId(), kind: 'BulkActive', week: 1, legs: i === 500 ? [match, miss, match] : [miss] }))
      await Forecast.collection.insertMany(rows)
      const abort = new Error('abort')
      const run = withPatchTransaction(connection, async (session) => {
        const query = Active.updateMany({ week: 1 }, { $set: { week: 2, 'legs.$[leg].mapped': true } }, { session, arrayFilters: [{ 'leg.carrier': 7, 'leg.vessel': { $regex: /^\s*a\s*$/i }, 'leg.voyage': { $regex: /^V1$/i } }] })
        expect((await query.exec()).matchedCount).toBe(rows.length)
        expect(query).not.toHaveProperty('_context.filteredOriginals')
        expect(notify).not.toHaveBeenCalled()
        if (!commit) throw abort
      })
      if (commit) await run
      else await expect(run).rejects.toBe(abort)
      const count = commit ? rows.length : 0
      expect(await Active.countDocuments({ week: 2 })).toBe(count)
      expect(notify).toHaveBeenCalledTimes(count)
      const history = await HistoryModel.find().lean()
      expect(history).toHaveLength(count)
      const last = rows[500]
      const stored = await Forecast.collection.findOne({ _id: last._id })
      expect(stored?.legs.map((l: { mapped: boolean }) => l.mapped)).toEqual([commit, false, commit])
      if (!commit) return
      const byId = new Map(history.map((h) => [String(h.collectionId), h]))
      expect([...byId.keys()].sort()).toEqual(rows.map((r) => String(r._id)).sort())
      expect(notify.mock.calls.map(([event]) => String(event.doc._id)).sort()).toEqual([...byId.keys()].sort())
      for (const [event] of notify.mock.calls) {
        const entry = byId.get(String(event.doc._id))
        expect(entry?.patch).toEqual(event.patch)
        expect(event.oldDoc.week).toBe(1)
        expect(event.doc.week).toBe(2)
        const expected: { op: string; path: string; value: number | boolean }[] = [
          { op: 'test', path: '/week', value: 1 },
          { op: 'replace', path: '/week', value: 2 },
        ]
        if (event.doc._id.equals(last._id)) {
          expect(event.oldDoc.legs).toEqual(last.legs)
          expect(event.doc.legs).toEqual(stored?.legs)
          for (const path of ['/legs/0/mapped', '/legs/2/mapped']) {
            expected.push({ op: 'test', path, value: false }, { op: 'replace', path, value: true })
          }
        }
        expect(entry?.patch).toHaveLength(expected.length)
        expect(entry?.patch).toEqual(expect.arrayContaining(expected))
      }
    },
    20000,
  )
})
