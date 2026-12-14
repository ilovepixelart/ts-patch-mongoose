import { beforeEach, describe, expect, it } from 'vitest'

import mongoose, { model, Schema } from 'mongoose'
import { patchHistoryPlugin } from '../src/index'
import { HistoryModel } from '../src/model'
import { assertPatchPath, assertPatchPathPrefix, assertPatchValue, findPatch } from './assert-helpers'
import { useDatabase } from './mongo/server'

// --- All mongoose schema types ---

const hasDouble = 'Double' in Schema.Types
const hasInt32 = 'Int32' in Schema.Types
const hasBigInt = 'BigInt' in Schema.Types

const AllTypesSchema = new Schema(
  {
    str: String,
    num: Number,
    bool: Boolean,
    date: Date,
    objectId: Schema.Types.ObjectId,
    decimal: Schema.Types.Decimal128,
    uuid: Schema.Types.UUID,
    buf: Buffer,
    mixed: Schema.Types.Mixed,
    nested: { deep: { value: String } },
    map: { type: Map, of: String },
    arrStr: [String],
    arrNum: [Number],
    arrObjectId: [Schema.Types.ObjectId],
    arrNested: [new Schema({ label: String, score: Number }, { _id: false })],
  },
  { timestamps: true },
)

const SchemaTypes = Schema.Types as unknown as Record<string, never>
if (hasDouble) AllTypesSchema.add({ dbl: SchemaTypes.Double })
if (hasInt32) AllTypesSchema.add({ int32: SchemaTypes.Int32 })
if (hasBigInt) AllTypesSchema.add({ bigint: SchemaTypes.BigInt })

AllTypesSchema.plugin(patchHistoryPlugin, {
  omit: ['__v', 'createdAt', 'updatedAt'],
})

const AllTypesModel = model('AllTypes', AllTypesSchema)

describe('plugin — all mongoose schema types', () => {
  useDatabase('plugin-all-types')

  beforeEach(async () => {
    await mongoose.connection.collection('alltypes').deleteMany({})
    await mongoose.connection.collection('history').deleteMany({})
  })

  it('should create and track a document with every schema type', async () => {
    const refId = new mongoose.Types.ObjectId()
    const doc = await AllTypesModel.create({
      str: 'hello',
      num: 42,
      bool: true,
      date: new Date('2026-01-15'),
      objectId: refId,
      decimal: mongoose.Types.Decimal128.fromString('99.99'),
      uuid: '550e8400-e29b-41d4-a716-446655440000',
      buf: Buffer.from('binary data'),
      mixed: { anything: [1, 'two', { three: true }] },
      nested: { deep: { value: 'found it' } },
      map: new Map([
        ['key1', 'val1'],
        ['key2', 'val2'],
      ]),
      arrStr: ['a', 'b', 'c'],
      arrNum: [1, 2, 3],
      arrObjectId: [new mongoose.Types.ObjectId(), new mongoose.Types.ObjectId()],
      arrNested: [
        { label: 'first', score: 10 },
        { label: 'second', score: 20 },
      ],
    })

    const [entry] = await HistoryModel.find({ collectionId: doc._id })
    expect(entry?.op).toBe('create')

    const saved = entry?.doc as Record<string, unknown>
    expect(saved.str).toBe('hello')
    expect(saved.num).toBe(42)
    expect(saved.bool).toBe(true)
    expect(new Date(saved.date as string | Date).toISOString()).toBe(new Date('2026-01-15').toISOString())
    expect(String(saved.objectId)).toBe(refId.toString())
    expect(String(saved.decimal)).toBe('99.99')
    expect(String(saved.uuid)).toContain('550e8400')
    expect(saved.buf).toBeTruthy()
    expect(JSON.stringify(saved.buf)).not.toBe('{}')
    expect(saved.mixed).toEqual({ anything: [1, 'two', { three: true }] })
    expect(saved.nested).toEqual({ deep: { value: 'found it' } })
    expect(JSON.stringify(saved.map)).toContain('val1')
    expect(JSON.stringify(saved.map)).toContain('val2')
    expect(saved.arrStr).toEqual(['a', 'b', 'c'])
    expect(saved.arrNum).toEqual([1, 2, 3])
    expect(saved.arrObjectId).toHaveLength(2)
    expect(saved.arrNested).toEqual([expect.objectContaining({ label: 'first', score: 10 }), expect.objectContaining({ label: 'second', score: 20 })])
  })

  it('should track String update', async () => {
    const doc = await AllTypesModel.create({ str: 'before' })
    await AllTypesModel.updateOne({ _id: doc._id }, { str: 'after' }).exec()

    const [update] = await HistoryModel.find({ op: 'updateOne', collectionId: doc._id })
    assertPatchValue(update, '/str', 'after')
  })

  it('should track Number update', async () => {
    const doc = await AllTypesModel.create({ num: 1 })
    await AllTypesModel.updateOne({ _id: doc._id }, { num: 999 }).exec()

    const [update] = await HistoryModel.find({ op: 'updateOne', collectionId: doc._id })
    assertPatchValue(update, '/num', 999)
  })

  it('should track Boolean toggle', async () => {
    const doc = await AllTypesModel.create({ bool: false })
    await AllTypesModel.updateOne({ _id: doc._id }, { bool: true }).exec()

    const [update] = await HistoryModel.find({ op: 'updateOne', collectionId: doc._id })
    assertPatchValue(update, '/bool', true)
  })

  it('should track Date update', async () => {
    const doc = await AllTypesModel.create({ date: new Date('2025-01-01') })
    await AllTypesModel.updateOne({ _id: doc._id }, { date: new Date('2026-06-15') }).exec()

    const [update] = await HistoryModel.find({ op: 'updateOne', collectionId: doc._id })
    assertPatchPath(update, '/date')
    const datePatch = findPatch(update, '/date')
    expect(new Date(datePatch?.value as string | Date).toISOString()).toBe(new Date('2026-06-15').toISOString())
  })

  it('should track ObjectId reference change', async () => {
    const id1 = new mongoose.Types.ObjectId()
    const id2 = new mongoose.Types.ObjectId()
    const doc = await AllTypesModel.create({ objectId: id1 })
    await AllTypesModel.updateOne({ _id: doc._id }, { objectId: id2 }).exec()

    const [update] = await HistoryModel.find({ op: 'updateOne', collectionId: doc._id })
    const hit = findPatch(update, '/objectId')
    expect(String(hit?.value)).toBe(id2.toString())
  })

  it('should track Decimal128 update', async () => {
    const doc = await AllTypesModel.create({ decimal: mongoose.Types.Decimal128.fromString('10.00') })
    await AllTypesModel.updateOne({ _id: doc._id }, { decimal: mongoose.Types.Decimal128.fromString('99.95') }).exec()

    const [update] = await HistoryModel.find({ op: 'updateOne', collectionId: doc._id })
    assertPatchPathPrefix(update, '/decimal')
  })

  it('should track UUID update', async () => {
    const doc = await AllTypesModel.create({ uuid: '550e8400-e29b-41d4-a716-446655440000' })
    await AllTypesModel.updateOne({ _id: doc._id }, { uuid: '6ba7b810-9dad-11d1-80b4-00c04fd430c8' }).exec()

    const [update] = await HistoryModel.find({ op: 'updateOne', collectionId: doc._id })
    assertPatchPath(update, '/uuid')
    expect(findPatch(update, '/uuid')?.value).toBeTruthy()
  })

  it('should track Buffer update', async () => {
    const doc = await AllTypesModel.create({ buf: Buffer.from('old') })
    await AllTypesModel.updateOne({ _id: doc._id }, { buf: Buffer.from('new') }).exec()

    const [update] = await HistoryModel.find({ op: 'updateOne', collectionId: doc._id })
    assertPatchPath(update, '/buf')
    const bufValue = findPatch(update, '/buf')?.value
    expect(Buffer.from(bufValue as string, 'base64').toString()).toBe('new')
  })

  it('should track Mixed type update (arbitrary object)', async () => {
    const doc = await AllTypesModel.create({ mixed: { version: 1, data: [1, 2] } })
    await AllTypesModel.updateOne({ _id: doc._id }, { mixed: { version: 2, data: [1, 2, 3], extra: 'new' } }).exec()

    const [update] = await HistoryModel.find({ op: 'updateOne', collectionId: doc._id })
    assertPatchPathPrefix(update, '/mixed')
  })

  it('should track deeply nested field update', async () => {
    const doc = await AllTypesModel.create({ nested: { deep: { value: 'old' } } })
    doc.nested = { deep: { value: 'new' } }
    await doc.save()

    const [update] = await HistoryModel.find({ op: 'update', collectionId: doc._id })
    assertPatchValue(update, '/nested/deep/value', 'new')
  })

  it('should track Map field update via save', async () => {
    const doc = await AllTypesModel.create({ map: new Map([['a', '1']]) })
    doc.map = new Map([
      ['a', '1'],
      ['b', '2'],
    ])
    await doc.save()

    const [update] = await HistoryModel.find({ op: 'update', collectionId: doc._id })
    assertPatchPathPrefix(update, '/map')
  })

  it('should track array of strings mutation', async () => {
    const doc = await AllTypesModel.create({ arrStr: ['x', 'y'] })
    await AllTypesModel.updateOne({ _id: doc._id }, { arrStr: ['x', 'y', 'z'] }).exec()

    const [update] = await HistoryModel.find({ op: 'updateOne', collectionId: doc._id })
    assertPatchPathPrefix(update, '/arrStr')
  })

  it('should track array of nested objects mutation', async () => {
    const doc = await AllTypesModel.create({ arrNested: [{ label: 'a', score: 1 }] })
    await AllTypesModel.updateOne(
      { _id: doc._id },
      {
        arrNested: [
          { label: 'a', score: 1 },
          { label: 'b', score: 2 },
        ],
      },
    ).exec()

    const [update] = await HistoryModel.find({ op: 'updateOne', collectionId: doc._id })
    assertPatchPathPrefix(update, '/arrNested')
  })

  it('should track setting a field from undefined to a value', async () => {
    const doc = await AllTypesModel.create({ str: 'exists' })
    await AllTypesModel.updateOne({ _id: doc._id }, { num: 42, bool: true, date: new Date() }).exec()

    const [update] = await HistoryModel.find({ op: 'updateOne', collectionId: doc._id })
    assertPatchPath(update, '/num')
    assertPatchPath(update, '/bool')
    assertPatchPath(update, '/date')
  })

  it('should track setting a field to null', async () => {
    const doc = await AllTypesModel.create({ str: 'hello', num: 42 })
    await AllTypesModel.updateOne({ _id: doc._id }, { str: null, num: null }).exec()

    const [update] = await HistoryModel.find({ op: 'updateOne', collectionId: doc._id })
    assertPatchPath(update, '/str')
    assertPatchPath(update, '/num')
  })

  it.runIf(hasDouble)('should track Double update', async () => {
    const doc = await AllTypesModel.create({ dbl: 3.14 } as Record<string, unknown>)
    await AllTypesModel.updateOne({ _id: doc._id }, { dbl: 2.71 }).exec()

    const [update] = await HistoryModel.find({ op: 'updateOne', collectionId: doc._id })
    assertPatchValue(update, '/dbl', 2.71)
  })

  it.runIf(hasInt32)('should track Int32 update', async () => {
    const doc = await AllTypesModel.create({ int32: 100 } as Record<string, unknown>)
    await AllTypesModel.updateOne({ _id: doc._id }, { int32: 200 }).exec()

    const [update] = await HistoryModel.find({ op: 'updateOne', collectionId: doc._id })
    assertPatchValue(update, '/int32', 200)
  })

  it.runIf(hasBigInt)('should track BigInt update', async () => {
    const doc = await AllTypesModel.create({ bigint: BigInt(1000) } as Record<string, unknown>)
    await AllTypesModel.updateOne({ _id: doc._id }, { bigint: BigInt(9999) }).exec()

    const [update] = await HistoryModel.find({ op: 'updateOne', collectionId: doc._id })
    assertPatchPathPrefix(update, '/bigint')
  })
})

// --- Virtuals, getters, validation ---

const ProfileSchema = new Schema(
  {
    firstName: String,
    lastName: String,
    handle: {
      type: String,
      get: (v: string) => v?.toLowerCase(),
      required: true,
    },
    age: { type: Number, min: 0, max: 150 },
  },
  { timestamps: true, toJSON: { getters: true }, toObject: { getters: false } },
)

ProfileSchema.virtual('fullName').get(function () {
  return `${this.firstName} ${this.lastName}`
})

ProfileSchema.plugin(patchHistoryPlugin, { omit: ['__v', 'createdAt', 'updatedAt'] })
const ProfileModel = model('Profile', ProfileSchema)

describe('plugin — virtuals, getters, validation', () => {
  useDatabase('plugin-virtuals')

  beforeEach(async () => {
    await mongoose.connection.collection('profiles').deleteMany({})
    await mongoose.connection.collection('history').deleteMany({})
  })

  it('should NOT include virtual fields in history', async () => {
    const profile = await ProfileModel.create({ firstName: 'Jane', lastName: 'Doe', handle: 'Jane_Doe' })

    const [entry] = await HistoryModel.find({ collectionId: profile._id })
    const doc = entry?.doc as Record<string, unknown>

    expect(doc).not.toHaveProperty('fullName')
    expect(doc.firstName).toBe('Jane')
    expect(doc.lastName).toBe('Doe')
  })

  it('should store raw field value not getter-transformed in history', async () => {
    const profile = await ProfileModel.create({ firstName: 'Jane', lastName: 'Doe', handle: 'Jane_Doe' })

    const [entry] = await HistoryModel.find({ collectionId: profile._id })
    const doc = entry?.doc as Record<string, unknown>

    expect(doc.handle).toBe('Jane_Doe')
  })

  it('should NOT create history when validation fails', async () => {
    try {
      await ProfileModel.create({ firstName: 'Bad', lastName: 'User' })
    } catch {
      // expected — handle is required
    }

    const history = await HistoryModel.find({})
    expect(history).toHaveLength(0)
  })

  it('should NOT create update history when validation fails on save', async () => {
    const profile = await ProfileModel.create({ firstName: 'Jane', lastName: 'Doe', handle: 'jane_doe' })

    const historyBefore = await HistoryModel.find({})
    expect(historyBefore).toHaveLength(1)

    profile.age = -5
    try {
      await profile.save()
    } catch {
      // expected — age min 0
    }

    const historyAfter = await HistoryModel.find({})
    expect(historyAfter).toHaveLength(1)
  })
})
