import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { cellKey, compareCounts, payloadCountFailures, total } from './compare.mjs'

import type { Counts } from './compare.mjs'

const cell = (without: Counts, withPlugin: Counts) => ({ without, with: withPlugin })
const baseline = () => ({ [cellKey('default', 'updateMany', 100)]: cell({ update: 1 }, { update: 1, find: 100, insert: 100 }) })

describe('compareCounts', () => {
  it('passes counts equal to the baseline', () => {
    assert.deepEqual(compareCounts(baseline(), baseline()), [])
  })

  it('passes counts below the baseline', () => {
    const measured = { [cellKey('default', 'updateMany', 100)]: cell({ update: 1 }, { update: 1, find: 1, insert: 0 }) }
    assert.deepEqual(compareCounts(baseline(), measured), [])
  })

  it('fails a count above the baseline, naming cell, side and command', () => {
    const measured = { [cellKey('default', 'updateMany', 100)]: cell({ update: 1 }, { update: 1, find: 101, insert: 100 }) }
    assert.deepEqual(compareCounts(baseline(), measured), ['default/updateMany/100 with find: 101 sent, the baseline allows 100'])
  })

  it('fails a rise on the side without the plugin', () => {
    const measured = { [cellKey('default', 'updateMany', 100)]: cell({ update: 2 }, { update: 1, find: 100, insert: 100 }) }
    assert.deepEqual(compareCounts(baseline(), measured), ['default/updateMany/100 without update: 2 sent, the baseline allows 1'])
  })

  it('fails a command the baseline does not know', () => {
    const measured = { [cellKey('default', 'updateMany', 100)]: cell({ update: 1 }, { update: 1, find: 100, insert: 100, count: 1 }) }
    assert.deepEqual(compareCounts(baseline(), measured), ['default/updateMany/100 with count: 1 sent, the baseline has no such command'])
  })

  it('fails a cell in the baseline that was not measured', () => {
    assert.deepEqual(compareCounts(baseline(), {}), ['default/updateMany/100: in the baseline, not measured'])
  })

  it('fails a measured cell the baseline does not have', () => {
    assert.deepEqual(compareCounts({}, baseline()), ['default/updateMany/100: measured, not in the baseline (run npm run bench:write)'])
  })

  it('fails a cell with a side missing', () => {
    const measured = { [cellKey('default', 'updateMany', 100)]: { without: { update: 1 } } }
    assert.deepEqual(compareCounts(baseline(), measured), ['default/updateMany/100 with: measured counts are missing'])
  })

  it('fails a count that is not a non-negative integer', () => {
    const measured = { [cellKey('default', 'updateMany', 100)]: cell({ update: 1 }, { update: 1, find: Number.NaN, insert: -1 }) }
    assert.equal(compareCounts(baseline(), measured).length, 2)
  })

  it('reports every failing cell', () => {
    const base = { ...baseline(), [cellKey('default', 'deleteMany', 1)]: cell({ delete: 1 }, { delete: 1 }) }
    const measured = { [cellKey('default', 'updateMany', 100)]: cell({ update: 1 }, { update: 2, find: 100, insert: 100 }), [cellKey('default', 'deleteMany', 1)]: cell({ delete: 1 }, { delete: 3 }) }
    assert.equal(compareCounts(base, measured).length, 2)
  })
})

describe('total', () => {
  it('sums the counts of every command', () => {
    assert.equal(total({ find: 3, insert: 4 }), 7)
    assert.equal(total({}), 0)
  })
})

describe('profile cells', () => {
  const profiled = () => ({ ...baseline(), [cellKey('omit', 'updateMany', 100)]: cell({ update: 1 }, { update: 1, find: 100 }) })

  it('passes every profile of the baseline measured', () => {
    assert.deepEqual(compareCounts(profiled(), profiled()), [])
  })

  it('fails a profile in the baseline that was not measured', () => {
    assert.deepEqual(compareCounts(profiled(), baseline()), ['omit/updateMany/100: in the baseline, not measured'])
  })

  it('fails a profile that was measured and the baseline does not know', () => {
    assert.deepEqual(compareCounts(baseline(), profiled()), ['omit/updateMany/100: measured, not in the baseline (run npm run bench:write)'])
  })

  it('keeps the counts of one profile apart from another with the same operation and size', () => {
    const measured = { ...profiled(), [cellKey('omit', 'updateMany', 100)]: cell({ update: 1 }, { update: 1, find: 101 }) }
    assert.deepEqual(compareCounts(profiled(), measured), ['omit/updateMany/100 with find: 101 sent, the baseline allows 100'])
  })
})

describe('cellKey', () => {
  it('joins profile, operation and size', () => {
    assert.equal(cellKey('ignore', 'save create', 1000), 'ignore/save create/1000')
  })
})

describe('payloadCountFailures', () => {
  const counts = (find: number) => ({ without: { update: 1 }, with: { update: 1, find } })

  it('passes counts that are the same at every payload size', () => {
    assert.deepEqual(payloadCountFailures('updateMany/100', { '0.2 KiB': counts(100), '200 KiB': counts(100) }), [])
  })

  it('fails the payload size whose counts differ from the first, naming both', () => {
    const failures = payloadCountFailures('updateMany/100', { '0.2 KiB': counts(100), '2 KiB': counts(100), '200 KiB': counts(101) })
    assert.equal(failures.length, 1)
    assert.match(failures[0], /^updateMany\/100: payload 200 KiB sent .*"find":101.*, payload 0\.2 KiB sent .*"find":100/)
  })

  it('fails every payload size that differs', () => {
    assert.equal(payloadCountFailures('x', { a: counts(1), b: counts(2), c: counts(3) }).length, 2)
  })
})
