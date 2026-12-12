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
  it('queues before opening a session and lets other keys, connections and unkeyed work proceed', async () => {
    const transaction = vi.spyOn(mongoose.connection, 'transaction')
    const options = Object.freeze({ serializeBy: 'books:1', readPreference: 'primary' as const })
    const order: number[] = []
    let release!: () => void
    const hold = new Promise<void>((resolve) => {
      release = resolve
    })
    let entered!: () => void
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    const first = withPatchTransaction(
      mongoose.connection,
      async () => {
        order.push(1)
        entered()
        await hold
      },
      options,
    )
    await started
    const queued = [2, 3].map((n) =>
      withPatchTransaction(
        mongoose.connection,
        async () => {
          order.push(n)
          return n
        },
        options,
      ),
    )
    try {
      expect(await withPatchTransaction(mongoose.connection, async () => 4, { serializeBy: 'books:2' })).toBe(4)
      expect(await withPatchTransaction(mongoose.connection, async () => 5)).toBe(5)
      const other = mongoose.connection.useDb('other_queue')
      expect(await withPatchTransaction(other, async () => 6, options)).toBe(6)
      expect(order).toEqual([1])
      expect(transaction).toHaveBeenCalledTimes(3)
      expect(transaction.mock.calls[0][1]).toEqual({ readPreference: 'primary' })
    } finally {
      release()
      await first
      await Promise.all(queued)
    }
    expect(await Promise.all(queued)).toEqual([2, 3])
    expect(order).toEqual([1, 2, 3])
  })
  it('holds the key across retries and releases it after rollback and event delivery', async () => {
    const options = { serializeBy: 'books:retry' }
    const order: string[] = []
    let attempts = 0
    const failed = withPatchTransaction(
      mongoose.connection,
      async (session) => {
        order.push('failed')
        await new Item({ name: 'rolled-back' }).save({ session })
        throw new Error('abort')
      },
      options,
    )
    const retried = withPatchTransaction(
      mongoose.connection,
      async (session) => {
        order.push('retry')
        await new Item({ name: `keyed${++attempts}` }).save({ session })
        if (attempts === 1) {
          const error = new mongoose.mongo.MongoServerError({ message: 'retry' })
          error.addErrorLabel('TransientTransactionError')
          throw error
        }
      },
      options,
    )
    const last = withPatchTransaction(
      mongoose.connection,
      async () => {
        order.push('last')
        return names()
      },
      options,
    )
    await expect(failed).rejects.toThrow('abort')
    await retried
    expect(await last).toEqual(['keyed2'])
    expect(order).toEqual(['failed', 'retry', 'retry', 'last'])
    expect(await Item.countDocuments({ name: { $in: ['rolled-back', 'keyed1'] } })).toBe(0)
  })
  it('rejects invalid keys and nested keyed work before it can wait on itself', async () => {
    const work = vi.fn(async () => 1)
    for (const serializeBy of ['', '   ', 5 as never]) {
      await expect(withPatchTransaction(mongoose.connection, work, { serializeBy })).rejects.toThrow('non-empty string')
    }
    const options = { serializeBy: 'books:1' }
    await withPatchTransaction(
      mongoose.connection,
      async () => {
        await expect(withPatchTransaction(mongoose.connection, work, options)).rejects.toThrow('nested')
      },
      options,
    )
    expect(work).not.toHaveBeenCalled()
  })
  it('rejects an already cancelled transaction before opening a session', async () => {
    const reason = new Error('cancelled')
    const begin = vi.spyOn(mongoose.connection, 'transaction')
    const work = vi.fn(async () => 1)
    await expect(withPatchTransaction(mongoose.connection, work, { queueSignal: AbortSignal.abort(reason) } as never)).rejects.toThrow('requires serializeBy')
    await expect(withPatchTransaction(mongoose.connection, work, { serializeBy: 'pre', queueSignal: AbortSignal.abort(reason) })).rejects.toBe(reason)
    expect(begin).not.toHaveBeenCalled()
    expect(work).not.toHaveBeenCalled()
  })

  it('cancels queued work while its predecessor is stalled and preserves active work', async () => {
    const serializeBy = 'queue'
    const begin = vi.spyOn(mongoose.connection, 'transaction')
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    let entered!: () => void
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    const active = new AbortController()
    const first = withPatchTransaction(
      mongoose.connection,
      async (session) => {
        entered()
        await held
        await new Item({ name: 'active' }).save({ session })
      },
      { serializeBy, queueSignal: active.signal },
    )
    await started
    const cancelled = new AbortController()
    const work = vi.fn(async () => 1)
    const second = withPatchTransaction(mongoose.connection, work, { serializeBy, queueSignal: cancelled.signal })
    const timeout = withPatchTransaction(mongoose.connection, work, { serializeBy, queueSignal: AbortSignal.timeout(20) })
    const last = withPatchTransaction(
      mongoose.connection,
      async (session) => {
        await new Item({ name: 'after' }).save({ session })
      },
      { serializeBy },
    )
    try {
      active.abort()
      cancelled.abort()
      await Promise.all([expect(second).rejects.toBe(cancelled.signal.reason), expect(timeout).rejects.toMatchObject({ name: 'TimeoutError' })])
      expect(begin).toHaveBeenCalledOnce()
      expect(begin.mock.calls[0][1]).toEqual({})
    } finally {
      release()
      await Promise.all([first, last])
    }
    expect(work).not.toHaveBeenCalled()
    expect(begin).toHaveBeenCalledTimes(2)
    expect(names()).toEqual(['active', 'after'])
  })
})
