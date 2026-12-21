import EventEmitter from 'node:events'

type Wake = () => void
export type Queues = Map<string, Set<Wake>>

// One signal can cancel an entire batch across multiple keys. Keep a single
// listener per signal, detached when the last waiter starts or is cancelled.
const cancellations = new WeakMap<AbortSignal, { pending: Set<Wake>; detach: () => void }>()
const subscribe = (signal: AbortSignal) => {
  const pending = new Set<Wake>()
  const abort = () => {
    cancellations.delete(signal)
    for (const cancel of pending) cancel()
    pending.clear()
  }
  // addAbortListener protects against stopImmediatePropagation on shared
  // signals. Early Node 20 releases only provide the EventTarget API.
  const listener = EventEmitter.addAbortListener?.(signal, abort)
  if (!listener) signal.addEventListener('abort', abort, { once: true })
  const detach = () => {
    if (listener) listener[Symbol.dispose]()
    else signal.removeEventListener('abort', abort)
    cancellations.delete(signal)
  }
  const subscription = { pending, detach }
  cancellations.set(signal, subscription)
  return subscription
}

const wait = (queue: Set<Wake>, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (!signal) {
      queue.add(resolve)
      return
    }
    const { pending, detach } = cancellations.get(signal) ?? subscribe(signal)
    const cancel = () => {
      queue.delete(start)
      reject(signal.reason)
    }
    const start = () => {
      pending.delete(cancel)
      if (!pending.size) detach()
      resolve()
    }
    pending.add(cancel)
    queue.add(start)
  })

// Presence of a key means one caller owns the turn. Only waiting callbacks
// appear in the set, so cancellation cannot release another caller's turn.
export const inOrder = async <T>(queues: Queues, key: string, work: () => Promise<T>, signal?: AbortSignal): Promise<T> => {
  signal?.throwIfAborted()
  let queue = queues.get(key)
  if (queue) await wait(queue, signal)
  else {
    queue = new Set()
    queues.set(key, queue)
  }
  try {
    // The signal can fire between handoff and resumption of this continuation.
    signal?.throwIfAborted()
    return await work()
  } finally {
    const next = queue.values().next().value
    if (next) {
      queue.delete(next)
      next()
    } else queues.delete(key)
  }
}
