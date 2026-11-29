import type { RawMessage } from './assemble'
import type { ApiMessage } from '../../services/bot-api'
import { expandAlbums } from './album'
import { hasAnyMedia } from './extract-media'
import { hasSpecialContent } from './labels'
import { hasRichContent, quoteToSelection, type BotApiQuote } from './rich'
import { hasSpecialTypeContent } from './special-types'
import { inSameTopic, isTopicRoot } from './topics'

/** The subset of the Bot API service the selector needs (kept small for testing). */
export interface MessageFetcher {
  isHealthy(): boolean
  getMessages(chatId: number, messageIds: number[]): Promise<ApiMessage[]>
}

export interface SelectParams {
  /** The command/forward/guest message that triggered the quote. */
  trigger: RawMessage & {
    external_reply?: RawMessage
    quote?: BotApiQuote
  }
  chatId: number
  isPrivate: boolean
  isGuest: boolean
  /**
   * A business-connection update. The server's getMessages takes no
   * business_connection_id, and a business chat shares its id with the bot's
   * own DM with that user — a fetch could pull DM messages into the business
   * chat. So, like guest mode, only the embedded messages are used.
   */
  isBusiness?: boolean
  /** `flag.count` (negative = quote backwards). */
  count?: number
  /**
   * The `r | reply` flag. Native updates only nest `reply_to_message` one
   * level deep, so showing the quoted message's own reply block requires a
   * server-side fetch even for a single message.
   */
  needReply?: boolean
  fetcher: MessageFetcher
}

export interface Selection {
  /** Source messages in chronological order; empty if nothing to quote. */
  messages: RawMessage[]
}

const MAX_MESSAGES = 50
/** Per-call cap of the Bot API server's getMessages (LyoSU fork batches ≤50). */
const MAX_FETCH_IDS = 50

/**
 * True if a fetched message carries something worth quoting. Mirrors what
 * buildQuoteMessage treats as content (text/caption, any media, special types
 * incl. supported service notifications) — anything
 * that returns false would otherwise render as the "unsupported message"
 * placeholder, which is exactly what we want to filter out of a range.
 */
function hasContent(m: ApiMessage): boolean {
  return Boolean(m.text || m.caption || hasAnyMedia(m) || hasSpecialContent(m) || hasRichContent(m) || hasSpecialTypeContent(m))
}

function clampCount(raw: number | undefined): { count: number; backwards: boolean } {
  let count = raw ?? 1
  const backwards = count < 0
  count = Math.min(Math.abs(count) || 1, MAX_MESSAGES)
  return { count, backwards }
}

/**
 * Decides which source messages a `/q` covers and fetches the extra ones via
 * the Bot API server's getMessages when a count > 1 is requested.
 *
 * The matrix (ported from the legacy handler, minus the AI path):
 *   - reply present              → start at the replied message
 *   - private chat, no reply     → quote the trigger message itself
 *   - group, no reply            → nothing (caller shows `empty_forward`)
 *   - external reply (channel…)  → quote that, tagged with the trigger id
 *   - guest / business / count==1 / no srv → just the rich native message
 *   - otherwise                  → server range fetch, native message as fallback
 */
export async function selectSourceMessages(params: SelectParams): Promise<Selection> {
  const { trigger, chatId, isPrivate, isGuest, fetcher } = params
  const { count, backwards } = clampCount(params.count)
  const canFetch = !isGuest && !params.isBusiness && fetcher.isHealthy()

  // In a forum topic every non-reply message "replies" to the topic's
  // creation service message — that's the topic root, not a quoted message.
  const reply = isTopicRoot(trigger.reply_to_message) ? undefined : trigger.reply_to_message
  // The trigger's `quote` is always a fragment of the message it REPLIES to —
  // with no reply linkage it can't describe anything we're about to quote.
  const selection = reply ? quoteToSelection(trigger.quote) : undefined

  // An external reply (a message in a chat the bot isn't in) is quoted directly,
  // carrying the trigger's id + manual quote selection.
  if (!reply && trigger.external_reply) {
    const ext: RawMessage = { ...trigger.external_reply, message_id: trigger.message_id }
    const externalSelection = quoteToSelection(trigger.quote)
    if (externalSelection) ext.selection = externalSelection
    return { messages: [ext] }
  }

  let firstMessage: RawMessage | undefined
  if (reply?.message_id) firstMessage = reply as RawMessage
  else if (isPrivate) firstMessage = trigger

  if (!firstMessage || firstMessage.message_id === undefined) return { messages: [] }

  // Single message — keep the native object (richest entities/media).
  // The TRIGGER's `quote` is the user's manual selection — a fragment of the
  // replied (quoted) message, carried as `selection`. A `quote` already on the
  // source itself means something else entirely: that message quoted a
  // fragment of ITS parent — buildQuoteMessage shows it on the reply block.
  if (!canFetch || count === 1) {
    // The r flag needs the quoted message's own reply linkage, which the
    // native object never carries — graft it from a server fetch onto the
    // native message (still the richer base). Best-effort: server can't see
    // it → no block.
    if (params.needReply && canFetch && !firstMessage.reply_to_message) {
      const [fetched] = await fetcher
        .getMessages(chatId, [firstMessage.message_id])
        .catch(() => [] as ApiMessage[])
      if (fetched?.reply_to_message) {
        firstMessage = { ...firstMessage, reply_to_message: fetched.reply_to_message }
      }
    }
    if (selection) firstMessage = { ...firstMessage, selection }
    // An album is one quote: bring in its other items (needs the server).
    if (canFetch && firstMessage.media_group_id) {
      return { messages: await expandAlbums([firstMessage], chatId, fetcher) }
    }
    return { messages: [firstMessage] }
  }

  // `count` is how many real messages the user wants OUT. Unsupported service
  // messages and deleted ids occupy slots in the range but carry no quotable
  // content — left in, buildQuoteMessage renders them as an "unsupported
  // message" bubble. (Joins/leaves/pins/video chats… DO count: they quote as
  // a short service line — service-messages.ts.) So over-fetch a wider window (2×), drop the
  // content-less ones, and keep the `count` nearest the anchor. The anchor is
  // the replied message: the FIRST id for a forward range, the LAST for a
  // backward one — so slice from the matching end.
  // Over-fetch 2× to absorb gaps, but never exceed the server's per-call id cap
  // (it rejects the whole request with "too many message identifiers" otherwise).
  const span = Math.min(count * 2, MAX_FETCH_IDS)
  const startId = backwards ? firstMessage.message_id - (span - 1) : firstMessage.message_id
  const ids = Array.from({ length: span }, (_, i) => startId + i)

  const range = await fetcher.getMessages(chatId, ids).catch(() => [] as ApiMessage[])
  // Consecutive ids interleave every forum topic: keep the anchor's only. The
  // server's copy of the anchor carries its topic; if it's gone, the trigger
  // was sent in the same topic.
  const anchorId = firstMessage.message_id
  const anchor = range.find((m) => m.message_id === anchorId) ?? trigger
  const fetched = range.filter((m) => hasContent(m) && inSameTopic(anchor, m))
  const picked = backwards ? fetched.slice(-count) : fetched.slice(0, count)
  const messages: RawMessage[] = await expandAlbums(
    picked.length > 0 ? picked : [firstMessage],
    chatId,
    fetcher,
  )

  // The selection belongs to the replied message — in a backwards range
  // that's the LAST of the fetched ids, not messages[0].
  if (selection) {
    const i = messages.findIndex((m) => m.message_id === anchorId)
    if (i !== -1) messages[i] = { ...messages[i], selection }
  }
  return { messages }
}
