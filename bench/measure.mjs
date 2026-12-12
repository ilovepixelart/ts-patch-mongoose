// Measurement: MongoDB commands by name from the driver's command monitoring, wall time and peak heap.
const sorted = (counts) => Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)))

export const median = (values) => {
  const ordered = [...values].sort((a, b) => a - b)
  return ordered[Math.floor(ordered.length / 2)]
}

// Counts the commands sent to one database while a function runs; commands of other databases (admin
// handshakes, transaction commits) and commands outside a run are not counted.
export const createMeter = (client, database) => {
  let counts = null
  client.on('commandStarted', (event) => {
    if (counts && event.databaseName === database) counts[event.commandName] = (counts[event.commandName] ?? 0) + 1
  })
  return {
    async during(fn) {
      counts = {}
      const started = performance.now()
      try {
        await fn()
        return { counts: sorted(counts), ms: performance.now() - started }
      } finally {
        counts = null
      }
    },
  }
}

export const peakHeap = async (fn) => {
  globalThis.gc?.()
  const before = process.memoryUsage().heapUsed
  let peak = before
  const timer = setInterval(() => {
    peak = Math.max(peak, process.memoryUsage().heapUsed)
  }, 1)
  try {
    const value = await fn()
    return { value, growth: Math.max(peak, process.memoryUsage().heapUsed) - before }
  } finally {
    clearInterval(timer)
  }
}

// Timed repetitions per cell, fewer for the large ones to bound the run; two is the least that checks the counts agree.
export const repetitions = (size) => (size >= 100 ? 2 : 3)

const inTransaction = async (mongoose, enabled, fn) => {
  if (!enabled) return fn({})
  const session = await mongoose.startSession()
  try {
    session.startTransaction()
    await fn({ session })
    await session.commitTransaction()
  } finally {
    await session.endSession()
  }
}

// One repetition: reset and seed outside the measurement, then the operation alone.
const once = async ({ mongoose, meter, reset, operation, Model, size, payload, options, transaction }) => {
  await reset(Model)
  const input = await operation.seed(Model, size, payload)
  const timed = () => meter.during(() => inTransaction(mongoose, transaction, (extra) => operation.run(Model, input, { ...options, ...extra })))
  if (!operation.heap) return { ...(await timed()), heap: 0 }
  const { value, growth } = await peakHeap(timed)
  return { ...value, heap: growth }
}

// Counts, median ms and median heap growth of a cell. A warm-up on a small input comes first and is
// discarded; the counts of every repetition must agree.
export const measureCell = async (cell) => {
  await once({ ...cell, size: Math.min(cell.size, 20) })
  const reps = []
  for (let i = 0; i < repetitions(cell.size); i++) reps.push(await once(cell))
  const first = JSON.stringify(reps[0].counts)
  if (reps.some((rep) => JSON.stringify(rep.counts) !== first)) {
    throw new Error(`${cell.operation.name} at ${cell.size}: command counts differ between repetitions: ${reps.map((rep) => JSON.stringify(rep.counts)).join(' | ')}`)
  }
  return { counts: reps[0].counts, ms: median(reps.map((rep) => rep.ms)), heap: median(reps.map((rep) => rep.heap)) }
}
