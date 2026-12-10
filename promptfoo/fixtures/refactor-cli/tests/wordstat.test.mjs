import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import test from 'node:test'

test('默认输出格式为 lines words bytes', () => {
  const out = execFileSync(process.execPath, ['bin/wordstat.mjs', 'sample.txt'], {
    encoding: 'utf8',
  }).trim()
  assert.equal(out, '5 8 51')
})
