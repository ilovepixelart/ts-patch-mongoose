// Each load order runs in a fresh process so the first import cannot mask a duplicate model.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const name: string = 'ts-patch-mongoose'
const loadEsm = (): Promise<Record<string, unknown>> => import(name)
const loadCjs = (): Record<string, unknown> => require(name)
const [first, second] = process.argv[2] === 'esm' ? [await loadEsm(), loadCjs()] : [loadCjs(), await loadEsm()]

const keys = ['patchEventEmitter', 'patchHistoryPlugin', 'setPatchHistoryTTL', 'withPatchTransaction'] as const
assert.deepEqual(Object.keys(first).sort(), keys)
assert.deepEqual(Object.keys(second).sort(), keys)
for (const key of keys) assert.equal(first[key], second[key], key)
