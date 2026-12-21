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
 *   • Growth is measured against the pack's own last day.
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
/** Windows a pack's growth is measured against: a day of six-hour windows. */
const BASELINE_WINDOWS = 4
const MAX_GROWTH = 10

/** QuotLy's own packs hold people's messages, so they are never reported. */
const QUOTE_PACK = /_by_quotlybot$/i

export interface PackUsage {
  name: string
  people: number
  groups: number
  /** People now against the pack's average window of the last day; 1 = steady. */
  growth: number
}

interface Entry {
  people: DistinctSketch
  /** The groups and the people each brought, until there are {@link GROUPS_TRACKED}; then a sketch. */
  groups: Map<number, number> | DistinctSketch
}

export class PackUsageCounter {
  private packs = new Map<string, Entry>()
  private salt = randomInt(2 ** 32)
  private history: Array<Map<string, number>> = []

  constructor(private readonly maxPacks = MAX_PACKS) {}

  record(packName: string, userId: number, chatId: number): void {
    if (QUOTE_PACK.test(packName)) return
    let entry = this.packs.get(packName)
    if (!entry) {
      if (this.packs.size >= this.maxPacks) this.letGoOfRare()
      if (this.packs.size >= this.maxPacks) return
      entry = { people: new DistinctSketch(), groups: new Map() }
      this.packs.set(packName, entry)
    }

    const group = hashId(chatId, this.salt)
    const person = hashId(userId, this.salt)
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
  close(): PackUsage[] {
    const people = new Map<string, number>()
    const report: PackUsage[] = []
    for (const [name, entry] of this.packs) {
      const count = entry.people.size
      const groups = entry.groups.size
      if (count < MIN_PEOPLE || groups < MIN_GROUPS) continue
      people.set(name, count)
      report.push({ name, people: count, groups, growth: this.growth(name, count) })
    }

    this.history.push(people)
    if (this.history.length > BASELINE_WINDOWS) this.history.shift()
    this.packs = new Map()
    this.salt = randomInt(2 ** 32)
    return report.sort((a, b) => b.people - a.people || b.groups - a.groups || (a.name < b.name ? -1 : 1))
  }

  get size(): number {
    return this.packs.size
  }

  /** Steady until a full day is known: a restart must not make every pack "rise". */
  private growth(name: string, count: number): number {
    if (this.history.length < BASELINE_WINDOWS) return 1
    const total = this.history.reduce((sum, window) => sum + (window.get(name) ?? 0), 0)
    const usual = Math.max(MIN_PEOPLE, total / BASELINE_WINDOWS)
    return Math.min(MAX_GROWTH, Math.round((count / usual) * 100) / 100)
  }

  private letGoOfRare(): void {
    for (const [name, entry] of this.packs) {
      if (entry.people.size <= 1) this.packs.delete(name)
    }
  }
}
