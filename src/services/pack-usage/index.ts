import { setTimeout as sleep } from 'node:timers/promises'
import type { Message } from 'grammy/types'
import { config } from '../../config/env'
import { logger } from '../../core/logger'
import { PackUsageCounter, type PackUsage, type UsageWindow } from './counter'

const log = logger.child({ module: 'pack-usage' })

/** Four windows a day: a restart loses one at most, and nothing is written to disk. */
const WINDOW_MS = 6 * 60 * 60 * 1000
/**
 * A guard, not a selection: the first window had 3083 packs over the threshold,
 * and a cap of 1000 cut off the small ones, which are the ones that may be
 * rising. The catalogue takes 500 in one request.
 */
export const MAX_REPORTED = 5000
const BATCH_SIZE = 500
const REQUEST_TIMEOUT_MS = 30_000
const RETRY_DELAYS_MS = [5_000, 30_000, 120_000]

const counter = new PackUsageCounter()
const enabled = Boolean(config.FSTIK_API_URI && config.FSTIK_STATS_TOKEN)

/**
 * Inline bots people pick stickers in. Any other bot's inline sticker is the
 * bot's choice: a game's cards (UNO) are a move, not a pack somebody likes.
 */
const STICKER_BOTS = new Set(['fstikbot', 'sticker'])
/** Stickers left out by the inline bot they came through, to see what the rule cuts. */
let leftOut = new Map<string, number>()

/** Whether a group message is a person choosing to send a sticker of a pack. */
export function packUseOf(msg: Message): { pack: string; userId: number } | null {
  const pack = msg.sticker?.set_name
  // `sender_chat`: a channel, an anonymous admin or a linked channel's post.
  if (!pack || !msg.from || msg.from.is_bot || msg.sender_chat) return null
  // Someone else's sticker passed on: the pack was not this person's choice.
  if (msg.forward_origin) return null
  if (msg.via_bot && !STICKER_BOTS.has(msg.via_bot.username?.toLowerCase() ?? '')) return null
  return { pack, userId: msg.from.id }
}

/** Counts a group message, if it is one. O(1), memory only; off without a token. */
export function recordPackUse(msg: Message, chatId: number): void {
  if (!enabled) return
  const use = packUseOf(msg)
  if (use) counter.record(use.pack, use.userId, chatId)
  else if (msg.sticker?.set_name && msg.via_bot && !msg.forward_origin) noteLeftOut(msg.via_bot.username)
}

function noteLeftOut(bot = '?'): void {
  if (leftOut.has(bot) || leftOut.size < 1000) leftOut.set(bot, (leftOut.get(bot) ?? 0) + 1)
}

/** What every batch of one window says about it: the catalogue measures growth by it. */
export interface ReportWindow {
  /** When it closed, the same in all its batches. */
  end: number
  active: number
}

/** The catalogue's batch format. Uses are people: repeats are not counted at all. */
export function batchBody(packs: PackUsage[], timestamp: number, window: ReportWindow): Record<string, unknown> {
  return {
    source: 'quotly',
    timestamp,
    window,
    stickerSets: packs.map((pack) => ({
      name: pack.name,
      count: pack.people,
      uniqueUsers: pack.people,
      uniqueGroups: pack.groups,
      avgUsesPerUser: 1,
      // Steady: the catalogue works growth out itself, from the window above.
      velocity: 1,
    })),
  }
}

export interface SendDeps {
  fetchFn?: typeof fetch
  delays?: number[]
}

/** Sends one batch; a retry repeats its timestamp, so the catalogue counts it once. */
export async function sendBatch(packs: PackUsage[], timestamp: number, window: ReportWindow, deps: SendDeps = {}): Promise<boolean> {
  const { fetchFn = fetch, delays = RETRY_DELAYS_MS } = deps
  const body = JSON.stringify(batchBody(packs, timestamp, window))
  for (let attempt = 0; ; attempt++) {
    let problem: unknown
    try {
      const res = await fetchFn(`${config.FSTIK_API_URI}/publishStickerSetBatch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${config.FSTIK_STATS_TOKEN}` },
        body,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
      if (res.ok) return true
      problem = res.status
      // A refusal (a wrong token, a bad body) stays one; busy and broken pass.
      if (res.status < 500 && res.status !== 409 && res.status !== 429) {
        log.warn({ status: res.status }, 'pack usage refused')
        return false
      }
    } catch (err) {
      problem = err
    }
    const delay = delays[attempt]
    if (delay === undefined) {
      log.warn({ problem }, 'pack usage not delivered')
      return false
    }
    await sleep(delay, undefined, { ref: false })
  }
}

/** Sends a window's packs one batch after another; returns how many arrived. */
export async function sendReport({ packs, active }: Pick<UsageWindow, 'packs' | 'active'>, send: typeof sendBatch = sendBatch): Promise<number> {
  const reported = packs.slice(0, MAX_REPORTED)
  const window = { end: Date.now(), active }
  let delivered = 0
  let timestamp = 0
  for (let i = 0; i < reported.length; i += BATCH_SIZE) {
    const batch = reported.slice(i, i + BATCH_SIZE)
    // The catalogue knows a batch by its timestamp: no two may share one.
    timestamp = Math.max(Date.now(), timestamp + 1)
    if (await send(batch, timestamp, window)) delivered += batch.length
  }
  return delivered
}

async function closeWindow(): Promise<void> {
  const seen = counter.size
  const window = counter.close()
  const inline = Object.fromEntries([...leftOut].sort((a, b) => b[1] - a[1]).slice(0, 10))
  leftOut = new Map()
  const delivered = await sendReport(window)
  const { packs, active, agreement } = window
  log.info({ seen, active, qualified: packs.length, delivered, agreement, inline }, 'pack usage window closed')
}

export function startPackUsage(): void {
  if (!enabled) return
  setInterval(() => void closeWindow(), WINDOW_MS).unref()
  log.info('Counting sticker pack usage in groups')
}
