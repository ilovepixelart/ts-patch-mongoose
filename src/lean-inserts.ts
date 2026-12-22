import { isMongoose6 } from './version'

import type { Connection } from 'mongoose'

// insertMany post hooks receive documents but no options. The driver's input
// retains the same plain objects for lean writes, including partial successes.
// Weak keys keep concurrent batches separate without retaining caller data.
const ignoreByDocument = new WeakMap<object, boolean>()
const observed = new WeakSet<Connection>()
type Operation = { method: string; params: [unknown, { lean?: boolean; ignoreUndefined?: boolean }?] }

export const observeLeanInserts = (db: Connection): void => {
  if (observed.has(db)) return
  observed.add(db)
  db.on('operation-start', ({ method, params }: Operation) => {
    if (method !== 'insertMany') return
    const [docs, options] = params
    if (!options?.lean || !Array.isArray(docs)) return
    const ignore = options.ignoreUndefined ?? db.db?.bsonOptions.ignoreUndefined ?? false
    for (const doc of docs) if (doc && typeof doc === 'object') ignoreByDocument.set(doc, ignore)
  })
}

const normalizeArray = (value: unknown[], ignore: boolean): unknown[] => {
  let copy: unknown[] | undefined
  for (let i = 0; i < value.length; i++) {
    const item = value[i] === undefined ? null : normalize(value[i], ignore)
    if (item !== value[i]) {
      copy ??= value.slice()
      copy[i] = item
    }
  }
  return copy ?? value
}

// Only copy containers with changes. Keep BSON values and input objects intact.
const normalize = (value: unknown, ignore: boolean): unknown => {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) {
    return normalizeArray(value, ignore)
  }
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) return value
  const record = value as Record<string, unknown>
  let copy: Record<string, unknown> | undefined
  for (const key of Object.keys(record)) {
    const raw = record[key]
    const item = raw === undefined ? null : normalize(raw, ignore)
    if (item === raw) continue
    copy ??= { ...record }
    if (raw === undefined && ignore) delete copy[key]
    else copy[key] = item
  }
  return copy ?? value
}

export const insertSnapshot = <T>(doc: object, snapshot: T): T => {
  // Mongoose 6.12 hydrates even lean inserts. Its toObject() already
  // strips undefined fields, but array slots still need BSON nulls.
  const ignore = ignoreByDocument.get(doc) ?? (isMongoose6 && doc !== snapshot ? true : undefined)
  return ignore === undefined ? snapshot : (normalize(snapshot, ignore) as T)
}
