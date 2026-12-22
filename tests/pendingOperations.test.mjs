// Run with: node --test tests/pendingOperations.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { webcrypto } from 'node:crypto'

const source = await readFile(new URL('../src/services/pendingOperations.js', import.meta.url), 'utf8')
const { pendingOperations: journal } = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'))
globalThis.crypto ??= webcrypto
const data = new Map()
globalThis.localStorage = {
  getItem: key => data.has(key) ? data.get(key) : null,
  setItem: (key, value) => data.set(key, String(value)),
  removeItem: key => data.delete(key),
}
const account = () => crypto.randomUUID()

test('pending operations are isolated per authenticated account', () => {
  const a = account(), b = account()
  journal.enqueue(a, { resource: 'foods', method: 'POST', payload: { name: 'Test' } })
  assert.equal(journal.list(a).length, 1)
  assert.equal(journal.list(b).length, 0)
  assert.throws(() => journal.list('offline-user'))
})

test('create replay preserves operation ID and acknowledges only after response', async () => {
  const a = account()
  const op = journal.enqueue(a, { resource: 'foods', method: 'POST', payload: { name: 'Test' } })
  let received
  const api = { foods: { create: async (body, options) => {
    received = options.operationId
    return { item: { id: 'server-food', name: body.name } }
  } } }
  const summary = await journal.replay(a, api)
  assert.equal(received, op.id)
  assert.equal(summary.acknowledged, 1)
  assert.equal(summary.results[0].item.id, 'server-food')
  assert.deepEqual(journal.list(a), [])
})

test('ambiguous network failures keep original operation for retry', async () => {
  const a = account()
  const op = journal.enqueue(a, { resource: 'meals', method: 'POST', payload: { name: 'Test', foods: [] } })
  const failed = await journal.replay(a, { meals: { create: async () => { throw new Error('offline') } } })
  assert.equal(failed.blocked, true)
  assert.equal(journal.list(a)[0].id, op.id)
  const ok = await journal.replay(a, { meals: { create: async () => ({ item: { id: 'server-meal' } }) } })
  assert.equal(ok.acknowledged, 1)
  assert.equal(journal.list(a).length, 0)
})

test('guarded update and deletion replay use stable operation IDs and base versions', async () => {
  const a = account()
  const put = journal.enqueue(a, { resource: 'foods', method: 'PUT', recordId: 'food-1', baseVersion: '2026-10-16T10:00:00Z', payload: { name: 'Edited' } })
  let options
  await journal.replay(a, { foods: { update: async (_id, _body, opts) => { options = opts; return { item: { id: 'food-1', updated_at: '2026-10-16T11:00:00Z' } } } } })
  assert.equal(options.operationId, put.id)
  assert.equal(options.baseVersion, put.baseVersion)
  const del = journal.enqueue(a, { resource: 'foods', method: 'DELETE', recordId: 'food-1', baseVersion: put.baseVersion })
  await journal.replay(a, { foods: { remove: async (_id, opts) => { options = opts; return { ok: true } } } })
  assert.equal(options.operationId, del.id)
  assert.equal(journal.list(a).length, 0)
})

test('conflicts stop replay and remain visible for review', async () => {
  const a = account()
  const op = journal.enqueue(a, { resource: 'foods', method: 'DELETE', recordId: 'food-1', baseVersion: '2026-10-16T10:00:00Z' })
  const result = await journal.replay(a, { foods: { remove: async () => { throw Object.assign(new Error('conflict'), { status: 409 }) } } })
  assert.equal(result.blocked, true)
  assert.equal(journal.list(a)[0].status, 'conflict')
  const view = journal.overlay(a, 'foods', [{ id: 'food-1', name: 'Server copy' }])
  assert.equal(view[0].name, 'Server copy')
  assert.equal(view[0].syncConflict, true)
  assert.equal(op.id, journal.list(a)[0].id)
})

test('conflict retry preparation preserves original changes', () => {
  const a = account()
  const op = journal.enqueue(a, {
    resource: 'meals',
    method: 'PUT',
    recordId: 'meal-1',
    baseVersion: '2026-10-16T10:00:00Z',
    payload: { name: 'Phone version' }
  })
  journal.markConflict(a, op.id, 'Server changed')

  const retry = journal.prepareConflictRetry(
    a, op.id, '2026-10-17T10:00:00Z'
  )

  assert.ok(retry.id)
  assert.notEqual(retry.id, op.id)
  assert.equal(retry.baseVersion, '2026-10-17T10:00:00Z')
  assert.deepEqual(retry.payload, op.payload)
  assert.equal(journal.list(a)[0].status, 'conflict')
  assert.equal(journal.list(a)[0].id, op.id)
})

test('repeated conflict retry preparation reuses operation ID', () => {
  const a = account()
  const op = journal.enqueue(a, {
    resource: 'meals',
    method: 'PUT',
    recordId: 'meal-2',
    baseVersion: '2026-10-16T10:00:00Z',
    payload: { name: 'Local version' }
  })
  journal.markConflict(a, op.id, 'Conflict')

  const first = journal.prepareConflictRetry(
    a, op.id, '2026-10-17T10:00:00Z'
  )
  const second = journal.prepareConflictRetry(
    a, op.id, '2026-10-17T10:00:00Z'
  )

  assert.deepEqual(second, first)
  assert.equal(journal.list(a).length, 1)
  assert.throws(() => journal.prepareConflictRetry(
    a, op.id, '2026-10-18T10:00:00Z'
  ))
})

test('reviewed conflict can be dismissed to keep server version', () => {
  const a = account()
  const op = journal.enqueue(a, {
    resource: 'meals',
    method: 'PUT',
    recordId: 'meal-3',
    baseVersion: '2026-10-16T10:00:00Z',
    payload: { name: 'Local version' }
  })
  journal.markConflict(a, op.id, 'Conflict')

  assert.equal(
    journal.dismissReviewedConflict(a, op.id, 'meal-3'),
    true
  )
  assert.deepEqual(journal.list(a), [])
})

test('prepared retry prevents discarding unresolved local changes', () => {
  const a = account()
  const op = journal.enqueue(a, {
    resource: 'meals',
    method: 'PUT',
    recordId: 'meal-4',
    baseVersion: '2026-10-16T10:00:00Z',
    payload: { name: 'Local version' }
  })
  journal.markConflict(a, op.id, 'Conflict')
  journal.prepareConflictRetry(
    a, op.id, '2026-10-17T10:00:00Z'
  )

  assert.throws(() =>
    journal.dismissReviewedConflict(a, op.id, 'meal-4')
  )
  assert.equal(journal.list(a).length, 1)
  assert.equal(journal.list(a)[0].status, 'conflict')
})

test('invalid JSON is not silently replaced', () => {
  const a = account()
  const key = 'nutrilog-pending-operations-v1-' + encodeURIComponent(a)
  data.set(key, '{broken')
  assert.throws(() => journal.list(a))
  assert.throws(() => journal.enqueue(a, { resource: 'foods', method: 'POST', payload: { name: 'Test' } }))
  assert.equal(data.get(key), '{broken')
})

test('tracker creation replay uses logs API and preserves operation ID', async () => {
  const a = account()
  const payload = {
    type: 'food',
    name: 'Tracker test',
    calories: 120,
    timestamp: '2026-10-18T12:00:00.000Z'
  }

  const op = journal.enqueue(a, {
    resource: 'log-entries',
    method: 'POST',
    payload
  })

  let receivedPayload
  let receivedOptions

  const api = {
    logs: {
      create: async (body, options) => {
        receivedPayload = body
        receivedOptions = options
        return {
          item: {
            id: 'tracker-server-1',
            name: body.name,
            entry_type: body.type
          }
        }
      }
    }
  }

  const summary = await journal.replay(a, api)

  assert.deepEqual(receivedPayload, payload)
  assert.equal(receivedOptions.operationId, op.id)
  assert.equal(summary.acknowledged, 1)
  assert.equal(summary.blocked, false)
  assert.equal(summary.results[0].resource, 'log-entries')
  assert.equal(summary.results[0].item.id, 'tracker-server-1')
  assert.deepEqual(journal.list(a), [])
})

test('tracker update and deletion replay preserve IDs and base versions', async () => {
  const a = account()
  const version = '2026-10-18T12:00:00.000Z'

  const put = journal.enqueue(a, {
    resource: 'log-entries',
    method: 'PUT',
    recordId: 'tracker-1',
    baseVersion: version,
    payload: { name: 'Updated tracker entry', calories: 250 }
  })

  let updated
  let removed

  const api = {
    logs: {
      update: async (id, body, options) => {
        updated = { id, body, options }
        return { item: { id, name: body.name, updated_at: '2026-10-18T13:00:00.000Z' } }
      },
      remove: async (id, options) => {
        removed = { id, options }
        return { ok: true }
      }
    }
  }

  const first = await journal.replay(a, api)

  assert.equal(first.acknowledged, 1)
  assert.equal(updated.id, 'tracker-1')
  assert.equal(updated.options.operationId, put.id)
  assert.equal(updated.options.baseVersion, version)
  assert.deepEqual(journal.list(a), [])

  const del = journal.enqueue(a, {
    resource: 'log-entries',
    method: 'DELETE',
    recordId: 'tracker-1',
    baseVersion: version
  })

  const second = await journal.replay(a, api)

  assert.equal(second.acknowledged, 1)
  assert.equal(removed.id, 'tracker-1')
  assert.equal(removed.options.operationId, del.id)
  assert.equal(removed.options.baseVersion, version)
  assert.deepEqual(journal.list(a), [])
})

test('tracker conflict preserves pending edit and flags server entry', async () => {
  const a = account()
  const op = journal.enqueue(a, {
    resource: 'log-entries',
    method: 'PUT',
    recordId: 'tracker-conflict-1',
    baseVersion: '2026-10-18T10:00:00.000Z',
    payload: { name: 'Phone edit', calories: 250 }
  })

  const result = await journal.replay(a, {
    logs: {
      update: async () => {
        throw Object.assign(new Error('Server entry changed'), { status: 409 })
      }
    }
  })

  assert.equal(result.blocked, true)
  assert.equal(result.acknowledged, 0)
  assert.equal(journal.list(a)[0].id, op.id)
  assert.equal(journal.list(a)[0].status, 'conflict')

  const view = journal.overlay(a, 'log-entries', [
    { id: 'tracker-conflict-1', name: 'Server edit', calories: 300 }
  ])

  assert.equal(view.length, 1)
  assert.equal(view[0].name, 'Phone edit')
  assert.equal(view[0].pendingSync, true)
  assert.equal(view[0].syncConflict, true)
})

test('tracker interrupted creation retries with original operation ID', async () => {
  const a = account()
  const op = journal.enqueue(a, {
    resource: 'log-entries',
    method: 'POST',
    payload: { type: 'food', name: 'Interrupted tracker entry', calories: 150 }
  })

  const receivedIds = []
  let attempts = 0

  const api = {
    logs: {
      create: async (_body, options) => {
        receivedIds.push(options.operationId)
        attempts += 1
        if (attempts === 1) throw new Error('Connection interrupted')
        return { item: { id: 'tracker-recovered-1', name: 'Interrupted tracker entry' } }
      }
    }
  }

  const first = await journal.replay(a, api)
  assert.equal(first.blocked, true)
  assert.equal(first.acknowledged, 0)
  assert.equal(journal.list(a)[0].id, op.id)

  const second = await journal.replay(a, api)
  assert.equal(second.blocked, false)
  assert.equal(second.acknowledged, 1)
  assert.deepEqual(receivedIds, [op.id, op.id])
  assert.equal(second.results[0].item.id, 'tracker-recovered-1')
  assert.deepEqual(journal.list(a), [])
})


test('tracker conflict recovery supports guarded retry and dismissal', () => {
  const a = account()

  const update = journal.enqueue(a, {
    resource: 'log-entries',
    method: 'PUT',
    recordId: 'tracker-1',
    baseVersion: '2026-11-01T12:00:00Z',
    payload: { name: 'Updated food', quantity: 2 }
  })

  journal.markConflict(a, update.id, 'Version conflict')

  const retry = journal.prepareConflictRetry(
    a, update.id, '2026-11-02T12:00:00Z'
  )

  assert.ok(retry.id)
  assert.notEqual(retry.id, update.id)
  assert.equal(retry.baseVersion, '2026-11-02T12:00:00Z')
  assert.deepEqual(retry.payload, update.payload)

  const repeated = journal.prepareConflictRetry(
    a, update.id, retry.baseVersion
  )

  assert.equal(repeated.id, retry.id)

  assert.throws(() =>
    journal.dismissReviewedConflict(a, update.id, update.recordId)
  )

  assert.equal(journal.list(a)[0].id, update.id)

  const deletion = journal.enqueue(a, {
    resource: 'log-entries',
    method: 'DELETE',
    recordId: 'tracker-2',
    baseVersion: '2026-11-01T12:00:00Z'
  })

  journal.markConflict(a, deletion.id, 'Version conflict')

  journal.dismissReviewedConflict(
    a, deletion.id, deletion.recordId
  )

  assert.equal(
    journal.list(a).some(op => op.id === deletion.id),
    false
  )

  assert.equal(
    journal.list(a).some(op => op.id === update.id),
    true
  )
})


test('replay preserves operations after incomplete server responses', async () => {
  const cases = [
    {
      method: 'POST',
      operation: {
        resource: 'log-entries',
        method: 'POST',
        payload: { name: 'Test food' }
      },
      response: {}
    },
    {
      method: 'PUT',
      operation: {
        resource: 'log-entries',
        method: 'PUT',
        recordId: 'tracker-update-1',
        baseVersion: '2026-11-01T12:00:00Z',
        payload: { name: 'Updated food' }
      },
      response: { item: { id: 'wrong-entry' } }
    },
    {
      method: 'PUT',
      operation: {
        resource: 'log-entries',
        method: 'PUT',
        recordId: 'tracker-update-2',
        baseVersion: '2026-11-01T12:00:00Z',
        payload: { name: 'Updated food' }
      },
      response: { item: { id: 'tracker-update-2' } }
    },
    {
      method: 'DELETE',
      operation: {
        resource: 'log-entries',
        method: 'DELETE',
        recordId: 'tracker-delete-1',
        baseVersion: '2026-11-01T12:00:00Z'
      },
      response: {}
    }
  ]

  for (const scenario of cases) {
    const a = account()
    const operation = journal.enqueue(a, scenario.operation)
    const calls = []

    const handler = async (...args) => {
      calls.push(args)
      return scenario.response
    }

    const api = {
      logs: {
        create: handler,
        update: handler,
        remove: handler
      }
    }

    const result = await journal.replay(a, api)

    assert.equal(result.blocked, true, scenario.method)
    assert.equal(result.acknowledged, 0, scenario.method)
    assert.equal(journal.list(a).length, 1, scenario.method)
    assert.equal(journal.list(a)[0].id, operation.id, scenario.method)
    assert.equal(calls.length, 1, scenario.method)
  }
})

test('tracker DELETE conflict remains reviewable when server record is missing', () => {
  const a = account()
  const op = journal.enqueue(a, {
    resource: 'log-entries',
    method: 'DELETE',
    recordId: 'tracker-missing-1',
    baseVersion: '2026-11-01T12:00:00Z'
  })

  journal.markConflict(a, op.id, 'Server record unavailable')

  const view = journal.overlay(a, 'log-entries', [])

  assert.equal(view.length, 1)
  assert.equal(String(view[0].id), 'tracker-missing-1')
  assert.equal(view[0].syncConflict, true)
  assert.equal(view[0].pendingSync, true)
  assert.equal(view[0].missingServerRecord, true)
  assert.equal(view[0].timestamp, undefined)
  assert.equal(journal.list(a)[0].status, 'conflict')

  const ordinaryEntry = {
    id: 'ordinary-food-1',
    name: 'Deleted Tracker entry',
    type: 'food',
    timestamp: '2026-11-01T12:00:00Z'
  }
  const combined = journal.overlay(a, 'log-entries', [ordinaryEntry])
  assert.equal(combined.length, 2)
  assert.equal(combined.find(entry => entry.id === ordinaryEntry.id).missingServerRecord, undefined)

  journal.dismissReviewedConflict(a, op.id, op.recordId)
  assert.equal(journal.list(a).length, 0)
  assert.deepEqual(journal.overlay(a, 'log-entries', []), [])
})
