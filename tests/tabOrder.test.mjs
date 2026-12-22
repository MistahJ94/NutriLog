import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const source = await readFile(new URL('../src/services/tabOrder.js', import.meta.url), 'utf8')
const { normalizeTabOrder } = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'))
const defaults = ['tracker', 'planner', 'settings']

test('unsupported and duplicate tabs are removed', () => {
  assert.deepEqual(normalizeTabOrder(['tracker', 'history', 'tracker'], defaults), defaults)
})

test('non-admin users cannot receive admin tab', () => {
  assert.deepEqual(normalizeTabOrder(['admin', 'tracker'], defaults, false), defaults)
})

test('admin users retain admin tab', () => {
  assert.deepEqual(normalizeTabOrder(['admin', 'tracker'], defaults, true), ['admin', 'tracker', 'planner', 'settings'])
})

test('missing tab order restores defaults', () => {
  assert.deepEqual(normalizeTabOrder(null, defaults), defaults)
})
