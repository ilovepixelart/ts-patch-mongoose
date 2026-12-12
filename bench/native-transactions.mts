import assert from 'node:assert/strict'
import mongoose from 'mongoose'

type Entry = { id: string; version: number; before: number; after: number }

// Share the plugin benchmark's client and data collection, bypassing model middleware.
export const nativeTransactions = async (db: string, collection: string) => {
  const client = mongoose.connection.getClient()
  const items = client.db(db).collection<{ n: number }>(collection)
  const history = client.db(db).collection<Entry>('native_history')
  await history.createIndex({ id: 1, version: -1 }, { unique: true })

  const write = async (id: string, n: number, log: boolean, onAttempt: () => void) => {
    const filter = { _id: new mongoose.Types.ObjectId(id) }
    await client.withSession((session) =>
      session.withTransaction(async () => {
        onAttempt()
        const original = log ? await items.findOne(filter, { session }) : null
        const result = await items.updateOne(filter, { $inc: { n } }, { session })
        assert.equal(result.modifiedCount, 1)
        if (!log) return
        assert(original)
        const last = await history.findOne({ id }, { sort: { version: -1 }, session })
        await history.insertOne({ id, version: (last?.version ?? 0) + 1, before: original.n, after: original.n + n }, { session })
      }),
    )
  }

  const verify = async (id: string, increments: number[], log: boolean) => {
    const entries = await history.find({ id }).sort({ version: 1 }).toArray()
    assert.equal(entries.length, log ? increments.length : 0)
    if (!log) return { rows: 0, stale: null, replayable: null }
    let value = 0
    const deltas = entries.map((entry, index) => {
      assert.equal(entry.version, index + 1)
      assert.equal(entry.before, value)
      value = entry.after
      return entry.after - entry.before
    })
    assert.deepEqual(
      deltas.sort((a, b) => a - b),
      increments,
    )
    return { rows: entries.length, stale: 0, replayable: true }
  }
  return { write, verify }
}
