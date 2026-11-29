import { randomUUID } from 'node:crypto'
import { Composer, InlineKeyboard } from 'grammy'
import type { BotContext } from '../../core/types'
import { config } from '../../config/env'
import { redactSecrets } from '../../core/redact'
import { logger } from '../../core/logger'
import { addressedToMe } from '../../middlewares/guards'

/** Donation tiers, in Telegram Stars (XTR). */
const STAR_AMOUNTS = [50, 250, 500, 1000, 1500, 2500] as const

export const paymentsFeature = new Composer<BotContext>()
const log = logger.child({ module: 'payments' })

// /donate — one Stars invoice link per tier, laid out two per row.
paymentsFeature.command('donate', async (ctx) => {
  const links = await Promise.all(
    STAR_AMOUNTS.map((amount) =>
      ctx.api.createInvoiceLink(
        ctx.t('donate-title', { botUsername: ctx.me.username }),
        ctx.t('donate-description'),
        randomUUID(),
        '', // Stars (XTR) require an empty provider token.
        'XTR',
        [{ label: 'Stars', amount }],
      ),
    ),
  )

  const kb = new InlineKeyboard()
  links.forEach((url, i) => {
    kb.url(`${STAR_AMOUNTS[i]} ⭐`, url)
    if (i % 2 === 1) kb.row()
  })

  await ctx.reply(ctx.t('donate-info'), {
    parse_mode: 'HTML',
    link_preview_options: { is_disabled: true },
    reply_markup: kb,
  })
})

// Stars checkout must always be approved (no inventory to reconcile).
paymentsFeature.on('pre_checkout_query', (ctx) => {
  void ctx.answerPreCheckoutQuery(true).catch(() => {})
})

paymentsFeature.on('message:successful_payment', async (ctx) => {
  // The one durable record of a charge (refunds need its id).
  const paid = ctx.message.successful_payment
  log.info(
    { userId: ctx.from?.id, amount: paid.total_amount, currency: paid.currency, chargeId: paid.telegram_payment_charge_id },
    'Payment received',
  )
  await ctx.reply(ctx.t('donate-successful'), { parse_mode: 'HTML' }).catch(() => {})

  // Surface the charge id to the owner so /refund is copy-pasteable; the
  // charge id is otherwise never persisted. Fire-and-forget — a failed
  // admin ping must not break the payer's flow.
  if (config.ADMIN_ID && ctx.from) {
    const payment = ctx.message.successful_payment
    const userId = ctx.from.id
    void ctx.api
      .sendMessage(
        config.ADMIN_ID,
        `New payment from ${userId}: ${payment.total_amount} ${payment.currency}\n` +
          `<code>/refund ${userId} ${payment.telegram_payment_charge_id}</code>`,
        { parse_mode: 'HTML' },
      )
      .catch(() => {})
  }
})

// /refund <userId> <telegram_payment_charge_id> — owner only.
paymentsFeature.hears(/^\/refund(?:@\S+)?\s+(\d+)\s+(\S+)/, addressedToMe, async (ctx) => {
  if (!config.ADMIN_ID || ctx.from?.id !== config.ADMIN_ID) return
  const userId = Number(ctx.match?.[1])
  const chargeId = ctx.match?.[2]
  if (!Number.isFinite(userId) || !chargeId) return
  // Kept apart from the reply: a failed confirmation must not read as a failed refund.
  let result: string
  try {
    await ctx.api.refundStarPayment(userId, chargeId)
    log.info({ userId, chargeId }, 'Payment refunded')
    result = `Refund success: ${userId} ${chargeId}`
  } catch (err) {
    result = `Refund error: ${redactSecrets(err instanceof Error ? err.message : String(err))}`
  }
  await ctx.reply(result).catch(() => {})
})
