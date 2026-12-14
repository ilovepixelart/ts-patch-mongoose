import em from './em'
import { cloneDeep } from './helpers'
import { eventQueue } from './transaction'

import type { PatchContext, PatchEvent } from './types'

export const emitEvent = <T>(context: PatchContext<T>, event: string | undefined, data: PatchEvent<T>): void => {
  if (event && !context.ignoreEvent) {
    const queue = eventQueue()
    if (queue) {
      const snapshot = cloneDeep(data)
      queue.push(() => deliverEvent(event, snapshot))
    } else deliverEvent(event, data)
  }
}

const deliverEvent = <T>(event: string, data: PatchEvent<T>): void => {
  try {
    em.emit(event, data)
  } catch {
    // Listener errors must not crash patch history recording
  }
}
