import { AsyncLocalStorage } from 'node:async_hooks'
import { inOrder } from './in-order'

import type { ClientSession, Connection } from 'mongoose'

type Delivery = () => void
type Attempt = { events: Delivery[]; session: ClientSession; failure?: Error }
type Scope = { current: Attempt | undefined }
const attempts = new AsyncLocalStorage<Scope>()

// Preserve the driver error and its retry labels. Even a caught write error
// must prevent this attempt from committing without its history.
export const reportWriteFailure = (error: Error, onError: (error: Error) => void): void => {
  const attempt = attempts.getStore()?.current
  if (attempt) attempt.failure ??= error
  onError(error)
  if (attempt) throw error
}

export const eventQueue = () => attempts.getStore()?.current?.events
export const historyOptions = (): { session?: ClientSession } => {
  const session = attempts.getStore()?.current?.session
  return session ? { session } : {}
}

type DriverOptions = Parameters<Connection['transaction']>[1]
const queues = new WeakMap<Connection, Map<string, Promise<void>>>()

/** Buffer events until commit. Set serializeBy to run matching calls in order on this connection within this process. */
export const withPatchTransaction = async <T>(connection: Connection, work: (session: ClientSession) => Promise<T>, options?: DriverOptions & { serializeBy?: string }): Promise<T> => {
  if (options?.serializeBy === undefined) return execute(connection, work, options)
  const { serializeBy, ...driverOptions } = options
  if (typeof serializeBy !== 'string' || !serializeBy.trim()) throw new TypeError('serializeBy must be a non-empty string')
  if (attempts.getStore()?.current) throw new Error('A transaction with serializeBy cannot be nested inside withPatchTransaction')
  let tails = queues.get(connection)
  if (!tails) {
    tails = new Map()
    queues.set(connection, tails)
  }
  return inOrder(tails, serializeBy, () => execute(connection, work, driverOptions))
}

const execute = async <T>(connection: Connection, work: (session: ClientSession) => Promise<T>, options?: DriverOptions): Promise<T> => {
  let committed: { result: T; events: Delivery[] } | undefined
  await connection.transaction(async (session) => {
    committed = undefined
    const events: Delivery[] = []
    const attempt: Attempt = { events, session }
    const scope: Scope = { current: attempt }
    try {
      const result = await attempts.run(scope, work, session)
      if (attempt.failure) throw attempt.failure
      if (session.inTransaction()) committed = { result, events }
    } finally {
      // Descendant resources can outlive the callback. Detach the entire
      // attempt so they neither retain its payloads nor reuse its session.
      scope.current = undefined
    }
  }, options)
  if (!committed) throw new Error('Leave transaction completion to withPatchTransaction')
  for (const deliver of committed.events) deliver()
  return committed.result
}
