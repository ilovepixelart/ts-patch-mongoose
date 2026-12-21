import { readFileSync } from 'node:fs'
import base from './stryker.config.mjs'

// Resolve ranges on each run so edits above a target cannot silently move the test.
const range = (file: string, first: string, last?: string) => {
  const lines = readFileSync(file, 'utf8').split('\n')
  const start = lines.findIndex((line) => line.startsWith(first))
  const end = last === undefined ? start : lines.findIndex((line, index) => index > start && line.startsWith(last))
  if (start < 0 || end < 0) throw new Error(`Cannot locate ${first} through ${last} in ${file}`)
  return `${file}:${start + 1}-${end + 1}`
}

export default {
  ...base,
  mutate: [
    range('src/update-history.ts', 'function versionConflict(', '}'),
    range('src/hooks/delete-hooks.ts', '      if (count !== undefined'),
    range('src/transaction.ts', '      if (attempt.failure)', '      scope.current = undefined'),
    range('src/transaction.ts', '  for (const deliver'),
    range('src/assign-update.ts', 'const unsetAtPath =', '}'),
    range('src/patch.ts', 'const replacer =', '}'),
    range('src/patch.ts', '  const patch = jsonPatchCompare(', '  if (isEmpty(patch)) return'),
  ],
  testFiles: ['tests/plugin-scoped-versions.test.ts', 'tests/plugin-delete-target.test.ts', 'tests/plugin-committed-events.test.ts', 'tests/plugin-history-failures.test.ts', 'tests/plugin-map-patches.test.ts', 'tests/patch.test.ts', 'tests/assign-update.test.ts', 'tests/plugin-array-snapshots.test.ts'],
  concurrency: 2,
  thresholds: { break: 100 },
}
