import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

test('only generated Bend models ship JavaScript source and every model has an oracle import', () => {
  const files = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' }).split('\0')
  const models = files.filter((f) => /^laws\/[a-z][\w-]*\.bend$/.test(f)).map((f) => f.slice(5, -5))
  const expected = models.map((name) => `laws/generated/${name}.mjs`)
  assert.deepEqual(files.filter((f) => /\.[cm]?jsx?$/i.test(f)).sort(), expected.sort())
  const imports = files
    .filter((f) => f.startsWith('tests/laws/') && f.endsWith('.ts'))
    .map((f) => readFileSync(f, 'utf8'))
    .join('\n')
  for (const model of expected) assert.ok(imports.includes(`from '../../${model}'`), model)
})

test('Bend gate rejects invalid inventories, stale modules and unsuccessful processes', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'bend-test-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const put = (file: string, body: string) => writeFileSync(join(cwd, file), body, { mode: 0o700 })
  copyFileSync('laws/check.mts', join(cwd, 'check.mts'))
  mkdirSync(join(cwd, 'generated'))
  put('LAWS.bend', 'law example:\n')
  put('PROOF.bend', 'def Laws.example():\n')
  put('CLAIMS.bend', '')
  put('a.bend', '')
  put('b.bend', '')
  put(
    'bend',
    `#!/bin/sh
if [ "$1" = "CLAIMS.bend" ] && [ -s "$1" ]; then
  echo 'Error: 1 TODO found.'
  if [ "$FAIL" = "extra" ]; then echo 'Error: unexpected type'; fi
  exit 1
fi
echo 'ALL PROOFS CHECK'
if [ "$1" = "$FAIL" ]; then exit 1; fi
if [ "$2" = "-o" ]; then echo 'export default {
  "example": run_lib(() => 1, 0),
};' > "$3" ; fi
`,
  )
  const run = (args: string[] = [], fail = '') => {
    const result = spawnSync(process.execPath, ['check.mts', ...args], { cwd, env: { ...process.env, BEND: join(cwd, 'bend'), FAIL: fail }, encoding: 'utf8' })
    return result.status === 0 ? 'ok' : result.stderr
  }
  assert.equal(run(['--write']), 'ok')
  assert.equal(run(), 'ok')
  assert.match(readFileSync(join(cwd, 'generated/a.d.mts'), 'utf8'), /readonly "example": \(\) => unknown/)
  assert.match(run([], 'PROOF.bend'), /PROOF.bend --verdict failed/)
  put('CLAIMS.bend', 'law pending:\n')
  assert.equal(run(['--fast']), 'ok')
  assert.match(run([], 'extra'), /unexpected type/)
  put('CLAIMS.bend', 'law example:\n')
  assert.match(run(), /Proven law still listed/)
  put('CLAIMS.bend', '')
  put('generated/a.mjs', 'previous')
  assert.match(run(), /Stale or missing/)
  assert.match(run(['--write'], 'b.bend'), /b.bend -o/)
  assert.equal(readFileSync(join(cwd, 'generated/a.mjs'), 'utf8'), 'previous')
  put('generated/extra.mjs', '')
  assert.match(run(), /Unexpected generated file/)
  put('PROOF.bend', '')
  assert.match(run(), /Missing proof for example/)
})
