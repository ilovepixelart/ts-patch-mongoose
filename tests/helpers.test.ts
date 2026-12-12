import type { Mock, MockInstance } from 'vitest'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { cloneDeep, isEmpty, isObjectLike, setPatchHistoryTTL } from '../src/helpers'
import { HistoryModel } from '../src/model'
import { ms } from '../src/ms'

const command = vi.hoisted(() => vi.fn())

vi.mock('../src/model', () => ({
  HistoryModel: {
    db: { db: { command } },
    collection: {
      name: 'history',
      indexes: vi.fn(),
      dropIndex: vi.fn(),
      createIndexes: vi.fn(),
    },
  },
}))

const name = 'createdAt_1_TTL'

describe('useTTL', () => {
  let dropIndexSpy: MockInstance
  let createIndexesSpy: MockInstance
  const indexes = HistoryModel.collection.indexes as Mock

  beforeEach(() => {
    vi.clearAllMocks()
    dropIndexSpy = vi.spyOn(HistoryModel.collection, 'dropIndex')
    createIndexesSpy = vi.spyOn(HistoryModel.collection, 'createIndexes')
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('should drop the index if historyTTL is not set and index exists', async () => {
    indexes.mockResolvedValue([{ name }])

    // @ts-expect-error ttl can't be undefined in this case but we want to test it
    await setPatchHistoryTTL(undefined)
    expect(dropIndexSpy).toHaveBeenCalledWith(name)
  })

  it('should drop the index if historyTTL is less than 1 second and index exists', async () => {
    indexes.mockResolvedValue([{ name }])

    await setPatchHistoryTTL('500ms')
    expect(dropIndexSpy).toHaveBeenCalledWith(name)
  })

  it('should not recreate the index if it already exists with the correct TTL', async () => {
    const ttl = '1h'
    const expireAfterSeconds = ms(ttl) / 1000

    indexes.mockResolvedValue([{ name, expireAfterSeconds }])

    await setPatchHistoryTTL(ttl)
    expect(dropIndexSpy).not.toHaveBeenCalled()
    expect(createIndexesSpy).not.toHaveBeenCalled()
  })

  it('changes expiry in place and reports a command failure without dropping the old index', async () => {
    indexes.mockResolvedValue([{ name, expireAfterSeconds: 3600 }])
    const error = new Error('denied')
    command.mockRejectedValueOnce(error)
    const onError = vi.fn()
    await setPatchHistoryTTL('2h', onError)
    expect(command).toHaveBeenCalledWith({ collMod: 'history', index: { name, expireAfterSeconds: 7200 } })
    expect(onError).toHaveBeenCalledWith(error)
    expect(dropIndexSpy).not.toHaveBeenCalled()
    expect(createIndexesSpy).not.toHaveBeenCalled()
  })

  it('reports a disconnected database without dropping the old index', async () => {
    indexes.mockResolvedValue([{ name, expireAfterSeconds: 3600 }])
    const onError = vi.fn()
    const db = HistoryModel.db.db
    try {
      Reflect.set(HistoryModel.db, 'db', undefined)
      await setPatchHistoryTTL('2h', onError)
      expect(onError).toHaveBeenCalledWith(new Error('History database disconnected'))
      expect(dropIndexSpy).not.toHaveBeenCalled()
    } finally {
      Reflect.set(HistoryModel.db, 'db', db)
    }
  })

  it('rejects overflow before contacting the database and accepts the maximum TTL', async () => {
    const onError = vi.fn()
    await setPatchHistoryTTL(2147483648000, onError)
    expect(onError).toHaveBeenCalledWith(expect.any(RangeError))
    expect(indexes).not.toHaveBeenCalled()
    indexes.mockResolvedValue([])
    await setPatchHistoryTTL(2147483647000, onError)
    expect(onError).toHaveBeenCalledTimes(1)
    expect(createIndexesSpy).toHaveBeenCalledWith([{ key: { createdAt: 1 }, expireAfterSeconds: 2147483647, name }])
  })

  it('compares fractional durations using stored whole seconds', async () => {
    indexes.mockResolvedValue([{ name, expireAfterSeconds: 1 }])
    await setPatchHistoryTTL('1.5s')
    expect(command).not.toHaveBeenCalled()
    expect(dropIndexSpy).not.toHaveBeenCalled()
    expect(createIndexesSpy).not.toHaveBeenCalled()
  })

  it('should create the index if it does not exist', async () => {
    const ttl = '1h'
    const expireAfterSeconds = ms(ttl) / 1000

    indexes.mockResolvedValue([])

    await setPatchHistoryTTL(ttl)
    expect(createIndexesSpy).toHaveBeenCalledWith([{ key: { createdAt: 1 }, expireAfterSeconds, name }])
  })
})

describe('isEmpty', () => {
  it('should return true for null and undefined', () => {
    expect(isEmpty(null)).toBe(true)
    expect(isEmpty(undefined)).toBe(true)
  })

  it('should return true for empty arrays and strings', () => {
    expect(isEmpty([])).toBe(true)
    expect(isEmpty('')).toBe(true)
  })

  it('should return false for non-empty arrays and strings', () => {
    expect(isEmpty([1, 2])).toBe(false)
    expect(isEmpty('hello')).toBe(false)
  })

  it('should return true for empty objects', () => {
    expect(isEmpty({})).toBe(true)
  })

  it('should return false for non-empty objects', () => {
    expect(isEmpty({ a: 1 })).toBe(false)
  })

  it('should return true for empty Map and Set', () => {
    expect(isEmpty(new Map())).toBe(true)
    expect(isEmpty(new Set())).toBe(true)
  })

  it('should return false for non-empty Map and Set', () => {
    expect(isEmpty(new Map([['a', 1]]))).toBe(false)
    expect(isEmpty(new Set([1]))).toBe(false)
  })

  it('should return true for numbers, booleans, and functions (matches lodash)', () => {
    expect(isEmpty(0)).toBe(true)
    expect(isEmpty(1)).toBe(true)
    expect(isEmpty(true)).toBe(true)
    expect(isEmpty(false)).toBe(true)
    expect(isEmpty(() => {})).toBe(true)
  })

  it('should return true for Date and RegExp (matches lodash)', () => {
    expect(isEmpty(new Date())).toBe(true)
    expect(isEmpty(/test/)).toBe(true)
  })

  it('should return true for object with only inherited enumerable props', () => {
    const proto = { inherited: 1 }
    const obj = Object.create(proto)
    expect(isEmpty(obj)).toBe(true)
  })

  // Characterization: lodash reports a function with own enumerable properties as not empty.
  it('characterization: returns true for a function with own enumerable properties', () => {
    expect(isEmpty(Object.assign(() => {}, { a: 1 }))).toBe(true)
  })
})

describe('isObjectLike', () => {
  it('should return true for objects and arrays', () => {
    expect(isObjectLike({})).toBe(true)
    expect(isObjectLike([])).toBe(true)
  })

  it('should return false for null, undefined, primitives and functions', () => {
    expect(isObjectLike(null)).toBe(false)
    expect(isObjectLike(undefined)).toBe(false)
    expect(isObjectLike('a')).toBe(false)
    expect(isObjectLike(1)).toBe(false)
    expect(isObjectLike(() => {})).toBe(false)
  })
})

describe('cloneDeep', () => {
  it('should clone primitives', () => {
    expect(cloneDeep(42)).toBe(42)
    expect(cloneDeep('hello')).toBe('hello')
    expect(cloneDeep(null)).toBe(null)
    expect(cloneDeep(undefined)).toBe(undefined)
    expect(cloneDeep(true)).toBe(true)
  })

  it('should deep clone plain objects', () => {
    const original = { a: 1, b: { c: 2 } }
    const cloned = cloneDeep(original)
    expect(cloned).toEqual(original)
    expect(cloned).not.toBe(original)
    expect(cloned.b).not.toBe(original.b)
  })

  it('should deep clone arrays', () => {
    const original = [1, [2, 3], { a: 4 }]
    const cloned = cloneDeep(original)
    expect(cloned).toEqual(original)
    expect(cloned).not.toBe(original)
    expect(cloned[1]).not.toBe(original[1])
    expect(cloned[2]).not.toBe(original[2])
  })

  it('should clone Date instances', () => {
    const original = new Date('2026-01-01')
    const cloned = cloneDeep(original)
    expect(cloned).toEqual(original)
    expect(cloned).not.toBe(original)
    expect(cloned.getTime()).toBe(original.getTime())
  })

  it('should clone RegExp instances', () => {
    const original = /test/gi
    const cloned = cloneDeep(original)
    expect(cloned).not.toBe(original)
    expect(cloned.source).toBe(original.source)
    expect(cloned.flags).toBe(original.flags)
  })

  it('should clone Map instances', () => {
    const original = new Map([['a', { nested: 1 }]])
    const cloned = cloneDeep(original)
    expect(cloned).not.toBe(original)
    expect(cloned.get('a')).toEqual({ nested: 1 })
    expect(cloned.get('a')).not.toBe(original.get('a'))
  })

  it('should clone Set instances', () => {
    const obj = { a: 1 }
    const original = new Set([obj])
    const cloned = cloneDeep(original)
    expect(cloned).not.toBe(original)
    expect(cloned.size).toBe(1)
    const [clonedItem] = cloned
    expect(clonedItem).toEqual(obj)
    expect(clonedItem).not.toBe(obj)
  })

  it('should handle circular references in objects', () => {
    const original: Record<string, unknown> = { a: 1 }
    original.self = original
    const cloned = cloneDeep(original)
    expect(cloned.a).toBe(1)
    expect(cloned.self).toBe(cloned)
    expect(cloned).not.toBe(original)
  })

  it('should handle circular references in arrays', () => {
    const original: unknown[] = [1, 2]
    original.push(original)
    const cloned = cloneDeep(original)
    expect(cloned[0]).toBe(1)
    expect(cloned[1]).toBe(2)
    expect(cloned[2]).toBe(cloned)
    expect(cloned).not.toBe(original)
  })

  it('should handle circular references in nested objects', () => {
    const child: Record<string, unknown> = { value: 'child' }
    const parent: Record<string, unknown> = { child }
    child.parent = parent
    const cloned = cloneDeep(parent)
    expect(cloned).not.toBe(parent)
    expect(cloned.child).not.toBe(child)
    expect((cloned.child as Record<string, unknown>).value).toBe('child')
    expect((cloned.child as Record<string, unknown>).parent).toBe(cloned)
  })

  it('should handle circular references in Maps', () => {
    const original = new Map<string, unknown>()
    original.set('self', original)
    const cloned = cloneDeep(original)
    expect(cloned).not.toBe(original)
    expect(cloned.get('self')).toBe(cloned)
  })

  it('should handle circular references in Sets', () => {
    const original = new Set<unknown>()
    original.add(original)
    const cloned = cloneDeep(original)
    expect(cloned).not.toBe(original)
    expect(cloned.has(cloned)).toBe(true)
    expect(cloned.size).toBe(1)
  })

  it('should clone objects with toJSON method via JSON round-trip', () => {
    const original = { value: 42, toJSON: () => ({ value: 42 }) }
    const cloned = cloneDeep(original)
    expect(cloned).toEqual({ value: 42 })
    expect(cloned).not.toBe(original)
  })

  it('should clone ArrayBuffer', () => {
    const original = new ArrayBuffer(8)
    new Uint8Array(original).set([1, 2, 3, 4, 5, 6, 7, 8])
    const cloned = cloneDeep(original)
    expect(cloned).not.toBe(original)
    expect(cloned.byteLength).toBe(8)
    expect(new Uint8Array(cloned)).toEqual(new Uint8Array(original))
  })

  it('should clone DataView', () => {
    const buffer = new ArrayBuffer(16)
    const original = new DataView(buffer, 4, 8)
    original.setInt32(0, 42)
    const cloned = cloneDeep(original)
    expect(cloned).not.toBe(original)
    expect(cloned.buffer).not.toBe(original.buffer)
    expect(cloned.byteOffset).toBe(4)
    expect(cloned.byteLength).toBe(8)
    expect(cloned.getInt32(0)).toBe(42)
  })

  it('should clone TypedArrays with offset and length', () => {
    const buffer = new ArrayBuffer(16)
    const original = new Uint8Array(buffer, 4, 8)
    original.set([10, 20, 30, 40, 50, 60, 70, 80])
    const cloned = cloneDeep(original)
    expect(cloned).not.toBe(original)
    expect(cloned.buffer).not.toBe(original.buffer)
    expect(cloned.byteOffset).toBe(4)
    expect(cloned.length).toBe(8)
    expect(Array.from(cloned)).toEqual([10, 20, 30, 40, 50, 60, 70, 80])
  })

  it('should clone Float64Array', () => {
    const original = new Float64Array([1.1, 2.2, 3.3])
    const cloned = cloneDeep(original)
    expect(cloned).not.toBe(original)
    expect(cloned.buffer).not.toBe(original.buffer)
    expect(Array.from(cloned)).toEqual([1.1, 2.2, 3.3])
  })

  it('should clone RegExp with lastIndex', () => {
    const original = /foo/g
    original.exec('foobar')
    expect(original.lastIndex).toBe(3)
    const cloned = cloneDeep(original)
    expect(cloned).not.toBe(original)
    expect(cloned.lastIndex).toBe(3)
    expect(cloned.source).toBe('foo')
    expect(cloned.flags).toBe('g')
  })

  it('should clone object without constructor', () => {
    const original = Object.create(null) as Record<string, unknown>
    original.a = 1
    original.b = { c: 2 }
    const cloned = cloneDeep(original)
    expect(cloned).not.toBe(original)
    expect(cloned.a).toBe(1)
    expect(cloned.b).toEqual({ c: 2 })
    expect(cloned.b).not.toBe(original.b)
  })

  it('should clone Error instances preserving message and stack', () => {
    const original = new Error('test error')
    const cloned = cloneDeep(original)
    expect(cloned).not.toBe(original)
    expect(cloned).toBeInstanceOf(Error)
    expect(cloned.message).toBe('test error')
    expect(cloned.stack).toBe(original.stack)
  })

  it('should clone Error instances with a missing stack (skips stack copy branch)', () => {
    const original = new Error('no stack')
    delete original.stack
    const cloned = cloneDeep(original)
    expect(cloned).not.toBe(original)
    expect(cloned).toBeInstanceOf(Error)
    expect(cloned.message).toBe('no stack')
    expect(typeof cloned.stack).toBe('string')
  })

  it('should fall through to cloneCollection for partial BSON-like objects', () => {
    const original = { _bsontype: 'SomeType', value: 42 }
    const cloned = cloneDeep(original)
    expect(cloned).toEqual({ _bsontype: 'SomeType', value: 42 })
    expect(cloned).not.toBe(original)
  })

  it('should clone BSON-like objects via toHexString', () => {
    const hex = '507f1f77bcf86cd799439011'
    const original = {
      _bsontype: 'ObjectId',
      toHexString: () => hex,
      toJSON: () => hex,
    }
    Object.setPrototypeOf(original, {
      constructor: class ObjectId {
        hex: string
        constructor(h: string) {
          this.hex = h
        }
        toHexString() {
          return this.hex
        }
      },
    })
    const cloned = cloneDeep(original)
    expect(cloned).not.toBe(original)
    expect(cloned.toHexString()).toBe(hex)
  })

  it('should clone an object with toHexString but no _bsontype field by field', () => {
    class Hex {
      value: string
      constructor(value = 'own') {
        this.value = value
      }
      toHexString() {
        return 'hex'
      }
    }
    const cloned = cloneDeep(new Hex())
    expect(cloned).toBeInstanceOf(Hex)
    expect(cloned.value).toBe('own')
  })

  it('should keep the prototype of class instances', () => {
    class Point {
      x: number
      constructor(x: number) {
        this.x = x
      }
      norm() {
        return Math.abs(this.x)
      }
    }
    const cloned = cloneDeep(new Point(-2))
    expect(cloned).toBeInstanceOf(Point)
    expect(cloned.norm()).toBe(2)
  })

  // Characterization: an object without a prototype is cloned onto Object.prototype.
  it('characterization: gives an object without a prototype the Object prototype', () => {
    const original = Object.assign(Object.create(null) as Record<string, number>, { a: 1 })
    const cloned = cloneDeep(original)
    expect(Object.getPrototypeOf(cloned)).toBe(Object.prototype)
    expect(cloned.a).toBe(1)
  })
})

describe('setPatchHistoryTTL', () => {
  it('should call custom onError handler on failure', async () => {
    const indexes = HistoryModel.collection.indexes as Mock
    indexes.mockRejectedValue(new Error('connection failed'))

    const onError = vi.fn()
    await setPatchHistoryTTL('1h', onError)

    expect(onError).toHaveBeenCalledOnce()
    expect(onError).toHaveBeenCalledWith(expect.any(Error))
  })

  it('should fall back to console.error when no onError provided', async () => {
    const indexes = HistoryModel.collection.indexes as Mock
    indexes.mockRejectedValue(new Error('connection failed'))

    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    await setPatchHistoryTTL('1h')

    expect(spy).toHaveBeenCalledOnce()
  })
})
