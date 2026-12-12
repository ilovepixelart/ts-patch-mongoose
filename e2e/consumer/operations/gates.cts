import type { FixtureModel } from '../contracts.cjs'

// `available` predicates for operations that a mongoose major does not have.

const has = (name: string) => (M: FixtureModel) => typeof Reflect.get(M, name) === 'function'
const hasDocument = (name: string) => (M: FixtureModel) => typeof Reflect.get(M.prototype, name) === 'function'
const fromMajor = (major: number) => (M: FixtureModel) => Number.parseInt(M.base.version, 10) >= major
const hasPath = (path: string) => (M: FixtureModel) => Boolean(M.schema.path(path))

export = { has, hasDocument, fromMajor, hasPath }
