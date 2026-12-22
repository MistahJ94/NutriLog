// Offline writes use type/timestamp; server writes use entry_type/consumed_at.
// Normalize both so Tracker date filtering never loses an otherwise valid log.
export const normalizeLogWriteResponse = (saved, draft) => ({
  ...draft,
  id: saved.id ?? draft.id,
  type: saved.entry_type ?? saved.type ?? draft.type,
  name: saved.name ?? draft.name,
  calories: Number(saved.calories ?? draft.calories ?? 0),
  protein: Number(saved.protein ?? draft.protein ?? 0),
  carbs: Number(saved.carbs ?? draft.carbs ?? 0),
  fat: Number(saved.fat ?? draft.fat ?? 0),
  fiber: Number(saved.fiber ?? draft.fiber ?? 0),
  foods: Array.isArray(saved.foods) ? saved.foods : draft.foods,
  quantity: Number(saved.quantity ?? draft.quantity ?? 1),
  timestamp: saved.consumed_at ?? saved.timestamp ?? draft.timestamp,
  updatedAt: saved.updated_at ?? saved.updatedAt ?? draft.updatedAt,
})
