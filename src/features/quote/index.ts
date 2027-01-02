import { Composer } from 'grammy'
import { Types } from 'mongoose'
import { config } from '../../config/env'
import type { BotContext } from '../../core/types'
import { createAsrClient } from '../../services/asr/client'
import { GroupMember, User } from '../../db/models'
import { incrementQuoteCounter } from '../../db/repositories/group-repository'
import { botApi } from '../../services/bot-api'
import { sendGramadsAd, shouldShowAds } from '../../services/gramads'
import { generateQuote } from '../../services/quote-api/client'
import { deepLink } from '../../helpers/deep-link'
import { assembleQuoteMessages, type AssembleDeps, type RawMessage } from './assemble'
import { handleQuoteError, replyHtml } from './errors'
import { bareMentionArgs } from './mention'
import { isOwnMessage } from './own-message'
import { authorStyle, quoteStyle } from './styles'
import { parseQuoteArgs } from './parse-args'
import type { BotApiQuote } from './rich'
import { pmBatcher } from './pm-batch'
import { checkQuoteRate } from './rate-limit'
import { persistQuote, type QuotePayload } from './persist'
import {
  resolveBackgroundColor,
  resolveDelivery,
  resolveEmojiBrand,
  resolveRenderSpec,
  resolveStickerEmojis,
  type PartialQuoteMode,
} from './render'
import { buildQuoteReplyMarkup } from './reply-markup'
import { selectSourceMessages } from './select'
import { sendQuote } from './send'
import { labelsFromTranslator } from './labels'
import { dedupeTopics } from './topics'
import { resolveSenderColors } from './sender-colors'
import { resolveSenderPhoto } from './sender-photo'
import type { Sender } from './sender'
import { registerGetQuote } from './get'
import { registerRate } from './rate'
import { addTranscripts, downloadTelegramFile } from './transcribe'

const transcribe = config.ASR_API_URI
  ? createAsrClient({ uri: config.ASR_API_URI, key: config.ASR_API_KEY })
  : null

// Owner/admin roles per group, from one getChatAdministrators call — far
// cheaper than getChatMember per quoted author. Short TTL: roles change rarely.
const ROLE_TTL_MS = 5 * 60 * 1000
const adminRolesCache = new Map<number, { at: number; roles: Promise<Map<number, 'owner' | 'admin'>> }>()

function chatAdminRoles(ctx: BotContext, chatId: number): Promise<Map<number, 'owner' | 'admin'>> {
  const hit = adminRolesCache.get(chatId)
  if (hit && Date.now() - hit.at < ROLE_TTL_MS) return hit.roles
  const roles = ctx.api.getChatAdministrators(chatId).then((admins) => {
    const map = new Map<number, 'owner' | 'admin'>()
    for (const a of admins) map.set(a.user.id, a.status === 'creator' ? 'owner' : 'admin')
    return map
  }).catch(() => new Map<number, 'owner' | 'admin'>())
  adminRolesCache.set(chatId, { at: Date.now(), roles })
  if (adminRolesCache.size > 5000) adminRolesCache.delete(adminRolesCache.keys().next().value!)
  return roles
}
import { registerRandom } from './random'
import { registerTop } from './top'
import { registerFind } from './find'
import { refreshSettings } from '../../middlewares/fresh-settings'

/** First setting that's actually set wins (group overrides user). */
function pickSetting(...values: (string | null | undefined)[]): string | undefined {
  for (const v of values) if (v) return v
  return undefined
}

function pickFlag(...values: (boolean | null | undefined)[]): boolean {
  for (const v of values) if (typeof v === 'boolean') return v
  return false
}

/**
 * The reply block shown without the `r` flag (settings). Same rule as every
 * other look setting: the group's value when it set one, else the caller's.
 */
function defaultShowReply(ctx: BotContext): boolean {
  return pickFlag(ctx.group?.settings?.quote?.showReply, ctx.user?.settings?.quote?.showReply)
}

/** Resolves the `/q` argument string from a command, mention, or forward. */
function extractArgString(ctx: BotContext, rawText: string, mentionForm: boolean): string {
  let text = rawText
  const username = ctx.me?.username
  if (username) text = text.replace(new RegExp(`@${username}\\b`, 'ig'), '').trim()

  if (/^\/q(\s|$)/i.test(text)) return text.replace(/^\/q\s*/i, '')
  // Mention forms ("@bot rate" — guest or the group alias) carry flags; a
  // plain DM forward does not.
  return mentionForm ? text : ''
}

/** The quote flood gate (see rate-limit.ts); answers a rejection with a throttled notice. */
async function passQuoteRate(ctx: BotContext, chatId: number): Promise<boolean> {
  const rate = checkQuoteRate(ctx.from?.id, chatId)
  if (rate.ok) return true
  if (rate.notify) await replyHtml(ctx, ctx.t('quote-errors-rate_limit', { seconds: rate.retryAfterSeconds }))
  return false
}

/**
 * The `/q` pipeline. Orchestrates: parse → resolve render options → select
 * source messages → assemble → render → send → persist. Each step lives in its
 * own module; this function only wires them and owns the per-request caches.
 */
async function handleQuote(ctx: BotContext): Promise<void> {
  const isGuest = Boolean(ctx.guestMessage)
  // ctx.message is strictly update.message — a business_message update only
  // populates ctx.businessMessage, so it must be a fallback here or the
  // registered business `/q` handler silently does nothing.
  const trigger = (ctx.guestMessage ?? ctx.message ?? ctx.businessMessage) as
    | (RawMessage & {
        external_reply?: RawMessage
        quote?: BotApiQuote
        chat?: { id: number; type?: string }
      })
    | undefined
  if (!trigger || trigger.message_id === undefined) return
  const isBusiness = Boolean(ctx.businessMessage)
  const rateChatId = ctx.chat?.id ?? trigger.chat?.id ?? 0

  // In private chat, a forward or album part may be the first of a burst the
  // user wants merged into one quote — and a `/q` typed right after a forward
  // should re-quote that batch with its flags rather than spawn a second quote.
  // The batcher owns those cases (everything else renders inline immediately);
  // it runs before the flood gate so the batch is charged once, when it flushes,
  // rather than per part — a 10-photo album is one render, not ten.
  // A business chat shares its id with the bot's DM with that user, so its `/q`
  // must not flush (and re-flag) a DM batch keyed by the same id.
  if (!isGuest && !isBusiness && ctx.chat?.type === 'private') {
    const pmFlag = parseQuoteArgs(extractArgString(ctx, trigger.text ?? trigger.caption ?? '', false))
    // Thread the quote onto the first forwarded message (lowest message_id),
    // matching the legacy bot — a PM forward should reply to what it quotes.
    if (
      pmBatcher.handle(ctx, trigger, pmFlag, async (c, sources, f) => {
        if (!(await passQuoteRate(c, rateChatId))) return
        await renderQuote(c, sources, f, { isGuest: false, replyToId: sources[0]?.message_id })
      })
    ) {
      return
    }
  }

  // Flood gate — before message fetching or any DB work.
  if (!(await passQuoteRate(ctx, rateChatId))) return

  const replyToId = trigger.message_id
  const rawText = trigger.text ?? trigger.caption ?? ''
  const isGroupChat = ctx.chat?.type === 'group' || ctx.chat?.type === 'supergroup'
  // The group alias: a bare "@bot [flags]" message routed here by the mention
  // handler below. Its flag string is the text minus the mention.
  const isGroupMention =
    !isGuest &&
    isGroupChat &&
    bareMentionArgs(rawText, ctx.message?.entities, ctx.me?.username) !== null
  const flag = parseQuoteArgs(extractArgString(ctx, rawText, isGuest || isGroupMention))

  // Guest mode has no chat history — it can only quote a replied message.
  if (isGuest && !trigger.reply_to_message) {
    await replyHtml(ctx, ctx.t('guest-need_reply', { username: ctx.me?.username ?? '' }))
    return
  }

  // A guest mention under one of the bot's own messages (its quote sticker)
  // would quote the quote — and every further mention would extend the chain.
  // Drop it silently; an accidental tag shouldn't produce anything.
  const guestReply = ctx.guestMessage?.reply_to_message
  if (guestReply && isOwnMessage(guestReply, ctx.me?.id)) {
    ctx.logger.debug('guest self-quote ignored')
    return
  }

  const chatType = isGuest ? 'private' : (ctx.chat?.type ?? 'private')
  const isPrivate = chatType === 'private'
  const chatId = isGuest ? (trigger.chat?.id ?? 0) : (ctx.chat?.id ?? 0)

  // ---- Select source messages ----
  const { messages: sources } = await selectSourceMessages({
    trigger,
    chatId,
    isPrivate,
    isGuest,
    isBusiness,
    count: flag.count,
    // The block needs the quoted message's own reply, fetched from the server —
    // whether the flag or the setting asked for it.
    needReply: flag.reply || defaultShowReply(ctx),
    fetcher: botApi,
  })

  if (sources.length === 0) {
    await replyHtml(ctx, ctx.t('quote-empty_forward'), replyToId)
    return
  }

  await renderQuote(ctx, sources, flag, { isGuest, replyToId, trigger })
}

interface RenderOpts {
  isGuest: boolean
  /**
   * Message id to thread the reply to: the `/q` trigger inline, the first
   * forwarded message for a PM batch. Omitted only for guest mode.
   */
  replyToId?: number
  /** The original trigger message — used for guest preset + persist metadata. */
  trigger?: RawMessage & { chat?: { id: number; type?: string } }
}

/**
 * Renders an already-selected list of source messages into a quote and sends
 * it. Split out of {@link handleQuote} so the PM batcher can drive the same
 * pipeline with a debounced batch of forwarded/album messages.
 */
async function renderQuote(
  ctx: BotContext,
  sources: RawMessage[],
  flag: ReturnType<typeof parseQuoteArgs>,
  opts: RenderOpts,
): Promise<void> {
  const { isGuest, replyToId } = opts
  const trigger = opts.trigger
  // A change made in the Mini App must show up on the very next quote, not
  // after the context cache expires.
  const fresh = await refreshSettings(ctx)
  const group = ctx.group
  const user = ctx.user
  const chatType = isGuest ? 'private' : (ctx.chat?.type ?? 'private')
  const isPrivate = chatType === 'private'
  const chatId = isGuest ? (trigger?.chat?.id ?? 0) : (ctx.chat?.id ?? 0)

  // ---- Resolve render options (group overrides user) ----
  const bgSetting = pickSetting(group?.settings?.quote?.backgroundColor, user?.settings?.quote?.backgroundColor)
  const emojiSuffix = pickSetting(group?.settings?.quote?.emojiSuffix, user?.settings?.quote?.emojiSuffix)
  const emojiBrandSetting = pickSetting(group?.settings?.quote?.emojiBrand, user?.settings?.quote?.emojiBrand)
  const style = quoteStyle({
    flag: flag.style,
    group: group?.settings?.quote?.style,
    caller: user?.settings?.quote?.style,
    inGroup: Boolean(group),
  })
  const personalStyles = Boolean(group) && !flag.style && (group?.settings?.quote?.personalStyles ?? true)
  const backdrop = pickSetting(group?.settings?.quote?.backdrop, user?.settings?.quote?.backdrop) ?? undefined

  // Default output format applies only when no explicit format flag was given.
  const hasFormatFlag = flag.png || flag.img || flag.stories
  // In a group only the group's own choice counts: falling back to the caller's
  // personal format made one member's quotes photos while the group menu said
  // "sticker".
  const defaultFormat = group ? group.settings?.quote?.format : user?.settings?.quote?.format
  const specFlag =
    hasFormatFlag || !defaultFormat
      ? flag
      : { ...flag, img: defaultFormat === 'image', png: defaultFormat === 'png' }

  const spec = resolveRenderSpec(specFlag)
  const backgroundColor = resolveBackgroundColor(flag.color, bgSetting)
  const emojiBrand = resolveEmojiBrand(emojiBrandSetting)
  const emojis = resolveStickerEmojis(emojiSuffix)

  const hidden = flag.hidden || Boolean(group?.settings?.hidden) || Boolean(user?.settings?.hidden)
  const groupPrivacy = Boolean(group?.settings?.privacy) || isGuest

  // Per-quote flags (m/r/c) can be turned on by default via settings; the
  // explicit flag still takes precedence (there's no negative flag to turn off).
  // Same rule as every other look setting: the group's value when it set one,
  // otherwise the caller's own.
  const defaultMedia = pickFlag(group?.settings?.quote?.media, user?.settings?.quote?.media)
  const defaultReply = defaultShowReply(ctx)
  const defaultCrop = pickFlag(group?.settings?.quote?.crop, user?.settings?.quote?.crop)
  const quoteMode =
    (pickSetting(group?.settings?.quote?.partialMode, user?.settings?.quote?.partialMode) as
      | PartialQuoteMode
      | undefined) ?? 'framed'
  // Author role/title (admin custom title / signature) shows by default; either
  // scope can hide it. Group setting wins in groups, the user's in private.
  const showSenderTag = group
    ? (group.settings?.quote?.senderTag ?? true)
    : (user?.settings?.quote?.senderTag ?? true)
  // Forum topic name header is opt-in (Mini App setting), off by default.
  const showTopic = group
    ? (group.settings?.quote?.showTopic ?? false)
    : (user?.settings?.quote?.showTopic ?? false)

  // Ads: ru-locale, private chat only. Fired after collection so the ad message
  // can't be swept into the quote. Fully detached from the response.
  if (isPrivate && !isGuest && ctx.from) {
    const locale = user?.settings?.locale ?? ctx.from.language_code
    if (shouldShowAds(locale)) void sendGramadsAd(ctx.from.id)
  }

  // ---- Assemble into renderer messages ----
  type AuthorSettings = { privacy?: boolean; quote?: { style?: string } } | undefined
  const authorCache = new Map<number, Promise<AuthorSettings>>()
  const authorSettings = (telegramId: number): Promise<AuthorSettings> => {
    let found = authorCache.get(telegramId)
    if (!found) {
      found = User.findOne({ telegram_id: telegramId })
        .select('settings.privacy settings.quote.style')
        .lean<{ settings?: NonNullable<AuthorSettings> } | null>()
        .then((u) => u?.settings)
      authorCache.set(telegramId, found)
    }
    return found
  }
  const memberCache = new Map<number, boolean>()
  const authorTagCache = new Map<number, Promise<string | undefined>>()
  const deps: AssembleDeps = {
    chatType,
    hidden,
    crop: flag.crop || defaultCrop,
    forceMedia: flag.media || defaultMedia,
    textOnly: flag.text,
    showReply: flag.reply || defaultReply,
    unsupportedText: ctx.t('quote-unsupported_message'),
    labels: labelsFromTranslator((key, args) => ctx.t(key, args)),
    getSenderPhoto: (telegramId) => resolveSenderPhoto(ctx.api, telegramId),
    getSenderColors: (telegramId) => resolveSenderColors(ctx.api, telegramId),
    groupPrivacy,
    quoteMode,
    showSenderTag,
    showTopic,
    getAuthorTag: (telegramId) => {
      if (isPrivate || isGuest) return Promise.resolve(undefined)
      const cached = authorTagCache.get(telegramId)
      if (cached) return cached
      const tag = ctx.api.getChatMember(chatId, telegramId).then((member) => {
        if (member.status === 'creator' || member.status === 'administrator') return member.custom_title
        if (member.status === 'member' || (member.status === 'restricted' && member.is_member)) return member.tag
        return undefined
      }).catch(() => undefined)
      authorTagCache.set(telegramId, tag)
      return tag
    },
    getAuthorRole: (telegramId) => {
      if (isPrivate || isGuest) return Promise.resolve(undefined)
      return chatAdminRoles(ctx, chatId).then((roles) => roles.get(telegramId))
    },
    roleLabels: { owner: ctx.t('quote-tag-owner'), admin: ctx.t('quote-tag-admin') },
    enrichHidden: (name) => resolveHiddenSender(name),
    getUserEmojiStatus: (telegramId) => botApi.getUserEmojiStatus(telegramId),
    isUserPrivate: async (telegramId) => Boolean((await authorSettings(telegramId))?.privacy),
    getAuthorStyle: personalStyles
      ? async (telegramId) => authorStyle((await authorSettings(telegramId))?.quote?.style)
      : undefined,
    isGroupMember: async (telegramId) => {
      if (!group) return false
      const cached = memberCache.get(telegramId)
      if (cached !== undefined) return cached
      const found = await GroupMember.exists({ group: group._id, telegram_id: telegramId })
      const isMember = found !== null
      memberCache.set(telegramId, isMember)
      return isMember
    },
  }

  const assembled = await assembleQuoteMessages(sources, deps)
  dedupeTopics(assembled.messages) // one forum-topic header per run of the same topic
  if (assembled.messages.length === 0) {
    await replyHtml(ctx, ctx.t('quote-empty_forward'), replyToId)
    return
  }

  if (transcribe) {
    // The chat's locale and the quoter's own, as plain language codes.
    const langs = [await ctx.i18n.getLocale(), ctx.from?.language_code]
      .flatMap((code) => code?.match(/^[a-z]{2,3}/)?.[0] ?? [])
    await addTranscripts(assembled.messages, {
      download: (fileId) => downloadTelegramFile(ctx.api, fileId),
      transcribe: (audio) => transcribe(audio, [...new Set(langs)]),
      onError: (err) => ctx.logger.warn({ err }, 'voice transcription failed'),
    })
  }

  // ---- Render + (in parallel) allocate the per-group local id ----
  // Allocated optimistically for a sticker request; if the renderer falls back
  // to a plain PNG (see resolveDelivery) the id is simply left unused.
  const localIdPromise: Promise<number | null> =
    group && spec.delivery === 'sticker' ? incrementQuoteCounter(group._id).catch(() => null) : Promise.resolve(null)

  let image: Buffer
  let renderedType: string
  try {
    const result = await generateQuote({
      type: spec.type,
      format: spec.format,
      backgroundColor,
      width: spec.width,
      height: spec.height,
      scale: spec.scale,
      emojiBrand,
      style,
      backdrop,
      messages: assembled.messages,
    })
    image = result.image
    renderedType = result.quoteType
  } catch (err) {
    await handleQuoteError(ctx, err, replyToId)
    return
  }

  const localId = await localIdPromise

  // A quote taller than a sticker allows comes back as a PNG: deliver it as a
  // photo/document, never as a sticker.
  const delivery = resolveDelivery(spec.delivery, spec.type, renderedType, isGuest)
  if (delivery !== spec.delivery) ctx.logger.debug({ renderedType }, 'quote rendered as png, not a sticker')

  // Only sticker delivery persists a quote and carries interactive buttons;
  // image/png/document output is a one-off render with no stored id. Gating the
  // whole rate/deep-link path on this stops non-sticker quotes from getting
  // dead 👍/👎 buttons and a deep link to a local id that's never persisted.
  const isStickerDelivery = delivery === 'sticker'

  // ---- Build the reply markup ----
  const presetId = isGuest ? new Types.ObjectId() : undefined
  const rateEnabled = Boolean(group && isStickerDelivery && ((group.settings?.rate ?? true) || flag.rate))

  // Guest mode ends up with no buttons: no group → no rating and no deep link.
  // Groups can hide the "open in app" button (settings → group).
  const deepLinkUrl =
    group && (group.settings?.appButton ?? true) && isStickerDelivery && localId != null && ctx.me?.username
      ? deepLink.forQuote(ctx.me.username, group._id.toString(), localId)
      : null
  const replyMarkup = buildQuoteReplyMarkup({
    rateEnabled,
    deepLinkUrl,
    openInAppLabel: deepLinkUrl ? ctx.t('app-open_quote') : null,
  })

  // ---- Send ----
  let sendResult
  try {
    sendResult = await sendQuote({
      ctx,
      image,
      delivery,
      emojis,
      replyToMessageId: isGuest ? undefined : replyToId,
      replyMarkup,
      presetId: presetId?.toString(),
      businessConnectionId: ctx.businessMessage?.business_connection_id,
    })
  } catch (err) {
    await handleQuoteError(ctx, err, replyToId)
    return
  }

  // ---- Persist (off the hot path) — only sticker quotes carry a file id ----
  if (isStickerDelivery && sendResult.sent && sendResult.fileId && sendResult.fileUniqueId && renderedType === 'quote') {
    const payload: QuotePayload = {
      version: 1,
      messages: assembled.messages,
      backgroundColor,
      emojiBrand,
      style,
      backdrop,
      scale: spec.scale,
      width: spec.width,
      height: spec.height,
      type: spec.type,
      format: spec.format,
    }
    const ctxMessage = {
      chat: { id: chatId },
      reply_to_message: trigger?.reply_to_message ? { date: trigger.reply_to_message.date } : undefined,
    }

    if (group) {
      // Unknown archive setting (the re-read failed) → don't archive: the
      // cached copy may predate an admin opting out in the Mini App.
      const storeText = fresh.group && (group.settings?.archive?.storeText ?? true)
      void persistQuote({
        group,
        user,
        fileId: sendResult.fileId,
        fileUniqueId: sendResult.fileUniqueId,
        localId,
        payload,
        ctxMessage,
        privacy: assembled.privacy,
        privateIds: assembled.privateIds,
        rateEnabled,
        storeText,
      })
    } else if (isGuest && presetId) {
      void persistQuote({
        user,
        fileId: sendResult.fileId,
        fileUniqueId: sendResult.fileUniqueId,
        localId: null,
        presetId,
        payload,
        ctxMessage,
        privacy: assembled.privacy,
        privateIds: assembled.privateIds,
        rateEnabled: false,
        storeText: true,
        // The chat the bot was summoned in is the guest message's own `chat`
        // (guest_bot_caller_chat only exists on messages the guest bot sent).
        callerChat: ctx.guestMessage?.chat,
      })
    }
  }
}

/** Looks up a hidden-forward sender by their display name (archive enrichment). */
async function resolveHiddenSender(name: string): Promise<Sender | null> {
  const matches = await User.find({ full_name: name })
    .select('telegram_id first_name last_name username')
    .limit(2)
    .lean<{ telegram_id: number; first_name?: string; last_name?: string; username?: string }[]>()
  // Only enrich on an unambiguous match. An ambiguous display name (≥2 users)
  // must not be guessed — returning null lets resolveSender fall back to a
  // hashed stub that keeps the verbatim forwarded name, instead of binding the
  // quote to an arbitrary same-named account (wrong id/avatar/username).
  if (matches.length !== 1) return null
  const u = matches[0]!
  return { id: u.telegram_id, first_name: u.first_name, last_name: u.last_name, username: u.username }
}

export const quoteFeature = new Composer<BotContext>()

// /q — the core command, plus business messages and DM single-shot.
quoteFeature.command('q', handleQuote)
quoteFeature.on('guest_message', handleQuote)
quoteFeature.on('business_message:text', async (ctx, next) => {
  // Word-boundary match, consistent with extractArgString's `/^\/q(\s|$)/i`:
  // a bare `startsWith('/q')` also swallowed /qrand, /qtop, /qcolor, … and
  // rendered a default quote for them. Allow `/q@botname` too.
  if (/^\/q(@\w+)?(\s|$)/i.test(ctx.businessMessage?.text ?? '')) return handleQuote(ctx)
  return next()
})

// Group alias: a bare "@bot [flags]" message acts as /q. Chatter that merely
// names the bot falls through; a mention with nothing to quote (no reply) or
// under the bot's own message (the quote loop) is dropped silently.
quoteFeature.on('message:text', async (ctx, next) => {
  if (ctx.chat?.type !== 'group' && ctx.chat?.type !== 'supergroup') return next()
  const args = bareMentionArgs(ctx.message.text, ctx.message.entities, ctx.me?.username)
  if (args === null) return next()

  const reply = ctx.message.reply_to_message
  if (!reply) return
  if (isOwnMessage(reply, ctx.me?.id)) {
    ctx.logger.debug('group mention self-quote ignored')
    return
  }
  return handleQuote(ctx)
})

registerGetQuote(quoteFeature)
registerRate(quoteFeature)
registerRandom(quoteFeature)
registerTop(quoteFeature)
registerFind(quoteFeature)

// Any private-chat message (forward / paste) becomes a one-shot quote, but only
// after the command/get handlers above had their chance.
quoteFeature.on('message', async (ctx, next) => {
  if (ctx.chat?.type !== 'private') return next()
  if ((ctx.message.text ?? '').startsWith('/')) return next()
  return handleQuote(ctx)
})

export { handleQuote, renderQuote }
