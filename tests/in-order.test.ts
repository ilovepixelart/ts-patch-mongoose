import { expect, it, vi } from 'vitest'

import EventEmitter, { getEventListeners } from 'node:events'
import { inOrder, type Queues } from '../src/in-order'

it('retains only active keys and releases waiters after an error', async () => {
  const queues: Queues = new Map()
  const failure = new Error('aborted')
  const first = inOrder(queues, 'a', async () => {
    throw failure
  })
  const second = inOrder(queues, 'a', async () => {
    expect(queues.has('a')).toBe(true)
    return 42
  })
  const other = inOrder(queues, 'b', async () => {
    throw failure
  })
  expect(queues.size).toBe(2)
  await Promise.all([expect(first).rejects.toBe(failure), expect(second).resolves.toBe(42), expect(other).rejects.toBe(failure)])
  expect(queues.size).toBe(0)
})

it('cancels shared waiters across keys without disturbing the remaining FIFO order', async () => {
  const queues: Queues = new Map()
  const controller = new AbortController()
  const { signal } = controller
  const work = vi.fn(async () => 1)
  let release!: () => void
  const hold = new Promise<void>((resolve) => {
    release = resolve
  })
  const owners = ['a', 'b'].map((key) => inOrder(queues, key, () => hold))
  const order: number[] = []
  const waiting = Array.from({ length: 1000 }, (_, i) => inOrder(queues, i % 2 ? 'a' : 'b', work, signal))
  const keep = [1, 2, 3].map((n) =>
    inOrder(queues, 'a', async () => {
      order.push(n)
    }),
  )
  expect(getEventListeners(signal, 'abort')).toHaveLength(1)
  controller.abort()
  const outcomes = await Promise.allSettled(waiting)
  expect(outcomes.every((o) => o.status === 'rejected' && o.reason === signal.reason)).toBe(true)
  expect(getEventListeners(signal, 'abort')).toHaveLength(0)
  expect(queues.get('a')?.size).toBe(3)
  expect(queues.get('b')?.size).toBe(0)
  expect(order).toEqual([])
  release()
  await Promise.all([...owners, ...keep])
  expect(order).toEqual([1, 2, 3])
  expect(work).not.toHaveBeenCalled()
  expect(queues.size).toBe(0)
})

it('skips a waiter aborted during handoff and passes the turn on', async () => {
  const queues: Queues = new Map()
  const controller = new AbortController()
  const first = inOrder(queues, 'a', async () => 1)
  const work = vi.fn(async () => 2)
  const second = inOrder(queues, 'a', work, controller.signal)
  const last = inOrder(queues, 'a', async () => 3)
  queueMicrotask(() => controller.abort())
  await first
  await expect(second).rejects.toBe(controller.signal.reason)
  expect(work).not.toHaveBeenCalled()
  expect(await last).toBe(3)
  expect(queues.size).toBe(0)
})

it.each([true, false])('removes shared listeners after admission with addAbortListener=%s', async (native) => {
  const original = EventEmitter.addAbortListener
  const queues: Queues = new Map()
  const { signal } = new AbortController()
  try {
    if (!native) Reflect.set(EventEmitter, 'addAbortListener', undefined)
    const work = [1, 2, 3].map((n) => inOrder(queues, 'a', async () => n, signal))
    expect(await Promise.all(work)).toEqual([1, 2, 3])
    expect(getEventListeners(signal, 'abort')).toHaveLength(0)
  } finally {
    EventEmitter.addAbortListener = original
  }
})
