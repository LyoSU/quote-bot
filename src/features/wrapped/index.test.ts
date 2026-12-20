import { describe, expect, it, vi } from 'vitest'

vi.mock('../../config/env', () => ({ config: { WRAPPED_API_URI: 'http://wrapped:4890', MINI_APP_SHORT_NAME: 'app' } }))
vi.mock('../../core/logger', () => ({ logger: { child: () => ({ warn: vi.fn() }) } }))
import type { BotContext } from '../../core/types'
import type { MuseumPoster } from '../../services/wrapped/client'
import { postMuseum } from './index'

const LINK = 'https://t.me/bot/app?startapp=wrapped_507f1f77bcf86cd799439011'

function fakeCtx() {
  const reply = vi.fn(async () => ({ message_id: 77 }))
  const replyWithPhoto = vi.fn(async () => ({ message_id: 78 }))
  const deleteMessage = vi.fn(async () => true)
  const ctx = {
    message: { message_id: 5 },
    t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key}:${JSON.stringify(vars)}` : key),
    reply,
    replyWithPhoto,
    api: { deleteMessage },
  } as unknown as BotContext
  return { ctx, reply, replyWithPhoto, deleteMessage }
}

const poster = (result: MuseumPoster) => vi.fn(async () => result)

describe('postMuseum', () => {
  it('posts the poster with a button into the web app and removes the notice', async () => {
    const { ctx, reply, replyWithPhoto, deleteMessage } = fakeCtx()

    await postMuseum(ctx, -100123, LINK, poster({ status: 'ready', poster: new Uint8Array([1]) }))

    expect(reply).toHaveBeenCalledTimes(1)
    expect(reply.mock.calls[0]).toEqual(['wrapped-building', { reply_parameters: { message_id: 5, allow_sending_without_reply: true } }])
    expect(deleteMessage).toHaveBeenCalledWith(-100123, 77)
    const [, extra] = replyWithPhoto.mock.calls[0] as unknown as [unknown, { caption: string; reply_markup: { inline_keyboard: { text: string; url: string }[][] } }]
    expect(extra.caption).toBe('wrapped-caption:{"year":"2026"}')
    expect(extra.reply_markup.inline_keyboard).toEqual([[{ text: 'wrapped-open', url: LINK }]])
  })

  it('posts the button as text when the chat takes no photos', async () => {
    const { ctx, reply, replyWithPhoto, deleteMessage } = fakeCtx()
    replyWithPhoto.mockRejectedValueOnce(new Error('not enough rights to send photos'))

    await postMuseum(ctx, -100123, LINK, poster({ status: 'ready', poster: new Uint8Array([1]) }))

    const [text, extra] = reply.mock.calls[1] as unknown as [string, { reply_markup: { inline_keyboard: { url: string }[][] } }]
    expect(text).toBe('wrapped-caption:{"year":"2026"}')
    expect(extra.reply_markup.inline_keyboard[0]?.[0]?.url).toBe(LINK)
    expect(deleteMessage).toHaveBeenCalledWith(-100123, 77)
  })

  it('says so when the chat has too few quotes', async () => {
    const { ctx, reply, replyWithPhoto } = fakeCtx()
    await postMuseum(ctx, -100123, LINK, poster({ status: 'too_little' }))
    expect(reply.mock.calls.map((c) => (c as unknown[])[0])).toEqual(['wrapped-building', 'wrapped-too_little'])
    expect(replyWithPhoto).not.toHaveBeenCalled()
  })

  it('asks to come back later when the builder cannot help now', async () => {
    const { ctx, reply, deleteMessage } = fakeCtx()
    await postMuseum(ctx, -100123, LINK, poster({ status: 'unavailable' }))
    expect(reply.mock.calls.map((c) => (c as unknown[])[0])).toEqual(['wrapped-building', 'wrapped-later'])
    expect(deleteMessage).toHaveBeenCalledWith(-100123, 77)
  })
})
