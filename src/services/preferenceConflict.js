// Compare server-backed layout preferences without touching appearance or planned meals.
const layoutFields = ['template', 'columns', 'cards', 'order', 'timeZone']

const snapshot = preferences => ({
  trackerLayout: Object.fromEntries(
    layoutFields.map(key => [key, preferences?.trackerLayout?.[key] ?? null])
  ),
  tabOrder: preferences?.tabOrder ?? []
})

const normalize = value => {
  if (Array.isArray(value)) return value.map(normalize)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value).sort().map(key => [key, normalize(value[key])])
    )
  }
  return value
}

const equal = (a, b) =>
  JSON.stringify(normalize(a)) === JSON.stringify(normalize(b))

export const assessPreferenceConflict = (baseline, remote, local) => {
  if (!baseline || !remote || !local) {
    return { action: 'review', reason: 'Missing confirmed preference snapshot' }
  }

  const before = snapshot(baseline)
  const server = snapshot(remote)
  const pending = snapshot(local)

  if (equal(server, before)) {
    return { action: 'retry', reason: 'Server layout unchanged' }
  }

  if (equal(server, pending)) {
    return { action: 'already-saved', reason: 'Server matches pending layout' }
  }

  return { action: 'review', reason: 'Server layout changed independently' }
}
