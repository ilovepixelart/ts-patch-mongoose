import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import mongoose from 'mongoose'
import { patchEventEmitter, patchHistoryPlugin, withPatchTransaction } from '../src/index'
import { HistoryModel } from '../src/model'
import server from './mongo/server'

// Force the same starting snapshot without relying on timing. The second hook runs
// after the plugin has read the original but before MongoDB executes the write.
describe('history replay with competing writers', () => {
  const db = server('concurrent-replay')
  const notify = vi.fn()
  const errors = vi.fn()
  const schema = new mongoose.Schema({ n: Number })
  schema.plugin(patchHistoryPlugin, { eventUpdated: 'concurrent', onError: errors })
  let ready: () => Promise<void>
  schema.pre('updateOne', async () => {
    await ready()
  })
  const Item = mongoose.model('ConcurrentReplay', schema)
  beforeAll(async () => {
    await db.create()
    patchEventEmitter.on('concurrent', notify)
  })
  afterAll(async () => {
    patchEventEmitter.off('concurrent', notify)
    await db.destroy()
  })
  it('runs competing writes once each in submission order with a shared key', async () => {
    const { _id } = await Item.create({ n: 0 })
    const increments = Array.from({ length: 10 }, (_, i) => i + 1)
    let attempts = 0
    ready = async () => {
      attempts++
    }
    const values = await Promise.all(
      increments.map((n) =>
        withPatchTransaction(
          mongoose.connection,
          async (session) => {
            await Item.updateOne({ _id }, { $inc: { n } }, { session })
            return (await Item.findById(_id).session(session).orFail()).n
          },
          { serializeBy: String(_id) },
        ),
      ),
    )
    const expected = increments.map((n) => (n * (n + 1)) / 2)
    expect(attempts).toBe(increments.length)
    expect(errors).not.toHaveBeenCalled()
    expect(values).toEqual(expected)
    expect(notify.mock.calls.map(([event]) => event.doc.n)).toEqual(expected)
    const rows = await HistoryModel.find({ collectionId: _id, op: 'updateOne' }).sort({ version: 1 }).lean()
    expect(rows.map((row) => row.version)).toEqual(increments)
    expect(rows.map((row) => row.patch?.[1])).toEqual(expected.map((value) => ({ op: 'replace', path: '/n', value })))
  })
  it.each([false, true])(
    'checks every predecessor with transactional writes = %s',
    async (transactional) => {
      const writers = 4
      const { _id } = await Item.create({ n: 0 })
      let arrivals = 0
      let release!: () => void
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      ready = async () => {
        if (++arrivals === writers) release()
        await gate
      }
      await Promise.all(
        Array.from({ length: writers }, async () => {
          const write = async (session?: mongoose.ClientSession) => {
            await Item.updateOne({ _id }, { $inc: { n: 1 } }, session ? { session } : {})
          }
          if (transactional) await withPatchTransaction(mongoose.connection, write)
          else await write()
        }),
      )
      const stored = await Item.collection.findOne({ _id })
      expect(stored?.n).toBe(writers)
      expect(errors).not.toHaveBeenCalled()
      expect(notify).toHaveBeenCalledTimes(writers)
      const rows = await HistoryModel.find({ collectionId: _id, op: 'updateOne' }).sort({ version: 1 }).lean()
      expect(rows.map((row) => row.version)).toEqual([1, 2, 3, 4])
      if (!transactional) {
        // Outside a transaction each hook saw the same original. Unique versions alone
        // cannot establish which before-image MongoDB actually updated.
        expect(rows.map((row) => row.patch?.[0])).toEqual(Array.from({ length: writers }, () => ({ op: 'test', path: '/n', value: 0 })))
        return
      }
      expect(arrivals).toBeGreaterThan(writers)
      let n = 0
      for (const row of rows) {
        expect(row.patch).toStrictEqual([
          { op: 'test', path: '/n', value: n },
          { op: 'replace', path: '/n', value: n + 1 },
        ])
        n++
      }
      expect(n).toBe(stored?.n)
      expect(notify.mock.calls.map(([event]) => event.doc.n).sort()).toEqual([1, 2, 3, 4])
    },
    30000,
  )
})
