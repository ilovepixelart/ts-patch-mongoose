// Hold one lightweight async resource per attempt, as a long-lived timer or
// subscription would. It must not pin the session or buffered payloads.
import assert from 'node:assert/strict'
import { AsyncResource } from 'node:async_hooks'
import { randomBytes } from 'node:crypto'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import mongoose from 'mongoose'

import type { ClientSession } from 'mongoose'

const { patchEventEmitter, patchHistoryPlugin, withPatchTransaction } = await import(new URL('../../dist/index.mjs', import.meta.url).href)

import { median } from './measure.mjs'

assert(globalThis.gc, 'Run with --expose-gc')
const rounds = Number(process.env.RETENTION_ROUNDS ?? 100)
assert(Number.isSafeInteger(rounds) && rounds >= 20 && rounds % 10 === 0)
const repl = await MongoMemoryReplSet.create({ binary: { version: '8.2.6' }, replSet: { count: 1 } })
const held: AsyncResource[] = []
const samples = []
let events = 0
const listener = () => events++
const name = 'retention'
const batch = 20
const abort = new Error('deliberate rollback')
try {
  await mongoose.connect(repl.getUri('retention'))
  const schema = new mongoose.Schema({ payload: String })
  schema.plugin(patchHistoryPlugin, { eventCreated: name, patchHistoryDisabled: true })
  const Item = mongoose.model('RetainedItem', schema)
  await Item.init()
  patchEventEmitter.on(name, listener)
  for (let i = -10; i < rounds; i++) {
    const commit = i % 2 === 0
    const before = events
    try {
      await withPatchTransaction(mongoose.connection, async (session: ClientSession) => {
        held.push(new AsyncResource('retained'))
        await Item.insertMany(
          Array.from({ length: batch }, () => ({ payload: randomBytes(3072).toString('base64') })),
          { session },
        )
        assert.equal(events, before)
        if (!commit) throw abort
      })
    } catch (error) {
      if (error !== abort) throw error
    }
    assert.equal(events - before, commit ? batch : 0)
    assert.equal(patchEventEmitter.listenerCount(name), 1)
    if ((i + 1) % 5 === 0) {
      await new Promise((resolve) => setImmediate(resolve))
      globalThis.gc()
      samples.push(process.memoryUsage().heapUsed)
    }
  }
  assert.equal(await Item.countDocuments(), events)
  const growth = median(samples.slice(-3)) - median(samples.slice(0, 3))
  console.log(JSON.stringify({ rounds, batch, events, resources: held.length, retainedHeapGrowthBytes: growth, samples }))
} finally {
  for (const resource of held) resource.emitDestroy()
  patchEventEmitter.off(name, listener)
  await mongoose.disconnect()
  await repl.stop()
}
