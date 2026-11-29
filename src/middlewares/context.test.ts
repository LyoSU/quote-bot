import { describe, it, expect, vi } from 'vitest'
import type { BotContext } from '../core/types'

const { getOrCreateGroup, migrateGroupChatId, getOrCreateUser } = vi.hoisted(() => ({
  getOrCreateGroup: vi.fn(),
  migrateGroupChatId: vi.fn(async () => {}),
  getOrCreateUser: vi.fn(async () => ({})),
}))
vi.mock('../db/repositories/group-repository', () => ({ getOrCreateGroup, migrateGroupChatId }))
vi.mock('../db/repositories/user-repository', () => ({ getOrCreateUser }))
vi.mock('../db/member-tracker', () => ({ trackMember: vi.fn() }))
vi.mock('../services/stats/stats-service', () => ({ statsService: { record: vi.fn() } }))

import { contextMiddleware } from './context'

const from = { id: 7, is_bot: false, first_name: 'A' }

describe('contextMiddleware group migration', () => {
  it.each([
    ['migrate_from_chat_id in the new supergroup', { id: -1001, type: 'supergroup' }, { migrate_from_chat_id: -100 }],
    ['migrate_to_chat_id in the old group', { id: -100, type: 'group' }, { migrate_to_chat_id: -1001 }],
  ])('moves the group row on %s without resolving a group', async (_name, chat, fields) => {
    getOrCreateGroup.mockClear()
    migrateGroupChatId.mockClear()
    const next = vi.fn(async () => {})
    const ctx = { chat, from, message: { message_id: 1, chat, from, ...fields } } as unknown as BotContext
    await contextMiddleware(ctx, next)
    expect(migrateGroupChatId).toHaveBeenCalledExactlyOnceWith(-100, -1001)
    expect(getOrCreateGroup).not.toHaveBeenCalled() // would upsert a fresh default-settings row
    expect(next).not.toHaveBeenCalled()
  })
})
