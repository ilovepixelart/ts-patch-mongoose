// Both strategies insert one history row per writer. The atomic counter is a prototype.
import assert from 'node:assert/strict'
import { median } from './measure.mjs'

import type { Collection } from 'mongoose'
import type { createMeter } from './measure.mjs'

export async function measureVersionContention({ history, counters, meter, rounds }: { history: Collection; counters: Collection; meter: ReturnType<typeof createMeter>; rounds: number }) {
  const results = []
  for (const documents of [1, 8]) {
    const samples: Record<string, { ms: number; duplicates: number; commands: number }[]> = { lookup: [], counter: [] }
    for (let round = -2; round < rounds; round++) {
      for (const strategy of round % 2 === 0 ? ['lookup', 'counter'] : ['counter', 'lookup']) {
        const ids = Array.from({ length: documents }, (_, i) => `document-${i}`)
        await Promise.all([history.deleteMany({}), counters.deleteMany({})])
        await history.insertMany(ids.map((collectionId) => ({ collectionId, version: 0 })))
        await counters.insertMany(ids.map((document) => ({ document, collection: 'items', version: 0 })))
        const { ms, counts } = await meter.during(() =>
          Promise.all(
            Array.from({ length: 8 }, async (_, i) => {
              const collectionId = ids[i % documents]
              let version: number
              if (strategy === 'lookup') {
                const last = await history.findOne({ collectionId }, { sort: { version: -1 } })
                assert(last)
                version = last.version + 1
              } else {
                const next = await counters.findOneAndUpdate({ collection: 'items', document: collectionId }, { $inc: { version: 1 } }, { returnDocument: 'after', includeResultMetadata: false })
                assert(next)
                version = next.version
              }
              await history.insertOne({ collectionId, version })
            }),
          ),
        )
        const rows = await history.find({ version: { $gt: 0 } }).toArray()
        assert.equal(rows.length, 8)
        const duplicates = 8 - new Set(rows.map((row) => JSON.stringify([row.collectionId, row.version]))).size
        if (strategy === 'counter' || documents === 8) assert.equal(duplicates, 0)
        if (round >= 0) samples[strategy].push({ ms, duplicates, commands: Object.values(counts).reduce((sum, n) => sum + n, 0) })
      }
    }
    for (const [strategy, observations] of Object.entries(samples))
      results.push({
        strategy,
        documents,
        parallelWrites: 8,
        medianBatchMs: median(observations.map((x) => x.ms)),
        duplicateVersions: observations.reduce((sum, x) => sum + x.duplicates, 0),
        totalWrites: rounds * 8,
        commandsPerBatch: median(observations.map((x) => x.commands)),
      })
  }
  return results
}
