import { setTimeout as sleep } from 'node:timers/promises'
import type { Message } from 'grammy/types'
import { config } from '../../config/env'
import { logger } from '../../core/logger'
import { PackUsageCounter, type PackUsage } from './counter'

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

/** Whether a group message is a person sending a sticker of a pack. */
export function packUseOf(msg: Message): { pack: string; userId: number } | null {
  const pack = msg.sticker?.set_name
  // `sender_chat`: a channel, an anonymous admin or a linked channel's post.
  if (!pack || !msg.from || msg.from.is_bot || msg.sender_chat) return null
  return { pack, userId: msg.from.id }
}

/** Counts a group message, if it is one. O(1), memory only; off without a token. */
export function recordPackUse(msg: Message, chatId: number): void {
  if (!enabled) return
  const use = packUseOf(msg)
  if (use) counter.record(use.pack, use.userId, chatId)
}

/** The catalogue's batch format. Uses are people: repeats are not counted at all. */
export function batchBody(packs: PackUsage[], timestamp: number): Record<string, unknown> {
  return {
    source: 'quotly',
    timestamp,
    stickerSets: packs.map((pack) => ({
      name: pack.name,
      count: pack.people,
      uniqueUsers: pack.people,
      uniqueGroups: pack.groups,
      avgUsesPerUser: 1,
      velocity: pack.growth,
    })),
  }
}

export interface SendDeps {
  fetchFn?: typeof fetch
  delays?: number[]
}

/** Sends one batch; a retry repeats its timestamp, so the catalogue counts it once. */
export async function sendBatch(packs: PackUsage[], timestamp: number, deps: SendDeps = {}): Promise<boolean> {
  const { fetchFn = fetch, delays = RETRY_DELAYS_MS } = deps
  const body = JSON.stringify(batchBody(packs, timestamp))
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
export async function sendReport(packs: PackUsage[], send: typeof sendBatch = sendBatch): Promise<number> {
  const reported = packs.slice(0, MAX_REPORTED)
  let delivered = 0
  let timestamp = 0
  for (let i = 0; i < reported.length; i += BATCH_SIZE) {
    const batch = reported.slice(i, i + BATCH_SIZE)
    // The catalogue knows a batch by its timestamp: no two may share one.
    timestamp = Math.max(Date.now(), timestamp + 1)
    if (await send(batch, timestamp)) delivered += batch.length
  }
  return delivered
}

async function closeWindow(): Promise<void> {
  const seen = counter.size
  const packs = counter.close()
  const delivered = await sendReport(packs)
  log.info({ seen, qualified: packs.length, delivered }, 'pack usage window closed')
}

export function startPackUsage(): void {
  if (!enabled) return
  setInterval(() => void closeWindow(), WINDOW_MS).unref()
  log.info('Counting sticker pack usage in groups')
}
