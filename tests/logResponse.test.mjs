import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeLogWriteResponse } from '../src/services/logResponse.js'
const draft = { type:'food',name:'Apple',calories:95,protein:0,carbs:25,fat:0,fiber:4,quantity:1,timestamp:'2026-10-26T13:00:00.000Z' }
test('offline log response preserves timestamp and type', () => {
  const result = normalizeLogWriteResponse({...draft,id:'log-1'}, draft)
  assert.equal(result.timestamp,draft.timestamp)
  assert.equal(result.type,'food')
  assert.equal(result.id,'log-1')
})
test('server log response normalizes consumed_at and entry_type', () => {
  const result=normalizeLogWriteResponse({id:10,entry_type:'meal',name:'Lunch',consumed_at:'2026-10-25T15:00:00Z',calories:'320',protein:'20'},draft)
  assert.equal(result.type,'meal')
  assert.equal(result.timestamp,'2026-10-25T15:00:00Z')
  assert.equal(result.calories,320)
})
test('missing timestamps and nutrients fall back to draft', () => {
  const result=normalizeLogWriteResponse({id:'log-2'},draft)
  assert.equal(result.timestamp,draft.timestamp)
  assert.equal(result.fiber,4)
})

test('normalizes latest server version after Tracker update', () => {
  const draft = {
    id: 'tracker-1',
    name: 'Original',
    updatedAt: '2026-10-18T10:00:00.000Z',
    calories: 100
  }

  const saved = {
    id: 'tracker-1',
    name: 'Updated',
    updated_at: '2026-10-18T11:00:00.000Z',
    calories: 150
  }

  const result = normalizeLogWriteResponse(saved, draft)

  assert.equal(result.updatedAt, saved.updated_at)
  assert.equal(result.name, 'Updated')
  assert.equal(result.calories, 150)
})
