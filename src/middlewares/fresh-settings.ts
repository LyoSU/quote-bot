import type { NextFunction } from 'grammy'
import type { BotContext } from '../core/types'
import { logger } from '../core/logger'
import { User } from '../db/models/user'
import { Group } from '../db/models/group'

const log = logger.child({ module: 'fresh-settings' })

/**
 * Re-reads `settings` for the update's user and group straight from Mongo.
 *
 * The repositories cache User/Group docs for up to a minute and keep them
 * fresh by deleting on their own writes — but the Mini App writes the same
 * docs directly, so after a change there the cached copy is stale. Call this
 * before anything that reads or toggles settings (rendering a quote, the
 * settings menu): a change made in the app then applies to the very next
 * quote. Two indexed `_id` lookups, run only on those paths, not on every
 * update.
 *
 * The fresh value is written into the cached doc in place, so later updates
 * see it too. The two reads are independent: on a DB error that doc keeps its
 * cached copy (a stale look beats a failed quote), and the result says which
 * docs are authoritative so a caller can be conservative about the rest.
 */
export async function refreshSettings(ctx: BotContext): Promise<{ user: boolean; group: boolean }> {
  const { user, group } = ctx
  const [u, g] = await Promise.allSettled([
    user ? User.findById(user._id).select({ settings: 1 }).lean<{ settings?: typeof user.settings }>() : null,
    group ? Group.findById(group._id).select({ settings: 1 }).lean<{ settings?: typeof group.settings }>() : null,
  ])
  if (user && u.status === 'fulfilled' && u.value?.settings) user.settings = u.value.settings
  if (group && g.status === 'fulfilled' && g.value?.settings) group.settings = g.value.settings
  for (const r of [u, g]) {
    if (r.status === 'rejected') log.warn({ err: r.reason }, 'settings refresh failed, using cached copy')
  }
  return { user: u.status === 'fulfilled', group: g.status === 'fulfilled' }
}

/** Route-level form of {@link refreshSettings} for handlers that read settings. */
export async function freshSettings(ctx: BotContext, next: NextFunction): Promise<void> {
  await refreshSettings(ctx)
  await next()
}
