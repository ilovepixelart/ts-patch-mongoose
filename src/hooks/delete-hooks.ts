import { cloneDeep, isArray, isEmpty, isHookIgnored, toObjectOptions } from '../helpers'
import { deletePatch } from '../patch'

import type { HydratedDocument, Model, MongooseQueryMiddleware, Schema } from 'mongoose'
import type { HookContext, PluginOptions } from '../types'

const deleteMethods = ['remove', 'findOneAndDelete', 'findOneAndRemove', 'findByIdAndDelete', 'findByIdAndRemove', 'deleteOne', 'deleteMany']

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

  schema.post(deleteMethods as MongooseQueryMiddleware[], { document: false, query: true }, async function (this: HookContext<T>, result: unknown) {
    const options = this.getOptions()
    if (isHookIgnored(options)) return
    if (!this._context) return

    const docs = this._context.deletedDocs
    if (!docs) return
    if (this.op.startsWith('find')) {
      const returned = (options.rawResult || options.includeResultMetadata ? (result as { value: unknown }).value : result) as HydratedDocument<T> | null
      if (!returned) return
      if (returned._id !== undefined && String(returned._id) !== String(docs[0]?._id)) {
        // A concurrent writer changed eligibility after the pre-hook. Do not log the survivor.
        if (!isEmpty(this.projection())) return
        this._context.deletedDocs = [typeof returned.toObject === 'function' ? (returned.toObject(toObjectOptions) as HydratedDocument<T>) : returned]
      }
    } else {
      const count = (result as { deletedCount?: number }).deletedCount
      if (count !== undefined && count !== docs.length) return
    }
    await deletePatch(opts, this._context)
  })
}
