import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { model, Schema, Types } from 'mongoose'
import { patchEventEmitter, patchHistoryPlugin } from '../src/index'
import { HistoryModel } from '../src/model'
import server from './mongo/server'

describe('BSON values across the store, history and events', () => {
  const db = server('bson-fidelity')
  const event = vi.fn()
  const schema = new Schema({
    owner: Schema.Types.ObjectId,
    at: Date,
    price: Schema.Types.Decimal128,
    bytes: Buffer,
    uuid: Schema.Types.UUID,
    metrics: { type: Map, of: Number },
    legs: [{ owner: Schema.Types.ObjectId, at: Date }],
    note: String,
  })
  schema.plugin(patchHistoryPlugin, { eventCreated: 'bson', eventDeleted: 'bson', eventUpdated: 'bson' })
  const Item = model('BsonFidelity', schema)
  beforeAll(async () => {
    await db.create()
    patchEventEmitter.on('bson', event)
  })
  afterAll(async () => {
    patchEventEmitter.off('bson', event)
    await db.destroy()
  })
  beforeEach(async () => {
    await Item.collection.deleteMany({})
    await HistoryModel.deleteMany({})
  })
  const sample = () => ({
    owner: new Types.ObjectId(),
    at: new Date('2025-01-02T01:02:03.456+02:00'),
    price: Types.Decimal128.fromString('9007199254740993.55'),
    bytes: Buffer.from([0, 127, 128, 255]),
    uuid: '550e8400-e29b-41d4-a716-446655440000',
  })
  it('preserves binary subtypes, bytes, precision and dates through creation and deletion', async () => {
    const input = sample()
    const { _id } = await Item.create(input)
    const stored = await Item.collection.findOne({ _id })
    await Item.findByIdAndDelete(_id)
    const history = await HistoryModel.collection.find({ collectionId: _id }).sort({ _id: 1 }).toArray()
    expect(history.map((h) => h.op)).toEqual(['create', 'findOneAndDelete'])
    expect(event).toHaveBeenCalledTimes(2)
    for (const doc of [stored, history[0].doc, history[1].doc, event.mock.calls[0][0].doc, event.mock.calls[1][0].oldDoc]) {
      expect(doc.owner.equals(input.owner)).toBe(true)
      expect(doc.at.getTime()).toBe(input.at.getTime())
      expect(doc.price._bsontype).toBe('Decimal128')
      expect(doc.price.toString()).toBe('9007199254740993.55')
      expect(doc.bytes.sub_type).toBe(0)
      expect(Buffer.from(doc.bytes.buffer)).toEqual(input.bytes)
      expect(doc.uuid.sub_type).toBe(4)
      expect(Buffer.from(doc.uuid.buffer).toString('hex')).toBe(input.uuid.replaceAll('-', ''))
    }
  })

  it('treats an equivalent ObjectId string and an equal Date as unchanged', async () => {
    const { owner, at } = sample()
    const { insertedId: _id } = await Item.collection.insertOne({ owner, at, legs: [] })
    const result = await Item.updateOne({ _id }, { $set: { owner: String(owner), at: new Date(at.getTime()) } })
    expect(result.modifiedCount).toBe(0)
    expect(event).not.toHaveBeenCalled()
    expect(await HistoryModel.countDocuments()).toBe(0)
  })

  it('uses exact Decimal128 digits and millisecond UTC dates in both sides of a patch', async () => {
    const input = sample()
    const { _id } = await Item.create({ at: input.at, price: input.price })
    event.mockClear()
    const at = new Date(input.at.getTime() + 1)
    const price = Types.Decimal128.fromString('9007199254740993.56')
    await Item.updateOne({ _id }, { $set: { price, at } })
    const stored = await Item.collection.findOne({ _id })
    expect(stored?.price.toString()).toBe(price.toString())
    expect(stored?.at.getTime()).toBe(at.getTime())
    const rows = await HistoryModel.find({ collectionId: _id, op: 'updateOne' }).lean()
    expect(rows).toHaveLength(1)
    const patch = rows[0].patch
    expect(patch).toHaveLength(4)
    expect(patch).toEqual(
      expect.arrayContaining([
        { op: 'test', path: '/price/$numberDecimal', value: input.price.toString() },
        { op: 'replace', path: '/price/$numberDecimal', value: price.toString() },
        { op: 'test', path: '/at', value: input.at.toISOString() },
        { op: 'replace', path: '/at', value: at.toISOString() },
      ]),
    )
    expect(event).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ patch }))
    expect(event.mock.calls[0][0].doc.at).toEqual(at)
    expect(JSON.stringify(event.mock.calls[0][0].doc.price)).toBe(JSON.stringify(stored?.price))
  })

  it.each(['$inc', '$mul'])('reads the exact Decimal128 result for %s', async (operator) => {
    const price = Types.Decimal128.fromString('9007199254740993.55')
    const { _id } = await Item.create({ price })
    event.mockClear()
    const operand = Types.Decimal128.fromString(operator === '$inc' ? '0.01' : '2')
    await Item.updateOne({ _id }, { [operator]: { price: operand } })
    const stored = await Item.collection.findOne({ _id })
    const expected = operator === '$inc' ? '9007199254740993.56' : '18014398509481987.10'
    expect(stored?.price.toString()).toBe(expected)
    const patch = [
      { op: 'test', path: '/price/$numberDecimal', value: price.toString() },
      { op: 'replace', path: '/price/$numberDecimal', value: expected },
    ]
    expect((await HistoryModel.findOne({ collectionId: _id, op: 'updateOne' }).lean())?.patch).toEqual(patch)
    expect(event).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ patch }))
    expect(event.mock.calls[0][0].doc.price.toString()).toBe(expected)
  })

  it('does not emit a creation when a date upsert disappears before fallback lookup', async () => {
    const transient = new Schema({ at: Date })
    const _id = new Types.ObjectId()
    let deleted = 0
    transient.post('findOneAndUpdate', async function () {
      deleted = (await this.model.collection.deleteOne({ _id })).deletedCount
    })
    transient.plugin(patchHistoryPlugin, { eventCreated: 'bson' })
    const Temporary = model('TransientBson', transient)
    const result = await Temporary.findOneAndUpdate({ _id }, { $set: { at: '2025-01-02T01:02:03.457+02:00' } }, { upsert: true, returnDocument: 'before' })
    expect(result).toBeNull()
    expect(deleted).toBe(1)
    expect(event).not.toHaveBeenCalled()
    expect(await HistoryModel.countDocuments({ collectionId: _id })).toBe(0)
  })

  it('keeps equivalent offset dates and identical bytes silent', async () => {
    const { at, bytes } = sample()
    const { _id } = await Item.create({ at, bytes })
    event.mockClear()
    for (const fields of [{ at: '2025-01-02T01:02:03.456+02:00' }, { bytes: Buffer.from(bytes) }]) {
      const result = await Item.updateOne({ _id }, { $set: fields })
      expect(result.modifiedCount).toBe(0)
      expect(event).not.toHaveBeenCalled()
    }
    expect(await HistoryModel.countDocuments({ collectionId: _id })).toBe(1)
  })

  it('records the cast date and binary bytes for changed assignments', async () => {
    const { at, bytes } = sample()
    const { _id } = await Item.create({ at, bytes })
    event.mockClear()
    const next = Buffer.from([255, 0, 130])
    await Item.updateOne({ _id }, { $set: { at: '2025-01-02T01:02:03.457+02:00', bytes: next } })
    const stored = await Item.collection.findOne({ _id })
    const entry = await HistoryModel.findOne({ collectionId: _id, op: 'updateOne' }).lean()
    expect(entry?.patch).toEqual(
      expect.arrayContaining([
        { op: 'test', path: '/at', value: at.toISOString() },
        { op: 'replace', path: '/at', value: stored?.at.toISOString() },
        { op: 'test', path: '/bytes', value: bytes.toString('base64') },
        { op: 'replace', path: '/bytes', value: next.toString('base64') },
      ]),
    )
    expect(event).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ patch: entry?.patch }))
    expect(event.mock.calls[0][0].doc.at).toEqual(stored?.at)
    expect(event.mock.calls[0][0].doc.bytes).toEqual(stored?.bytes)
  })

  it('keeps a nested date cast when the same command edits a sibling', async () => {
    const { owner, at } = sample()
    const { _id } = await Item.create({ legs: [{ owner, at }] })
    event.mockClear()
    const nextOwner = new Types.ObjectId()
    await Item.updateOne({ _id }, { $set: { 'legs.0.at': '2025-01-02T01:02:03.457+02:00', 'legs.0.owner': nextOwner } })
    const stored = await Item.collection.findOne({ _id })
    expect(event.mock.calls[0][0].doc.legs).toEqual(stored?.legs)
    expect((await HistoryModel.findOne({ collectionId: _id, op: 'updateOne' }).lean())?.patch).toContainEqual({ op: 'replace', path: '/legs/0/at', value: '2025-01-01T23:02:03.457Z' })
  })

  it('records the generated leg ID and the cast owner and date from the stored array', async () => {
    const { owner, at } = sample()
    const { insertedId: _id } = await Item.collection.insertOne({ legs: [] })
    await Item.updateOne({ _id }, { $push: { legs: { owner: String(owner), at: at.toISOString() } } })
    const stored = await Item.collection.findOne({ _id })
    const leg = stored?.legs[0]
    expect(leg._id).toBeInstanceOf(Types.ObjectId)
    expect(leg.owner).toEqual(owner)
    expect(leg.at).toEqual(at)
    const patch = [{ op: 'add', path: '/legs/0', value: { _id: String(leg._id), owner: String(owner), at: at.toISOString() } }]
    expect((await HistoryModel.findOne().lean())?.patch).toEqual(patch)
    expect(event).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ patch, doc: expect.objectContaining({ legs: [leg] }) }))
  })

  it('distinguishes removing a map key, setting null and removing a null field', async () => {
    const { insertedId: _id } = await Item.collection.insertOne({ metrics: { 'a/b~': 5, keep: 1 }, legs: [] })
    await Item.updateOne({ _id }, { $unset: { 'metrics.a/b~': 1 }, $set: { note: null } })
    expect(await Item.collection.findOne({ _id })).toMatchObject({ metrics: { keep: 1 }, note: null })
    await Item.updateOne({ _id }, { $unset: { note: 1 } })
    expect(await Item.collection.findOne({ _id })).not.toHaveProperty('note')
    const rows = await HistoryModel.find({ collectionId: _id }).sort({ version: 1 }).lean()
    expect(rows.map((h) => h.patch)).toEqual([
      [
        { op: 'test', path: '/metrics/a~1b~0', value: 5 },
        { op: 'remove', path: '/metrics/a~1b~0' },
        { op: 'add', path: '/note', value: null },
      ],
      [
        { op: 'test', path: '/note', value: null },
        { op: 'remove', path: '/note' },
      ],
    ])
    expect(event.mock.calls.map(([e]) => e.patch)).toEqual(rows.map((h) => h.patch))
  })
})
