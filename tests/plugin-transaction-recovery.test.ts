import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { MongoMemoryReplSet } from 'mongodb-memory-server'
import mongoose from 'mongoose'
import { patchEventEmitter, patchHistoryPlugin, withPatchTransaction } from '../src/index'
import { HistoryModel } from '../src/model'

// failCommand affects an entire server. Never enable it on the shared test fixture.
describe('transaction recovery on a private replica set', () => {
  let repl: MongoMemoryReplSet
  const onError = vi.fn()
  const notify = vi.fn()
  const commands: string[] = []
  const deliver = (event: unknown) => {
    commands.push('event')
    notify(event)
  }
  const schema = new mongoose.Schema({ n: Number })
  schema.plugin(patchHistoryPlugin, { eventUpdated: 'recovered', onError })
  const Item = mongoose.model('RecoveryItem', schema)
  const admin = () => mongoose.connection.getClient().db('admin')
  beforeAll(async () => {
    repl = await MongoMemoryReplSet.create({ replSet: { count: 1 }, instanceOpts: [{ args: ['--setParameter', 'enableTestCommands=1'] }] })
    await mongoose.connect(repl.getUri('transaction_recovery'), { monitorCommands: true })
    await Promise.all([Item.init(), HistoryModel.init()])
    mongoose.connection.getClient().on('commandStarted', (event) => commands.push(event.commandName))
    mongoose.connection.getClient().on('commandFailed', (event) => {
      if (event.failure instanceof mongoose.mongo.MongoNetworkError) commands.push(`network-${event.commandName}`)
    })
    mongoose.connection.getClient().on('commandSucceeded', (event) => {
      if (event.commandName === 'commitTransaction' && !(event.reply as { writeConcernError?: unknown }).writeConcernError) commands.push('confirmed')
    })
    patchEventEmitter.on('recovered', deliver)
  }, 30000)
  afterEach(async () => {
    await admin().command({ configureFailPoint: 'failCommand', mode: 'off' })
  })
  afterAll(async () => {
    patchEventEmitter.off('recovered', deliver)
    try {
      await mongoose.disconnect()
    } finally {
      await repl?.stop()
    }
  })

  const failOnce = async (command: string, fault: Record<string, unknown>) => {
    const { insertedId: _id } = await Item.collection.insertOne({ n: 0 })
    await admin().command({ configureFailPoint: 'failCommand', mode: { times: 1 }, data: { failCommands: [command], ...fault } })
    commands.length = 0
    let attempts = 0
    const options = { serializeBy: String(_id) }
    const run = () =>
      withPatchTransaction(
        mongoose.connection,
        async (session) => {
          attempts++
          await Item.updateOne({ _id }, { $inc: { n: 1 } }, { session })
          expect(notify).not.toHaveBeenCalled()
          return attempts
        },
        options,
      )
    return { _id, options, run, attempts: () => attempts }
  }
  const count = (command: string) => commands.filter((name) => name === command).length
  const checkStore = async (_id: mongoose.Types.ObjectId, ...values: number[]) => {
    const n = values.at(-1) ?? 0
    expect(commands.filter((name) => name === 'confirmed' || name === 'event')).toEqual(notify.mock.calls.length ? ['confirmed', 'event'] : [])
    expect((await Item.collection.findOne({ _id }))?.n).toBe(n)
    const rows = await HistoryModel.find({ collectionId: _id }).sort({ version: 1 }).lean()
    expect(rows.map((row) => row.version)).toEqual(values.map((_, i) => i))
    for (const [i, row] of rows.entries())
      expect(row.patch).toEqual([
        { op: 'test', path: '/n', value: values[i - 1] ?? 0 },
        { op: 'replace', path: '/n', value: values[i] },
      ])
  }

  it.each(['update', 'insert', 'commitTransaction'])(
    'recovers from a dropped connection during %s',
    async (command) => {
      const { _id, run } = await failOnce(command, { closeConnection: true })
      const attempts = command === 'commitTransaction' ? 1 : 2
      expect(await run()).toBe(attempts)
      expect(count(command)).toBe(2)
      expect(count(`network-${command}`)).toBe(1)
      expect(count('update')).toBe(attempts)
      await checkStore(_id, 1)
      expect(notify).toHaveBeenCalledOnce()
      expect(notify.mock.calls[0][0].doc.n).toBe(1)
      expect(onError).toHaveBeenCalledTimes(command === 'insert' ? 1 : 0)
    },
    30000,
  )

  it('retries the commit alone when the write concern acknowledgement is ambiguous', async () => {
    const { _id, run } = await failOnce('commitTransaction', { writeConcernError: { code: 64, errmsg: 'missing acknowledgement' }, errorLabels: ['UnknownTransactionCommitResult'] })
    expect(await run()).toBe(1)
    expect(count('commitTransaction')).toBe(2)
    expect(count('update')).toBe(1)
    expect(count('insert')).toBe(1)
    await checkStore(_id, 1)
    expect(notify).toHaveBeenCalledOnce()
    expect(onError).not.toHaveBeenCalled()
  }, 30000)

  it.each([false, true])(
    'propagates a terminal unknown commit result, committed=%s',
    async (committed) => {
      const fault = committed ? { writeConcernError: { code: 50, errmsg: 'acknowledgement timed out' } } : { errorCode: 50 }
      const { _id, run, attempts, options } = await failOnce('commitTransaction', { ...fault, errorLabels: ['UnknownTransactionCommitResult'] })
      await expect(run()).rejects.toMatchObject({ errorLabels: expect.arrayContaining(['UnknownTransactionCommitResult']) })
      expect(attempts()).toBe(1)
      expect(count('commitTransaction')).toBe(1)
      expect(notify).not.toHaveBeenCalled()
      expect(onError).not.toHaveBeenCalled()
      const initial = committed ? [1] : []
      await checkStore(_id, ...initial)
      // A different operation on the same key must not flush the uncertain attempt's event.
      const next = Number(committed) + 10
      await withPatchTransaction(
        mongoose.connection,
        async (session) => {
          await Item.updateOne({ _id }, { $inc: { n: 10 } }, { session })
        },
        options,
      )
      await checkStore(_id, ...initial, next)
      expect(notify.mock.calls[0][0].doc.n).toBe(next)
      expect(notify).toHaveBeenCalledOnce()
    },
    30000,
  )
})
