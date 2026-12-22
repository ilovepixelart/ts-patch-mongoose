import { chunk, cloneDeep, cloneSnapshot, isArray, isEmpty, isFunction, isHookIgnored, isObjectLike } from '../helpers'
import { deletePatch } from '../patch'
import { reportWriteFailure } from '../transaction'

import type { HydratedDocument, Model, MongooseQueryMiddleware, Schema } from 'mongoose'
import type { HookContext, PluginOptions } from '../types'

const deleteMethods = ['remove', 'findOneAndDelete', 'findOneAndRemove', 'findByIdAndDelete', 'findByIdAndRemove', 'deleteOne', 'deleteMany']

export const captureDelete = <T>(query: HookContext<T>): void => {
  // Caller projections need the full pre-read. Schema select:false exclusions
  // are applied later and must remain excluded from the recorded result.
  if (!isEmpty(query.projection())) return
  // Mongoose 9.13.4 runs query transforms only after hydration. Capture the
  // driver's document before defaults, casts and user transforms change it.
  // Wrap only this query and leave the result and callback untouched.
  if (query.model.base.version.startsWith('9.') && '_completeOne' in query && isFunction(query._completeOne)) {
    const complete = query._completeOne
    query._completeOne = function (this: HookContext<T>, doc: unknown, ...args: unknown[]) {
      if (isObjectLike(doc) && doc._id !== undefined) {
        this._context.deletedDocs = [cloneSnapshot(doc) as HydratedDocument<T>]
      }
      return complete.call(this, doc, ...args)
    }
    return
  }

  // Earlier versions run transforms on the raw result, sometimes again after hydration.
  let captured = false
  query.transform((result) => {
    if (captured) return result
    captured = true
    // Older drivers always wrap the result, even without rawResult.
    const raw: unknown = result
    const doc = isObjectLike(raw) && !('_id' in raw) ? raw.value : raw
    if (isObjectLike(doc) && doc._id !== undefined) {
      query._context.deletedDocs = [cloneSnapshot(doc) as HydratedDocument<T>]
    }
    return result
  })
}

// A count cannot tell us which documents were removed. An equality on
// _id fixes the target, and an unfiltered deleteMany matches every row.
const needsCheck = <T>(query: HookContext<T>): boolean => {
  const filter = query.getFilter()
  if (query.op === 'deleteMany' && isEmpty(filter)) return false
  const id = filter._id
  return id === undefined || (isObjectLike(id) && id._bsontype !== 'ObjectId' && id._bsontype !== 'ObjectID')
}

const confirmedGone = async <T>(query: HookContext<T>, docs: HydratedDocument<T>[], opts: PluginOptions<T>): Promise<boolean> => {
  const { session } = query.getOptions()
  try {
    for (const batch of chunk(docs, 1000)) {
      const check = query.model.exists({ _id: { $in: batch.map((doc) => doc._id) } }).read('primary')
      if (session !== undefined) check.session(session)
      if (await check.exec()) return false
    }
    return true
  } catch (error) {
    reportWriteFailure(error as Error, opts.onError ?? console.error)
    return false
  }
}

// Undefined means the result does not match the captured documents.
const deletionNeedsVerification = <T>(query: HookContext<T>, docs: HydratedDocument<T>[], result: unknown): boolean | undefined => {
  const options = query.getOptions()
  let verify: boolean
  if (query.op.startsWith('find')) {
    const metadata = options.rawResult || options.includeResultMetadata
    const returned = (metadata ? (result as { value: unknown }).value : result) as HydratedDocument<T> | null
    if (!returned) return undefined
    verify = returned._id === undefined
    if (!verify && String(returned._id) !== String(docs[0]?._id)) return undefined
  } else {
    const count = (result as { deletedCount?: number }).deletedCount
    if (count !== undefined && count !== docs.length) return undefined
    verify = needsCheck(query)
  }
  return verify
}

export const deleteHooksInitialize = <T>(schema: Schema<T>, opts: PluginOptions<T>): void => {
  schema.pre(deleteMethods as MongooseQueryMiddleware[], { document: false, query: true }, async function (this: HookContext<T>) {
    const options = this.getOptions()
    if (isHookIgnored(options)) return

    const model = this.model as Model<T>
    const filter = this.getFilter()

    this._context = {
      op: this.op,
      modelName: opts.modelName ?? model.modelName,
      collectionName: opts.collectionName ?? model.collection.collectionName,
      ignoreEvent: options.ignoreEvent as boolean,
      ignorePatchHistory: options.ignorePatchHistory as boolean,
    }

    if (this.op.startsWith('find')) captureDelete(this)

    // Match the write's selection without applying its return projection to preDelete.
    const readOptions = {
      ...(options.collation && { collation: options.collation }),
      ...(options.hint && { hint: options.hint }),
      ...(options.session && { session: options.session }),
    }
    if (['remove', 'deleteMany'].includes(this._context.op) && !options.single) {
      const docs = await model.find<T>(filter).setOptions(readOptions).read('primary').lean().exec()
      if (!isEmpty(docs)) {
        this._context.deletedDocs = docs as HydratedDocument<T>[]
      }
    } else {
      const doc = await model
        .findOne<T>(filter)
        .setOptions({ ...readOptions, ...(options.sort && this.op.startsWith('find') && { sort: options.sort }) })
        .read('primary')
        .lean()
        .exec()
      if (!isEmpty(doc)) {
        this._context.deletedDocs = [doc] as HydratedDocument<T>[]
      }
    }

    if (opts.preDelete && isArray(this._context.deletedDocs) && !isEmpty(this._context.deletedDocs)) {
      await opts.preDelete(cloneDeep(this._context.deletedDocs))
    }
  })

  // Failed writes and rejected pre hooks bypass the normal result handler.
  schema.post(deleteMethods as MongooseQueryMiddleware[], { document: false, query: true }, function (this: HookContext<T>, error: Error, _result: unknown, next: (error: Error) => void) {
    delete this._context?.deletedDocs
    next(error)
  })

  schema.post(deleteMethods as MongooseQueryMiddleware[], { document: false, query: true }, async function (this: HookContext<T>, result: unknown) {
    // Retained queries should not keep the entire batch alive, even on early returns.
    const docs = this._context?.deletedDocs
    if (!docs) return
    delete this._context.deletedDocs
    const options = this.getOptions()
    if (isHookIgnored(options)) return
    const skipHistory = opts.patchHistoryDisabled || options.ignorePatchHistory
    const skipEvent = !opts.eventDeleted || options.ignoreEvent
    if (skipHistory && skipEvent) return

    const verify = deletionNeedsVerification<T>(this, docs, result)
    if (verify === undefined) return
    if (verify && !(await confirmedGone<T>(this, docs, opts))) return
    await deletePatch(opts, { ...this._context, deletedDocs: docs })
  })
}
