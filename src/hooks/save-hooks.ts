import { toObjectOptions } from '../helpers'
import { createPatch, updatePatch } from '../patch'
import { excludeUnchanged, hiddenArrays } from './hidden-arrays'

import type { HydratedDocument, Model, Schema } from 'mongoose'
import type { PatchContext, PluginOptions } from '../types'

type PendingSave<T> = { context: PatchContext<T>; current: HydratedDocument<T>; original?: HydratedDocument<T> | null }

// What pre('save') captured, recorded by post('save'), which runs only once the write succeeded.
const pending = new WeakMap<object, PendingSave<unknown>>()

// Only request native BSON Long values for schemas that declare BigInt.
const hasBigInt = (schema: Schema, seen = new Set<Schema>()): boolean => {
  if (seen.has(schema)) return false
  seen.add(schema)
  return Object.values(schema.paths).some((path) => {
    const type = path as { instance: string; schema?: Schema; getEmbeddedSchemaType?: () => { instance: string } | undefined; $embeddedSchemaType?: { instance: string } }
    const element = type.getEmbeddedSchemaType?.() ?? type.$embeddedSchemaType
    return type.instance === 'BigInt' || element?.instance === 'BigInt' || (type.schema && hasBigInt(type.schema, seen))
  })
}

export const saveHooksInitialize = <T>(schema: Schema<T>, opts: PluginOptions<T>): void => {
  const readOptions = hasBigInt(schema as Schema) ? { useBigInt64: true } : {}
  schema.pre('save', async function () {
    if (this.constructor.name !== 'model') return

    const current = this.toObject(toObjectOptions) as HydratedDocument<T>
    const model = this.constructor as Model<T>

    const context: PatchContext<T> = {
      op: this.isNew ? 'create' : 'update',
      modelName: opts.modelName ?? model.modelName,
      collectionName: opts.collectionName ?? model.collection.collectionName,
      createdDocs: [current],
    }

    const session = this.$session()
    let original: HydratedDocument<T> | null | undefined
    if (!this.isNew) {
      const read = model.findById(current._id, null, session ? { ...readOptions, session } : readOptions)
      const keys = hiddenArrays(model.schema, read, current, opts.omit)
      original = (await read.lean().exec()) as HydratedDocument<T> | null
      if (original && keys.length) excludeUnchanged(keys, original, current)
    }
    pending.set(this, { context, current, original } as PendingSave<unknown>)
  })

  schema.post('save', async function () {
    const saved = pending.get(this) as PendingSave<T> | undefined
    if (!saved) return
    pending.delete(this)

    const { context, current, original } = saved
    // The write assigns the version after pre-save. Keep the rest of the snapshot
    // intact because preceding post-save middleware can edit the in-memory document.
    const key = schema.get('versionKey')
    if (typeof key === 'string') {
      const options = schema.get('toObject')
      const version: unknown = options?.transform || options?.versionKey === false ? Reflect.get(this.toObject(toObjectOptions), key) : this.get(key)
      if (version !== undefined) Reflect.set(current, key, version)
    }
    if (original === undefined) {
      await createPatch(opts, context)
    } else if (original) {
      await updatePatch(opts, context, current, original)
    }
  })
}
