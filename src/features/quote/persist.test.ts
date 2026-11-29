import { describe, it, expect, vi } from 'vitest'
import { Types } from 'mongoose'

vi.mock('../../db/models', () => ({
  Quote: { create: vi.fn(async () => ({})) },
  Counter: { findOneAndUpdate: vi.fn(() => ({ lean: async () => ({ seq: 1 }) })) },
}))
vi.mock('../../db/member-tracker', () => ({ trackMember: vi.fn() }))

import { drainPendingPersists, membershipIds, persistQuote, type PersistQuoteParams } from './persist'
import { Quote } from '../../db/models'
import { trackMember } from '../../db/member-tracker'
import type { QuoteMessage } from '../../services/quote-api/types'

const m = (over: Partial<QuoteMessage> = {}): QuoteMessage => ({ from: { id: 1, name: 'A' }, ...over })

describe('membershipIds', () => {
  it('counts the actual senders of the quoted messages', () => {
    expect(membershipIds([m({ from: { id: 10, name: 'A' } })])).toEqual([10])
  })

  it('does NOT count a forward-label origin as a member', () => {
    // Someone forwarded a message into the group: the forwarder (`from`) is the
    // member here; the original author rides on `forward` and need not belong to
    // this group. Crediting them would make later /q forwards mis-attribute.
    const msg = m({
      from: { id: 50, name: 'Forwarder' },
      forward: { label: 'Forwarded from Orig', name: 'Orig', from: { id: 7 } },
    })
    expect(membershipIds([msg])).toEqual([50])
  })

  it('includes the quoter', () => {
    expect(membershipIds([m({ from: { id: 10, name: 'A' } })], 99)).toEqual([10, 99])
  })

  it('dedups and drops synthetic (non-positive) ids', () => {
    const msgs = [
      m({ from: { id: 10, name: 'A' } }),
      m({ from: { id: 10, name: 'A' } }),
      m({ from: { id: -123, name: 'Hidden' } }),
    ]
    expect(membershipIds(msgs, 10)).toEqual([10])
  })
})

describe('persistQuote archive payload', () => {
  it("stores a private sender anonymized, but still tracks their membership", async () => {
    vi.mocked(Quote.create).mockClear()
    vi.mocked(trackMember).mockClear()
    const group = { _id: new Types.ObjectId() } as never
    const messages: QuoteMessage[] = [{ message_id: 4, chatId: 5, text: 'hi', from: { id: 5, name: 'Pat', username: 'pat', photo: false } }]
    await persistQuote({
      group,
      fileId: 'f',
      fileUniqueId: 'u',
      localId: 1,
      payload: { version: 1, messages, backgroundColor: '', emojiBrand: '', scale: 2, width: 512, height: 768, type: 'quote', format: 'webp' },
      ctxMessage: { chat: { id: -100 } },
      privacy: true,
      privateIds: [5],
      rateEnabled: false,
      storeText: true,
    })
    const doc = vi.mocked(Quote.create).mock.calls[0]![0] as unknown as { payload: { messages: QuoteMessage[] }; authors: unknown[] }
    expect(doc.authors).toEqual([])
    expect(doc.payload.messages[0]!.from!.id).not.toBe(5)
    expect(doc.payload.messages[0]!.from!.username).toBeUndefined()
    expect(messages[0]!.from!.id).toBe(5) // the caller's messages aren't mutated
    expect(trackMember).toHaveBeenCalledWith(expect.anything(), 5)
  })
})

describe('drainPendingPersists', () => {
  const params = {
    fileId: 'f',
    fileUniqueId: 'u',
    localId: null,
    payload: { version: 1 as const, messages: [], backgroundColor: '', emojiBrand: '', scale: 2, width: 512, height: 768, type: 'quote' as const, format: 'webp' as const },
    ctxMessage: { chat: { id: -100 } },
    privacy: false,
    rateEnabled: false,
    storeText: false,
  } satisfies PersistQuoteParams as PersistQuoteParams

  it('waits for an archive write still in flight', async () => {
    let release: (() => void) | undefined
    vi.mocked(Quote.create).mockImplementationOnce(() => new Promise((r) => (release = () => r({} as never))) as never)
    let written = false
    void persistQuote(params).then(() => (written = true))
    const drained = drainPendingPersists(1_000)
    await vi.waitFor(() => expect(release).toBeDefined())
    release!()
    await expect(drained).resolves.toBe(1)
    expect(written).toBe(true)
  })

  it('gives up after the timeout instead of blocking shutdown', async () => {
    vi.mocked(Quote.create).mockImplementationOnce(() => new Promise(() => {}) as never)
    void persistQuote(params)
    await expect(drainPendingPersists(20)).resolves.toBe(1)
  })
})
