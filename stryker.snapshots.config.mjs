import { readFileSync } from 'node:fs'
import base from './stryker.config.mjs'

// Resolve ranges on each run so edits above a target cannot silently move the test.
const range = (file, first, last) => {
  const lines = readFileSync(file, 'utf8').split('\n')
  const start = lines.findIndex((line) => line.startsWith(first))
  const end = lines.findIndex((line, index) => index > start && line.startsWith(last))
  if (start < 0 || end < 0) throw new Error(`Cannot locate ${first} through ${last} in ${file}`)
  return `${file}:${start + 1}-${end + 1}`
}

export default {
  ...base,
  mutate: [range('src/assign-update.ts', 'const unsetAtPath =', '}'), range('src/patch.ts', 'const replacer =', '}'), range('src/patch.ts', '  const patch = jsonPatchCompare(', '  if (isEmpty(patch)) return')],
  testFiles: ['tests/plugin-map-patches.test.ts', 'tests/patch.test.ts', 'tests/assign-update.test.ts', 'tests/plugin-array-snapshots.test.ts'],
  concurrency: 2,
  thresholds: { break: 100 },
}
