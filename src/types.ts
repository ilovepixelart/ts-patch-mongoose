import type { HydratedDocument, Query, Types } from 'mongoose'
import type { Operation } from './json-patch'

export interface History {
  op: string
  modelName: string
  collectionName: string
  collectionId: Types.ObjectId
  version: number
  doc?: object
  user?: object
  reason?: string
  metadata?: object
  patch?: Operation[]
  createdAt?: Date
  updatedAt?: Date
}

/** Event snapshots may be plain objects. With eventOmit, values are JSON-serialized and fields may be absent. */
export interface PatchEvent<T> {
  oldDoc?: HydratedDocument<T>
  doc?: HydratedDocument<T>
  patch?: Operation[]
}

export interface PatchContext<T> {
  op: string
  modelName: string
  collectionName: string
  isNew?: boolean
  createdDocs?: HydratedDocument<T>[]
  eventSnapshot?: (doc: HydratedDocument<T>) => HydratedDocument<T>
  filteredOriginals?: HydratedDocument<T>[]
  pendingUpdates?: { original: HydratedDocument<T>; updated: HydratedDocument<T> }[]
  deletedDocs?: HydratedDocument<T>[]
  ignoreEvent?: boolean
  ignorePatchHistory?: boolean
}

export type HookContext<T> = Query<T, T> & { op: string; _context: PatchContext<T> }

export type User = Record<string, unknown>

export type Metadata = Record<string, unknown>

/** Getter and preDelete inputs can be plain snapshots. Use data fields without assuming Mongoose document methods are available. */
export interface PluginOptions<T> {
  modelName?: string
  collectionName?: string
  eventUpdated?: string
  eventCreated?: string
  eventDeleted?: string
  getUser?: (doc: HydratedDocument<T>) => Promise<User> | User
  getReason?: (doc: HydratedDocument<T>) => Promise<string> | string
  getMetadata?: (doc: HydratedDocument<T>) => Promise<Metadata> | Metadata
  omit?: string[]
  eventOmit?: string[]
  patchHistoryDisabled?: boolean
  /** Receives a nonempty array of cloned snapshots before deletion. Reject to stop the write. */
  preDelete?: (docs: HydratedDocument<T>[]) => Promise<void>
  onError?: (error: Error) => void
}
