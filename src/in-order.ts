// Each waiter owns a completion signal that never rejects. The last waiter
// removes the key even when its work fails. Different keys never wait on it.
export const inOrder = async <T>(tails: Map<string, Promise<void>>, key: string, work: () => Promise<T>): Promise<T> => {
  const previous = tails.get(key)
  let release!: () => void
  const tail = new Promise<void>((resolve) => {
    release = resolve
  })
  tails.set(key, tail)
  try {
    await previous
    return await work()
  } finally {
    if (tails.get(key) === tail) tails.delete(key)
    release()
  }
}
