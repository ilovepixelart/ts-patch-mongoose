// Turns what a scenario observed into plain JSON. Only values that differ between two runs of
// the same code are normalized: ObjectIds generated at runtime become #1, #2, ... in order of
// first appearance; times within a day of this run become '<Date>' for a Date, '<DateString>' for
// the ISO string JSON makes of one (in patches) and '<Now>' for epoch milliseconds (Date.now() in
// a patch); BSON Timestamps become '<Timestamp>'. A Date and its string stay distinguishable, and
// fixed values (ids with timestamp 0, dates the fixtures set) are kept verbatim.

const STARTED = Date.now()
const DAY = 24 * 60 * 60 * 1000

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object'
const isObjectId = (value: unknown): value is { toHexString(): string } => isRecord(value) && (value?._bsontype === 'ObjectId' || value?._bsontype === 'ObjectID')
const isNow = (value: unknown) => typeof value === 'number' && Number.isInteger(value) && Math.abs(value - STARTED) < DAY
const isDocument = (value: unknown): value is { toObject(): unknown } => isRecord(value) && typeof value?.$__ === 'object' && typeof value.toObject === 'function'
// Exactly the strings Date#toJSON produces: they parse back to a Date that serializes to the same string.
const isSerializedDate = (value: string) => {
  const date = new Date(value)
  return !Number.isNaN(date.getTime()) && date.toISOString() === value
}

const dateShape = (date: Date) => {
  const time = date.getTime()
  if (Number.isNaN(time)) return 'Date(invalid)'
  return isNow(time) ? '<Date>' : `Date(${date.toISOString()})`
}

// An object that only inherits from RegExp (a broken clone) has no source to print.
const regExpShape = (re: RegExp) => {
  try {
    return `RegExp(${RegExp.prototype.toString.call(re)})`
  } catch {
    return 'RegExp(invalid)'
  }
}

const plain = (value: unknown): unknown => {
  if (value === undefined) return '<undefined>'
  if (typeof value === 'bigint') return `${value}n`
  if (typeof value === 'string' && isSerializedDate(value) && isNow(Date.parse(value))) return '<DateString>'
  if (isNow(value)) return '<Now>'
  if (!isRecord(value)) return value
  if (isObjectId(value)) return `ObjectId(${value.toHexString()})`
  // JSON Patch serializes a BSON Timestamp as its decimal Extended JSON value.
  if (Object.keys(value).length === 1 && typeof value.$timestamp === 'string' && /^\d+$/.test(value.$timestamp)) return '<Timestamp>'
  if (value._bsontype === 'Timestamp') return '<Timestamp>'
  if (value instanceof Date) return dateShape(value)
  if (value instanceof RegExp) return regExpShape(value)
  if (isDocument(value)) return plain(value.toObject())
  if (Array.isArray(value)) return Array.from(value, plain)
  if (value instanceof Map) return Object.fromEntries(Array.from(value, ([key, item]) => [key, plain(item)]))
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(value)) out[key] = plain(value[key])
  return out
}

const kindOf = (value: unknown) => {
  if (value === null) return 'null'
  if (isDocument(value)) return 'document'
  if (Array.isArray(value)) return 'array'
  if (isObjectId(value)) return 'ObjectId'
  return typeof value
}

// The value together with what it is: a hydrated document and its plain object serialize alike.
const shape = (value: unknown) => ({ kind: kindOf(value), value: plain(value) })

const payloadShape = (payload: Record<string, unknown>) => {
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(payload ?? {})) out[key] = shape(payload[key])
  return out
}

const errorShape = (cause: unknown) => {
  const error = isRecord(cause) ? cause : {}
  return { name: error?.constructor?.name ?? typeof error, codeName: error?.codeName, message: String(error?.message ?? cause) }
}

const COUNT_KEYS = ['acknowledged', 'matchedCount', 'modifiedCount', 'upsertedCount', 'deletedCount', 'insertedCount']

// Write results that are class instances (BulkWriteResult) carry driver internals; keep their counts.
const resultShape = (result: unknown) => {
  if (!isRecord(result) || isDocument(result) || Array.isArray(result)) return shape(result)
  if (Object.getPrototypeOf(result) === Object.prototype) return shape(result)
  return { kind: 'result', value: Object.fromEntries(COUNT_KEYS.filter((key) => key in result).map((key) => [key, result[key]])) }
}

const FIXED_ID = /^0{8}/

const aliasObjectIds = (record: unknown) => {
  const names = new Map()
  const text = JSON.stringify(record).replace(/\b[0-9a-f]{24}\b/g, (hex) => {
    if (FIXED_ID.test(hex)) return hex
    if (!names.has(hex)) names.set(hex, `#${names.size + 1}`)
    return names.get(hex)
  })
  return JSON.parse(text)
}

const createRecorder = () => {
  const seen: Record<'events' | 'getterCalls' | 'preDelete' | 'onError', unknown[]> = { events: [], getterCalls: [], preDelete: [], onError: [] }
  return {
    seen,
    clear: () => {
      for (const list of Object.values(seen)) list.length = 0
    },
    event: (name: string, payload: Record<string, unknown>) => seen.events.push({ name, payload: payloadShape(payload) }),
    getter: (getter: string, doc: unknown) => seen.getterCalls.push({ getter, arg: shape(doc) }),
    preDelete: (docs: unknown) => seen.preDelete.push(shape(docs)),
    onError: (error: unknown) => seen.onError.push(errorShape(error)),
  }
}

export = { aliasObjectIds, createRecorder, errorShape, isObjectId, plain, resultShape, shape }
