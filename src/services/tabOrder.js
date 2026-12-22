export const normalizeTabOrder = (order, defaults, isAdmin = false) => {
  const available = isAdmin ? [...defaults, "admin"] : [...defaults]
  const valid = [...new Set((Array.isArray(order) ? order : []).filter(tab => available.includes(tab)))]
  return [...valid, ...available.filter(tab => !valid.includes(tab))]
}
