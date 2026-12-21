import { describe, expect, it, vi } from 'vitest'

import mongoose from 'mongoose'
import em from '../src/em'
import { bulkPatch, getData, getJsonOmit, getMetadata, getObjectOmit, getReason, getUser, getValue, updatePatch } from '../src/patch'
import { USER_DELETED } from './constants/events'
import { useDatabase } from './mongo/server'
import { type User, UserSchema } from './schemas/User'

import type { HydratedDocument } from 'mongoose'
import type { PatchContext, PluginOptions } from '../src/types'

vi.mock('../src/em', () => ({ default: { emit: vi.fn() } }))

describe('patch tests', () => {
  const UserModel = mongoose.model<User>('User', UserSchema)

  describe('getJsonOmit', () => {
    it.each([true, false])('serializes both roles and respects timestamp omission (%s)', (omit) => {
      const createdAt = new Date('2025-01-01')
      for (const role of ['user', 'admin']) {
        const doc = new UserModel({ name: 'John', role, createdAt })
        const value = getJsonOmit<User>(omit ? { omit: ['createdAt'] } : {}, doc)
        expect(value).toMatchObject({ name: 'John', role })
        if (omit) expect(value).not.toHaveProperty('createdAt')
        else expect(value.createdAt).toBe(createdAt.toISOString())
      }
    })

    it('preserves large integers in Map entries as decimal strings before omission', () => {
      const value = {
        totals: new Map([
          ['large', 9007199254740993n],
          ['private', 2n],
        ]),
      }
      expect(getJsonOmit<typeof value>({ omit: ['totals.private'] }, value as HydratedDocument<typeof value>)).toStrictEqual({ totals: { large: '9007199254740993' } })
    })
  })

  describe('getObjectOmit', () => {
    // Characterization: a missing document passes through instead of throwing.
    it('characterization: returns a null document as is', () => {
      expect(getObjectOmit({}, null as unknown as HydratedDocument<User>)).toBeNull()
    })
  })

  describe('bulkPatch', () => {
    it('does not call getUser, getReason or getMetadata when history is disabled', async () => {
      const doc = new UserModel({ name: 'John', role: 'user' })
      const getters = { getUser: vi.fn(), getReason: vi.fn(), getMetadata: vi.fn() }
      const context: PatchContext<User> = { op: 'deleteOne', modelName: 'User', collectionName: 'users', deletedDocs: [doc] }

      await bulkPatch({ eventDeleted: USER_DELETED, patchHistoryDisabled: true, ...getters }, context, 'eventDeleted', 'deletedDocs')

      expect(em.emit).toHaveBeenCalledExactlyOnceWith(USER_DELETED, { oldDoc: expect.objectContaining({ name: 'John' }) })
      expect([getters.getUser, getters.getReason, getters.getMetadata].map((fn) => fn.mock.calls.length)).toEqual([0, 0, 0])
    })

    describe('stored snapshots', () => {
      useDatabase('patch')

      it('emits once and persists one row without absent metadata keys', async () => {
        const doc = new UserModel({ name: 'John', role: 'user' })
        const onError = vi.fn()
        const context: PatchContext<User> = { op: 'deleteOne', modelName: 'User', collectionName: 'users', deletedDocs: [doc] }
        await bulkPatch({ eventDeleted: USER_DELETED, onError }, context, 'eventDeleted', 'deletedDocs')

        const rows = await mongoose.connection.collection('history').find({ collectionId: doc._id }).toArray()
        expect(onError).not.toHaveBeenCalled()
        expect(em.emit).toHaveBeenCalledExactlyOnceWith(USER_DELETED, { oldDoc: expect.objectContaining({ name: 'John' }) })
        expect(rows).toHaveLength(1)
        expect(rows[0]).toMatchObject({ op: 'deleteOne', collectionId: doc._id })
        for (const key of ['user', 'reason', 'metadata']) expect(rows[0]).not.toHaveProperty(key)
      })
    })
  })

  describe('updatePatch', () => {
    it.each([true, false])('emits a patch across an empty visible snapshot (adding=%s)', async (adding) => {
      const doc = new UserModel({ name: 'John', role: 'user' })
      const empty = { _id: doc._id } as HydratedDocument<User>
      const visible = { _id: doc._id, name: 'John' } as HydratedDocument<User>
      await updatePatch<User>({ eventUpdated: 'changed', omit: ['_id'], patchHistoryDisabled: true }, { op: 'updateOne', modelName: 'User', collectionName: 'users' }, adding ? visible : empty, adding ? empty : visible)
      const patch = adding
        ? [{ op: 'add', path: '/name', value: 'John' }]
        : [
            { op: 'test', path: '/name', value: 'John' },
            { op: 'remove', path: '/name' },
          ]
      expect(em.emit).toHaveBeenCalledWith('changed', { oldDoc: adding ? empty : visible, doc: adding ? visible : empty, patch })
    })

    it('does not emit when no update event is configured', async () => {
      const current = new UserModel({ name: 'John', role: 'user' })

      const pluginOptions: PluginOptions<User> = {
        eventDeleted: USER_DELETED,
        patchHistoryDisabled: true,
      }

      const context: PatchContext<User> = {
        op: 'updateOne',
        modelName: 'User',
        collectionName: 'users',
      }

      await updatePatch(pluginOptions, context, current, {} as HydratedDocument<User>)
      expect(em.emit).not.toHaveBeenCalled()
    })
  })

  describe('should getUser()', () => {
    it('should return undefined when no getter is set', async () => {
      await expect(getUser({})).resolves.toBeUndefined()
      await expect(getReason({})).resolves.toBeUndefined()
      await expect(getMetadata({})).resolves.toBeUndefined()
    })

    it('should return user, reason, metadata', async () => {
      const opts: PluginOptions<User> = {
        getUser: () => ({ name: 'test' }),
        getReason: () => 'test',
        getMetadata: () => ({ test: 'test' }),
      }

      await expect(getUser(opts)).resolves.toEqual({ name: 'test' })
      await expect(getReason(opts)).resolves.toBe('test')
      await expect(getMetadata(opts)).resolves.toEqual({ test: 'test' })
    })
  })

  describe('should getData()', () => {
    it('should return user, reason, metadata', async () => {
      const opts: PluginOptions<User> = {
        getUser: () => ({ name: 'test' }),
        getReason: () => 'test',
        getMetadata: () => ({ test: 'test' }),
      }

      await expect(getData(opts)).resolves.toEqual([{ name: 'test' }, 'test', { test: 'test' }])
    })

    it('should return user, reason, metadata undefined', async () => {
      const opts: PluginOptions<User> = {
        getUser: () => ({ name: 'test' }),
        getReason: () => 'test',
        getMetadata: () => {
          throw new Error('test')
        },
      }

      await expect(getData(opts)).resolves.toEqual([{ name: 'test' }, 'test', undefined])
    })

    it('reports each failed getter once and preserves successful values', async () => {
      const onError = vi.fn()
      const failure = new Error('user unavailable')
      const opts: PluginOptions<User> = {
        onError,
        getUser: () => {
          throw failure
        },
        getReason: () => 'reason',
        getMetadata: async () => {
          throw new Error('metadata unavailable')
        },
      }
      await expect(getData(opts)).resolves.toEqual([undefined, 'reason', undefined])
      expect(onError).toHaveBeenCalledTimes(2)
      expect(onError).toHaveBeenNthCalledWith(1, failure)
      expect(onError).toHaveBeenNthCalledWith(2, expect.objectContaining({ message: 'metadata unavailable' }))
    })

    it('normalizes a non-Error rejection from getReason', async () => {
      const onError = vi.fn()
      await getData({ onError, getReason: () => Promise.reject('offline') })
      expect(onError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: 'getReason failed', cause: 'offline' }))
    })

    it('should getValue', () => {
      const item1: PromiseSettledResult<User> = {
        status: 'fulfilled',
        value: {
          name: 'test',
          role: 'user',
        },
      }

      expect(getValue(item1)).toEqual({ name: 'test', role: 'user' })

      const item2: PromiseSettledResult<User> = {
        status: 'rejected',
        reason: new Error('test'),
      }

      expect(getValue(item2)).toBeUndefined()
    })
  })
})
