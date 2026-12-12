import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { AsyncResource } from 'node:async_hooks'
import mongoose from 'mongoose'
import { patchEventEmitter, patchHistoryPlugin, withPatchTransaction } from '../src/index'
import server from './mongo/server'

describe('events after commit', () => {
  const db = server('events-commit')
  const notify = vi.fn()
  const schema = new mongoose.Schema({ name: String })
  schema.plugin(patchHistoryPlugin, { eventCreated: 'commit', eventOmit: ['__v'], patchHistoryDisabled: true })
  const Item = mongoose.model('CommitItem', schema)
  beforeAll(async () => {
    await db.create()
    patchEventEmitter.on('commit', notify)
  })
  afterAll(async () => {
    patchEventEmitter.off('commit', notify)
    await db.destroy()
  })
  const names = () => notify.mock.calls.map(([payload]) => payload.doc.name)
  it('delivers in order after commit, even if a listener throws', async () => {
    patchEventEmitter.once('commit', () => {
      throw new Error('listener')
    })
    const result = await withPatchTransaction(mongoose.connection, async (session) => {
      await new Item({ name: 'first' }).save({ session })
      await Item.insertMany([{ name: 'second' }], { session })
      expect(names()).toEqual([])
      return 42
    })
    expect(result).toBe(42)
    expect(names()).toEqual(['first', 'second'])
    expect(notify.mock.calls[0][0].doc).not.toHaveProperty('__v')
  })
  it('discards an aborted attempt and isolates concurrent callbacks', async () => {
    await Promise.all(
      ['aborted', 'committed'].map(async (name) => {
        const result = withPatchTransaction(mongoose.connection, async (session) => {
          await new Item({ name }).save({ session })
          if (name === 'aborted') throw new Error('rollback')
        })
        if (name === 'aborted') await expect(result).rejects.toThrow('rollback')
        else await result
      }),
    )
    expect(await Item.countDocuments({ name: 'aborted' })).toBe(0)
    expect(names()).toEqual(['committed'])
    await Item.create({ name: 'immediate' })
    expect(names()).toEqual(['committed', 'immediate'])
  })
  it('rejects manual transaction completion without publishing', async () => {
    await expect(
      withPatchTransaction(mongoose.connection, async (session) => {
        await new Item({ name: 'cancelled' }).save({ session })
        await session.abortTransaction()
      }),
    ).rejects.toThrow('Leave transaction completion')
    expect(names()).toEqual([])
  })
  it.each([true, false])('releases the queue for async resources that outlive a callback (commit=%s)', async (commit) => {
    let resource!: AsyncResource
    const run = withPatchTransaction(mongoose.connection, async (session) => {
      resource = new AsyncResource('later')
      await new Item({ name: 'inside' }).save({ session })
      if (!commit) throw new Error('abort')
    })
    if (commit) await run
    else await expect(run).rejects.toThrow('abort')
    notify.mockClear()
    try {
      await resource.runInAsyncScope(async () => Item.create({ name: 'later' }))
      expect(names()).toEqual(['later'])
    } finally {
      resource.emitDestroy()
    }
  })
  it('discards the first queue on a driver retry', async () => {
    let attempt = 0
    await withPatchTransaction(mongoose.connection, async (session) => {
      await new Item({ name: `attempt${++attempt}` }).save({ session })
      if (attempt === 1) {
        const error = new mongoose.mongo.MongoServerError({ message: 'retry' })
        error.addErrorLabel('TransientTransactionError')
        throw error
      }
    })
    expect(names()).toEqual(['attempt2'])
    expect(await Item.countDocuments({ name: 'attempt1' })).toBe(0)
  })
})
