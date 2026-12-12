import type { Measure } from './measure.mjs'

type Pair = { with: Measure; without: Measure }
export type Row = Pair & { profile: string; operation: string; size: number }
export type Scaling = Pair & { payload: string; operation: string; batched?: boolean }

import { total } from './compare.mjs'

const pad = (value: unknown, width: number) => String(value).padStart(width)
const padEnd = (value: unknown, width: number) => String(value).padEnd(width)
const mib = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)}`
const signed = (value: number) => (value > 0 ? `+${value}` : String(value))

const extraPerDoc = (row: Row) => ((total(row.with.counts) - total(row.without.counts)) / row.size).toFixed(2)
const ratio = (row: Pair) => `${(row.with.ms / row.without.ms).toFixed(1)}x`

// Rows are { profile, operation, size, without, with }, each side { counts, ms, heap }.
export const printMatrix = (title: string, rows: Row[], defaults?: Map<string, Row>) => {
  console.log(`\n${title}`)
  console.log(`${padEnd('profile', 13)} ${padEnd('operation', 21)} ${pad('size', 5)} ${pad('cmds without', 12)} ${pad('cmds with', 9)} ${pad('extra/doc', 9)} ${pad('vs default', 10)} ${pad('time ratio', 10)}  ms without / with`)
  for (const row of rows) {
    const base = defaults?.get(`${row.operation}/${row.size}`)
    const delta = base && row.profile !== 'default' ? signed(total(row.with.counts) - total(base.with.counts)) : ''
    console.log(`${padEnd(row.profile, 13)} ${padEnd(row.operation, 21)} ${pad(row.size, 5)} ${pad(total(row.without.counts), 12)} ${pad(total(row.with.counts), 9)} ${pad(extraPerDoc(row), 9)} ${pad(delta, 10)} ${pad(ratio(row), 10)}  ${row.without.ms.toFixed(1)} / ${row.with.ms.toFixed(1)}`)
  }
}

export const printHeap = (rows: Row[]) => {
  console.log(`\nPeak heap growth in MiB, without / with the plugin${globalThis.gc ? '' : ' (no --expose-gc, indicative only)'}`)
  for (const row of rows.filter((entry) => entry.profile === 'default' && entry.with.heap > 0)) console.log(`${padEnd(row.operation, 12)} ${pad(row.size, 5)} ${mib(row.without.heap)} / ${mib(row.with.heap)}`)
}

// Rows are { payload, operation, without, with } at one size.
export const printScaling = (rows: Scaling[], size: number) => {
  console.log(`\nDocument size scaling at ${size} documents, default profile (heap in MiB where measured)`)
  console.log(`${padEnd('payload', 9)} ${padEnd('operation', 12)} ${pad('ms without', 11)} ${pad('ms with', 9)} ${pad('ratio', 7)}  heap without / with`)
  for (const row of rows) {
    const heap = row.with.heap > 0 ? `${mib(row.without.heap)} / ${mib(row.with.heap)}` : '-'
    console.log(`${padEnd(row.payload, 9)} ${padEnd(row.operation, 12)} ${pad(row.without.ms.toFixed(1), 11)} ${pad(row.with.ms.toFixed(1), 9)} ${pad(ratio({ with: row.with, without: row.without }), 7)}  ${heap}`)
    if (row.batched) console.log(`${' '.repeat(9)} more than one 16 MiB batch, so counts may differ from the smaller payloads: without ${JSON.stringify(row.without.counts)}, with ${JSON.stringify(row.with.counts)}`)
  }
}
