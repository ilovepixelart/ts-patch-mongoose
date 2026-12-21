import assert from 'node:assert/strict'
import { it } from 'node:test'
import { validPatch } from './hidden-patch.mjs'

const test = { op: 'test', path: '/extra', value: 0 }
const replace = { op: 'replace', path: '/extra', value: 1 }
const add = { op: 'add', path: '/routes', value: ['A', 'B'] }

it('requires the scalar test to precede replacement for replay', () => {
  assert.ok(validPatch([test, replace], 'extra'))
  assert.ok(!validPatch([replace, test], 'extra'))
})

it('checks the entire array in order only for changed rows', () => {
  const patch = [add, test, replace]
  assert.ok(validPatch(patch, 'extra', ['A', 'B']))
  assert.ok(!validPatch(patch, 'extra', ['B', 'A']))
  assert.ok(!validPatch(patch, 'extra', ['A']))
  assert.ok(!validPatch(patch, 'extra'))
  assert.ok(!validPatch([test, replace], 'extra', []))
})
