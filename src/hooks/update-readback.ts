import { Schema } from 'mongoose'
import { numericAllowList } from '../assign-update'
import { isObjectLike } from '../helpers'

export const castAssignment = (type: string | undefined) => type === 'Date' || type === 'Buffer'

// Unknown paths can be stripped during casting. Mixed values can share nested
// references across toObject calls and Maps lose their entries in JSON.
const dynamicPath = <T>(schema: Schema<T>, path: string) => {
  const root = path.split('.', 1)[0] as string
  const type = schema.path(root)?.instance
  return type === 'Mixed' || type === 'Map' || schema.pathType(path) === 'adhocOrUndefined'
}

const serverEvaluated = (operator: string, value: unknown): boolean => {
  if (!isObjectLike(value)) return false
  if (operator === '$pull') return !numericAllowList(value)
  return operator === '$push' && ('$position' in value || '$slice' in value || '$sort' in value)
}

const concretePath = (path: string) => {
  return path.includes('$')
    ? path
        .split('.')
        .map((part) => (part.startsWith('$') ? '0' : part))
        .join('.')
    : path
}

// MongoDB evaluates decimal and 64-bit arithmetic without JS Number rounding.
// Read both snapshots with the same Long representation, including array elements.
export const arithmeticOptions = <T>(schema: Schema<T>, update: unknown) => {
  if (!isObjectLike(update)) return
  let decimal = false
  for (const fields of [update.$inc, update.$mul]) {
    if (!isObjectLike(fields)) continue
    for (const path of Object.keys(fields)) {
      const concrete = concretePath(path)
      const type = schema.path(concrete)?.instance
      if (type === 'BigInt') return { useBigInt64: true }
      if (type === 'Decimal128') decimal = true
    }
  }
  return decimal ? {} : undefined
}

const operatorNeedsReadback = <T>(schema: Schema<T>, operator: string, fields: unknown): boolean => {
  if (!operator.startsWith('$')) return dynamicPath(schema, operator)
  if (!isObjectLike(fields)) return false
  for (const [path, value] of Object.entries(fields)) {
    if (dynamicPath(schema, path)) return true
    // A sibling update can restore the entire uncast root during simulation.
    if (operator === '$set' && path.includes('.') && castAssignment(schema.path(path)?.instance)) return true
    if (path.split('.').some((part) => part === '$' || part === '$[]')) return true
    // Mongoose generates subdocument IDs and defaults when it casts the write.
    if ((operator === '$push' || operator === '$addToSet') && schema.path(path) instanceof Schema.Types.DocumentArray) return true
    if (serverEvaluated(operator, value)) return true
  }
  return false
}

export const needsReadback = <T>(schema: Schema<T>, update: unknown): boolean => {
  if (Array.isArray(update)) return true
  if (!isObjectLike(update)) return false
  for (const [operator, fields] of Object.entries(update)) {
    if (operatorNeedsReadback(schema, operator, fields)) return true
  }
  return false
}

// Read by original IDs because the write can invalidate its filter. Pipelines
// can replace the entire document, while operators only affect named roots.
export const changedRoots = (update: unknown): Set<string> | undefined => {
  if (Array.isArray(update)) return
  const roots = new Set<string>()
  for (const [operator, fields] of Object.entries(update as Record<string, object>)) {
    for (const [path, value] of Object.entries(fields)) {
      roots.add(path.split('.', 1)[0] as string)
      if (operator === '$rename') roots.add(String(value).split('.', 1)[0] as string)
    }
  }
  return roots
}
