import { setTimeout as delay } from 'node:timers/promises'
import { HistoryModel, versionIndex } from './model'
import { eventQueue, historyOptions, reportWriteFailure } from './transaction'

import type { Types } from 'mongoose'
import type { History } from './types'

export const updateBatchSize = 500
const maxVersionAttempts = 16

export type UpdateRow = History & { versioned: true }
export const nextVersion = async (collectionName: string, collectionId: Types.ObjectId): Promise<number> => {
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
  const previous = new Set(keys.map((key) => retryTails.get(key)).filter((tail) => tail !== undefined))
  let release!: () => void
  const done = new Promise<void>((resolve) => {
    release = resolve
  })
  for (const key of keys) retryTails.set(key, done)
  try {
    await Promise.all([...previous])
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
export const insertUpdate = async (row: UpdateRow, onError: (error: Error) => void, attempt = 0): Promise<void> => {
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

type BatchFailure = Error & {
  writeErrors?: { index: number; code?: number; errmsg?: string; err?: { code: number; errmsg: string } }[]
  mongoose?: { validationErrors: Error[] }
}

export const insertUpdates = async (collectionName: string, rows: UpdateRow[], onError: (error: Error) => void, attempt = 1): Promise<void> => {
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
