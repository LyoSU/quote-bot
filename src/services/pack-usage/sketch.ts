/**
 * How many different ids were seen, without keeping them.
 *
 * Exact up to {@link EXACT_LIMIT} ids (32-bit hashes in a Set), then a
 * HyperLogLog of 1 KB (about 3% off). Most packs never leave the exact stage,
 * so a window over a hundred thousand packs stays in tens of megabytes.
 */
const EXACT_LIMIT = 128
const INDEX_BITS = 10
const REGISTERS = 1 << INDEX_BITS

/** 32-bit mix of an id (Telegram ids go past 2^32) with the window's salt. */
export function hashId(id: number, salt: number): number {
  const abs = Math.abs(id)
  let h = (salt ^ (abs >>> 0) ^ Math.imul(Math.floor(abs / 2 ** 32) + 1, 0x9e3779b1)) >>> 0
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b)
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35)
  return (h ^ (h >>> 16)) >>> 0
}

function estimate(registers: Uint8Array): number {
  const m = registers.length
  let sum = 0
  let empty = 0
  for (const rank of registers) {
    sum += 2 ** -rank
    if (rank === 0) empty++
  }
  const raw = ((0.7213 / (1 + 1.079 / m)) * m * m) / sum
  // Linear counting is the better estimate while registers are still empty.
  if (raw <= 2.5 * m && empty > 0) return Math.round(m * Math.log(m / empty))
  return Math.round(raw)
}

export class DistinctSketch {
  private exact: Set<number> | null = new Set()
  private registers: Uint8Array | null = null

  /** Whether this hash was (as far as the sketch can tell) not seen before. */
  add(hash: number): boolean {
    if (this.exact) {
      if (this.exact.has(hash)) return false
      this.exact.add(hash)
      if (this.exact.size > EXACT_LIMIT) {
        this.registers = new Uint8Array(REGISTERS)
        for (const seen of this.exact) this.note(seen)
        this.exact = null
      }
      return true
    }
    return this.note(hash)
  }

  get size(): number {
    if (this.exact) return this.exact.size
    return estimate(this.registers as Uint8Array)
  }

  /**
   * The ids split in two by a bit of their hash, a random half each: two
   * independent counts of one thing, at no extra memory.
   */
  get halves(): [number, number] {
    if (this.exact) {
      let upper = 0
      for (const hash of this.exact) upper += hash >>> 31
      return [this.exact.size - upper, upper]
    }
    // The register index is the hash's top bits, so its first bit is the split.
    const registers = this.registers as Uint8Array
    return [estimate(registers.subarray(0, REGISTERS / 2)), estimate(registers.subarray(REGISTERS / 2))]
  }

  private note(hash: number): boolean {
    const registers = this.registers as Uint8Array
    const index = hash >>> (32 - INDEX_BITS)
    const rank = Math.min(Math.clz32((hash << INDEX_BITS) >>> 0), 32 - INDEX_BITS) + 1
    if (rank <= (registers[index] ?? 0)) return false
    registers[index] = rank
    return true
  }
}
