import { describe, it, expect, vi, beforeEach } from 'vitest'
import { Types } from 'mongoose'
import type { BotContext } from '../../core/types'
import type { RawMessage } from './assemble'

// Heavy collaborators are stubbed; the real send.ts runs so we can observe the
// reply markup that actually reaches the chat.
vi.mock('./assemble', () => ({
  assembleQuoteMessages: vi.fn(async () => ({ messages: [{ from: { id: 1, name: 'A' } }], privacy: false, privateIds: [] })),
}))
vi.mock('./persist', () => ({ persistQuote: vi.fn() }))
vi.mock('../../db/repositories/group-repository', () => ({ incrementQuoteCounter: vi.fn(async () => 5) }))
vi.mock('../../services/quote-api/client', () => ({ generateQuote: vi.fn() }))
vi.mock('../../middlewares/fresh-settings', () => ({
  refreshSettings: vi.fn(async () => ({ user: true, group: true })),
}))
vi.mock('./select', () => ({ selectSourceMessages: vi.fn(async () => ({ messages: [] })) }))

import { handleQuote, renderQuote } from './index'
import { parseQuoteArgs } from './parse-args'
import { generateQuote } from '../../services/quote-api/client'
import { incrementQuoteCounter } from '../../db/repositories/group-repository'
import { assembleQuoteMessages } from './assemble'
import { refreshSettings } from '../../middlewares/fresh-settings'
import { selectSourceMessages } from './select'
import { persistQuote } from './persist'

/** Minimal valid PNG header (signature + IHDR) with the given dimensions. */
function png(width: number, height: number): Buffer {
  const buf = Buffer.alloc(24)
  buf.writeUInt32BE(0x89504e47, 0)
  buf.writeUInt32BE(0x0d0a1a0a, 4)
  buf.writeUInt32BE(13, 8)
  buf.write('IHDR', 12)
  buf.writeUInt32BE(width, 16)
  buf.writeUInt32BE(height, 20)
  return buf
}

function groupCtx(): {
  ctx: BotContext
  replyWithSticker: ReturnType<typeof vi.fn>
  replyWithPhoto: ReturnType<typeof vi.fn>
} {
  const replyWithSticker = vi.fn(async () => ({ sticker: { file_id: 'sid', file_unique_id: 'suid' } }))
  const replyWithPhoto = vi.fn(async () => ({}))
  const ctx = {
    chat: { id: -100, type: 'supergroup' },
    from: { id: 7, language_code: 'en' },
    me: { id: 99, username: 'testbot' },
    group: { _id: new Types.ObjectId(), settings: { rate: true } },
    user: undefined,
    t: (k: string) => k,
    logger: { debug: vi.fn(), warn: vi.fn() },
    api: {},
    replyWithSticker,
    replyWithPhoto,
    replyWithDocument: vi.fn(async () => ({})),
  } as unknown as BotContext
  return { ctx, replyWithSticker, replyWithPhoto }
}

const sources = [{ message_id: 1 } as unknown as RawMessage]

describe('renderQuote reply markup', () => {
  beforeEach(() => {
    vi.mocked(incrementQuoteCounter).mockClear()
  })

  it('attaches rate/deep-link buttons to a sticker quote in a group', async () => {
    const { ctx, replyWithSticker } = groupCtx()
    vi.mocked(generateQuote).mockResolvedValue({ image: Buffer.from('webp'), quoteType: 'quote' } as never)

    await renderQuote(ctx, sources, parseQuoteArgs(''), { isGuest: false, replyToId: 1 })

    expect(replyWithSticker).toHaveBeenCalledTimes(1)
    expect(replyWithSticker.mock.calls[0]![1].reply_markup).toBeDefined()
    expect(incrementQuoteCounter).toHaveBeenCalledTimes(1)
  })

  it('sends an image quote (/q i) with no buttons and mints no local id', async () => {
    const { ctx, replyWithPhoto } = groupCtx()
    vi.mocked(generateQuote).mockResolvedValue({ image: png(614, 900), quoteType: 'image' } as never)

    await renderQuote(ctx, sources, parseQuoteArgs('img'), { isGuest: false, replyToId: 1 })

    expect(replyWithPhoto).toHaveBeenCalledTimes(1)
    // Dead 👍/👎 + "Open in app" buttons on a non-persisted render were the bug.
    expect(replyWithPhoto.mock.calls[0]![1].reply_markup).toBeUndefined()
    // No dangling local_id: the per-group counter isn't bumped for non-sticker output.
    expect(incrementQuoteCounter).not.toHaveBeenCalled()
  })
})

describe('renderQuote default format', () => {
  it("ignores the caller's personal format in a group that has none set", async () => {
    const { ctx, replyWithSticker, replyWithPhoto } = groupCtx()
    ctx.user = { settings: { quote: { format: 'image' } } } as never
    vi.mocked(generateQuote).mockResolvedValue({ image: Buffer.from('webp'), quoteType: 'quote' } as never)

    await renderQuote(ctx, sources, parseQuoteArgs(''), { isGuest: false, replyToId: 1 })

    expect(vi.mocked(generateQuote).mock.calls.at(-1)![0].type).toBe('quote')
    expect(replyWithSticker).toHaveBeenCalledTimes(1)
    expect(replyWithPhoto).not.toHaveBeenCalled()
  })

  it("applies the group's own format", async () => {
    const { ctx, replyWithPhoto } = groupCtx()
    ctx.group!.settings!.quote = { format: 'image' } as never
    vi.mocked(generateQuote).mockResolvedValue({ image: png(614, 900), quoteType: 'image' } as never)

    await renderQuote(ctx, sources, parseQuoteArgs(''), { isGuest: false, replyToId: 1 })

    expect(vi.mocked(generateQuote).mock.calls.at(-1)![0].type).toBe('image')
    expect(replyWithPhoto).toHaveBeenCalledTimes(1)
  })
})

describe('renderQuote original author role lookup', () => {
  it.each([
    { status: 'creator', custom_title: 'Owner', expected: 'Owner' },
    { status: 'administrator', custom_title: 'Admin', expected: 'Admin' },
    { status: 'member', tag: 'Member role', expected: 'Member role' },
    { status: 'restricted', is_member: true, tag: 'Restricted role', expected: 'Restricted role' },
    { status: 'restricted', is_member: false, tag: 'Old role', expected: undefined },
    { status: 'left', expected: undefined },
    { status: 'kicked', expected: undefined },
    { status: 'administrator', expected: undefined },
  ])('reads author role for $status and caches it within the quote', async ({ expected, ...member }) => {
    const { ctx } = groupCtx()
    const getChatMember = vi.fn(async () => member)
    ctx.api.getChatMember = getChatMember as never
    vi.mocked(generateQuote).mockResolvedValue({ image: Buffer.from('webp'), quoteType: 'quote' } as never)
    await renderQuote(ctx, sources, parseQuoteArgs(''), { isGuest: false, replyToId: 1 })
    const deps = vi.mocked(assembleQuoteMessages).mock.calls.at(-1)![1]
    expect(await deps.getAuthorTag(2)).toBe(expected)
    expect(await deps.getAuthorTag(2)).toBe(expected)
    expect(getChatMember).toHaveBeenCalledExactlyOnceWith(-100, 2)
  })

  it('returns no role when Telegram cannot resolve the author', async () => {
    const { ctx } = groupCtx()
    const getChatMember = vi.fn(async () => { throw new Error('Not found') })
    ctx.api.getChatMember = getChatMember as never
    vi.mocked(generateQuote).mockResolvedValue({ image: Buffer.from('webp'), quoteType: 'quote' } as never)
    await renderQuote(ctx, sources, parseQuoteArgs(''), { isGuest: false, replyToId: 1 })
    const deps = vi.mocked(assembleQuoteMessages).mock.calls.at(-1)![1]
    expect(await deps.getAuthorTag(2)).toBeUndefined()
    expect(await deps.getAuthorTag(2)).toBeUndefined()
    expect(getChatMember).toHaveBeenCalledTimes(1)
  })
})

describe('renderQuote tall-quote fallback (B5)', () => {
  beforeEach(() => {
    vi.mocked(incrementQuoteCounter).mockClear()
  })

  it('sends a >2048px quote (png fallback) as a photo, not a sticker, without buttons or persistence', async () => {
    const { ctx, replyWithSticker, replyWithPhoto } = groupCtx()
    vi.mocked(generateQuote).mockResolvedValue({ image: png(1024, 4200), quoteType: 'png' } as never)

    await renderQuote(ctx, sources, parseQuoteArgs(''), { isGuest: false, replyToId: 1 })

    expect(replyWithSticker).not.toHaveBeenCalled()
    expect(replyWithPhoto).toHaveBeenCalledTimes(1)
    expect(replyWithPhoto.mock.calls[0]![1].reply_markup).toBeUndefined()
  })

  it('sends it as a document when the png also exceeds photo dimension limits', async () => {
    const { ctx, replyWithSticker, replyWithPhoto } = groupCtx()
    vi.mocked(generateQuote).mockResolvedValue({ image: png(1024, 30_000), quoteType: 'png' } as never)

    await renderQuote(ctx, sources, parseQuoteArgs(''), { isGuest: false, replyToId: 1 })

    expect(replyWithSticker).not.toHaveBeenCalled()
    expect(replyWithPhoto).not.toHaveBeenCalled()
    expect(ctx.replyWithDocument).toHaveBeenCalledTimes(1)
  })
})

describe('renderQuote settings resolution', () => {
  beforeEach(() => {
    vi.mocked(generateQuote).mockResolvedValue({ image: Buffer.from('webp'), quoteType: 'quote' } as never)
  })

  it('re-reads settings before rendering', async () => {
    const { ctx } = groupCtx()
    vi.mocked(refreshSettings).mockClear()
    await renderQuote(ctx, sources, parseQuoteArgs(''), { isGuest: false, replyToId: 1 })
    expect(refreshSettings).toHaveBeenCalledWith(ctx)
  })

  it("doesn't archive text when the group's settings couldn't be re-read", async () => {
    const { ctx } = groupCtx()
    vi.mocked(persistQuote).mockClear()
    vi.mocked(refreshSettings).mockResolvedValueOnce({ user: true, group: false })
    await renderQuote(ctx, sources, parseQuoteArgs(''), { isGuest: false, replyToId: 1 })
    expect(vi.mocked(persistQuote).mock.calls.at(-1)![0].storeText).toBe(false)
  })

  it("falls back to the caller's content flags when the group set none", async () => {
    const { ctx } = groupCtx()
    ctx.user = { settings: { quote: { media: true } } } as never
    await renderQuote(ctx, sources, parseQuoteArgs(''), { isGuest: false, replyToId: 1 })
    expect(vi.mocked(assembleQuoteMessages).mock.calls.at(-1)![1].forceMedia).toBe(true)
  })

  it("lets a group's explicit off beat the caller's on", async () => {
    const { ctx } = groupCtx()
    ctx.group!.settings!.quote = { media: false } as never
    ctx.user = { settings: { quote: { media: true } } } as never
    await renderQuote(ctx, sources, parseQuoteArgs(''), { isGuest: false, replyToId: 1 })
    expect(vi.mocked(assembleQuoteMessages).mock.calls.at(-1)![1].forceMedia).toBe(false)
  })
})

describe('handleQuote reply block', () => {
  function commandCtx(text: string, chatId: number): BotContext {
    const { ctx } = groupCtx()
    const message = {
      message_id: 2,
      text,
      chat: { id: chatId, type: 'supergroup' },
      reply_to_message: { message_id: 1, text: 'x', from: { id: 3, first_name: 'X' } },
    }
    Object.assign(ctx, { chat: message.chat, message, reply: vi.fn(async () => ({})) })
    return ctx
  }

  it('fetches the quoted message\'s own reply when the setting shows it', async () => {
    // The setting turns the reply block on in assemble, but without the
    // server-side graft the quoted message has no reply linkage to show.
    const ctx = commandCtx('/q', -201)
    ctx.group!.settings!.quote = { showReply: true } as never
    await handleQuote(ctx)
    expect(vi.mocked(selectSourceMessages).mock.calls.at(-1)![0].needReply).toBe(true)
  })

  it('fetches it for the r flag', async () => {
    await handleQuote(commandCtx('/q r', -202))
    expect(vi.mocked(selectSourceMessages).mock.calls.at(-1)![0].needReply).toBe(true)
  })

  it("doesn't fetch it when neither asks", async () => {
    await handleQuote(commandCtx('/q', -203))
    expect(vi.mocked(selectSourceMessages).mock.calls.at(-1)![0].needReply).toBe(false)
  })
})

describe('handleQuote in a business chat', () => {
  // A business chat and the bot's own DM with that user share one chat id.
  const chat = { id: 4242, type: 'private' }

  function dmCtx(message: Record<string, unknown>): BotContext {
    const { ctx } = groupCtx()
    Object.assign(ctx, { chat, message: { chat, ...message }, group: undefined, reply: vi.fn(async () => ({})) })
    return ctx
  }

  it("uses only the embedded messages and leaves the DM's pending batch alone", async () => {
    // A forward in the bot DM opens a pending batch for this chat id…
    await handleQuote(dmCtx({ message_id: 1, text: 'fwd', forward_origin: { type: 'hidden_user', sender_user_name: 'Z', date: 0 } }))

    const { ctx } = groupCtx()
    const businessMessage = {
      message_id: 9,
      text: '/q 5',
      chat,
      business_connection_id: 'bc1',
      reply_to_message: { message_id: 8, text: 'x', from: { id: 3, first_name: 'X' } },
    }
    Object.assign(ctx, { chat, group: undefined, businessMessage, reply: vi.fn(async () => ({})) })
    vi.mocked(selectSourceMessages).mockClear()
    await handleQuote(ctx)

    // …which the business `/q` must neither flush nor be swallowed by.
    expect(selectSourceMessages).toHaveBeenCalledTimes(1)
    expect(vi.mocked(selectSourceMessages).mock.calls[0]![0].isBusiness).toBe(true)

    // Flush the DM batch so it can't leak into other tests.
    await handleQuote(dmCtx({ message_id: 2, text: '/q' }))
  })
})

describe('handleQuote PM album rate limiting', () => {
  it('charges a 10-photo album once, not once per part', async () => {
    vi.useFakeTimers()
    try {
      const { ctx: base } = groupCtx()
      const chat = { id: 777_001, type: 'private' }
      const reply = vi.fn(async () => ({}))
      vi.mocked(generateQuote).mockResolvedValue({ image: Buffer.from('webp'), quoteType: 'quote' } as never)
      vi.mocked(assembleQuoteMessages).mockClear()
      for (let id = 1; id <= 10; id++) {
        const message = { message_id: id, chat, media_group_id: 'alb', photo: [{ file_id: `p${id}` }] }
        await handleQuote(Object.assign(Object.create(base) as BotContext, {
          chat, from: { id: 777_001 }, group: undefined, message, reply,
        }))
      }
      await vi.advanceTimersByTimeAsync(700)
      expect(reply).not.toHaveBeenCalled() // no "slow down" notice
      expect(vi.mocked(assembleQuoteMessages).mock.calls.at(-1)![0]).toHaveLength(10)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('renderQuote with protected content', () => {
  const protectedSources = [{ message_id: 1, has_protected_content: true } as unknown as RawMessage]

  it('keeps the sticker protected and out of the archive', async () => {
    const { ctx, replyWithSticker } = groupCtx()
    vi.mocked(generateQuote).mockResolvedValue({ image: Buffer.from('webp'), quoteType: 'quote' } as never)
    vi.mocked(incrementQuoteCounter).mockClear()
    vi.mocked(persistQuote).mockClear()

    await renderQuote(ctx, protectedSources, parseQuoteArgs('rate'), { isGuest: false, replyToId: 1 })

    expect(replyWithSticker).toHaveBeenCalledTimes(1)
    const opts = replyWithSticker.mock.calls[0]![1]
    expect(opts.protect_content).toBe(true)
    expect(opts.reply_markup).toBeUndefined() // no rating, no deep link to an unarchived quote
    expect(incrementQuoteCounter).not.toHaveBeenCalled()
    expect(persistQuote).not.toHaveBeenCalled()
  })

  it('declines in guest mode, where the protection cannot be kept', async () => {
    const { ctx } = groupCtx()
    const answerGuestQuery = vi.fn(async () => true)
    Object.assign(ctx, { group: undefined, chat: undefined, guestMessage: { message_id: 3, chat: { id: 5 } }, answerGuestQuery })
    vi.mocked(generateQuote).mockClear()

    await renderQuote(ctx, protectedSources, parseQuoteArgs(''), { isGuest: true })

    expect(generateQuote).not.toHaveBeenCalled()
    expect(answerGuestQuery).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(answerGuestQuery.mock.calls[0])).toContain('quote-errors-protected_content')
  })
})
