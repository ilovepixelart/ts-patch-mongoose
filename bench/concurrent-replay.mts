import assert from 'node:assert/strict'
import { type ChildProcess, fork } from 'node:child_process'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import mongoose from 'mongoose'
import { createMeter } from './measure.mjs'
import { nativeTransactions } from './native-transactions.mjs'

type Change = { oldDoc: { n: number }; doc: { n: number }; patch: unknown }
type Row = { version: number; patch: { op: string; path: string; value: number }[] }
const { values, positionals } = parseArgs({ options: { processes: { type: 'string', default: '1' }, rounds: { type: 'string', default: '1' }, worker: { type: 'boolean' }, transactions: { type: 'boolean' } }, allowPositionals: true })
const processes = Number(values.processes)
const rounds = Number(values.rounds)
assert(Number.isInteger(processes) && processes >= 1 && processes <= 10)
assert(Number.isInteger(rounds) && rounds >= 1)
assert(positionals.length <= 1)
const build = resolve(positionals[0] ?? 'dist/index.cjs')
const { patchHistoryPlugin, patchEventEmitter, withPatchTransaction } = createRequire(import.meta.url)(build)
const db = 'concurrent_replay'
type Mode = 'ordinary' | 'transaction' | 'serialized' | 'native-write' | 'native-history'
const modes: Mode[] = values.transactions ? ['native-write', 'native-history', 'transaction', 'serialized'] : ['ordinary', 'transaction']
type Task = { id: string; mode: Mode; increments: number[] }
const connect = async (uri: string) => {
  await mongoose.connect(uri, { monitorCommands: true, writeConcern: { w: 1, journal: false } })
  const schema = new mongoose.Schema({ n: Number })
  const errors: Error[] = []
  const events: Change[] = []
  schema.plugin(patchHistoryPlugin, { eventUpdated: 'change', onError: (error: Error) => errors.push(error) })
  const Item = mongoose.model('Replay', schema)
  const History = mongoose.model<Row>('History')
  await Promise.all([Item.init(), History.init()])
  const native = values.transactions ? await nativeTransactions(db, Item.collection.name) : undefined
  let conflicts = 0
  mongoose.connection.getClient().on('commandFailed', (event) => {
    if (event.commandName === 'update' && 'code' in event.failure && event.failure.code === 112) conflicts++
  })
  const meter = createMeter(mongoose.connection.getClient(), db)
  patchEventEmitter.on('change', (event: Change) => events.push(event))

  const run = async ({ id, mode, increments }: Task) => {
    errors.length = events.length = 0
    conflicts = 0
    let attempts = 0
    let active = 0
    let peak = 0
    const measured = await meter.during(() =>
      Promise.all(
        increments.map(async (n) => {
          if (mode === 'native-write' || mode === 'native-history') {
            assert(native)
            return native.write(id, n, mode === 'native-history', () => {
              attempts++
            })
          }
          const write = async (session?: mongoose.ClientSession) => {
            attempts++
            peak = Math.max(peak, ++active)
            try {
              const result = await Item.updateOne({ _id: id }, { $inc: { n } }, session ? { session } : {})
              assert.equal(result.modifiedCount, 1)
            } finally {
              active--
            }
          }
          if (mode === 'serialized') await withPatchTransaction(mongoose.connection, write, { serializeBy: id })
          else if (mode === 'transaction') await withPatchTransaction(mongoose.connection, write)
          else await write()
        }),
      ),
    )
    if (mode === 'serialized') assert.equal(peak, 1)
    return { attempts, conflicts, events, errors: errors.map((e) => e.message), commands: measured.counts }
  }
  return { Item, History, native, run }
}
type Runner = Awaited<ReturnType<typeof connect>>
type Result = Awaited<ReturnType<Runner['run']>>

const verify = async ({ Item, History, native }: Pick<Runner, 'Item' | 'History' | 'native'>, { id, increments, mode }: Task, events: Change[]) => {
  const writers = increments.length
  const stored = await Item.collection.findOne({ _id: new mongoose.Types.ObjectId(id) })
  assert.equal(stored?.n, (writers * (writers + 1)) / 2)
  const rows = await History.find({ collectionId: id, op: 'updateOne' }).sort({ version: 1 }).lean()
  if (mode === 'native-write' || mode === 'native-history') {
    assert(native)
    assert.equal(rows.length, 0)
    assert.equal(events.length, 0)
    return native.verify(id, increments, mode === 'native-history')
  }
  const byWriter = new Map(events.map((event) => [event.doc.n - event.oldDoc.n, event]))
  assert.equal(events.length, writers)
  assert.deepEqual(
    [...byWriter.keys()].sort((a, b) => a - b),
    increments,
  )
  let replay = 0
  let stale = 0
  const seen = new Set<number>()
  for (const [index, row] of rows.entries()) {
    assert.equal(row.version, index + 1)
    const [before, after] = row.patch
    const delta = after.value - before.value
    const event = byWriter.get(delta)
    assert(event && !seen.has(delta))
    seen.add(delta)
    assert.deepEqual(row.patch, [
      { op: 'test', path: '/n', value: event.oldDoc.n },
      { op: 'replace', path: '/n', value: event.doc.n },
    ])
    assert.deepEqual(event.patch, row.patch)
    if (before.value !== replay) stale++
    replay = after.value
  }
  return { rows: rows.length, stale, replayable: stale === 0 && replay === stored?.n }
}

// Reject an in-flight request on worker exit, including startup failures.
const receive = <T,>(child: ChildProcess) =>
  new Promise<T>((resolve, reject) => {
    const timeout = setTimeout(() => fail(new Error('Writer timed out')), 150000)
    function cleanup() {
      clearTimeout(timeout)
      child.off('exit', exit)
      child.off('error', fail)
      child.off('message', message)
    }
    function fail(error: Error) {
      cleanup()
      reject(error)
    }
    function exit(code: number | null) {
      fail(new Error(`Writer exited: ${code}`))
    }
    function message(value: T) {
      cleanup()
      resolve(value)
    }
    child.once('exit', exit).once('error', fail).once('message', message)
  })

if (values.worker) {
  assert(process.send)
  try {
    const [uri] = await once(process, 'message')
    const { run } = await connect(uri)
    process.send('ready')
    while (true) {
      const [task] = await once(process, 'message')
      if (!task) break
      process.send(await run(task))
    }
  } finally {
    await mongoose.disconnect()
    process.disconnect?.()
  }
} else {
  const repl = await MongoMemoryReplSet.create({ binary: { version: '8.2.6' }, replSet: { count: 1 } })
  const children: ChildProcess[] = []
  try {
    const uri = repl.getUri(db)
    const runner = await connect(uri)
    if (processes > 1)
      await Promise.all(
        Array.from({ length: processes }, async () => {
          const child = fork(new URL(import.meta.url), ['--worker', ...(values.transactions ? ['--transactions'] : []), build])
          children.push(child)
          const ready = receive(child)
          child.send(uri)
          assert.equal(await ready, 'ready')
        }),
      )
    for (let round = 1; round <= rounds; round++) {
      for (const mode of modes) {
        const transactional = mode !== 'ordinary'
        for (const writers of [10, 50, 100]) {
          const { _id } = await runner.Item.create({ n: 0 })
          // Each increment identifies one writer, even when snapshots overlap.
          const increments = Array.from({ length: writers }, (_, i) => i + 1)
          const task = { id: String(_id), mode, increments }
          const start = performance.now()
          const results = children.length
            ? await Promise.all(
                children.map((child, index) => {
                  const response = receive<Result>(child)
                  child.send({ ...task, increments: increments.filter((_, i) => i % processes === index) })
                  return response
                }),
              )
            : [await runner.run(task)]
          const ms = Math.round(performance.now() - start)
          const events = results.flatMap((result) => result.events)
          const errors = results.flatMap((result) => result.errors)
          const attempts = results.reduce((n, r) => n + r.attempts, 0)
          const conflicts = results.reduce((n, r) => n + r.conflicts, 0)
          const commands: Record<string, number> = {}
          for (const result of results) for (const [name, count] of Object.entries(result.commands)) commands[name] = (commands[name] ?? 0) + count
          const { rows, stale, replayable } = await verify(runner, task, events)
          console.log(JSON.stringify({ processes, round, mode, transactional, writers, attempts, conflicts, events: events.length, rows, errors: errors.length, stale, replayable, ms, commands }))
          if (!positionals.length || transactional) {
            assert.deepEqual(errors, [])
            assert.equal(rows, mode === 'native-write' ? 0 : writers)
          } else {
            assert.equal(rows + errors.length, writers)
            for (const error of errors) assert.match(error, /index: unique_update_version dup key:/)
          }
          if (transactional && mode !== 'native-write') assert(replayable)
        }
      }
    }
    await Promise.all(
      children.map((child) => {
        const exited = once(child, 'exit')
        child.send(false)
        return exited
      }),
    )
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill()
    await mongoose.disconnect()
    await repl.stop()
  }
}
