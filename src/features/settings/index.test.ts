import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../db/repositories/user-repository', () => ({ updateUserSettings: vi.fn(async () => {}) }))
vi.mock('../../db/repositories/group-repository', () => ({ updateGroupSettings: vi.fn(async () => {}) }))
vi.mock('../../middlewares/fresh-settings', () => ({ freshSettings: (_ctx: unknown, next: () => Promise<void>) => next() }))
vi.mock('../../helpers/ephemeral', () => ({ replyPrivately: vi.fn(async () => {}) }))
import { updateUserSettings } from '../../db/repositories/user-repository'
import type { BotContext } from '../../core/types'
import { settingsFeature } from './index'

async function send(text: string): Promise<void> {
  const message = { message_id: 1, date: 0, chat: { id: 1, type: 'private' }, from: { id: 1 }, text }
  const ctx = {
    update: { update_id: 1, message },
    message,
    msg: message,
    chat: message.chat,
    from: message.from,
    me: { username: 'QuotLyBot' },
    user: { _id: 'u1', telegram_id: 1, settings: {} },
    t: (k: string) => k,
  } as unknown as BotContext
  await settingsFeature.middleware()(ctx, async () => {})
}

describe('regex-routed settings commands', () => {
  beforeEach(() => vi.clearAllMocks())

  it('ignore a command addressed to another bot', async () => {
    await send('/qcolor@OtherBot red')
    await send('/hidden@OtherBot')
    expect(updateUserSettings).not.toHaveBeenCalled()
  })

  it('still run bare or addressed to this bot (case-insensitively)', async () => {
    await send('/qcolor red')
    await send('/qcolor@quotlybot red')
    await send('/hidden')
    expect(updateUserSettings).toHaveBeenCalledTimes(3)
  })
})
