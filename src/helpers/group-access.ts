import type { Api } from 'grammy'
import type { Types } from 'mongoose'
import { LruCache } from '../core/lru'
import { Group } from '../db/models'

/**
 * "Is this user in that group right now?" — the gate for reading a group's
 * archive outside the group (inline `top:`/`find:`, `/q_<id>`). A group's
 * ObjectId isn't secret forever: it rides in buttons and links, and someone
 * who left (or was banned) must not keep browsing the archive with it.
 *
 * Short TTL: a leave/ban takes effect within a minute, and an inline session
 * (a query per keystroke) costs one getChatMember.
 */
const memberCache = new LruCache<string, boolean>(20_000, 60_000)
const chatIdCache = new LruCache<string, number | null>(10_000, 10 * 60_000)

async function groupChatId(groupId: Types.ObjectId | string): Promise<number | null> {
  const key = groupId.toString()
  const cached = chatIdCache.get(key)
  if (cached !== undefined) return cached
  const doc = await Group.findById(groupId).select('group_id').lean<{ group_id?: number }>().catch(() => null)
  const chatId = typeof doc?.group_id === 'number' ? doc.group_id : null
  chatIdCache.set(key, chatId)
  return chatId
}

export async function isMemberOfGroup(api: Api, groupId: Types.ObjectId | string, userId: number): Promise<boolean> {
  const chatId = await groupChatId(groupId)
  if (chatId === null) return false
  const key = `${chatId}:${userId}`
  const cached = memberCache.get(key)
  if (cached !== undefined) return cached
  const member = await api.getChatMember(chatId, userId).catch(() => null)
  // A failed lookup denies this once but isn't remembered — a blip mustn't lock a member out.
  if (member === null) return false
  const ok =
    member.status === 'creator' ||
    member.status === 'administrator' ||
    member.status === 'member' ||
    (member.status === 'restricted' && member.is_member)
  memberCache.set(key, ok)
  return ok
}
