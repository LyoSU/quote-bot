import { describe, it, expect, vi } from 'vitest'
import type { BotContext } from '../core/types'

const userRead = vi.fn()
const groupRead = vi.fn()
vi.mock('../db/models/user', () => ({
  User: { findById: () => ({ select: () => ({ lean: () => userRead() }) }) },
}))
vi.mock('../db/models/group', () => ({
  Group: { findById: () => ({ select: () => ({ lean: () => groupRead() }) }) },
}))

import { refreshSettings } from './fresh-settings'

function ctx(): BotContext {
  return {
    user: { _id: 'u', settings: { privacy: false } },
    group: { _id: 'g', settings: { archive: { storeText: true } } },
  } as unknown as BotContext
}

describe('refreshSettings', () => {
  it('applies a successful group read even when the user read fails', async () => {
    userRead.mockRejectedValueOnce(new Error('boom'))
    groupRead.mockResolvedValueOnce({ settings: { archive: { storeText: false } } })
    const c = ctx()
    const fresh = await refreshSettings(c)
    expect(c.group!.settings!.archive!.storeText).toBe(false)
    expect(fresh).toEqual({ user: false, group: true })
  })

  it('reports a failed group read so callers can be conservative', async () => {
    userRead.mockResolvedValueOnce({ settings: { privacy: true } })
    groupRead.mockRejectedValueOnce(new Error('boom'))
    const c = ctx()
    const fresh = await refreshSettings(c)
    expect(c.user!.settings!.privacy).toBe(true)
    expect(fresh).toEqual({ user: true, group: false })
  })

  it('counts a missing doc as fresh (nothing to refresh)', async () => {
    const c = { user: undefined, group: undefined } as unknown as BotContext
    expect(await refreshSettings(c)).toEqual({ user: true, group: true })
  })
})
