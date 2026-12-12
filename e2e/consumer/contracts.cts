import type { EventEmitter } from 'node:events'

import type { MongoMemoryReplSet } from 'mongodb-memory-server'
import type { ClientSession, Collection, HydratedDocument, Model, Mongoose, Schema, Types } from 'mongoose'

// The same emitted fixture runs against older and newer Mongoose majors. The
// operation table deliberately exercises invalid inputs and removed methods.
export type Fields = { _id: Types.ObjectId; sku: string; n: number; tags: string[]; meta: { color: string }; items: { name: string; qty: number }[] }
type FixtureDoc = HydratedDocument<Fields> & { remove(): Promise<unknown> }
type Read = PromiseLike<FixtureDoc> & { populate(path: string): PromiseLike<FixtureDoc> }
type Write = (...args: unknown[]) => PromiseLike<unknown>
type Method = 'updateOne' | 'updateMany' | 'update' | 'replaceOne' | 'findOneAndUpdate' | 'findByIdAndUpdate' | 'findOneAndReplace' | 'remove' | 'deleteOne' | 'deleteMany' | 'findOneAndDelete' | 'findOneAndRemove' | 'findByIdAndDelete' | 'findByIdAndRemove' | 'create' | 'insertMany' | 'bulkWrite'
export type FixtureModel = Record<Method, Write> & {
  new (doc: unknown): FixtureDoc
  base: Mongoose
  schema: Schema
  prototype: FixtureDoc
  collection: Collection
  find: Model<Fields>['find']
  findById(id: Types.ObjectId, projection: null, options: Options): Read
}
export type Options = { session?: ClientSession }
export type Helpers = { oid: (id: number) => Types.ObjectId; fresh: (id: number, sku: string) => object }
export type Context = Helpers & { M: FixtureModel; o: Options }
export type Operation = { name: string; run: (context: Context) => PromiseLike<unknown>; available?: (model: FixtureModel) => boolean; history?: boolean; silent?: boolean }
export type Package = { patchHistoryPlugin: (schema: Schema, options: Record<string, unknown>) => void; patchEventEmitter: EventEmitter; setPatchHistoryTTL: (ttl: string | number, onError: (error: unknown) => void) => Promise<void> }
export type Runner = { mongoose: Mongoose; pkg: Package; MongoMemoryReplSet: typeof MongoMemoryReplSet; onScenario?: (id: string, record: unknown) => unknown }
