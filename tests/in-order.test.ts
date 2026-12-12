import { expect, it } from 'vitest'

import { inOrder } from '../src/in-order'

it('retains only active keys and releases waiters after an error', async () => {
  const tails = new Map<string, Promise<void>>()
  const failure = new Error('aborted')
  const first = inOrder(tails, 'a', async () => {
    throw failure
  })
  const second = inOrder(tails, 'a', async () => {
    expect(tails.has('a')).toBe(true)
    return 42
  })
  const other = inOrder(tails, 'b', async () => {
    throw failure
  })
  expect(tails.size).toBe(2)
  await Promise.all([expect(first).rejects.toBe(failure), expect(second).resolves.toBe(42), expect(other).rejects.toBe(failure)])
  expect(tails.size).toBe(0)
})
