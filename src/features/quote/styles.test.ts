import { describe, it, expect } from 'vitest'
import { authorStyle, QUOTE_STYLES, quoteStyle, resolveStyle, styleTitle } from './styles'

describe('quoteStyle', () => {
  it('lets the command win, then the chat, then the caller', () => {
    expect(quoteStyle({ flag: 'court', group: 'frog', caller: 'cat', inGroup: true })).toBe('court')
    expect(quoteStyle({ group: 'frog', caller: 'cat', inGroup: true })).toBe('frog')
    expect(quoteStyle({ caller: 'cat', inGroup: false })).toBe('cat')
  })

  it("does not put the caller's own theme on other people in a group", () => {
    expect(quoteStyle({ caller: 'cat', inGroup: true })).toBeUndefined()
    expect(quoteStyle({ caller: 'classic', inGroup: true })).toBe('classic')
  })
})

describe('authorStyle', () => {
  it('is a theme only: a plain look never overrides the chat', () => {
    expect(authorStyle('goose')).toBe('goose')
    expect(authorStyle('classic')).toBeUndefined()
    expect(authorStyle('gone')).toBeUndefined()
    expect(authorStyle(undefined)).toBeUndefined()
  })
})

describe('the catalog', () => {
  it('gives every style a unique id, a title and a moment in both languages', () => {
    expect(new Set(QUOTE_STYLES.map((s) => s.id)).size).toBe(QUOTE_STYLES.length)
    for (const s of QUOTE_STYLES) {
      expect(s.id).toMatch(/^\w+$/)
      for (const text of [s.title.en, s.title.uk, s.when.en, s.when.uk]) expect(text).toBeTruthy()
    }
  })

  it('falls back for unknown ids and other locales', () => {
    expect(resolveStyle('gone')).toBe('glass')
    expect(styleTitle('court', 'de')).toBe('Courtroom')
  })
})
