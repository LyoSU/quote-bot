import { config } from '../../config/env'
import { logger } from '../../core/logger'

const log = logger.child({ module: 'wrapped' })

/**
 * The poster comes a few seconds into a build, but the build may wait in the builder's
 * queue behind others. Just under the five minutes after which Node's fetch gives up on
 * response headers by itself.
 */
const BUILD_TIMEOUT_MS = 280_000
const POSTER_TIMEOUT_MS = 15_000

export type MuseumPoster =
  /** The museum is built or being finished; `poster` is the JPEG the bot posts as its entrance. */
  | { status: 'ready'; poster: Uint8Array }
  /** The chat has too few quotes this year to fill the halls. */
  | { status: 'too_little' }
  /** The builder is off, busy, unreachable or failed — worth another try later. */
  | { status: 'unavailable' }

const UNAVAILABLE: MuseumPoster = { status: 'unavailable' }

function headers(): Record<string, string> {
  return config.WRAPPED_API_KEY ? { 'x-wrapped-key': config.WRAPPED_API_KEY } : {}
}

/**
 * Asks the builder for a chat's museum (built now, or reused if it has a recent one)
 * and returns its poster. The builder answers `wait=poster` as soon as the poster exists
 * and finishes the halls meanwhile; the web app waits for those when the button is pressed.
 * Never throws: every failure is a status the caller words.
 */
export async function fetchMuseumPoster(chatId: number): Promise<MuseumPoster> {
  const base = config.WRAPPED_API_URI
  if (!base) return UNAVAILABLE
  try {
    const built = await fetch(`${base}/museums/${chatId}?wait=poster`, {
      method: 'POST',
      headers: headers(),
      signal: AbortSignal.timeout(BUILD_TIMEOUT_MS),
    })
    if (built.status === 422) return { status: 'too_little' }
    if (!built.ok) {
      log.warn({ status: built.status }, 'museum build refused')
      return UNAVAILABLE
    }
    const body = (await built.json()) as { v?: unknown }
    if (typeof body.v !== 'string' || !/^\d{1,16}$/.test(body.v)) return UNAVAILABLE

    const poster = await fetch(`${base}/museums/${chatId}/${body.v}/poster.jpg`, {
      headers: headers(),
      signal: AbortSignal.timeout(POSTER_TIMEOUT_MS),
    })
    if (!poster.ok) {
      log.warn({ status: poster.status }, 'museum poster missing')
      return UNAVAILABLE
    }
    return { status: 'ready', poster: new Uint8Array(await poster.arrayBuffer()) }
  } catch (err) {
    log.warn({ err }, 'museum builder unreachable')
    return UNAVAILABLE
  }
}
