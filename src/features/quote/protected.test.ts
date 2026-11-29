import { describe, it, expect } from 'vitest'
import { hasProtectedContent } from './protected'

describe('hasProtectedContent', () => {
  it('flags a protected source message', () => {
    expect(hasProtectedContent([{ has_protected_content: true }])).toBe(true)
  })

  it('flags a protected reply carried on a source (the reply block)', () => {
    expect(hasProtectedContent([{ reply_to_message: { has_protected_content: true } }])).toBe(true)
  })

  it('flags a batch when any part (e.g. one album item) is protected', () => {
    expect(hasProtectedContent([{}, { has_protected_content: true }])).toBe(true)
  })

  it('passes unprotected messages', () => {
    expect(hasProtectedContent([{ has_protected_content: false }, { reply_to_message: {} }])).toBe(false)
  })
})
