import { parseColor, type ColorSpec } from './color'
import { findStyle } from './styles'

/**
 * Pure parser for `/q` arguments. Kept 1:1 with the legacy flag syntax (minus
 * the dropped AI `*` / free-text query and the `html` flag), but more
 * forgiving and self-explaining:
 *   - flags & scale are case-insensitive (`/q Reply S2`)
 *   - colors are recognized and normalized via {@link parseColor}
 *   - tokens we can't classify go into `unknown`. The inline `/q` handler
 *     ignores them (silent tolerance, matching the legacy bot — a stray token
 *     never blocks the quote). They exist for the group `@bot` alias in
 *     mention.ts: any unknown token means the message is ordinary chatter that
 *     merely names the bot, not a bare "@bot <flags>" summon, so no quote fires.
 *
 * Token grammar (priority order):
 *   r | reply, p | png, i | img, rate, h | hidden, m | media, t | text, c | crop,
 *   s | stories                          → boolean flags
 *   s<number>  (s2, s1.5, s-1)           → scale
 *   <integer>  (3, -3)                   → count (negative = quote backwards)
 *   a style id (court, mugshot, frog)    → style, for this quote only
 *   a color    (#hex, hex, name, rgb(),  → color
 *               a/b, //x, random, transparent)
 *   else                                 → unknown[]
 */
export interface ParsedQuoteArgs {
  reply: boolean
  png: boolean
  img: boolean
  rate: boolean
  hidden: boolean
  media: boolean
  text: boolean
  crop: boolean
  stories: boolean
  count?: number
  scale?: number
  color?: ColorSpec
  style?: string
  unknown: string[]
}

const ALIASES = {
  reply: ['r', 'reply'],
  png: ['p', 'png'],
  img: ['i', 'img'],
  rate: ['rate'],
  hidden: ['h', 'hidden'],
  media: ['m', 'media'],
  text: ['t', 'text'],
  crop: ['c', 'crop'],
  stories: ['s', 'stories'],
} as const

type BooleanFlag = keyof typeof ALIASES
const FLAG_KEYS = Object.keys(ALIASES) as BooleanFlag[]

const SCALE_RE = /^s([+-]?(?:\d*\.)?\d+)$/
const INT_RE = /^-?\d+$/

export function parseQuoteArgs(argString: string): ParsedQuoteArgs {
  const result: ParsedQuoteArgs = {
    reply: false,
    png: false,
    img: false,
    rate: false,
    hidden: false,
    media: false,
    text: false,
    crop: false,
    stories: false,
    unknown: [],
  }

  for (const token of argString.trim().split(/\s+/).filter(Boolean)) {
    const lower = token.toLowerCase()

    const flag = FLAG_KEYS.find((key) => (ALIASES[key] as readonly string[]).includes(lower))
    if (flag) {
      result[flag] = true
      continue
    }

    const scale = SCALE_RE.exec(lower)
    if (scale) {
      result.scale = parseFloat(scale[1]!)
      continue
    }

    if (result.count === undefined && INT_RE.test(token)) {
      result.count = parseInt(token, 10)
      continue
    }

    const style = result.style === undefined ? findStyle(lower) : undefined
    if (style) {
      result.style = style.id
      continue
    }

    if (result.color === undefined) {
      const color = parseColor(token)
      if (color) {
        result.color = color
        continue
      }
    }

    result.unknown.push(token)
  }

  return result
}
