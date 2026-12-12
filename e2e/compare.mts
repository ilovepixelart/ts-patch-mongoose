type Difference = { path: string; detail: string }
export type Records = Record<string, unknown>
export type Rule = { scenario: string; mongoose?: number | string; reason: string; pattern: RegExp; pathPatterns: RegExp[] }

import { readFileSync } from 'node:fs'

const ENTRY_KEYS = new Set(['scenario', 'mongoose', 'paths', 'reason'])
const MAX_PATHS = 8
const MAX_VALUE = 300

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object'

const show = (value: unknown) => {
  if (value === undefined) return '<missing>'
  const text = JSON.stringify(value)
  return text.length > MAX_VALUE ? `${text.slice(0, MAX_VALUE)}...` : text
}

// Every path at which two JSON values differ, including a change of key order, as { path, detail }.
export const differences = (baseline: unknown, candidate: unknown, path = '$', out: Difference[] = []): Difference[] => {
  if (JSON.stringify(baseline) === JSON.stringify(candidate)) return out
  if (!isObject(baseline) || !isObject(candidate) || Array.isArray(baseline) !== Array.isArray(candidate)) {
    out.push({ path, detail: `baseline ${show(baseline)}, candidate ${show(candidate)}` })
    return out
  }
  const before = out.length
  for (const key of new Set([...Object.keys(baseline), ...Object.keys(candidate)])) {
    differences(baseline[key], candidate[key], Array.isArray(baseline) ? `${path}[${key}]` : `${path}.${key}`, out)
  }
  if (out.length === before) out.push({ path, detail: `key order, baseline ${show(Object.keys(baseline))}, candidate ${show(Object.keys(candidate))}` })
  return out
}

const describe = (list: Difference[]) => list.slice(0, MAX_PATHS).map(({ path, detail }) => `${path}: ${detail}`)

// The first paths at which two JSON values differ, for display.
export const diffPaths = (baseline: unknown, candidate: unknown) => describe(differences(baseline, candidate))

// Every path at which two JSON values differ, each with its detail: what a check judges.
export const allDiffPaths = (baseline: unknown, candidate: unknown) => differences(baseline, candidate).map(({ path, detail }) => `${path}: ${detail}`)

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

export const globToRegExp = (glob: string) => new RegExp(`^${glob.split('*').map(escapeRegExp).join('[^/]+')}$`)

// A difference path pattern: `*` matches within one key or index, `**` matches any rest of the path.
export const pathToRegExp = (glob: string) =>
  new RegExp(
    `^${glob
      .split(/(\*\*|\*)/)
      .map((part) => {
        if (part === '**') return '.*'
        if (part === '*') return '[^.\\[\\]]+'
        return escapeRegExp(part)
      })
      .join('')}$`,
  )

export const validateVersion = (value: unknown, where: string) => {
  if (value !== undefined && !Number.isInteger(value) && !(typeof value === 'string' && /^\d+(\.\d+)*$/.test(value))) throw new Error(`${where}: "mongoose" must be a major version number or a version prefix such as "6.13"`)
}
export const matchesVersion = (version: string, prefix: Rule['mongoose']) => prefix === undefined || `${version}.`.startsWith(`${prefix}.`)

export const loadAllowlist = (file: string): Rule[] => {
  const { entries } = JSON.parse(readFileSync(file, 'utf8'))
  if (!Array.isArray(entries)) throw new Error(`${file}: "entries" must be an array`)
  return entries.map((entry, index) => {
    const where = `${file}: entries[${index}]`
    const unknown = Object.keys(entry).filter((key) => !ENTRY_KEYS.has(key))
    if (unknown.length > 0) throw new Error(`${where}: unknown keys ${unknown.join(', ')}`)
    if (typeof entry.scenario !== 'string' || entry.scenario === '') throw new Error(`${where}: "scenario" must name the scenarios it covers`)
    if (typeof entry.reason !== 'string' || entry.reason.trim() === '') throw new Error(`${where}: "reason" must say why the change is intended`)
    validateVersion(entry.mongoose, where)
    if (!Array.isArray(entry.paths) || entry.paths.length === 0 || entry.paths.some((path: unknown) => typeof path !== 'string' || !path.startsWith('$'))) {
      throw new Error(`${where}: "paths" must list the difference paths it allows, each starting with $`)
    }
    return { ...entry, pattern: globToRegExp(entry.scenario), pathPatterns: entry.paths.map(pathToRegExp) }
  })
}

// Scenario ids whose records differ between two runs of the same build (CJS and ESM).
export const differingIds = (left: Records, right: Records) => {
  const ids = new Set([...Object.keys(left), ...Object.keys(right)])
  return [...ids].filter((id) => JSON.stringify(left[id]) !== JSON.stringify(right[id]))
}

// A scenario's difference is allowed only when every path at which it differs matches a path of an entry
// that names the scenario; the paths no entry allows are the failure.
export const compareBuilds = (baseline: Records, candidate: Records, allowlist: Rule[], mongooseVersion: string) => {
  const applicable = allowlist.filter((entry) => matchesVersion(mongooseVersion, entry.mongoose))
  const used = new Set()
  const failures = []
  const allowed = []
  for (const id of differingIds(baseline, candidate)) {
    const entries = applicable.filter((entry) => entry.pattern.test(id))
    const found = differences(baseline[id], candidate[id])
    const reasons = new Set<string>()
    const unlisted = found.filter(({ path }) => {
      const entry = entries.find((candidateEntry) => candidateEntry.pathPatterns.some((pattern) => pattern.test(path)))
      if (!entry) return true
      used.add(entry)
      reasons.add(entry.reason)
      return false
    })
    if (found.length > 0 && unlisted.length === 0) allowed.push({ id, paths: describe(found), reason: [...reasons].join('; ') })
    else failures.push({ id, paths: describe(found.length > 0 ? unlisted : [{ path: '$', detail: 'differs' }]) })
  }
  const unused = applicable.filter((entry) => !used.has(entry)).map(({ scenario, reason }) => ({ scenario, reason }))
  return { failures, allowed, unused }
}

const EXACT_VERSION = /^\d+\.\d+\.\d+$/

// Every `{ name, version }` that is not the exact version requested of `dependency`. A range or
// tag cannot be compared, so it yields none.
export const versionMismatches = (dependency: string, requested: string, found: { name: string; version: string }[]) => {
  if (!EXACT_VERSION.test(requested)) return []
  return found.filter(({ version }) => version !== requested).map(({ name, version }) => `${name} has ${dependency} ${version}, not the requested ${requested}`)
}
