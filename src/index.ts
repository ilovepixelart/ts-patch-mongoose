import { chunk, isEmpty, toObjectOptions } from './helpers'
import { deleteHooksInitialize } from './hooks/delete-hooks'
import { saveHooksInitialize } from './hooks/save-hooks'
import { updateHooksInitialize } from './hooks/update-hooks'
import { observeLeanInserts } from './lean-inserts'
import { createPatch, deletePatch } from './patch'
import { isMongooseLessThan7, isMongooseLessThan8 } from './version'

import type { HydratedDocument, Model, Schema, Types } from 'mongoose'
import type { PatchContext, PluginOptions } from './types'

// Mongoose 6 dispatches separate document middleware for the two methods.
const documentDeletes = isMongooseLessThan7 ? ['remove', 'deleteOne'] : ['deleteOne']

export { default as patchEventEmitter } from './em'
export { setPatchHistoryTTL } from './helpers'
export { withPatchTransaction } from './transaction'
export * from './types'

export type { Duration } from './ms'

export const patchHistoryPlugin = <T>(schema: Schema<T>, opts: PluginOptions<T>): void => {
  schema.pre('insertMany', function () {
    observeLeanInserts(this.db)
  })
  saveHooksInitialize(schema, opts)
  updateHooksInitialize(schema, opts)
  deleteHooksInitialize(schema, opts)

  const recordCreates = (model: Model<T>, docs: HydratedDocument<T>[]) =>
    createPatch(opts, {
      op: 'create',
      modelName: opts.modelName ?? model.modelName,
      collectionName: opts.collectionName ?? model.collection.collectionName,
      createdDocs: docs,
    })

  schema.post('insertMany', async function (docs) {
    await recordCreates(this, docs as unknown as HydratedDocument<T>[])
  })

  const recover = async (model: Model<T>, docs: HydratedDocument<T>[]) => {
    // Even a rolled-back transaction can report an inserted prefix. Verify
    // candidate IDs on the primary outside the failed session.
    for (const batch of chunk(docs, 1000)) {
      const ids = batch.map((doc) => doc._id as Types.ObjectId)
      const rows = await model.collection.find({ _id: { $in: ids } }, { projection: { _id: 1 }, readPreference: 'primary' }).toArray()
      const present = new Set(rows.map((row) => String(row._id)))
      await recordCreates(
        model,
        batch.filter((doc) => present.has(String(doc._id))),
      )
    }
  }

  // Use callback middleware across Mongoose 6–9. Returning a promise as well
  // as calling next(error) leaves the callback rejection unhandled on 9.
  schema.post('insertMany', function (this: Model<T>, error: Error, _docs: unknown, next: (error: Error) => void) {
    const { insertedDocs, result } = error as Error & { insertedDocs?: HydratedDocument<T>[]; result?: { insertedCount?: number } }
    if (!Array.isArray(insertedDocs) || insertedDocs.length !== result?.insertedCount || (opts.patchHistoryDisabled && !opts.eventCreated)) return next(error)
    const finish = () => next(error)
    void recover(this, insertedDocs)
      .catch(opts.onError ?? console.error)
      .then(finish, finish)
  })

  /* v8 ignore start */
  // In Mongoose 7, doc.deleteOne() returned a promise that resolved to doc.
  // In Mongoose 8, doc.deleteOne() returns a query for easier chaining, as well as consistency with doc.updateOne().
  if (isMongooseLessThan8) {
    type LegacySchema = {
      pre(name: string[], options: { document: boolean; query: boolean }, fn: (this: HydratedDocument<T>) => Promise<void>): void
      post(name: string[], options: { document: boolean; query: boolean }, fn: (this: HydratedDocument<T>) => Promise<void>): void
    }
    const legacySchema = schema as unknown as LegacySchema

    legacySchema.pre(documentDeletes, { document: true, query: false }, async function (this: HydratedDocument<T>) {
      const original = this.toObject(toObjectOptions) as HydratedDocument<T>

      if (opts.preDelete && !isEmpty(original)) {
        await opts.preDelete([original])
      }
    })

    legacySchema.post(documentDeletes, { document: true, query: false }, async function (this: HydratedDocument<T>) {
      const original = this.toObject(toObjectOptions) as HydratedDocument<T>
      const model = this.constructor as Model<T>

      const context: PatchContext<T> = {
        op: 'delete',
        modelName: opts.modelName ?? model.modelName,
        collectionName: opts.collectionName ?? model.collection.collectionName,
        deletedDocs: [original],
      }

      await deletePatch(opts, context)
    })
  }
  /* v8 ignore end */
}
