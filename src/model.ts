import { model, Schema } from 'mongoose'

import type { History } from './types'

// Only new updates participate. Legacy history can contain duplicate versions,
// and create/delete snapshots deliberately reuse version zero.
export const versionIndex = 'unique_update_version'
type StoredHistory = History & { versioned?: boolean }

export const HistorySchema = new Schema<StoredHistory>(
  {
    op: {
      type: String,
      required: true,
    },
    modelName: {
      type: String,
      required: true,
    },
    collectionName: {
      type: String,
      required: true,
    },
    collectionId: {
      type: Schema.Types.ObjectId,
      required: true,
    },
    doc: {
      type: Object,
    },
    patch: {
      type: Array,
    },
    user: {
      type: Object,
    },
    reason: {
      type: String,
    },
    metadata: {
      type: Object,
    },
    versioned: { type: Boolean, select: false },
    version: {
      type: Number,
      min: 0,
      default: 0,
    },
  },
  { timestamps: true },
)

HistorySchema.index({ collectionId: 1, version: -1 })
HistorySchema.index({ op: 1, modelName: 1, collectionName: 1, collectionId: 1, reason: 1, version: 1 })

HistorySchema.index({ collectionName: 1, collectionId: 1, version: -1 }, { name: versionIndex, unique: true, partialFilterExpression: { versioned: true } })

export const HistoryModel = model<StoredHistory>('History', HistorySchema, 'history')
