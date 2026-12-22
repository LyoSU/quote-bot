import { randomInt } from 'node:crypto'
import { DistinctSketch, hashId } from './sketch'

/**
 * Which sticker packs people use in groups, counted fairly.
 *
 * The rules, the same for every pack:
 *   • A person counts once per pack in a window. Repeats add nothing, so
 *     flooding a sticker neither lifts a pack nor sinks a rival's.
 *   • One group brings at most {@link PEOPLE_PER_GROUP} people to a pack. A pack
 *     gets high by being used in many groups, not by one big or staged one.
 *   • Growth is not measured here: a restart would forget it. The catalogue
 *     does, from the share of {@link UsageWindow.active} a pack has.
 *
 * Nothing about a person or a group is kept: ids are hashed with a random salt
 * that lives for one window in memory, and only totals come out.
 */
export const PEOPLE_PER_GROUP = 10
export const MIN_PEOPLE = 5
export const MIN_GROUPS = 3

/** With this many groups the per-group cap can no longer decide anything. */
const GROUPS_TRACKED = 64
/** Packs held in a window; past it the packs used by one person are let go. */
const MAX_PACKS = 100_000
/** Packs whose order {@link UsageWindow.agreement} is measured on. */
const AGREEMENT_MIN_PEOPLE = 30
const AGREEMENT_MIN_PACKS = 20

/** QuotLy's own packs hold people's messages, so they are never reported. */
const QUOTE_PACK = /_by_quotlybot$/i

export interface PackUsage {
  name: string
  people: number
  groups: number
}

export interface UsageWindow {
  packs: PackUsage[]
  /** Everyone who sent a counted sticker: what a pack's people are a share of. */
  active: number
  /**
   * How far the order can be trusted: the people are split in two at random and
   * each half ranks the packs; 1 = both give the same order, 0 = chance. Null
   * with too few packs to tell.
   */
  agreement: number | null
}

interface Entry {
  people: DistinctSketch
  /** The groups and the people each brought, until there are {@link GROUPS_TRACKED}; then a sketch. */
  groups: Map<number, number> | DistinctSketch
}

export class PackUsageCounter {
  private packs = new Map<string, Entry>()
  private salt = randomInt(2 ** 32)
  private active = new DistinctSketch()

  constructor(private readonly maxPacks = MAX_PACKS) {}

  record(packName: string, userId: number, chatId: number): void {
    if (QUOTE_PACK.test(packName)) return
    const person = hashId(userId, this.salt)
    this.active.add(person)
    let entry = this.packs.get(packName)
    if (!entry) {
      if (this.packs.size >= this.maxPacks) this.letGoOfRare()
      if (this.packs.size >= this.maxPacks) return
      entry = { people: new DistinctSketch(), groups: new Map() }
      this.packs.set(packName, entry)
    }

    const group = hashId(chatId, this.salt)
    const { groups } = entry
    if (groups instanceof DistinctSketch) {
      groups.add(group)
      entry.people.add(person)
      return
    }

    const brought = groups.get(group) ?? 0
    const counted = brought < PEOPLE_PER_GROUP && entry.people.add(person)
    groups.set(group, counted ? brought + 1 : brought)
    if (groups.size > GROUPS_TRACKED) {
      const sketch = new DistinctSketch()
      for (const seen of groups.keys()) sketch.add(seen)
      entry.groups = sketch
    }
  }

  /** Ends the window: its packs, most used first, and a clean start with a new salt. */
  close(): UsageWindow {
    const packs: PackUsage[] = []
    const halves: Array<[number, number]> = []
    for (const [name, entry] of this.packs) {
      const people = entry.people.size
      const groups = entry.groups.size
      if (people < MIN_PEOPLE || groups < MIN_GROUPS) continue
      packs.push({ name, people, groups })
      if (people >= AGREEMENT_MIN_PEOPLE) halves.push(entry.people.halves)
    }
    const active = this.active.size

    this.packs = new Map()
    this.active = new DistinctSketch()
    this.salt = randomInt(2 ** 32)
    packs.sort((a, b) => b.people - a.people || b.groups - a.groups || (a.name < b.name ? -1 : 1))
    return { packs, active, agreement: halves.length < AGREEMENT_MIN_PACKS ? null : rankCorrelation(halves) }
  }

  get size(): number {
    return this.packs.size
  }

  private letGoOfRare(): void {
    for (const [name, entry] of this.packs) {
      if (entry.people.size <= 1) this.packs.delete(name)
    }
  }
}

/** Spearman's: the correlation of the two sides' ranks, ties sharing a rank. */
export function rankCorrelation(pairs: Array<[number, number]>): number {
  const a = ranks(pairs.map((pair) => pair[0]))
  const b = ranks(pairs.map((pair) => pair[1]))
  const mean = (pairs.length + 1) / 2
  let both = 0
  let varA = 0
  let varB = 0
  a.forEach((rank, i) => {
    const x = rank - mean
    const y = (b[i] as number) - mean
    both += x * y
    varA += x * x
    varB += y * y
  })
  return varA && varB ? Math.round((both / Math.sqrt(varA * varB)) * 100) / 100 : 0
}

function ranks(values: number[]): number[] {
  const order = values.map((value, at) => ({ value, at })).sort((x, y) => x.value - y.value)
  const out = new Array<number>(values.length)
  for (let i = 0; i < order.length; ) {
    let end = i
    while (end + 1 < order.length && order[end + 1]?.value === order[i]?.value) end++
    for (let j = i; j <= end; j++) out[(order[j] as { at: number }).at] = (i + end) / 2 + 1
    i = end + 1
  }
  return out
}
