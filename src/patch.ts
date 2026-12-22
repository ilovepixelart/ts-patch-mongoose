import { chunk, cloneSnapshot, isEmpty, isFunction } from './helpers'
import { compare as jsonPatchCompare } from './json-patch'
import { insertSnapshot } from './lean-inserts'
import { HistoryModel } from './model'
import { omitDeep as omit } from './omit-deep'
import { emitEvent } from './patch-events'
import { eventQueue, historyOptions, reportWriteFailure } from './transaction'
import { insertUpdate, insertUpdates, nextVersion, type UpdateRow, updateBatchSize } from './update-history'

import type { HydratedDocument, MongooseError, Types } from 'mongoose'
import type { Metadata, PatchContext, PluginOptions, User } from './types'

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

const visibleSnapshot = <T>(opts: PluginOptions<T>, omitted: Partial<T>, history: boolean, eventKey: 'eventCreated' | 'eventDeleted') => {
  let visible = omitted
  if (opts.eventOmit?.length) visible = omit(JSON.parse(JSON.stringify(omitted, replacer)), opts.eventOmit)
  else if (history && eventKey === 'eventDeleted' && !eventQueue()) visible = cloneSnapshot(omitted)
  return visible
}

const writeSnapshots = async (bulk: Parameters<typeof HistoryModel.bulkWrite>[0], onError: (error: Error) => void) => {
  const result = await HistoryModel.bulkWrite(bulk, { ordered: false, ...historyOptions() }).catch((error: MongooseError) => {
    reportWriteFailure(error, onError)
  })
  if (!result) return
  // Unordered bulkWrite can resolve after dropping invalid snapshots.
  // Older Mongoose versions omit the errors when every row is invalid.
  const errors = (result as { mongoose?: { validationErrors?: (Error | { error: Error })[] } }).mongoose?.validationErrors
  if (errors?.length) {
    // Mongoose 6 may wrap each error with the original operation index.
    for (const entry of errors) reportWriteFailure('error' in entry ? entry.error : entry, onError)
  } else if (result.insertedCount === 0) {
    reportWriteFailure(new Error('No history snapshots were inserted'), onError)
  }
}

export const bulkPatch = async <T>(opts: PluginOptions<T>, context: PatchContext<T>, eventKey: 'eventCreated' | 'eventDeleted', docsKey: 'createdDocs' | 'deletedDocs'): Promise<void> => {
  const history = isPatchHistoryEnabled(opts, context)
  const event = opts[eventKey]
  const docs = context[docsKey]
  const key = eventKey === 'eventCreated' ? 'doc' : 'oldDoc'

  if (isEmpty(docs) || !docs || (!event && !history)) return

  const prepareBatch = async (batch: HydratedDocument<T>[]) => {
    const bulk = []

    for (const doc of batch) {
      const omitted = getObjectOmit(opts, doc, eventKey === 'eventCreated')
      if (event && !context.ignoreEvent) {
        emitEvent(context, event, { [key]: visibleSnapshot(opts, omitted, history, eventKey) })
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

    return bulk
  }

  const chunks = chunk(docs, 1000)
  for (const batch of chunks) {
    const bulk = await prepareBatch(batch)
    if (history && !isEmpty(bulk)) {
      await writeSnapshots(bulk, opts.onError ?? console.error)
    }
  }
}

export const createPatch = async <T>(opts: PluginOptions<T>, context: PatchContext<T>): Promise<void> => {
  await bulkPatch(opts, context, 'eventCreated', 'createdDocs')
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
