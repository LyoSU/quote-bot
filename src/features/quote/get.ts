import { Composer } from 'grammy'
import { Types } from 'mongoose'
import type { BotContext } from '../../core/types'
import { Quote, type QuoteDoc } from '../../db/models'
import { resolveQuoteLink } from './app-link'
import { buildRatingKeyboard } from './reply-markup'
import { isMemberOfGroup } from '../../helpers/group-access'

/** `/q_<id>` — resends a stored quote by its Mongo id with fresh rating buttons. */
export function registerGetQuote(composer: Composer<BotContext>): void {
  composer.hears(/^\/q_(\S+)/, async (ctx) => {
    const raw = ctx.match[1]?.split('@')[0]
    if (!raw || !Types.ObjectId.isValid(raw)) return

    const quote = await Quote.findById(raw).lean<QuoteDoc>().catch(() => null)
    if (!quote?.file_id) return
    // Only for those who could see it anyway: whoever made it, or a current
    // member of the group it came from. Anyone else gets silence.
    const isQuoter = ctx.user && quote.user && String(quote.user) === String(ctx.user._id)
    if (!isQuoter) {
      if (!quote.group || !ctx.from) return
      const inSourceGroup = ctx.group && String(ctx.group._id) === String(quote.group)
      if (!inSourceGroup && !(await isMemberOfGroup(ctx.api, quote.group, ctx.from.id))) return
    }

    const deepLinkRow = await resolveQuoteLink(ctx, quote)
    const kb = buildRatingKeyboard(quote, deepLinkRow)

    // Stored quotes are always stickers (persist runs only for the sticker
    // render path), so resend as a sticker — that's what the `rate:` handler
    // looks up by `message.sticker.file_unique_id`.
    const messageId = ctx.message?.message_id
    await ctx.replyWithSticker(quote.file_id, {
      reply_markup: kb,
      ...(messageId ? { reply_parameters: { message_id: messageId, allow_sending_without_reply: true } } : {}),
    })
  })
}
