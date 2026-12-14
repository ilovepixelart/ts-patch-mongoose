export type Patch = { path: string; op: string; value: unknown }[]

export const validPatch = (patch: Patch, field: string, routes?: string[]) => {
  const path = `/${field}`
  const test = patch.findIndex((p) => p.op === 'test' && p.path === path && p.value === 0)
  const replace = patch.findIndex((p) => p.op === 'replace' && p.path === path && p.value === 1)
  if (test < 0 || replace <= test) return false
  if (routes === undefined) return patch.length === 2

  const array = patch.find((p) => p.path === '/routes')
  return patch.length === 3 && array?.op === 'add' && Array.isArray(array.value) && array.value.length === routes.length && array.value.every((v, i) => v === routes[i])
}
