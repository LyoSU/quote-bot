import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../db/repositories/user-repository', () => ({ updateUserSettings: vi.fn(async () => {}) }))
vi.mock('../../db/repositories/group-repository', () => ({ updateGroupSettings: vi.fn(async () => {}) }))
vi.mock('../../middlewares/fresh-settings', () => ({ freshSettings: (_ctx: unknown, next: () => Promise<void>) => next() }))
vi.mock('../../helpers/ephemeral', () => ({ replyPrivately: vi.fn(async () => {}) }))
vi.mock('../../db/models', () => ({ Quote: { findOne: vi.fn(), updateOne: vi.fn(async () => ({})) } }))
import { Quote } from '../../db/models'
import { updateUserSettings } from '../../db/repositories/user-repository'
import { replyPrivately } from '../../helpers/ephemeral'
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

describe('/qforget', () => {
  const quoterId = 'quoter'

  async function forget(opts: { userId: string; status?: string; authors?: { telegram_id: number }[] }): Promise<void> {
    vi.mocked(Quote.findOne).mockReturnValue({
      select: () => ({ lean: async () => ({ _id: 'q', payload: {}, authors: opts.authors ?? [], user: quoterId }) }),
    } as never)
    const message = {
      message_id: 1, date: 0, chat: { id: -100, type: 'supergroup' }, from: { id: 5 }, text: '/qforget 7',
      entities: [{ type: 'bot_command', offset: 0, length: 8 }],
    }
    const ctx = {
      update: { update_id: 1, message }, message, msg: message, chat: message.chat, from: message.from,
      me: { username: 'QuotLyBot' },
      user: { _id: opts.userId, telegram_id: 5, settings: {} },
      group: { _id: 'g' },
      t: (k: string) => k,
      getChatMember: async () => ({ status: opts.status ?? 'member' }),
    } as unknown as BotContext
    await settingsFeature.middleware()(ctx, async () => {})
  }

  beforeEach(() => vi.clearAllMocks())

  it('lets the author forget it', async () => {
    await forget({ userId: 'x', authors: [{ telegram_id: 5 }] })
    expect(Quote.updateOne).toHaveBeenCalledTimes(1)
  })

  it('lets whoever made the quote forget it (a /privacy author has no record to match)', async () => {
    await forget({ userId: quoterId })
    expect(Quote.updateOne).toHaveBeenCalledTimes(1)
  })

  it('lets a group admin forget it', async () => {
    await forget({ userId: 'x', status: 'administrator' })
    expect(Quote.updateOne).toHaveBeenCalledTimes(1)
  })

  it('refuses anyone else', async () => {
    await forget({ userId: 'x' })
    expect(Quote.updateOne).not.toHaveBeenCalled()
    expect(vi.mocked(replyPrivately).mock.calls[0]?.[1]).toBe('qforget-not_author')
  })
})
