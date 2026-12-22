import { describe, it, expect, vi } from 'vitest'
import type { Message } from 'grammy/types'
import { DistinctSketch, hashId } from './sketch'
import { PackUsageCounter, PEOPLE_PER_GROUP, rankCorrelation, type PackUsage } from './counter'
import { batchBody, MAX_REPORTED, packUseOf, sendBatch, sendReport } from './index'

/** `people` different people using a pack, spread over `groups` groups. */
function use(counter: PackUsageCounter, pack: string, people: number, groups: number, from = 0): void {
  for (let i = 0; i < people; i++) counter.record(pack, from + i, -1000 - (i % groups))
}

describe('DistinctSketch', () => {
  it('is exact for small sets and ignores repeats', () => {
    const sketch = new DistinctSketch()
    for (let round = 0; round < 3; round++) for (let id = 1; id <= 100; id++) sketch.add(hashId(id, 7))
    expect(sketch.size).toBe(100)
  })

  it.each([200, 2_000, 5_000, 50_000])('stays within 12%% at %i ids', (n) => {
    for (const salt of [1, 99, 123456789]) {
      const sketch = new DistinctSketch()
      for (let id = 0; id < n; id++) sketch.add(hashId(5_000_000_000 + id, salt))
      expect(Math.abs(sketch.size - n) / n).toBeLessThan(0.12)
    }
  })

  it('tells apart ids that differ only above 32 bits', () => {
    expect(hashId(1, 7)).not.toBe(hashId(1 + 2 ** 32, 7))
  })
})

describe('halves', () => {
  it.each([100, 5_000])('splits %i ids about evenly, with nothing lost', (n) => {
    const sketch = new DistinctSketch()
    for (let id = 0; id < n; id++) sketch.add(hashId(id, 7))
    const [a, b] = sketch.halves
    expect(Math.abs(a + b - n) / n).toBeLessThan(0.12)
    expect(Math.abs(a - b) / n).toBeLessThan(0.25)
  })
})

describe('rankCorrelation', () => {
  it('is 1 for one order, -1 for the opposite, and shares ranks between ties', () => {
    expect(rankCorrelation([[1, 10], [2, 20], [3, 30]])).toBe(1)
    expect(rankCorrelation([[1, 30], [2, 20], [3, 10]])).toBe(-1)
    expect(rankCorrelation([[1, 1], [1, 1], [2, 2]])).toBe(1)
    expect(rankCorrelation([[1, 1], [1, 2]])).toBe(0)
  })
})

describe('PackUsageCounter', () => {
  it('counts a person once, however often they send the pack', () => {
    const counter = new PackUsageCounter()
    for (let i = 0; i < 500; i++) counter.record('cats', 1, -1000)
    use(counter, 'cats', 6, 3)
    expect(counter.close().packs).toEqual([{ name: 'cats', people: 6, groups: 3 }])
  })

  it('lets one group bring only so many people', () => {
    const counter = new PackUsageCounter()
    for (let user = 0; user < 1000; user++) counter.record('raid', user, -1)
    counter.record('raid', 5001, -2)
    counter.record('raid', 5002, -3)
    expect(counter.close().packs[0]).toMatchObject({ people: PEOPLE_PER_GROUP + 2, groups: 3 })
  })

  it('counts everyone in a pack spread over many groups', () => {
    const counter = new PackUsageCounter()
    use(counter, 'wide', 120, 100)
    expect(counter.close().packs[0]).toMatchObject({ people: 120, groups: 100 })
  })

  it('leaves out packs too few people or groups use, and quote packs', () => {
    const counter = new PackUsageCounter()
    use(counter, 'few_people', 4, 4)
    use(counter, 'two_groups', 15, 2)
    use(counter, 'g123_by_QuotLyBot', 50, 20)
    expect(counter.close().packs).toEqual([])
  })

  it('counts everyone who sent a sticker once, whatever packs they used', () => {
    const counter = new PackUsageCounter()
    use(counter, 'cats', 10, 5)
    use(counter, 'dogs', 10, 5, 5)
    counter.record('nobody_else', 99, -1)
    counter.record('g123_by_QuotLyBot', 100, -1)
    expect(counter.close().active).toBe(16)
    expect(counter.close().active).toBe(0)
  })

  it('says how far its order can be trusted', () => {
    const counter = new PackUsageCounter()
    for (let i = 0; i < 30; i++) use(counter, `pack_${i}`, 40 * (i + 1), 80, i * 10_000)
    expect(counter.close().agreement).toBeGreaterThan(0.9)
    use(counter, 'alone', 100, 50)
    expect(counter.close().agreement).toBeNull()
  })

  it('stays bounded and keeps the packs several people use', () => {
    const counter = new PackUsageCounter(100)
    use(counter, 'popular', 12, 6)
    for (let i = 0; i < 1000; i++) counter.record(`once_${i}`, i, -1)
    expect(counter.size).toBeLessThanOrEqual(100)
    expect(counter.close().packs).toMatchObject([{ name: 'popular', people: 12 }])
  })
})

describe('packUseOf', () => {
  const msg = (extra: object): Message =>
    ({ from: { id: 7, is_bot: false }, sticker: { set_name: 'cats' }, ...extra }) as unknown as Message

  it('is a person sending a pack\'s sticker', () => {
    expect(packUseOf(msg({}))).toEqual({ pack: 'cats', userId: 7 })
  })

  it('is not a bot, a channel, an anonymous admin or a sticker without a pack', () => {
    expect(packUseOf(msg({ from: { id: 7, is_bot: true } }))).toBeNull()
    expect(packUseOf(msg({ sender_chat: { id: -5 } }))).toBeNull()
    expect(packUseOf(msg({ sticker: {} }))).toBeNull()
    expect(packUseOf(msg({ sticker: undefined }))).toBeNull()
  })
})

describe('packUseOf: a choice', () => {
  const msg = (extra: object): Message =>
    ({ from: { id: 7, is_bot: false }, sticker: { set_name: 'cats' }, ...extra }) as unknown as Message

  it('is not a game bot\'s card or a forwarded sticker', () => {
    expect(packUseOf(msg({ via_bot: { id: 1, is_bot: true, username: 'unobot' } }))).toBeNull()
    expect(packUseOf(msg({ via_bot: { id: 1, is_bot: true } }))).toBeNull()
    expect(packUseOf(msg({ forward_origin: { type: 'hidden_user' } }))).toBeNull()
  })

  it('is a sticker picked through a sticker bot', () => {
    expect(packUseOf(msg({ via_bot: { id: 1, is_bot: true, username: 'fStikBot' } }))).toEqual({ pack: 'cats', userId: 7 })
  })
})

describe('sendBatch', () => {
  const window = { end: 9, active: 400 }
  const packs = [{ name: 'cats', people: 6, groups: 3 }]
  const answer = (status: number): Response => new Response('{}', { status })

  it('sends totals only', () => {
    expect(batchBody(packs, 5, window)).toEqual({
      source: 'quotly',
      timestamp: 5,
      window: { end: 9, active: 400 },
      stickerSets: [{ name: 'cats', count: 6, uniqueUsers: 6, uniqueGroups: 3, avgUsesPerUser: 1, velocity: 1 }],
    })
  })

  it('repeats a failed batch with the same timestamp', async () => {
    const fetchFn = vi.fn<typeof fetch>()
      .mockRejectedValueOnce(new Error('reset'))
      .mockResolvedValueOnce(answer(503))
      .mockResolvedValueOnce(answer(200))
    await expect(sendBatch(packs, 5, window, { fetchFn, delays: [0, 0] })).resolves.toBe(true)
    expect(new Set(fetchFn.mock.calls.map(([, init]) => init?.body)).size).toBe(1)
  })

  it('does not repeat a refusal, and gives up after the last delay', async () => {
    const refused = vi.fn<typeof fetch>().mockResolvedValue(answer(401))
    await expect(sendBatch(packs, 5, window, { fetchFn: refused, delays: [0, 0] })).resolves.toBe(false)
    expect(refused).toHaveBeenCalledTimes(1)
    const down = vi.fn<typeof fetch>().mockImplementation(async () => answer(503))
    await expect(sendBatch(packs, 5, window, { fetchFn: down, delays: [0, 0] })).resolves.toBe(false)
    expect(down).toHaveBeenCalledTimes(3)
  })
})

describe('sendReport', () => {
  const packs = (n: number): PackUsage[] =>
    Array.from({ length: n }, (_, i) => ({ name: `pack_${i}`, people: 5, groups: 3 }))

  it('sends every pack of a usual window, in batches told apart by their timestamps', async () => {
    const send = vi.fn<typeof sendBatch>().mockResolvedValue(true)
    await expect(sendReport({ packs: packs(3083), active: 900 }, send)).resolves.toBe(3083)
    expect(send.mock.calls.map(([batch]) => batch.length)).toEqual([500, 500, 500, 500, 500, 500, 83])
    expect(new Set(send.mock.calls.map(([, timestamp]) => timestamp)).size).toBe(7)
    // One window in all of them.
    expect(new Set(send.mock.calls.map(([, , window]) => `${window.end} ${window.active}`)).size).toBe(1)
  })

  it('goes on after a lost batch, and has a ceiling', async () => {
    const send = vi.fn<typeof sendBatch>().mockResolvedValue(true).mockResolvedValueOnce(false)
    await expect(sendReport({ packs: packs(1200), active: 900 }, send)).resolves.toBe(700)
    send.mockClear()
    await expect(sendReport({ packs: packs(MAX_REPORTED + 1), active: 900 }, send)).resolves.toBe(MAX_REPORTED)
  })
})
