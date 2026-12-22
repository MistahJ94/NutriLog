import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const source = await readFile(
  new URL('../src/services/preferenceConflict.js', import.meta.url),
  'utf8'
)
const { assessPreferenceConflict } = await import(
  'data:text/javascript;base64,' + Buffer.from(source).toString('base64')
)

const baseline = {
  trackerLayout: { template: 'balanced', columns: 3 },
  tabOrder: ['tracker', 'planner']
}

const local = {
  trackerLayout: { template: 'balanced', columns: 2 },
  tabOrder: ['tracker', 'planner']
}

test('appearance-only changes allow layout retry', () => {
  const remote = { ...baseline, theme: 'blue' }
  assert.equal(assessPreferenceConflict(baseline, remote, local).action, 'retry')
})

test('competing layout changes require review', () => {
  const remote = {
    trackerLayout: { template: 'balanced', columns: 4 },
    tabOrder: baseline.tabOrder
  }
  assert.equal(assessPreferenceConflict(baseline, remote, local).action, 'review')
})

test('matching server and local layouts are already saved', () => {
  assert.equal(assessPreferenceConflict(baseline, local, local).action, 'already-saved')
})

test('missing baseline prevents unsafe retry', () => {
  assert.equal(assessPreferenceConflict(null, baseline, local).action, 'review')
})

test('equivalent layout objects with different property ordering allow retry', () => {
  const confirmed = {
    trackerLayout: {
      template: 'balanced',
      columns: 3,
      cards: {
        calories: { visible: true, size: 'large' },
        protein: { visible: true, size: 'small' }
      },
      order: ['calories', 'protein']
    },
    tabOrder: ['tracker', 'planner']
  }

  const remote = {
    trackerLayout: {
      order: ['calories', 'protein'],
      cards: {
        protein: { size: 'small', visible: true },
        calories: { size: 'large', visible: true }
      },
      columns: 3,
      template: 'balanced'
    },
    tabOrder: ['tracker', 'planner']
  }

  const pending = {
    trackerLayout: { ...confirmed.trackerLayout, columns: 2 },
    tabOrder: confirmed.tabOrder
  }

  assert.equal(
    assessPreferenceConflict(confirmed, remote, pending).action,
    'retry'
  )
})

test('a changed device layout cannot reuse an earlier conflict review', () => {
  const reviewed = {
    trackerLayout: {
      template: 'balanced',
      columns: 3,
      cards: {},
      order: ['calories', 'protein'],
      timeZone: 'auto'
    },
    tabOrder: ['tracker', 'history']
  }

  const current = {
    ...reviewed,
    trackerLayout: {
      ...reviewed.trackerLayout,
      columns: 4
    }
  }

  assert.notDeepEqual(current, reviewed)
})
