import { AsyncLocalStorage } from 'node:async_hooks'

import type { ClientSession, Connection } from 'mongoose'

type Delivery = () => void
type Attempt = { events: Delivery[]; session: ClientSession; failure?: Error }
const attempts = new AsyncLocalStorage<Attempt>()

// Preserve the driver error and its retry labels. Even a caught write error
// must prevent this attempt from committing without its history.
export const reportWriteFailure = (error: Error, onError: (error: Error) => void): void => {
  const attempt = attempts.getStore()
  if (attempt) attempt.failure ??= error
  onError(error)
  if (attempt) throw error
}

export const eventQueue = () => attempts.getStore()?.events
export const historyOptions = (): { session?: ClientSession } => {
  const session = attempts.getStore()?.session
  return session ? { session } : {}
}

/** Buffer events within the callback and deliver only the committed attempt. */
export const withPatchTransaction = async <T>(connection: Connection, work: (session: ClientSession) => Promise<T>, options?: Parameters<Connection['transaction']>[1]): Promise<T> => {
  let committed: { result: T; events: Delivery[] } | undefined
  await connection.transaction(async (session) => {
    committed = undefined
    const events: Delivery[] = []
    const attempt: Attempt = { events, session }
    const result = await attempts.run(attempt, work, session)
    if (attempt.failure) throw attempt.failure
    if (session.inTransaction()) committed = { result, events }
  }, options)
  if (!committed) throw new Error('Leave transaction completion to withPatchTransaction')
  for (const deliver of committed.events) deliver()
  return committed.result
}
