import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { NOT_BENCHED, OPERATIONS } from './operations.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '../..')

// The method names of an array literal `const <name> = [...]` in a hooks source file.
const hookedMethods = (file: string, name: string) => {
  const source = readFileSync(join(root, 'src', 'hooks', file), 'utf8')
  const literal = new RegExp(`const ${name} = \\[([^\\]]*)\\]`).exec(source)
  assert.ok(literal, `${name} not found in src/hooks/${file}: the bench coverage test needs updating`)
  const methods = [...literal[1].matchAll(/'([^']+)'/g)].map((match) => match[1])
  assert.ok(methods.length > 0, `${name} in src/hooks/${file} lists no method`)
  return methods
}

const hooked = [...hookedMethods('update-hooks.ts', 'updateMethods'), ...hookedMethods('delete-hooks.ts', 'deleteMethods')]
const covered = new Set(OPERATIONS.flatMap((operation) => operation.covers))

describe('bench operations', () => {
  it('cover every method the hooks register, unless NOT_BENCHED says why not', () => {
    const forgotten = hooked.filter((method) => !covered.has(method) && !(method in NOT_BENCHED))
    assert.deepEqual(forgotten, [], `hooked methods with no bench operation: add one to bench/operations.mts, or list them in NOT_BENCHED with the reason`)
  })

  it('name only methods the hooks register', () => {
    assert.deepEqual(
      [...covered].filter((method) => !hooked.includes(method)),
      [],
    )
  })

  it('list no method as both benched and not benched, and no unknown one as not benched', () => {
    assert.deepEqual(
      Object.keys(NOT_BENCHED).filter((method) => covered.has(method) || !hooked.includes(method)),
      [],
    )
  })

  it('have unique names', () => {
    const names = OPERATIONS.map((operation) => operation.name)
    assert.equal(new Set(names).size, names.length)
  })
})
