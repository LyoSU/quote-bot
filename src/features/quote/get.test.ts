import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Api, Composer, Context } from 'grammy'
import { Types } from 'mongoose'
import type { BotContext } from '../../core/types'

vi.mock('../../db/models', () => ({ Quote: { findById: vi.fn() } }))
vi.mock('./app-link', () => ({ resolveQuoteLink: vi.fn(async () => null) }))
vi.mock('./reply-markup', () => ({ buildRatingKeyboard: vi.fn(() => undefined) }))
vi.mock('../../helpers/group-access', () => ({ isMemberOfGroup: vi.fn(async () => false) }))

import { Quote } from '../../db/models'
import { isMemberOfGroup } from '../../helpers/group-access'
import { registerGetQuote } from './get'

const quoteId = new Types.ObjectId()
const groupId = new Types.ObjectId()
const ownerId = new Types.ObjectId()

async function run(over: Partial<BotContext>): Promise<ReturnType<typeof vi.fn>> {
  const composer = new Composer<BotContext>()
  registerGetQuote(composer)
  const ctx = new Context(
    { update_id: 1, message: { message_id: 1, date: 0, chat: { id: 5, type: 'private', first_name: 'A' }, from: { id: 7, is_bot: false, first_name: 'A' }, text: `/q_${quoteId}` } },
    new Api('test:token'),
    { id: 99, username: 'testbot', first_name: 'Bot', is_bot: true } as Context['me'],
  ) as BotContext
  Object.assign(ctx, over)
  const replyWithSticker = vi.fn(async () => ({}))
  ctx.replyWithSticker = replyWithSticker as never
  await composer.middleware()(ctx, async () => {})
  return replyWithSticker
}

describe('/q_<id>', () => {
  beforeEach(() => {
    vi.mocked(Quote.findById).mockReturnValue({
      lean: async () => ({ _id: quoteId, file_id: 'sticker', group: groupId, user: ownerId }),
    } as never)
    vi.mocked(isMemberOfGroup).mockClear()
  })

  it('stays silent for someone outside the source group', async () => {
    const send = await run({})
    expect(isMemberOfGroup).toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
  })

  it('resends to the person who made the quote', async () => {
    const send = await run({ user: { _id: ownerId } as never })
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('resends inside the group it came from', async () => {
    const send = await run({ group: { _id: groupId } as never })
    expect(isMemberOfGroup).not.toHaveBeenCalled()
    expect(send).toHaveBeenCalledTimes(1)
  })
})
