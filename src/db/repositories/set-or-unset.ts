/**
 * Splits profile fields into `$set` and `$unset`. Mongoose strips `undefined`
 * from `$set`, so a value Telegram stopped sending (a removed username or
 * surname) would otherwise never clear in the DB.
 */
export function setOrUnset(fields: Record<string, unknown>): { $set: Record<string, unknown>; $unset?: Record<string, 1> } {
  const $set: Record<string, unknown> = {}
  const $unset: Record<string, 1> = {}
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined) $unset[k] = 1
    else $set[k] = v
  }
  // An empty `$unset` is a Mongo error, so it's only present when needed.
  return Object.keys($unset).length > 0 ? { $set, $unset } : { $set }
}
