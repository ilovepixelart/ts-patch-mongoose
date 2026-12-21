import { describe, expect, it, vi } from 'vitest'

import { captureDelete } from '../src/hooks/delete-hooks'

import type { HookContext } from '../src/types'

const queryFor = (version: string) => ({
  model: { base: { version } },
  projection: () => null,
  _context: {} as { deletedDocs?: unknown[] },
  transform: vi.fn<(transform: (value: unknown) => unknown) => void>(),
})

describe('delete result capture across Mongoose versions', () => {
  it.each([true, false])('keeps the first pre-hydration transform result (wrapped=%s)', (wrapped) => {
    const query = queryFor('8.0.0')
    captureDelete(query as unknown as HookContext<unknown>)
    const transform = query.transform.mock.calls[0][0]
    const doc = { _id: 1, value: 'stored' }
    const raw = wrapped ? { value: doc } : doc
    expect(transform(raw)).toBe(raw)
    doc.value = 'changed'
    transform({ _id: 1, tags: [] })
    expect(query._context.deletedDocs).toStrictEqual([{ _id: 1, value: 'stored' }])
  })

  it('leaves an empty driver result alone', () => {
    const query = queryFor('7.0.0')
    captureDelete(query as unknown as HookContext<unknown>)
    expect(query.transform.mock.calls[0][0](null)).toBeNull()
    expect(query._context.deletedDocs).toBeUndefined()
  })

  it('passes through the original completion receiver, arguments and return value', () => {
    const complete = vi.fn((..._args: unknown[]) => 'result')
    const query = { ...queryFor('9.13.4'), _completeOne: complete }
    captureDelete(query as unknown as HookContext<unknown>)
    const doc = { _id: 1, timestamp: new Date(0) }
    const callback = vi.fn()
    expect(query._completeOne(doc, null, {}, callback)).toBe('result')
    expect(complete.mock.contexts[0]).toBe(query)
    expect(complete).toHaveBeenCalledExactlyOnceWith(doc, null, {}, callback)
    expect(query._context.deletedDocs).toStrictEqual([doc])
    expect(query._context.deletedDocs?.[0]).not.toBe(doc)
    query._context = {}
    query._completeOne(null)
    expect(query._context.deletedDocs).toBeUndefined()
  })
})
