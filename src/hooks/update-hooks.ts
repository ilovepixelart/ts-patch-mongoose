import { isDeepStrictEqual } from 'node:util'
import { Schema } from 'mongoose'
import { applyUpdate, numericAllowList } from '../assign-update'
import { chunk, cloneDeep, isArray, isEmpty, isHookIgnored, isObjectLike, toObjectOptions } from '../helpers'
import { createPatch, updatePatches } from '../patch'
import { isMongoose6 } from '../version'
import { applyHiddenAssignments, captureHiddenArrays, excludeUnchanged, hiddenArrays, reuseHiddenArrays } from './hidden-arrays'

import type { HydratedDocument, Model, MongooseQueryMiddleware, QueryOptions, UpdateQuery, UpdateWithAggregationPipeline } from 'mongoose'
import type { HookContext, PluginOptions } from '../types'

type UpdateContext<T> = HookContext<T> & { _context: { hiddenKeys?: string[] } }

const updateMethods = ['update', 'updateOne', 'replaceOne', 'updateMany', 'findOneAndUpdate', 'findOneAndReplace', 'findByIdAndUpdate']
const replaceMethods = new Set(['replaceOne', 'findOneAndReplace'])

const castAssignment = (type: string | undefined) => type === 'Date' || type === 'Buffer'

const trackChangedFields = <T>(schema: Schema<T>, operator: string, fields: Record<string, unknown> | undefined, updated: Record<string, unknown>, changed: Map<string, unknown>): void => {
  if (!fields) return
  for (const key of Object.keys(fields)) {
    // Keep the value cast by document.set() for typed assignments. Reapplying
    // the input would replace the Date or BSON Binary with a string or Buffer.
    if (operator === '$set' && castAssignment(schema.path(key)?.instance)) continue
    const [root = key] = key.split('.')
    changed.set(root, updated[root])
  }
}

export const assignUpdate = <T>(document: HydratedDocument<T>, update: UpdateQuery<T>, commands: Record<string, unknown>[]): HydratedDocument<T> => {
  let updated = applyUpdate(document.toObject(toObjectOptions) as Record<string, unknown>, update)
  const changedByCommand = new Map<string, unknown>()

  for (const command of commands) {
    const [op = ''] = Object.keys(command)
    const fields = command[op] as Record<string, unknown> | undefined
    updated = applyUpdate(updated, command)
    trackChangedFields(document.schema, op, fields, updated, changedByCommand)
  }

  const doc = document.set(updated).toObject(toObjectOptions) as HydratedDocument<T> & { createdAt?: Date }
  for (const [field, value] of changedByCommand) {
    if (value === undefined) Reflect.deleteProperty(doc, field)
    else Reflect.set(doc, field, value)
  }
  if (update.createdAt) doc.createdAt = update.createdAt
  return doc
}

// A replacement is the whole new document, built as mongoose builds it before the write: a new document
// without an _id, with the _id of the document it replaces. Mongoose 6 casts a findOneAndReplace
// without runValidators as given, so schema defaults apply to it only from mongoose 7.
const replaceWith = <T>(query: UpdateContext<T>, document: HydratedDocument<T>, replacement: UpdateQuery<T>): HydratedDocument<T> => {
  const model = query.model as Model<T>
  const runValidators = query.getOptions().runValidators ?? model.base.get('runValidators')
  const defaults = !(isMongoose6 && query.op === 'findOneAndReplace' && !runValidators)
  const replaced = new model(replacement, null, { skipId: true, defaults }).toObject(toObjectOptions) as HydratedDocument<T>
  return Object.assign(replaced, { _id: document._id })
}

export const splitUpdateAndCommands = <T>(updateQuery: UpdateWithAggregationPipeline | UpdateQuery<T> | null): { update: UpdateQuery<T>; commands: Record<string, unknown>[] } => {
  let update: UpdateQuery<T> = {}
  const commands: Record<string, unknown>[] = []

  if (!isEmpty(updateQuery) && !isArray(updateQuery) && isObjectLike(updateQuery)) {
    update = cloneDeep(updateQuery)
    const keysWithDollarSign = Object.keys(update).filter((key) => key.startsWith('$'))
    if (!isEmpty(keysWithDollarSign)) {
      for (const key of keysWithDollarSign) {
        commands.push({ [key]: update[key] as unknown })
        delete update[key]
      }
    }
  }

  return { update, commands }
}

// The _id an upsert inserted, as the write reports it: upsertedId of an update result, the upserted id of
// a raw findOneAndUpdate result, or the _id of the document a findOneAndUpdate returns after the write.
// null when the result says nothing was inserted (another writer inserted the document first, so the
// upsert updated it), undefined when the result cannot tell.
const insertedId = (result: unknown): unknown => {
  if (!isObjectLike(result)) return undefined
  const { matchedCount, upsertedId, lastErrorObject, _id } = result as { matchedCount?: number; upsertedId?: unknown; lastErrorObject?: { upserted?: unknown }; _id?: unknown }
  if (matchedCount !== undefined) return upsertedId ?? null
  if (lastErrorObject) return lastErrorObject.upserted ?? null
  return _id
}

// Without a reported _id, the filter finds the inserted document first: nothing matched it before the
// upsert. The values the update sets come after, newest _id first.
const findInserted = async <T>(model: Model<T>, filter: Record<string, unknown>, updateQuery: UpdateWithAggregationPipeline | UpdateQuery<T> | null, options: Pick<QueryOptions, 'collation' | 'session'>): Promise<HydratedDocument<T> | null> => {
  const { update, commands } = splitUpdateAndCommands(updateQuery)
  const simulated = assignUpdate(model.hydrate({}), update, commands) as unknown as Record<string, unknown>
  const simulatedFilter = Object.fromEntries(Object.entries(simulated).filter(([, v]) => v !== undefined))

  for (const query of [filter, update, simulatedFilter]) {
    if (isEmpty(query)) continue
    const found = await model
      .findOne(query as never, null, options)
      .sort({ _id: -1 })
      .lean()
      .exec()
    if (found) return found as HydratedDocument<T>
  }
  return null
}

// Only find-and-modify commands can return a document. A user field named matchedCount
// or value must never be interpreted as write metadata on an ordinary returned document.
const matchedUpdate = (op: string, options: QueryOptions, result: unknown): boolean => {
  if (!op.startsWith('find')) return (result as { matchedCount?: number }).matchedCount !== 0
  if (result === null) return false
  if (options.includeResultMetadata || options.rawResult) return (result as { value: unknown }).value !== null
  return true
}

type Updates<T> = NonNullable<HookContext<T>['_context']['pendingUpdates']>

// Mongoose 6's driver delegates the legacy collection.update() to updateMany().
const isSingle = (op: string) => op !== 'updateMany' && op !== 'update'

// Explicit null opts out of transactionAsyncLocalStorage. Leave absent sessions unset.
const snapshotOptions = (options: QueryOptions) => ({ ...sessionOptions(options), ...(options.collation && { collation: options.collation }) })
const sessionOptions = (options: QueryOptions) => (options.session === undefined ? {} : { session: options.session })

const returnedId = (op: string, options: QueryOptions, result: unknown): unknown => {
  if (!op.startsWith('find')) return
  const doc = options.includeResultMetadata || options.rawResult ? (result as { value: unknown }).value : result
  return (doc as { _id?: unknown })._id
}

// A write count does not identify which row won. Check the predicted changes
// against the primary by ID, without re-running a predicate the update may change.
const verifySingle = async <T>(query: UpdateContext<T>, updates: Updates<T>, hidden?: Map<string, number>): Promise<Updates<T>> => {
  const model = query.model as Model<T>
  const matches: Updates<T> = []
  for (const batch of chunk(updates, 500)) {
    const ids = batch.map(({ original }) => original._id)
    const read = model
      .find({ _id: { $in: ids } } as never)
      .batchSize(ids.length + 1)
      .read('primary')
      .setOptions(sessionOptions(query.getOptions()))
    // A default projection would hide the very field that identifies the winner.
    if (hidden) for (const [key, length] of hidden) read.slice(key, length + 1)
    const docs = await read.exec()
    const byId = new Map(docs.map((doc) => [String(doc._id), doc.toObject(toObjectOptions)]))
    for (const pair of batch) {
      const stored = byId.get(String(pair.original._id))
      if (!stored) continue
      const keys = new Set([...Object.keys(pair.original), ...Object.keys(pair.updated)])
      const changed = [...keys].filter((key) => !isDeepStrictEqual(Reflect.get(pair.original, key), Reflect.get(pair.updated, key)))
      if (changed.length && changed.every((key) => isDeepStrictEqual(Reflect.get(stored, key), Reflect.get(pair.updated, key)))) matches.push(pair)
      if (matches.length > 1) return []
    }
  }
  return matches
}

// Unknown paths can be stripped during casting. Mixed values can share nested
// references across toObject calls and Maps lose their entries in JSON.
const dynamicPath = <T>(schema: Schema<T>, path: string) => {
  const root = path.split('.', 1)[0] as string
  const type = schema.path(root)?.instance
  return type === 'Mixed' || type === 'Map' || schema.pathType(path) === 'adhocOrUndefined'
}

const serverEvaluated = (operator: string, value: unknown): boolean => {
  if (!isObjectLike(value)) return false
  if (operator === '$pull') return !numericAllowList(value)
  return operator === '$push' && ('$position' in value || '$slice' in value || '$sort' in value)
}

// MongoDB evaluates decimal and 64-bit arithmetic without JS Number rounding.
// Read both snapshots with the same Long representation, including array elements.
const arithmeticOptions = <T>(schema: Schema<T>, update: unknown) => {
  if (!isObjectLike(update)) return
  let decimal = false
  for (const fields of [update.$inc, update.$mul]) {
    if (!isObjectLike(fields)) continue
    for (const path of Object.keys(fields)) {
      const concrete = path.includes('$')
        ? path
            .split('.')
            .map((part) => (part.startsWith('$') ? '0' : part))
            .join('.')
        : path
      const type = schema.path(concrete)?.instance
      if (type === 'BigInt') return { useBigInt64: true }
      if (type === 'Decimal128') decimal = true
    }
  }
  return decimal ? {} : undefined
}

const operatorNeedsReadback = <T>(schema: Schema<T>, operator: string, fields: unknown): boolean => {
  if (!operator.startsWith('$')) return dynamicPath(schema, operator)
  if (!isObjectLike(fields)) return false
  for (const [path, value] of Object.entries(fields)) {
    if (dynamicPath(schema, path)) return true
    // A sibling update can restore the entire uncast root during simulation.
    if (operator === '$set' && path.includes('.') && castAssignment(schema.path(path)?.instance)) return true
    if (path.split('.').some((part) => part === '$' || part === '$[]')) return true
    // Mongoose generates subdocument IDs and defaults when it casts the write.
    if ((operator === '$push' || operator === '$addToSet') && schema.path(path) instanceof Schema.Types.DocumentArray) return true
    if (serverEvaluated(operator, value)) return true
  }
  return false
}

const needsReadback = <T>(schema: Schema<T>, update: unknown): boolean => {
  if (Array.isArray(update)) return true
  if (!isObjectLike(update)) return false
  for (const [operator, fields] of Object.entries(update)) {
    if (operatorNeedsReadback(schema, operator, fields)) return true
  }
  return false
}

// Read by original IDs because the write can invalidate its filter. Pipelines
// can replace the entire document, while operators only affect named roots.
const changedRoots = (update: unknown): Set<string> | undefined => {
  if (Array.isArray(update)) return
  const roots = new Set<string>()
  for (const [operator, fields] of Object.entries(update as Record<string, object>)) {
    for (const [path, value] of Object.entries(fields)) {
      roots.add(path.split('.', 1)[0] as string)
      if (operator === '$rename') roots.add(String(value).split('.', 1)[0] as string)
    }
  }
  return roots
}

// Hydration restores scalar types but invents IDs for existing ID-less elements.
// Keep touched document arrays exactly as MongoDB stored them.
const eventSnapshot = <T>(model: Model<T>, roots: Set<string> | undefined, hidden: string[]) => {
  const arrays = [...(roots ?? [])].filter((path) => model.schema.path(path) instanceof Schema.Types.DocumentArray)
  arrays.push(...hidden)
  // Leave hidden arrays out of hydration so it cannot invent defaults.
  const projection = hidden.length ? Object.fromEntries(hidden.map((key) => [key, 0])) : undefined
  return (doc: HydratedDocument<T>) => {
    const snapshot = model.hydrate(doc, projection).toObject(toObjectOptions) as HydratedDocument<T>
    for (const path of arrays) {
      if (Object.hasOwn(doc, path)) Reflect.set(snapshot, path, Reflect.get(doc, path))
    }
    return snapshot
  }
}

// Mongoose 6 cursors reapply schema exclusions over explicit projections.
// Later versions can process hidden values without holding a full result set.
const eachHiddenSnapshot = async <T>(read: { exec(): Promise<T[]>; cursor(): { eachAsync(fn: (doc: T) => void): Promise<unknown> } }, accept: (doc: T) => void) => {
  if (isMongoose6) {
    for (const doc of await read.exec()) accept(doc)
  } else await read.cursor().eachAsync(accept)
}

const recordFiltered = async <T>(query: UpdateContext<T>, opts: PluginOptions<T>, originals: HydratedDocument<T>[]): Promise<void> => {
  const model = query.model as Model<T>
  const roots = changedRoots(query.getUpdate())
  const readOptions = { ...sessionOptions(query.getOptions()), ...arithmeticOptions(model.schema, query.getUpdate()) }
  const hidden = query._context.hiddenKeys ?? []
  if (!query.getOptions().arrayFilters?.length) query._context.eventSnapshot = eventSnapshot(model, roots, hidden)
  const single = isSingle(query.op)
  const candidates: Updates<T> = []
  for (const batch of chunk(originals, 500)) {
    const ids = batch.map((doc) => doc._id)
    const read = model
      .find({ _id: { $in: ids } } as never)
      .batchSize(ids.length + 1)
      .read('primary')
      .setOptions(readOptions)
    for (const key of hidden) read.select(`+${key}`)
    const byId = new Map<string, object>()
    if (hidden.length) {
      // Drop equal arrays as each result arrives, then deliver in original order.
      const before = new Map(batch.map((doc) => [String(doc._id), doc]))
      await eachHiddenSnapshot(read.lean<{ _id: unknown }[]>(), (doc) => {
        const id = String(doc._id)
        const original = before.get(id)
        if (original) excludeUnchanged(hidden, original, doc)
        byId.set(id, doc)
      })
    } else {
      for (const doc of await read.lean().exec()) byId.set(String(doc._id), doc)
    }
    const updates = []
    for (const original of batch) {
      const stored = byId.get(String(original._id))
      if (!stored) continue
      const updated = { ...original }
      for (const root of roots ?? new Set([...Object.keys(original), ...Object.keys(stored)])) {
        if (Object.hasOwn(stored, root)) Object.defineProperty(updated, root, { value: Reflect.get(stored, root), enumerable: true, configurable: true, writable: true })
        else Reflect.deleteProperty(updated, root)
      }
      if (!single) updates.push({ original, updated })
      else if (!isDeepStrictEqual(original, updated)) candidates.push({ original, updated })
      if (candidates.length > 1) return
    }
    if (!single) await updatePatches(opts, query._context, updates)
  }
  if (single) await updatePatches(opts, query._context, candidates)
}

const releaseSnapshots = <T>(query: UpdateContext<T>): void => {
  delete query._context?.filteredOriginals
  delete query._context?.pendingUpdates
}

export const updateHooksInitialize = <T>(schema: Schema<T>, opts: PluginOptions<T>): void => {
  schema.pre(updateMethods as MongooseQueryMiddleware[], { document: false, query: true }, async function (this: UpdateContext<T>) {
    const options = this.getOptions()
    if (isHookIgnored(options)) return

    const model = this.model as Model<T>
    const filter = this.getFilter()
    const readOptions = snapshotOptions(options)

    this._context = {
      op: this.op,
      modelName: opts.modelName ?? model.modelName,
      collectionName: opts.collectionName ?? model.collection.collectionName,
      isNew: Boolean(options.upsert) && (await model.countDocuments(filter).setOptions(readOptions).exec()) === 0,
      ignoreEvent: options.ignoreEvent as boolean,
      ignorePatchHistory: options.ignorePatchHistory as boolean,
    }

    const read = model.find(filter).setOptions(readOptions)
    const arithmetic = arithmeticOptions(model.schema, this.getUpdate())
    if (arithmetic || options.arrayFilters?.length || (!replaceMethods.has(this.op) && needsReadback(model.schema, this.getUpdate()))) {
      if (arithmetic) read.setOptions(arithmetic)
      // Read the same complete values on both sides. A truncated before-image
      // would make an unchanged candidate look like the winner of updateOne.
      const write = this.getUpdate()
      if (isObjectLike(write) && !Array.isArray(write)) {
        const fields = isObjectLike(write.$set) ? { ...write, ...write.$set } : write
        this._context.hiddenKeys = hiddenArrays(model.schema, read, fields, opts.omit, 'readback')
      }
      // Hydration can invent different default subdocument IDs on each read.
      const originals = read.read('primary').lean<HydratedDocument<T>[]>()
      const hidden = this._context.hiddenKeys
      if (hidden?.length) {
        const reuse = reuseHiddenArrays(hidden)
        const snapshots: HydratedDocument<T>[] = []
        await eachHiddenSnapshot(originals, (doc) => {
          reuse(doc)
          snapshots.push(doc)
        })
        this._context.filteredOriginals = snapshots
      } else this._context.filteredOriginals = await originals.exec()
      return
    }
    const { update, commands } = splitUpdateAndCommands(this.getUpdate())
    const replacing = replaceMethods.has(this.op)
    const set = commands.find((command) => command.$set)?.$set
    const fields = isObjectLike(set) ? { ...update, ...set } : update
    const keys = replacing ? [] : hiddenArrays(model.schema, read, fields, opts.omit)
    // Simulate only siblings. Mongoose casts the real query once after pre hooks.
    for (const key of keys) {
      Reflect.deleteProperty(update, key)
      if (isObjectLike(set)) Reflect.deleteProperty(set, key)
    }
    const capture = (doc: HydratedDocument<T>, stored?: object) => {
      const origDoc = doc.toObject(toObjectOptions) as HydratedDocument<T>
      const updated = replacing ? replaceWith(this, doc, update) : assignUpdate(doc, update, commands)
      if (stored) captureHiddenArrays(keys, stored, updated)
      this._context.pendingUpdates ??= []
      this._context.pendingUpdates.push({ original: origDoc, updated })
    }
    if (!keys.length) return read.cursor().eachAsync((doc: HydratedDocument<T>) => capture(doc))

    // Hydrate only the normal snapshot. In particular, an absent hidden array
    // must not acquire a schema default before the comparison.
    const excluded = Object.fromEntries(keys.map((key) => [key, 0]))
    const reuse = reuseHiddenArrays(keys)
    const captureSelected = (stored: object) => {
      reuse(stored)
      const projection = { ...read.projection(), ...excluded }
      capture(model.hydrate(stored, projection), stored)
    }
    await eachHiddenSnapshot(read.lean(), captureSelected)
  })

  // A failed write or later pre hook skips the normal result handler.
  schema.post(updateMethods as MongooseQueryMiddleware[], { document: false, query: true }, function (this: UpdateContext<T>, error: Error, _result: unknown, next: (error: Error) => void) {
    releaseSnapshots(this)
    next(error)
  })

  schema.post(updateMethods as MongooseQueryMiddleware[], { document: false, query: true }, async function (this: UpdateContext<T>, result: unknown) {
    if (!this._context) return

    const { pendingUpdates, filteredOriginals } = this._context
    releaseSnapshots(this)
    const options = this.getOptions()
    if (isHookIgnored(options)) return
    if ((pendingUpdates || filteredOriginals) && matchedUpdate(this.op, options, result)) {
      const single = isSingle(this.op)
      const id = returnedId(this.op, options, result)
      const modified = this.op.startsWith('find') || (result as { modifiedCount?: number }).modifiedCount !== 0
      if (filteredOriginals && modified) {
        const targets = id === undefined ? filteredOriginals : filteredOriginals.filter((doc) => String(doc._id) === String(id))
        await recordFiltered<T>(this, opts, targets)
      }
      // A competing writer may have already applied the entire batch.
      // A positive count alone cannot identify which candidates changed.
      if (pendingUpdates && (this.op !== 'updateMany' || modified)) {
        const hidden = applyHiddenAssignments(pendingUpdates, this.getUpdate())
        let targets = pendingUpdates
        if (id !== undefined) targets = pendingUpdates.filter(({ original }) => String(original._id) === String(id))
        else if (single && pendingUpdates.length > 1) targets = modified ? await verifySingle<T>(this, pendingUpdates, hidden) : []
        await updatePatches(opts, this._context, targets)
      }
    }

    if (!this._context.isNew) return

    const model = this.model as Model<T>
    const id = insertedId(result)
    if (id === null) return
    const readOptions = snapshotOptions(options)
    const current = id === undefined ? await findInserted(model, this.getFilter(), this.getUpdate(), readOptions) : ((await model.findById(id, null, readOptions).lean().exec()) as HydratedDocument<T> | null)

    if (current) {
      this._context.createdDocs = [current] as HydratedDocument<T>[]

      await createPatch(opts, this._context)
    }
  })
}
