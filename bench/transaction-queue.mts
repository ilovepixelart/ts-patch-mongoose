import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { getEventListeners } from 'node:events'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { setImmediate } from 'node:timers/promises'

const { withPatchTransaction } = createRequire(import.meta.url)(resolve(process.argv[2] ?? 'dist/index.cjs'))
const gc = globalThis.gc
assert(gc, 'Run with --expose-gc')
const heap = async () => {
  for (let i = 0; i < 3; i++) {
    await setImmediate()
    gc()
  }
  return process.memoryUsage().heapUsed
}

// Isolate the queue from driver pools and network latency. A session only
// starts when the helper calls transaction(), which the counters verify.
const run = async (size: number, mode: 'plain' | 'signal' | 'cancel') => {
  const cancel = mode === 'cancel'
  let sessions = 0
  const connection = {
    transaction: async (fn: (session: object) => Promise<void>) => {
      sessions++
      await fn({ inTransaction: () => true })
    },
  }
  const serializeBy = 'blocked'
  let release!: () => void
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  const first = withPatchTransaction(connection, () => held, { serializeBy })
  const controller = new AbortController()
  const reason = new Error('caller stopped waiting')
  const refs: WeakRef<object>[] = []
  let ran = 0
  let cancelled = 0
  const before = await heap()
  const queued = Array.from({ length: size }, (_, i) => {
    const payload = { data: randomBytes(2048).toString('hex') }
    refs.push(new WeakRef(payload))
    return withPatchTransaction(
      connection,
      async () => {
        assert.equal(i, ran++)
        return payload.data.length
      },
      mode === 'plain' ? { serializeBy } : { serializeBy, queueSignal: controller.signal },
    ).then(
      (length: number) => assert.equal(length, 4096),
      (error: unknown) => {
        assert.equal(error, reason)
        cancelled++
      },
    )
  })
  const waiting = await heap()
  assert.equal(sessions, 1)
  assert.equal(await withPatchTransaction(connection, async () => 42, { serializeBy: 'other' }), 42)
  if (cancel) controller.abort(reason)
  const stopped = await heap()
  const retained = refs.filter((ref) => ref.deref()).length
  assert.equal(sessions, 2)
  const cancelledWhileBlocked = cancelled
  release()
  await first
  await Promise.all(queued)
  const drained = await heap()
  const remaining = refs.filter((ref) => ref.deref()).length
  console.log(JSON.stringify({ size, mode, ran, cancelledWhileBlocked, retained, remaining, waitingBytes: waiting - before, stoppedBytes: stopped - before, drainedBytes: drained - before }))
  assert.equal(remaining, 0)
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
  if (!process.argv[2] || !cancel) {
    assert.equal(cancelledWhileBlocked, cancel ? size : 0)
    assert.equal(retained, cancel ? 0 : size)
    assert.equal(ran, cancel ? 0 : size)
    assert.equal(sessions, ran + 2)
  }
}
for (const size of [1000, 5000]) for (const mode of ['plain', 'signal', 'cancel'] as const) await run(size, mode)
