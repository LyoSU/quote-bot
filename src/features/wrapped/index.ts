import { Composer, InlineKeyboard, InputFile } from 'grammy'
import { config } from '../../config/env'
import { logger } from '../../core/logger'
import type { BotContext } from '../../core/types'
import { deepLink } from '../../helpers/deep-link'
import { onlyGroup } from '../../middlewares/guards'
import { fetchMuseumPoster } from '../../services/wrapped/client'

const log = logger.child({ module: 'wrapped' })

/** The year the builder covers (quote-api/wrapped). */
const YEAR = 2026

/** Chats with a build in flight: a second /wrapped meanwhile is dropped, not queued. */
const building = new Set<number>()

/**
 * `/wrapped` — the chat's year as a museum. The bot only posts the entrance: a poster
 * with a button into the web app, where the museum itself plays and where membership
 * is checked. The builder is a separate internal service; without WRAPPED_API_URI the
 * command stays silent.
 */
export const wrappedFeature = new Composer<BotContext>()

wrappedFeature.command('wrapped', onlyGroup, (ctx) => {
  const botUsername = ctx.me?.username
  const chatId = ctx.chat.id
  if (!config.WRAPPED_API_URI || !ctx.group || !botUsername || building.has(chatId)) return

  building.add(chatId)
  const link = deepLink.forWrapped(botUsername, ctx.group._id.toString())
  // A build takes up to a minute and `sequentialize` holds the chat's queue while a
  // handler runs, so the wait happens after this handler has returned.
  void postMuseum(ctx, chatId, link)
    .catch((err: unknown) => log.warn({ err, chatId }, 'museum not delivered'))
    .finally(() => building.delete(chatId))
})

export async function postMuseum(ctx: BotContext, chatId: number, link: string, fetchPoster = fetchMuseumPoster): Promise<void> {
  const messageId = ctx.message?.message_id
  const replyTo = messageId ? { reply_parameters: { message_id: messageId, allow_sending_without_reply: true } } : {}

  const notice = await ctx.reply(ctx.t('wrapped-building'), replyTo).catch(() => null)
  const museum = await fetchPoster(chatId)
  if (notice) await ctx.api.deleteMessage(chatId, notice.message_id).catch(() => undefined)

  if (museum.status !== 'ready') {
    await ctx.reply(ctx.t(museum.status === 'too_little' ? 'wrapped-too_little' : 'wrapped-later'), replyTo)
    return
  }
  await ctx.replyWithPhoto(new InputFile(museum.poster, 'museum.jpg'), {
    // As text: Fluent would group a number's digits ("2 026").
    caption: ctx.t('wrapped-caption', { year: String(YEAR) }),
    parse_mode: 'HTML',
    reply_markup: new InlineKeyboard().url(ctx.t('wrapped-open'), link),
    ...replyTo,
  })
}
