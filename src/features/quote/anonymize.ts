import type { QuoteMessage, QuoteMessageFrom } from '../../services/quote-api/types'
import { syntheticId } from './sender'

/** The name a sender is drawn with — the same on every message of a streak. */
function shownName(from: QuoteMessageFrom): string {
  return [from.first_name, from.last_name].filter(Boolean).join(' ') || (typeof from.name === 'string' ? from.name : '')
}

/**
 * The archived copy of a quote's messages, with nothing that identifies a
 * private user ("saved quotes aren't linked to you"): their id becomes the
 * name-derived pseudo-id used for hidden senders (stable avatar color and
 * streaks, never looked up), username/emoji status go, the photo stays off,
 * and the message id — which with the group would point at the original — is
 * dropped. What the sticker shows (name, colors, text) is kept. The rendered
 * messages themselves are untouched.
 */
export function anonymizeForArchive(messages: QuoteMessage[], privateIds: number[]): QuoteMessage[] {
  if (privateIds.length === 0) return messages
  const isPrivate = (id: number | undefined): boolean => typeof id === 'number' && privateIds.includes(id)

  return messages.map((m) => {
    const out: QuoteMessage = { ...m }
    if (m.from && isPrivate(m.from.id)) {
      const id = syntheticId(shownName(m.from))
      out.from = { ...m.from, id, photo: false, synthetic: true }
      delete out.from.username
      delete out.from.emoji_status
      out.chatId = id
      delete out.message_id
    }
    if (m.forward?.from && isPrivate(m.forward.from.id)) {
      out.forward = { ...m.forward, from: { kind: 'hidden' } }
    }
    if (m.replyMessage && isPrivate(m.replyMessage.chatId)) {
      out.replyMessage = { ...m.replyMessage, chatId: syntheticId(m.replyMessage.name ?? '') }
    }
    return out
  })
}
