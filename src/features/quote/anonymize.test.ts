import { describe, it, expect } from 'vitest'
import { anonymizeForArchive } from './anonymize'
import { isSyntheticId } from './sender'
import type { QuoteMessage } from '../../services/quote-api/types'

const priv = (over: Partial<QuoteMessage> = {}): QuoteMessage => ({
  message_id: 11,
  date: 1,
  avatar: true,
  chatId: 5,
  text: 'hi',
  from: { id: 5, name: 'Pat Doe', first_name: 'Pat', last_name: 'Doe', username: 'pat', photo: false, accentColorId: 3 },
  ...over,
})

describe('anonymizeForArchive', () => {
  it("replaces a private sender's identity with what the sticker shows", () => {
    const [m] = anonymizeForArchive([priv()], [5])
    expect(isSyntheticId(m!.from!.id)).toBe(true)
    expect(m!.from!.synthetic).toBe(true)
    expect(m!.chatId).toBe(m!.from!.id)
    expect(m!.from!.username).toBeUndefined()
    expect(m!.from!.photo).toBe(false)
    expect(m!.message_id).toBeUndefined() // with the group, it would point at the original
    // Shown on the sticker, so kept.
    expect(m!.from!.name).toBe('Pat Doe')
    expect(m!.from!.accentColorId).toBe(3)
    expect(m!.text).toBe('hi')
    expect(JSON.stringify(m)).not.toMatch(/"pat"|:5[,}]/)
  })

  it('keeps one stable pseudo-id across a streak (name hidden on later messages)', () => {
    const later = priv({ message_id: 12, from: { id: 5, name: false, first_name: 'Pat', last_name: 'Doe', photo: false } })
    const [a, b] = anonymizeForArchive([priv(), later], [5])
    expect(a!.from!.id).toBe(b!.from!.id)
  })

  it('leaves other senders untouched', () => {
    const other: QuoteMessage = { message_id: 3, chatId: 8, from: { id: 8, name: 'Sam', username: 'sam' } }
    expect(anonymizeForArchive([other], [5])).toEqual([other])
  })

  it('strips a private forward origin and reply author', () => {
    const m: QuoteMessage = {
      message_id: 3,
      chatId: 8,
      from: { id: 8, name: 'Sam' },
      forward: { label: 'Forwarded from Pat', name: 'Pat', from: { id: 5, username: 'pat', kind: 'user' } },
      replyMessage: { name: 'Pat', chatId: 5, text: 'r' },
    }
    const [out] = anonymizeForArchive([m], [5])
    expect(out!.forward).toEqual({ label: 'Forwarded from Pat', name: 'Pat', from: { kind: 'hidden' } })
    expect(isSyntheticId(out!.replyMessage!.chatId)).toBe(true)
    expect(out!.replyMessage!.name).toBe('Pat')
    expect(out!.from!.id).toBe(8)
  })
})
