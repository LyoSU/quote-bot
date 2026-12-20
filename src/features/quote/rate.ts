import { Composer, InlineKeyboard } from 'grammy'
import { Types, type PipelineStage } from 'mongoose'
import type { BotContext } from '../../core/types'
import { Quote, type QuoteDoc } from '../../db/models'
import { resolveQuoteLink } from './app-link'

// Vote entries are usually ObjectIds, but legacy data also holds raw string
// ids — compare/store defensively rather than assuming ObjectId methods exist.
type Vote = { name: string; vote: (Types.ObjectId | string)[] }

export function ensureVotes(quote: Pick<QuoteDoc, 'rate'>): Vote[] {
  const votes = quote.rate?.votes as Vote[] | undefined
  if (votes && votes.length >= 2) return votes
  return [
    { name: '👍', vote: [] },
    { name: '👎', vote: [] },
  ]
}

/**
 * Builds an aggregation-pipeline update that toggles `userId`'s vote on
 * `rateName` entirely server-side. The previous read-then-`$set` path lost one
 * of two simultaneous votes — each writer re-`$set` the whole array from its
 * own stale read, so the second write erased the first. Deriving the new arrays
 * from the live `$rate.votes` inside the update makes concurrent votes on the
 * same quote compose instead of clobber.
 *
 * Semantics: the caller is pulled from both buckets, then re-added to the
 * tapped bucket only if they weren't already in it (tap same → retract, tap
 * other → move). Vote elements are `$toString`-compared so it works whether ids were stored as ObjectIds (new) or raw
 * strings (legacy), and the array is rebuilt as exactly the two 👍/👎 buckets
 * in fixed order so missing/short legacy `rate.votes` are repaired in place
 * (matching {@link ensureVotes}). `$ifNull` guards keep the path valid when
 * `rate.votes` is absent.
 */
export function buildVoteUpdate(userId: Types.ObjectId | string, rateName: string): PipelineStage[] {
  const userIdStr = userId.toString()
  const votedUp = rateName === '👍'

  // `$rate.votes.vote` projects the buckets to `[[…👍 ids…], […👎 ids…]]`.
  const buckets = { $ifNull: ['$rate.votes.vote', []] }
  const bucketAt = (i: number): Record<string, unknown> => ({ $ifNull: [{ $arrayElemAt: [buckets, i] }, []] })
  const withoutUser = (arr: unknown): Record<string, unknown> => ({
    $filter: { input: arr, as: 'v', cond: { $ne: [{ $toString: '$$v' }, userIdStr] } },
  })
  const hasUser = (arr: unknown): Record<string, unknown> => ({
    $in: [userIdStr, { $map: { input: arr, as: 'v', in: { $toString: '$$v' } } }],
  })

  const up = bucketAt(0)
  const down = bucketAt(1)
  // Re-add the caller to the tapped bucket only when they weren't already in it.
  const newUp = {
    $concatArrays: [withoutUser(up), { $cond: [{ $and: [votedUp, { $not: [hasUser(up)] }] }, [userId], []] }],
  }
  const newDown = {
    $concatArrays: [withoutUser(down), { $cond: [{ $and: [!votedUp, { $not: [hasUser(down)] }] }, [userId], []] }],
  }

  return [
    {
      $set: {
        'rate.votes': [
          { name: '👍', vote: newUp },
          { name: '👎', vote: newDown },
        ],
        'rate.score': { $subtract: [{ $size: newUp }, { $size: newDown }] },
      },
    },
  ] as PipelineStage[]
}

/**
 * Toggles the caller's vote on a quote. Ported from the legacy handler but the
 * write is a single atomic aggregation-pipeline update ({@link buildVoteUpdate})
 * instead of a full-document `save()`/read-modify-`$set`, sidestepping Mongoose
 * VersionErrors and the lost-update race under concurrent votes on one quote.
 * The committed doc decides both the toast and the keyboard; a failed write
 * shows neither, so a vote that didn't stick never looks counted.
 */
async function handleRate(ctx: BotContext, kind: 'rate' | 'irate'): Promise<void> {
  const userId = ctx.user?._id
  if (!userId) {
    await ctx.answerCallbackQuery().catch(() => {})
    return
  }

  let filter: Record<string, unknown>
  let rateName: string

  if (kind === 'irate') {
    const id = ctx.match?.[1]
    rateName = ctx.match?.[2] ?? ''
    if (!id || !Types.ObjectId.isValid(id)) return
    filter = { _id: id }
  } else {
    rateName = ctx.match?.[1] ?? ''
    const msg = ctx.callbackQuery?.message
    const uniqueId = msg?.sticker?.file_unique_id ?? msg?.document?.file_unique_id
    if (!uniqueId) return
    filter = { file_unique_id: uniqueId }
  }

  // Only what the keyboard and app link need — never the archived payload.
  const quote = await Quote.findOneAndUpdate(filter, buildVoteUpdate(userId, rateName), {
    new: true,
    projection: { group: 1, local_id: 1, rate: 1, createdAt: 1 },
  })
    .lean<QuoteDoc>()
    .catch(() => null)

  if (!quote) {
    await ctx.answerCallbackQuery().catch(() => {})
    return
  }

  const persisted = ensureVotes(quote)
  const rated = persisted.some((r) => r.name === rateName && r.vote.some((v) => String(v) === userId.toString()))
  await ctx
    .answerCallbackQuery({ text: rated ? ctx.t('rate-vote-rated', { rateName }) : ctx.t('rate-vote-back') })
    .catch(() => {})

  const up = persisted[0]!.vote.length
  const down = persisted[1]!.vote.length

  const kb = new InlineKeyboard()
  if (kind === 'irate') {
    kb.text(`👍 ${up || ''}`.trim(), `irate:${quote._id.toString()}:👍`).text(
      `👎 ${down || ''}`.trim(),
      `irate:${quote._id.toString()}:👎`,
    )
  } else {
    kb.text(`👍 ${up || ''}`.trim(), 'rate:👍').text(`👎 ${down || ''}`.trim(), 'rate:👎')
    // The app link shares the vote row; a vote can crown the quote #1 of the
    // week, so the label is recomputed from the post-update score.
    const link = await resolveQuoteLink(ctx, quote).catch(() => undefined)
    if (link) {
      kb.url(link.label, link.url)
    } else if (!ctx.group) {
      // No group context to re-resolve from: keep whatever url button was there.
      const rows = ctx.callbackQuery?.message?.reply_markup?.inline_keyboard ?? []
      const urlButton = rows.flat().find((b): b is { text: string; url: string } => 'url' in b)
      if (urlButton) kb.url(urlButton.text, urlButton.url)
    }
  }

  await ctx.editMessageReplyMarkup({ reply_markup: kb }).catch(() => {})
}

export function registerRate(composer: Composer<BotContext>): void {
  composer.callbackQuery(/^rate:(👍|👎)$/, (ctx) => handleRate(ctx, 'rate'))
  composer.callbackQuery(/^irate:([^:]+):(👍|👎)$/, (ctx) => handleRate(ctx, 'irate'))
}
