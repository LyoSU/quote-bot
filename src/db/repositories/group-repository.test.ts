import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Chat } from 'grammy/types'
import type { Types } from 'mongoose'
import type { GroupDoc } from '../models/group'

const { findOneAndUpdate, updateOne, deleteOne } = vi.hoisted(() => ({
  findOneAndUpdate: vi.fn(),
  updateOne: vi.fn(),
  deleteOne: vi.fn(),
}))
vi.mock('../models/group', () => ({ Group: { findOneAndUpdate, updateOne, deleteOne } }))

const lean = <T>(value: T): { lean: () => Promise<T> } => ({ lean: () => Promise.resolve(value) })
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

const chat: Chat.SupergroupChat = { id: -100, type: 'supergroup', title: 'Lair' }

function makeDoc(): GroupDoc {
  return {
    _id: 'oid-100' as unknown as Types.ObjectId,
    group_id: -100,
    title: 'Lair',
  } as unknown as GroupDoc
}

// The cache is module-level state — a fresh import per test isolates it.
async function loadRepo(): Promise<typeof import('./group-repository.js')> {
  return import('./group-repository.js')
}

beforeEach(() => {
  vi.resetModules()
  vi.clearAllMocks()
})

describe('group repository cache', () => {
  it('serves repeat lookups from memory — one DB roundtrip', async () => {
    const repo = await loadRepo()
    findOneAndUpdate.mockReturnValue(lean(makeDoc()))

    const first = await repo.getOrCreateGroup(chat)
    const second = await repo.getOrCreateGroup(chat)

    expect(findOneAndUpdate).toHaveBeenCalledTimes(1)
    expect(second).toBe(first)
  })

  it('does not write while title/username are unchanged (write-on-change)', async () => {
    const repo = await loadRepo()
    findOneAndUpdate.mockReturnValue(lean(makeDoc()))

    await repo.getOrCreateGroup(chat)
    await repo.getOrCreateGroup(chat)
    await tick()

    expect(updateOne).not.toHaveBeenCalled()
  })

  it('writes a renamed group through and patches the cached copy in place', async () => {
    const repo = await loadRepo()
    findOneAndUpdate.mockReturnValue(lean(makeDoc()))
    updateOne.mockResolvedValue({})

    await repo.getOrCreateGroup(chat)
    await repo.getOrCreateGroup({ ...chat, title: 'New Lair' })
    await tick() // profile sync is fire-and-forget

    expect(updateOne).toHaveBeenCalledTimes(1)
    expect(findOneAndUpdate).toHaveBeenCalledTimes(1) // still cached

    const third = await repo.getOrCreateGroup({ ...chat, title: 'New Lair' })
    await tick()
    expect(third.title).toBe('New Lair')
    expect(updateOne).toHaveBeenCalledTimes(1) // patched copy — no re-write
  })

  it('invalidates on a settings write — the next lookup re-reads', async () => {
    const repo = await loadRepo()
    findOneAndUpdate.mockReturnValue(lean(makeDoc()))
    updateOne.mockResolvedValue({})

    const group = await repo.getOrCreateGroup(chat)
    await repo.updateGroupSettings(group, { 'settings.rate': true })
    await repo.getOrCreateGroup(chat)

    expect(findOneAndUpdate).toHaveBeenCalledTimes(2)
  })

  it('invalidates when the sticker set changes', async () => {
    const repo = await loadRepo()
    findOneAndUpdate.mockReturnValue(lean(makeDoc()))
    updateOne.mockResolvedValue({})

    const group = await repo.getOrCreateGroup(chat)
    await repo.setGroupStickerSet(group, 'pack_by_bot')
    await repo.getOrCreateGroup(chat)

    expect(findOneAndUpdate).toHaveBeenCalledTimes(2)
  })

  it('$unsets the username of a group that went private, on both lookup paths', async () => {
    const repo = await loadRepo()
    findOneAndUpdate.mockReturnValue(lean({ ...makeDoc(), username: 'lair' }))
    updateOne.mockResolvedValue({})

    await repo.getOrCreateGroup(chat) // cache miss: upsert
    const upsert = findOneAndUpdate.mock.calls[0]?.[1] as { $set: object; $unset?: object }
    expect(upsert.$unset).toEqual({ username: 1 })
    expect(Object.values(upsert.$set)).not.toContain(undefined)

    await repo.getOrCreateGroup(chat) // cache hit: sync the stale cached username away
    await tick()
    const sync = updateOne.mock.calls[0]?.[1] as { $set: object; $unset?: object }
    expect(sync.$unset).toEqual({ username: 1 })
  })
})

describe('migrateGroupChatId (group → supergroup upgrade)', () => {
  const dup = (): Error => Object.assign(new Error('E11000 duplicate key'), { code: 11000 })

  it('moves the existing row to the new chat id, keeping its _id', async () => {
    const repo = await loadRepo()
    updateOne.mockResolvedValue({})
    await repo.migrateGroupChatId(-100, -1001)
    expect(updateOne).toHaveBeenCalledExactlyOnceWith({ group_id: -100 }, { $set: { group_id: -1001 } })
  })

  it('drops both cache keys', async () => {
    const repo = await loadRepo()
    findOneAndUpdate.mockReturnValue(lean(makeDoc()))
    updateOne.mockResolvedValue({})
    await repo.getOrCreateGroup(chat)
    await repo.getOrCreateGroup({ ...chat, id: -1001 })
    await repo.migrateGroupChatId(-100, -1001)
    await repo.getOrCreateGroup(chat)
    await repo.getOrCreateGroup({ ...chat, id: -1001 })
    expect(findOneAndUpdate).toHaveBeenCalledTimes(4)
  })

  it('replaces an empty row created under the new id before the migration arrived', async () => {
    const repo = await loadRepo()
    updateOne.mockRejectedValueOnce(dup()).mockResolvedValue({})
    deleteOne.mockResolvedValue({ deletedCount: 1 })
    await repo.migrateGroupChatId(-100, -1001)
    expect(deleteOne).toHaveBeenCalledExactlyOnceWith({ group_id: -1001, quoteCounter: { $in: [0, null] } })
    expect(updateOne).toHaveBeenCalledTimes(2)
  })

  it('leaves a new-id row that already has quotes alone', async () => {
    const repo = await loadRepo()
    updateOne.mockRejectedValueOnce(dup())
    deleteOne.mockResolvedValue({ deletedCount: 0 })
    await repo.migrateGroupChatId(-100, -1001)
    expect(updateOne).toHaveBeenCalledTimes(1)
  })
})
