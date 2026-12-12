// Node 22.18+ runs the project's TypeScript omission helper directly. Times are microseconds per event.
import assert from 'node:assert/strict'
import { omitDeep } from '../src/omit-deep.ts'
import { median } from './measure.mjs'
import { makeDocs } from './operations.mjs'

for (const payloadBytes of [2048, 204800]) {
  const [before] = makeDocs(1, payloadBytes)
  const after = { ...before, n: 1 }
  const paths = ['meta.secret', 'items.secret']
  const samples = { existing: [], redacted: [] }
  for (let round = -2; round < 25; round++) {
    for (const mode of round % 2 === 0 ? ['existing', 'redacted'] : ['redacted', 'existing']) {
      const started = performance.now()
      let checksum = 0
      for (let i = 0; i < 2000; i++) {
        const [previous, current] = mode === 'existing' ? [before, after] : [omitDeep(before, paths), omitDeep(after, paths)]
        checksum += previous.items.length + current.n + Number(Boolean(current.meta.secret))
      }
      const micros = ((performance.now() - started) * 1000) / 2000
      assert.equal(checksum, mode === 'existing' ? 8000 : 6000)
      if (round >= 0) samples[mode].push(micros)
    }
  }
  console.log(JSON.stringify({ payloadBytes, existingUs: median(samples.existing), redactedUs: median(samples.redacted) }))
}
