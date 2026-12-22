import test from 'node:test'
import assert from 'node:assert/strict'
import { scaleLoggedNutrition } from '../src/services/nutrition.js'

const baseline = {
  calories: 100.01,
  protein: 10.01,
  carbs: 20.01,
  fat: 5.01,
  fiber: 2.01
}

test('serving changes always calculate from the original baseline', () => {
  for (const quantity of [1, 2, 3, 4, 1]) {
    const result = scaleLoggedNutrition(baseline, 1, quantity)
    assert.equal(result.calories, Number((100.01 * quantity).toFixed(2)))
    assert.equal(result.protein, Number((10.01 * quantity).toFixed(2)))
  }
})

test('fractional servings scale correctly', () => {
  const result = scaleLoggedNutrition(baseline, 1, 0.5)
  assert.equal(result.calories, 50.01)
  assert.equal(result.protein, 5.01)
})

test('existing multi-serving entries use their original quantity', () => {
  const result = scaleLoggedNutrition({
    calories: 300,
    protein: 30,
    carbs: 60,
    fat: 15,
    fiber: 6
  }, 3, 4)

  assert.equal(result.calories, 400)
  assert.equal(result.protein, 40)
})

test('manual nutrition adjustments can establish a new baseline', () => {
  const adjusted = {
    ...baseline,
    calories: 150
  }

  const result = scaleLoggedNutrition(adjusted, 2, 4)
  assert.equal(result.calories, 300)
  assert.equal(result.protein, 20.02)
})

test('invalid serving quantities are rejected', () => {
  for (const quantity of [0, -1, NaN, Infinity]) {
    assert.throws(() => scaleLoggedNutrition(baseline, 1, quantity))
  }
  assert.throws(() => scaleLoggedNutrition(baseline, 0, 2))
})
