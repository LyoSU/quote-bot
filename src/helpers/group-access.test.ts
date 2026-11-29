import { describe, expect, it, vi } from 'vitest'
import type { Api } from 'grammy'

vi.mock('../db/models', () => ({
  Group: { findById: vi.fn(() => ({ select: () => ({ lean: async () => ({ group_id: -100 }) }) })) },
}))
import { isMemberOfGroup } from './group-access'

function api(getChatMember: (chatId: number, userId: number) => Promise<unknown>): Api {
  return { getChatMember: vi.fn(getChatMember) } as unknown as Api
}

describe('isMemberOfGroup', () => {
  it.each([
    ['creator', true],
    ['administrator', true],
    ['member', true],
    ['left', false],
    ['kicked', false],
  ])('%s → %s', async (status, expected) => {
    const a = api(async () => ({ status }))
    await expect(isMemberOfGroup(a, '507f1f77bcf86cd799439011', Math.floor(Math.random() * 1e9))).resolves.toBe(expected)
  })

  it('a restricted user counts only while still in the chat', async () => {
    await expect(isMemberOfGroup(api(async () => ({ status: 'restricted', is_member: true })), '507f1f77bcf86cd799439011', 11)).resolves.toBe(true)
    await expect(isMemberOfGroup(api(async () => ({ status: 'restricted', is_member: false })), '507f1f77bcf86cd799439011', 12)).resolves.toBe(false)
  })

  it('caches the answer, but not a failed lookup', async () => {
    const failing = api(async () => {
      throw new Error('timeout')
    })
    await expect(isMemberOfGroup(failing, '507f1f77bcf86cd799439011', 21)).resolves.toBe(false)
    const ok = api(async () => ({ status: 'member' }))
    await expect(isMemberOfGroup(ok, '507f1f77bcf86cd799439011', 21)).resolves.toBe(true)
    await expect(isMemberOfGroup(ok, '507f1f77bcf86cd799439011', 21)).resolves.toBe(true)
    expect(ok.getChatMember).toHaveBeenCalledTimes(1)
  })
})
