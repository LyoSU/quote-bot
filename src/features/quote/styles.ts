import catalog from './styles.json'

/**
 * The bubble styles a quote can wear. The list is not kept here: styles.json is
 * written by quote-api (`node scripts/export-styles.js <this file>`), which owns
 * the styles, their titles and the order a picker shows them in.
 */
export type QuoteStylePref = string

export interface QuoteStyle {
  id: QuoteStylePref
  title: { en: string; uk: string }
  when: { en: string; uk: string }
  group: string
  /** The user's bubble color applies (a themed style has its own palette). */
  color: boolean
}

export const QUOTE_STYLES: readonly QuoteStyle[] = catalog
export const DEFAULT_STYLE: QuoteStylePref = 'glass'

const byId = new Map(QUOTE_STYLES.map((s) => [s.id, s]))

export function findStyle(id: string | null | undefined): QuoteStyle | undefined {
  return id ? byId.get(id) : undefined
}

/** A stored value may name a style that no longer exists. */
export function resolveStyle(id: string | null | undefined): QuoteStylePref {
  return findStyle(id)?.id ?? DEFAULT_STYLE
}

/** Themed styles carry titles in Ukrainian and English; other locales read English. */
export function styleTitle(id: string, locale: string | undefined): string {
  const style = findStyle(id) ?? findStyle(DEFAULT_STYLE)!
  return locale === 'uk' ? style.title.uk : style.title.en
}

export interface StyleChoice {
  /** Named in the command (`/q court`): this quote only, every message. */
  flag?: string
  /** The chat's own choice. */
  group?: string | null
  /** The choice of whoever makes the quote. */
  caller?: string | null
  inGroup: boolean
}

/**
 * The style of the quote as a whole. In a group the caller's own theme is not
 * put on other people's words — each author brings their own, see
 * {@link authorStyle}; only the caller's plain look (glass / classic) applies.
 */
export function quoteStyle({ flag, group, caller, inGroup }: StyleChoice): string | undefined {
  if (flag) return flag
  if (group) return group
  if (!caller) return undefined
  return !inGroup || findStyle(caller)?.color ? caller : undefined
}

/** The theme an author picked for themselves, when it may replace the quote's. */
export function authorStyle(own: string | null | undefined): string | undefined {
  const style = findStyle(own)
  return style && !style.color ? style.id : undefined
}
