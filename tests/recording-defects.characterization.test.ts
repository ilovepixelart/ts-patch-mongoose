import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import mongoose, { Schema } from 'mongoose'
import em from '../src/em'
import { patchHistoryPlugin } from '../src/index'
import { HistoryModel } from '../src/model'
import server from './mongo/server'

// Characterization: what the plugin records today where history disagrees with what MongoDB stored.
// History is computed in pre hooks from a simulation of the update applied to every document the
// filter matches, so it describes the plugin's prediction, not the write. Each test pins one such
// case as it is; a fix changes its expectation.

interface Line {
  k: string
  v: number
}

interface Doc {
  sku: string
  count: number
  tags: string[]
  lines: Line[]
  metrics?: Map<string, number>
  extra?: Record<string, unknown>
  secret?: string
}

const CREATED = 'defects-created'
const UPDATED = 'defects-updated'
const DELETED = 'defects-deleted'

const predeleted: string[][] = []
const events: string[] = []

const schema = new Schema<Doc>({
  sku: String,
  count: { type: Number, default: 0 },
  tags: [String],
  lines: [new Schema<Line>({ k: String, v: Number }, { _id: false })],
  metrics: { type: Map, of: Number },
  extra: Schema.Types.Mixed,
  secret: { type: String, select: false },
})
schema.plugin(patchHistoryPlugin, {
  eventCreated: CREATED,
  eventUpdated: UPDATED,
  eventDeleted: DELETED,
  omit: ['__v'],
  preDelete: async (docs) => {
    predeleted.push(docs.map((doc) => String((doc as { sku?: string }).sku)))
  },
})
const Item = mongoose.model<Doc>('DefectItem', schema)

type Recorded = { op: string; sku?: string; patch?: { op: string; path: string; value?: unknown }[] }

// The entries written after the setup, oldest first, without their ids and dates.
const recorded = async (): Promise<Recorded[]> => {
  const rows = await HistoryModel.find({ modelName: 'DefectItem', version: { $gt: 0 } })
    .sort({ _id: 1 })
    .lean()
  const deletes = await HistoryModel.find({ modelName: 'DefectItem', op: { $in: ['deleteOne', 'deleteMany', 'findOneAndDelete'] } })
    .sort({ _id: 1 })
    .lean()
  return [...rows, ...deletes].map((h) => ({
    op: h.op,
    ...(h.doc ? { sku: (h.doc as { sku?: string }).sku } : {}),
    ...(h.patch?.length ? { patch: JSON.parse(JSON.stringify(h.patch)).filter((op: { op: string }) => op.op !== 'test') } : {}),
  }))
}

// Three documents a, b and c, created in that order.
const seed = async (extra: Partial<Doc> = {}) => {
  for (const sku of ['a', 'b', 'c'])
    await Item.create({
      sku,
      tags: ['x', 'y'],
      lines: [
        { k: 'p', v: 1 },
        { k: 'q', v: 2 },
      ],
      ...extra,
    })
}

describe('characterization: recording defects', () => {
  const instance = server('recording-defects')
  const listen = (name: string) => () => events.push(name)
  const listeners = [CREATED, UPDATED, DELETED].map((name) => [name, listen(name)] as const)

  beforeAll(async () => {
    await instance.create()
    for (const [name, fn] of listeners) em.on(name, fn)
  })

  afterAll(async () => {
    for (const [name, fn] of listeners) em.off(name, fn)
    await instance.destroy()
  })

  beforeEach(async () => {
    await Item.collection.deleteMany({})
    await HistoryModel.deleteMany({})
    predeleted.length = 0
  })

  it('updateOne records only the one document changed among three matches', async () => {
    await seed()
    const result = await Item.updateOne({}, { $set: { count: 5 } })
    expect(result.modifiedCount).toBe(1)
    const changed = await Item.findOne({ count: 5 }).orFail()
    expect(await HistoryModel.find({ op: 'updateOne' }).lean()).toMatchObject([{ collectionId: changed._id }])
  })

  it('sorted findOneAndUpdate records only the returned target', async () => {
    await seed()
    const updated = await Item.findOneAndUpdate({}, { $set: { count: 5 } }, { sort: { sku: -1 }, new: true })
    expect(updated?.sku).toBe('c')
    expect(await HistoryModel.find({ op: 'findOneAndUpdate' }).lean()).toMatchObject([{ collectionId: updated?._id }])
  })

  it('a conditional $pull records the stored change', async () => {
    await seed()
    await Item.updateOne({ sku: 'a' }, { $pull: { lines: { v: { $gt: 1 } } } })
    expect((await Item.findOne({ sku: 'a' }).lean())?.lines).toEqual([{ k: 'p', v: 1 }])
    expect((await recorded()).map((r) => r.patch)).toEqual([[{ op: 'remove', path: '/lines/1' }]])
  })

  it('a positional $ update records the stored change', async () => {
    await seed()
    await Item.updateOne({ sku: 'a', 'lines.k': 'q' }, { $set: { 'lines.$.v': 9 } })
    expect((await Item.findOne({ sku: 'a' }).lean())?.lines).toEqual([
      { k: 'p', v: 1 },
      { k: 'q', v: 9 },
    ])
    expect((await recorded()).map((r) => r.patch)).toEqual([[{ op: 'replace', path: '/lines/1/v', value: 9 }]])
  })

  it('a $push at position 0 records the resulting order', async () => {
    await seed()
    await Item.updateOne({ sku: 'a' }, { $push: { tags: { $each: ['w'], $position: 0 } } })
    expect((await Item.findOne({ sku: 'a' }).lean())?.tags).toEqual(['w', 'x', 'y'])
    expect((await recorded()).map((r) => r.patch)).toEqual([
      [
        { op: 'replace', path: '/tags/1', value: 'x' },
        { op: 'replace', path: '/tags/0', value: 'w' },
        { op: 'add', path: '/tags/2', value: 'y' },
      ],
    ])
  })

  it('a pipeline update records the stored change', async () => {
    await seed()
    await Item.updateOne({ sku: 'a' }, [{ $set: { count: { $add: ['$count', 3] } } }], { updatePipeline: true } as never)
    expect((await Item.findOne({ sku: 'a' }).lean())?.count).toBe(3)
    expect((await recorded()).map((r) => r.patch)).toEqual([[{ op: 'replace', path: '/count', value: 3 }]])
  })

  it('records every changed element for $[] and skips unchanged rows', async () => {
    await seed()
    await Item.collection.updateOne({ sku: 'b' }, { $set: { lines: [] } })
    events.length = 0
    await Item.updateMany({}, { $inc: { 'lines.$[].v': 1 } })
    expect(events).toEqual([UPDATED, UPDATED])
    const rows = await recorded()
    expect(rows).toHaveLength(2)
    for (const row of rows)
      expect(row.patch).toEqual(
        expect.arrayContaining([
          { op: 'replace', path: '/lines/0/v', value: 2 },
          { op: 'replace', path: '/lines/1/v', value: 3 },
        ]),
      )
  })

  it('tracks $sort and $slice together with a renamed sibling field', async () => {
    await seed()
    await Item.updateOne({ sku: 'a' }, { $push: { tags: { $each: ['z'], $sort: -1, $slice: 2 } }, $rename: { count: 'total' } }, { strict: false })
    expect((await recorded())[0]?.patch).toEqual(
      expect.arrayContaining([
        { op: 'replace', path: '/tags/0', value: 'z' },
        { op: 'remove', path: '/count' },
        { op: 'add', path: '/total', value: 0 },
      ]),
    )
  })

  it('captures pipeline removals after the filter stops matching', async () => {
    await seed()
    await Item.updateOne({ sku: 'a' }, [{ $set: { sku: 'd' } }, { $unset: 'tags' }], { updatePipeline: true } as never)
    expect((await recorded())[0]?.patch).toEqual(
      expect.arrayContaining([
        { op: 'replace', path: '/sku', value: 'd' },
        { op: 'remove', path: '/tags' },
      ]),
    )
  })

  it('characterization: Model.bulkWrite records nothing', async () => {
    await seed()
    await Item.bulkWrite([{ updateOne: { filter: { sku: 'a' }, update: { $set: { count: 1 } } } }, { deleteOne: { filter: { sku: 'b' } } }, { insertOne: { document: { sku: 'd' } } }])
    expect((await Item.find({}).sort({ sku: 1 }).lean()).map((d) => d.sku)).toEqual(['a', 'c', 'd'])
    expect(await recorded()).toEqual([])
    expect(await HistoryModel.countDocuments({ modelName: 'DefectItem' })).toBe(3)
  })

  it('sorted findOneAndDelete hands the deleted target to preDelete and records it', async () => {
    await seed()
    const deleted = await Item.findOneAndDelete({}, { sort: { sku: -1 } })
    expect(deleted?.sku).toBe('c')
    expect(predeleted).toEqual([['c']])
    expect((await recorded()).map((r) => r.sku)).toEqual(['c'])
  })

  // Each update reads the last version, then writes its entry; holding each write until both updates
  // reach it puts both reads before either write, as two writers can.
  it('overlapping updates reserve distinct versions', async () => {
    await seed()
    const create = HistoryModel.create.bind(HistoryModel)
    let release = () => {}
    const bothRead = new Promise<void>((resolve) => {
      release = resolve
    })
    let waiting = 0
    const held = vi.spyOn(HistoryModel, 'create').mockImplementation((async (...args: Parameters<typeof create>) => {
      waiting += 1
      if (waiting === 2) release()
      await bothRead
      return create(...args)
    }) as never)
    try {
      await Promise.all([1, 2].map((n) => Item.updateOne({ sku: 'a' }, { $inc: { count: n } })))
    } finally {
      held.mockRestore()
    }
    const versions = (await HistoryModel.find({ modelName: 'DefectItem', version: { $gt: 0 } }).lean()).map((h) => h.version)
    expect(versions.sort()).toEqual([1, 2])
  })

  it('preserves the original Mixed snapshot when a nested field changes', async () => {
    await seed({ extra: { count: 4, constructor: { x: 1 } } })
    await Item.updateOne({ sku: 'a' }, { $inc: { 'extra.count': 2 } })
    expect(await Item.collection.findOne({ sku: 'a' })).toMatchObject({ extra: { count: 6 } })
    expect((await recorded())[0]?.patch).toEqual([{ op: 'replace', path: '/extra/count', value: 6 }])
  })

  it('records the exact BSON timestamp assigned by the server', async () => {
    await seed({ extra: { existing: true } })
    await Item.updateOne({ sku: 'a' }, { $currentDate: { 'extra.ts': { $type: 'timestamp' } } } as never)
    const stored = await Item.collection.findOne({ sku: 'a' })
    const timestamp = stored?.extra?.ts
    expect(timestamp).toBeInstanceOf(mongoose.mongo.Timestamp)
    expect((await recorded())[0]?.patch).toEqual([{ op: 'add', path: '/extra/ts', value: JSON.parse(JSON.stringify(timestamp)) }])
  })

  it('tracks an implicit assignment alongside a null operator argument', async () => {
    await seed()
    await Item.updateOne({ sku: 'a' }, { $set: null, count: 2 } as never)
    expect(await Item.collection.findOne({ sku: 'a' })).toMatchObject({ count: 2 })
    expect((await recorded())[0]?.patch).toEqual([{ op: 'replace', path: '/count', value: 2 }])
  })

  it('does not record a findOneAndUpdate with no update document', async () => {
    await seed()
    await Item.findOneAndUpdate({ sku: 'a' }, undefined)
    expect(await recorded()).toEqual([])
    expect(await Item.collection.findOne({ sku: 'a' })).toMatchObject({ count: 0 })
  })

  it('uses the explicit session for both snapshots of a Mixed update', async () => {
    await seed({ extra: { count: 1 } })
    const session = await Item.startSession()
    const listener = vi.fn()
    em.on(UPDATED, listener)
    try {
      session.startTransaction()
      await Item.collection.updateOne({ sku: 'a' }, { $set: { 'extra.count': 4 } }, { session })
      const options = { session, ignorePatchHistory: true }
      await Item.updateOne({ sku: 'a' }, { $inc: { 'extra.count': 2 } }, options)
      expect(listener).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ oldDoc: expect.objectContaining({ extra: { count: 4 } }), doc: expect.objectContaining({ extra: { count: 6 } }) }))
      await session.abortTransaction()
      expect(await Item.collection.findOne({ sku: 'a' })).toMatchObject({ extra: { count: 1 } })
    } finally {
      em.off(UPDATED, listener)
      await session.endSession()
    }
  })

  it('records a cast Map as a JSON object', async () => {
    await seed()
    await Item.updateOne({ sku: 'a' }, { $set: { metrics: { total: '2' } } } as never)
    expect(await Item.collection.findOne({ sku: 'a' })).toMatchObject({ metrics: { total: 2 } })
    expect((await recorded())[0]?.patch).toEqual([{ op: 'add', path: '/metrics', value: { total: 2 } }])
  })

  it('captures implicit assignments to Mixed fields', async () => {
    await seed()
    await Item.updateOne({ sku: 'a' }, { 'extra.value': 42 })
    expect((await recorded())[0]?.patch).toEqual([{ op: 'add', path: '/extra', value: { value: 42 } }])
  })

  it('skips a strict-mode no-op', async () => {
    await seed()
    await Item.updateOne({ sku: 'a' }, { $set: { notInSchema: 1 } } as never)
    expect(await Item.collection.findOne({ sku: 'a' })).not.toHaveProperty('notInSchema')
    expect(await recorded()).toEqual([])
  })

  it.each([true, false])('respects strict=%s when a valid path changes too', async (strict) => {
    await seed()
    await Item.updateOne({ sku: 'a' }, { $set: { count: 2, notInSchema: 1 } } as never, { strict })
    const stored = await Item.collection.findOne({ sku: 'a' })
    expect(stored).toMatchObject({ count: 2 })
    expect(Object.hasOwn(stored ?? {}, 'notInSchema')).toBe(!strict)
    expect((await recorded())[0]?.patch).toEqual([{ op: 'replace', path: '/count', value: 2 }, ...(strict ? [] : [{ op: 'add', path: '/notInSchema', value: 1 }])])
  })

  it('characterization: a select: false path is recorded in the create entry', async () => {
    await Item.create({ sku: 'a', secret: 'hash' })
    const created = await HistoryModel.findOne({ modelName: 'DefectItem', op: 'create' }).lean()
    expect((created?.doc as { secret?: string } | undefined)?.secret).toBe('hash')
  })
})
