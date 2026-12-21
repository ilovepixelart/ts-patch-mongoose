import { describe, expect, it } from 'vitest'

import { Schema } from 'mongoose'
import { arithmeticOptions, changedRoots, needsReadback } from '../src/hooks/update-readback'

const schema = new Schema({
  name: String,
  settings: Schema.Types.Mixed,
  counts: { type: Map, of: Number },
  tags: [String],
  scores: [Number],
  created: Date,
  items: [{ price: Schema.Types.Decimal128 }],
  profile: { address: { postcode: String }, city: String, joined: Date, photo: Buffer },
})

describe('choosing the source of an update snapshot', () => {
  it.each([
    ['top-level date', { $set: { created: '2025-01-01' } }],
    ['nested object', { $set: { 'profile.address': { postcode: '3000' } } }],
    ['nested scalar', { $set: { 'profile.city': 'Bern' } }],
    ['nested date removal', { $unset: { 'profile.joined': 1 } }],
    ['numeric allowlist', { $pull: { scores: { $nin: [1, 2] } } }],
    ['push without modifiers', { $push: { tags: { $each: ['a'] } } }],
    ['primitive set insertion', { $addToSet: { tags: { $each: ['a'] } } }],
    ['whole document array', { $set: { items: [] } }],
    ['typed assignment', { $set: { name: 'new' } }],
    ['plain push', { $push: { tags: 'new' } }],
    ['direct assignment', { name: 'new' }],
  ] as const)('can simulate a %s', (_, update) => {
    expect(needsReadback(schema, update)).toBe(false)
  })
  it.each([
    ['direct scalar on a Mixed path', { settings: 'disabled' }],
    ['empty pipeline', []],
    ['mixed root', { settings: { enabled: true } }],
    ['positional element', { $set: { 'tags.$': 'a' } }],
    ['all elements', { $set: { 'tags.$[]': 'a' } }],
    ['predicate removal', { $pull: { scores: { $gt: 4 } } }],
    ['positioned push', { $push: { tags: { $each: ['b'], $position: 0 } } }],
    ['sliced push', { $push: { tags: { $each: [], $slice: -1 } } }],
    ['document set insertion', { $addToSet: { items: { price: 1 } } }],
    ['pipeline', [{ $set: { name: '$other' } }]],
    ['mixed path', { $set: { 'settings.key': 1 } }],
    ['map', { counts: { key: 1 } }],
    ['unknown sibling', { $set: { name: 'new', unknown: true } }],
    ['nested date', { $set: { 'profile.joined': '2025-01-01' } }],
    ['nested buffer', { $set: { 'profile.photo': 'abc' } }],
    ['generated document IDs', { $push: { items: { price: 1 } } }],
    ['sorted push', { $push: { tags: { $each: ['b'], $sort: 1 } } }],
  ] as const)('reads stored values for %s', (_, update) => {
    expect(needsReadback(schema, update)).toBe(true)
  })

  it('handles missing updates and empty operator values without reading paths', () => {
    expect(needsReadback(schema, null)).toBe(false)
    expect(needsReadback(schema, { $set: null })).toBe(false)
    expect(arithmeticOptions(schema, null)).toBeUndefined()
  })

  it.runIf('BigInt' in Schema.Types)('preserves Long values when a decimal update also changes a BigInt', () => {
    const amounts = new Schema({ balance: Schema.Types.Decimal128, counter: BigInt })
    expect(arithmeticOptions(amounts, { $inc: { balance: 1 }, $mul: { counter: 2 } })).toEqual({ useBigInt64: true })
  })

  it('selects both roots for a rename and all roots for pipelines', () => {
    expect(changedRoots({ $rename: { 'settings.old': 'profile.new' }, $set: { name: 'value' } })).toEqual(new Set(['settings', 'profile', 'name']))
    expect(changedRoots([{ $replaceWith: '$profile' }])).toBeUndefined()
  })

  it('reads positional decimal arithmetic without changing Long handling', () => {
    expect(arithmeticOptions(schema, { $inc: { 'items.$[item].price': 1 } })).toEqual({})
    expect(arithmeticOptions(schema, { $inc: { count: 1 } })).toBeUndefined()
  })
})
