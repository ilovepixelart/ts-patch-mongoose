// Baseline against measured MongoDB command counts. A cell (see cellKey) holds the counts
// by command name for a model without the plugin ("without") and with it ("with").
const SIDES = ['without', 'with']

const isCount = (value) => Number.isInteger(value) && value >= 0

const sideFailures = (cell, side, baseline, measured) => {
  const failures = []
  for (const [origin, counts] of [
    ['baseline', baseline],
    ['measured', measured],
  ]) {
    if (counts === null || typeof counts !== 'object') return [`${cell} ${side}: ${origin} counts are missing`]
    for (const [command, count] of Object.entries(counts)) {
      if (!isCount(count)) failures.push(`${cell} ${side} ${command}: ${origin} count ${JSON.stringify(count)} is not a non-negative integer`)
    }
  }
  if (failures.length > 0) return failures
  for (const [command, count] of Object.entries(measured)) {
    if (!(command in baseline)) failures.push(`${cell} ${side} ${command}: ${count} sent, the baseline has no such command`)
    else if (count > baseline[command]) failures.push(`${cell} ${side} ${command}: ${count} sent, the baseline allows ${baseline[command]}`)
  }
  return failures
}

// The failures of a measurement against its baseline: a count above the baseline, a command the baseline
// does not know, a cell on one side only. A count at or below the baseline passes.
export const compareCounts = (baseline, measured) => {
  const failures = []
  for (const cell of Object.keys(baseline)) {
    if (!(cell in measured)) failures.push(`${cell}: in the baseline, not measured`)
  }
  for (const cell of Object.keys(measured)) {
    if (!(cell in baseline)) failures.push(`${cell}: measured, not in the baseline (run npm run bench:write)`)
  }
  for (const cell of Object.keys(measured).filter((name) => name in baseline)) {
    for (const side of SIDES) failures.push(...sideFailures(cell, side, baseline[cell][side], measured[cell][side]))
  }
  return failures
}

export const total = (counts) => Object.values(counts).reduce((sum, count) => sum + count, 0)

// A cell is "<profile>/<operation>/<size>".
export const cellKey = (profile, operation, size) => `${profile}/${operation}/${size}`

// Counts must not depend on the size of the documents: every payload size must send what the first one did.
export const payloadCountFailures = (cell, byPayload) => {
  const [[firstLabel, first], ...rest] = Object.entries(byPayload)
  const expected = JSON.stringify(first)
  return rest.filter(([, counts]) => JSON.stringify(counts) !== expected).map(([label, counts]) => `${cell}: payload ${label} sent ${JSON.stringify(counts)}, payload ${firstLabel} sent ${expected}`)
}
