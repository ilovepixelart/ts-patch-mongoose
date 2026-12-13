import { Schema } from 'mongoose'
import { isObjectLike } from '../helpers'

// Compare whole-array assignments only. Never expand the projection for a
// sibling change, a dotted edit or an array operator such as $push.
export const hiddenArrays = <T>(schema: Schema<T>, read: { slice(path: string, count: number): unknown; select(path: string): unknown }, fields: object, omit?: string[] | string, mode: 'assignment' | 'readback' = 'assignment'): string[] =>
  Object.keys(fields).filter((key) => {
    const value = Reflect.get(fields, key)
    if (key.includes('.') || !Array.isArray(value)) return false
    const path = schema.path(key)
    if (path?.instance !== 'Array' || path.options.select !== false || path instanceof Schema.Types.DocumentArray) return false
    // Match omitDeep's JavaScript inputs, including a single exact path.
    if (Array.isArray(omit) ? omit.includes(key) : omit === key) return false
    if (value.some((entry) => entry !== null && typeof entry === 'object')) return false
    // A matching prefix is not enough. One extra element proves the old
    // array is longer, without fetching the rest of a large replacement.
    // An array setter can change the length before the database write.
    const setters = Reflect.get(path, 'setters')
    if (mode === 'readback' || (Array.isArray(setters) && setters.length)) read.select(`+${key}`)
    else read.slice(key, value.length + 1)
    return true
  })

const equalArray = (previous: unknown, next: unknown) => {
  if (!Array.isArray(previous) || !Array.isArray(next) || previous.length !== next.length) return false
  for (let i = 0; i < previous.length; i++) if (previous[i] !== next[i]) return false
  return true
}

// A query-local, one-entry cache per path. Only private before-images may
// share arrays. Never share a changed array across event payloads.
export const reuseHiddenArrays = (keys: string[]) => {
  const last = new Map<string, unknown>()
  return (doc: object) => {
    for (const key of keys) {
      const value = Reflect.get(doc, key)
      const previous = last.get(key)
      if (equalArray(previous, value)) Reflect.set(doc, key, previous)
      else last.set(key, value)
    }
  }
}

// The extra values are private comparison inputs. A changed assignment keeps
// its existing add patch, without exposing the previous value in a test op.
export const excludeUnchanged = (keys: string[], stored: object, current: object) => {
  for (const key of keys) {
    const previous = Reflect.get(stored, key)
    const next = Reflect.get(current, key)
    if (equalArray(previous, next)) Reflect.deleteProperty(current, key)
    Reflect.deleteProperty(stored, key)
  }
}

// Keep comparison inputs separate from public snapshots. Failed writes
// release the keys together with their pending snapshots.
const previousArrays = new WeakMap<object, Map<string, unknown>>()

export const captureHiddenArrays = (keys: string[], stored: object, updated: object) => {
  previousArrays.set(updated, new Map(keys.map((key) => [key, Reflect.get(stored, key)])))
}

export const applyHiddenAssignments = (updates: { updated: object }[], update: unknown) => {
  const first = updates[0]
  if (!first || !previousArrays.has(first.updated) || !isObjectLike(update) || !isObjectLike(update.$set)) return
  const changed = new Map<string, number>()
  for (const { updated } of updates) {
    const previous = previousArrays.get(updated)
    if (!previous) continue
    previousArrays.delete(updated)
    for (const [key, old] of previous) {
      const value = update.$set[key]
      if (Array.isArray(value) && !equalArray(old, value)) {
        Reflect.set(updated, key, Array.from(value))
        changed.set(key, value.length)
      }
    }
  }
  return changed
}
