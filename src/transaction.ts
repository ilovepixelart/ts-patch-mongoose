import { AsyncLocalStorage } from 'node:async_hooks'

import type { ClientSession, Connection } from 'mongoose'

type Delivery = () => void
const attempts = new AsyncLocalStorage<Delivery[]>()

export const eventQueue = () => attempts.getStore()

/** Buffer events within the callback and deliver only the committed attempt. */
export const withPatchTransaction = async <T>(connection: Connection, work: (session: ClientSession) => Promise<T>, options?: Parameters<Connection['transaction']>[1]): Promise<T> => {
  let committed: { result: T; events: Delivery[] } | undefined
  await connection.transaction(async (session) => {
    committed = undefined
    const events: Delivery[] = []
    const result = await attempts.run(events, work, session)
    if (session.inTransaction()) committed = { result, events }
  }, options)
  if (!committed) throw new Error('Leave transaction completion to withPatchTransaction')
  for (const deliver of committed.events) deliver()
  return committed.result
}
