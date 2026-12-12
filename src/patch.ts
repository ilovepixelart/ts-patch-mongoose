import { setTimeout as delay } from 'node:timers/promises'
import em from './em'
import { chunk, cloneDeep, cloneSnapshot, isEmpty, isFunction } from './helpers'
import { compare as jsonPatchCompare } from './json-patch'
import { insertSnapshot } from './lean-inserts'
import { HistoryModel, versionIndex } from './model'
import { omitDeep as omit } from './omit-deep'
import { eventQueue, historyOptions, reportWriteFailure } from './transaction'

import type { HydratedDocument, MongooseError, Types } from 'mongoose'
import type { History, Metadata, PatchContext, PatchEvent, PluginOptions, User } from './types'

const isPatchHistoryEnabled = <T>(opts: PluginOptions<T>, context: PatchContext<T>): boolean => {
  return !opts.patchHistoryDisabled && !context.ignorePatchHistory
}

const applyOmit = <T>(object: Partial<T>, opts: PluginOptions<T>): Partial<T> => {
  return opts.omit ? omit(object, opts.omit) : object
}

const replacer = (_key: string, value: unknown): unknown => {
  if (typeof value === 'bigint') return value.toString()
  // Hydrated snapshots can contain Maps while lean snapshots contain plain objects.
  return value instanceof Map ? Object.fromEntries(value) : value
}

export const getJsonOmit = <T>(opts: PluginOptions<T>, doc: HydratedDocument<T>): Partial<T> => {
  // NOSONAR — structuredClone cannot handle mongoose documents (they contain non-cloneable methods)
  return applyOmit(JSON.parse(JSON.stringify(doc, replacer)) as Partial<T>, opts)
}

export const getObjectOmit = <T>(opts: PluginOptions<T>, doc: HydratedDocument<T>, created = false): Partial<T> => {
  const snapshot = isFunction(doc?.toObject) ? (doc.toObject() as Partial<T>) : doc
  return applyOmit(created ? insertSnapshot(doc, snapshot) : snapshot, opts)
}

const getOptionalField = async <T, R>(fn: ((doc: HydratedDocument<T>) => Promise<R> | R) | undefined, doc?: HydratedDocument<T>): Promise<R | undefined> => {
  if (isFunction(fn)) {
    return await fn(doc as HydratedDocument<T>)
  }
  return undefined
}

export const getUser = async <T>(opts: PluginOptions<T>, doc?: HydratedDocument<T>): Promise<User | undefined> => getOptionalField(opts.getUser, doc)

export const getReason = async <T>(opts: PluginOptions<T>, doc?: HydratedDocument<T>): Promise<string | undefined> => getOptionalField(opts.getReason, doc)

export const getMetadata = async <T>(opts: PluginOptions<T>, doc?: HydratedDocument<T>): Promise<Metadata | undefined> => getOptionalField(opts.getMetadata, doc)

export const getValue = <T>(item: PromiseSettledResult<T>): T | undefined => {
  return item.status === 'fulfilled' ? item.value : undefined
}

export const getData = async <T>(opts: PluginOptions<T>, doc?: HydratedDocument<T>): Promise<[User | undefined, string | undefined, Metadata | undefined]> => {
  return Promise.allSettled([getUser(opts, doc), getReason(opts, doc), getMetadata(opts, doc)]).then(([user, reason, metadata]) => {
    if (opts.onError) {
      for (const [name, result] of Object.entries({ getUser: user, getReason: reason, getMetadata: metadata })) {
        if (result.status === 'rejected') {
          const cause: unknown = result.reason
          opts.onError(cause instanceof Error ? cause : new Error(`${name} failed`, { cause }))
        }
      }
    }
    return [getValue(user), getValue(reason), getValue(metadata)]
  })
}

export const emitEvent = <T>(context: PatchContext<T>, event: string | undefined, data: PatchEvent<T>): void => {
  if (event && !context.ignoreEvent) {
    const queue = eventQueue()
    if (queue) {
      const snapshot = cloneDeep(data)
      queue.push(() => deliverEvent(event, snapshot))
    } else deliverEvent(event, data)
  }
}

const deliverEvent = <T>(event: string, data: PatchEvent<T>): void => {
  try {
    em.emit(event, data)
  } catch {
    // Listener errors must not crash patch history recording
  }
}

export const bulkPatch = async <T>(opts: PluginOptions<T>, context: PatchContext<T>, eventKey: 'eventCreated' | 'eventDeleted', docsKey: 'createdDocs' | 'deletedDocs'): Promise<void> => {
  const history = isPatchHistoryEnabled(opts, context)
  const event = opts[eventKey]
  const docs = context[docsKey]
  const key = eventKey === 'eventCreated' ? 'doc' : 'oldDoc'

  if (isEmpty(docs) || !docs || (!event && !history)) return

  const chunks = chunk(docs, 1000)
  for (const batch of chunks) {
    const bulk = []

    for (const doc of batch) {
      const omitted = getObjectOmit(opts, doc, eventKey === 'eventCreated')
      if (event && !context.ignoreEvent) {
        let visible = omitted
        if (opts.eventOmit?.length) visible = omit(JSON.parse(JSON.stringify(omitted, replacer)), opts.eventOmit)
        else if (history && eventKey === 'eventDeleted' && !eventQueue()) visible = cloneSnapshot(omitted)
        emitEvent(context, event, { [key]: visible })
      }

      if (history) {
        const [user, reason, metadata] = await getData(opts, doc)
        bulk.push({
          insertOne: {
            document: {
              op: context.op,
              modelName: context.modelName,
              collectionName: context.collectionName,
              collectionId: doc._id as Types.ObjectId,
              doc: omitted,
              version: 0,
              ...(user !== undefined && { user }),
              ...(reason !== undefined && { reason }),
              ...(metadata !== undefined && { metadata }),
            },
          },
        })
      }
    }

    if (history && !isEmpty(bulk)) {
      const onError = opts.onError ?? console.error
      await HistoryModel.bulkWrite(bulk, { ordered: false, ...historyOptions() }).catch((error: MongooseError) => {
        reportWriteFailure(error, onError)
      })
    }
  }
}

export const createPatch = async <T>(opts: PluginOptions<T>, context: PatchContext<T>): Promise<void> => {
  await bulkPatch(opts, context, 'eventCreated', 'createdDocs')
}

const updateBatchSize = 500
const maxVersionAttempts = 16

type UpdateRow = History & { versioned: true }
const nextVersion = async (collectionName: string, collectionId: Types.ObjectId): Promise<number> => {
  await HistoryModel.init()
  const latest = await HistoryModel.findOne({ collectionName, collectionId }, { version: 1, _id: 0 }, historyOptions()).sort('-version').lean().exec()
  return latest ? (latest.version ?? 0) + 1 : 0
}

function versionConflict(code?: number, message?: string) {
  return code === 11000 && message?.includes(`index: ${versionIndex} dup key:`)
}

// Reserve every conflicting ID synchronously before waiting. Even batches
// listing the same IDs in opposite orders can only wait on earlier writers.
const retryTails = new Map<string, Promise<void>>()
const queueRetry = async (rows: UpdateRow[], work: () => Promise<void>) => {
  const keys = rows.map(({ collectionName, collectionId }) => JSON.stringify([collectionName, collectionId]))
  const previous = new Set(keys.map((key) => retryTails.get(key)))
  let release!: () => void
  const done = new Promise<void>((resolve) => {
    release = resolve
  })
  for (const key of keys) retryTails.set(key, done)
  try {
    await Promise.all(previous)
    await work()
  } finally {
    for (const key of keys) if (retryTails.get(key) === done) retryTails.delete(key)
    release()
  }
}

// Other processes still race on the index. Stagger repeated collisions.
const backoff = (attempt: number) => delay(1 + Math.floor(Math.random() * Math.min(2 ** (attempt - 1), 32)))

// Re-read the winning version without repeating metadata callbacks or events.
// Never retry an unknown write outcome or an unrelated unique constraint.
const insertUpdate = async (row: UpdateRow, onError: (error: Error) => void, attempt = 0): Promise<void> => {
  if (attempt > 1) await backoff(attempt)
  if (attempt) row.version = await nextVersion(row.collectionName, row.collectionId)
  try {
    const options = historyOptions()
    if (options.session) await HistoryModel.create([row], options)
    else await HistoryModel.create(row)
  } catch (cause) {
    const error = cause as Error & { code?: number }
    if (eventQueue() || attempt + 1 >= maxVersionAttempts || !versionConflict(error.code, error.message)) {
      reportWriteFailure(error, onError)
      return
    }
    if (!attempt) return queueRetry([row], () => insertUpdate(row, onError, 1))
    return insertUpdate(row, onError, attempt + 1)
  }
}

const prepareUpdate = async <T>(opts: PluginOptions<T>, context: PatchContext<T>, current: HydratedDocument<T>, original: HydratedDocument<T>, batched: boolean): Promise<UpdateRow | undefined> => {
  const currentObject = getJsonOmit(opts, current)
  const originalObject = getJsonOmit(opts, original)
  // An empty filtered object can still be the source or target of a patch.

  const patch = jsonPatchCompare(originalObject, currentObject, true)
  if (isEmpty(patch)) return
  // Compute the patch from stored values before Mongoose applies defaults.
  if (context.eventSnapshot) {
    original = context.eventSnapshot(original)
    current = context.eventSnapshot(current)
  }
  if (opts.eventOmit?.length && opts.eventUpdated && !context.ignoreEvent) {
    // Recompute after filtering so test values and whole-object changes cannot expose hidden fields.
    const oldDoc = omit(originalObject, opts.eventOmit)
    const doc = omit(currentObject, opts.eventOmit)
    const visible = jsonPatchCompare(oldDoc, doc, true)
    if (visible.length) emitEvent(context, opts.eventUpdated, { oldDoc: oldDoc as HydratedDocument<T>, doc: doc as HydratedDocument<T>, patch: visible })
  } else {
    emitEvent(context, opts.eventUpdated, { oldDoc: original, doc: current, patch })
  }
  if (!isPatchHistoryEnabled(opts, context)) return

  const collectionId = original._id as Types.ObjectId
  const version = batched ? 0 : await nextVersion(context.collectionName, collectionId)
  const [user, reason, metadata] = await getData(opts, current)
  return {
    op: context.op,
    modelName: context.modelName,
    collectionName: context.collectionName,
    collectionId,
    patch,
    versioned: true,
    version,
    ...(user !== undefined && { user }),
    ...(reason !== undefined && { reason }),
    ...(metadata !== undefined && { metadata }),
  }
}

export const updatePatch = async <T>(opts: PluginOptions<T>, context: PatchContext<T>, current: HydratedDocument<T>, original: HydratedDocument<T>): Promise<void> => {
  const row = await prepareUpdate(opts, context, current, original, false)
  if (!row) return
  await insertUpdate(row, opts.onError ?? console.error)
}

type BatchFailure = Error & {
  writeErrors?: { index: number; code?: number; errmsg?: string; err?: { code: number; errmsg: string } }[]
  mongoose?: { validationErrors: Error[] }
}

const insertUpdates = async (collectionName: string, rows: UpdateRow[], onError: (error: Error) => void, attempt = 1): Promise<void> => {
  // Aggregation does not cast IDs. Match the history schema and its collectionId/version index.
  const ids = rows.map(({ collectionId }) => HistoryModel.castObject({ collectionId }).collectionId)
  await HistoryModel.init()
  const latest = await HistoryModel.aggregate<{ _id: Types.ObjectId; version: number }>([{ $match: { collectionName, collectionId: { $in: ids } } }, { $sort: { collectionId: 1, version: -1 } }, { $group: { _id: '$collectionId', version: { $first: '$version' } } }], historyOptions())
    .option({ batchSize: updateBatchSize + 1 })
    .exec()
  const versions = new Map(latest.map((entry) => [String(entry._id), entry.version + 1]))
  // Set timestamps before insertMany adds __v to preserve the field order of create().
  const now = new Date()
  for (const [index, row] of rows.entries()) {
    row.version = versions.get(String(ids[index])) ?? 0
    row.createdAt = now
    row.updatedAt = now
  }

  // An unordered write may already have persisted some rows. Never replay the batch.
  const conflicts: UpdateRow[] = []
  const result = await HistoryModel.insertMany(rows, { ordered: false, rawResult: true, ...historyOptions() }).catch((error: BatchFailure) => {
    if (eventQueue() || !error.writeErrors?.length) reportWriteFailure(error, onError)
    else
      for (const failure of error.writeErrors) {
        // Mongoose 6 keeps the driver's error details under err.
        const detail = failure.err ?? failure
        const row = rows[failure.index]
        if (row && attempt < maxVersionAttempts && versionConflict(detail.code, detail.errmsg)) {
          conflicts.push(row)
          continue
        }
        const collectionId = row?.collectionId
        onError(Object.assign(new Error(detail.errmsg ?? error.message, { cause: error }), { code: detail.code, collectionId }))
      }
    return error
  })
  for (const error of result.mongoose?.validationErrors ?? []) reportWriteFailure(error, onError)
  // Recompute versions for just the losing rows in one round trip.
  if (!conflicts.length) return
  if (attempt === 1) return queueRetry(conflicts, () => insertUpdates(collectionName, conflicts, onError, 2))
  await backoff(attempt)
  await insertUpdates(collectionName, conflicts, onError, attempt + 1)
}

export const updatePatches = async <T>(opts: PluginOptions<T>, context: PatchContext<T>, updates: NonNullable<PatchContext<T>['pendingUpdates']>): Promise<void> => {
  if (context.op !== 'updateMany' || updates.length < 2) {
    for (const { original, updated } of updates) await updatePatch(opts, context, updated, original)
    return
  }
  // This queue is private to the completed write. Drain from the tail so
  // processed snapshots become collectible without shifting the remaining rows.
  updates.reverse()
  while (updates.length) {
    const rows: UpdateRow[] = []
    for (let i = 0; i < updateBatchSize; i++) {
      const pair = updates.pop()
      if (!pair) break
      const row = await prepareUpdate(opts, context, pair.updated, pair.original, true)
      if (row) rows.push(row)
    }
    if (rows.length) await insertUpdates(context.collectionName, rows, opts.onError ?? console.error)
  }
}

export const deletePatch = async <T>(opts: PluginOptions<T>, context: PatchContext<T>): Promise<void> => {
  await bulkPatch(opts, context, 'eventDeleted', 'deletedDocs')
}
