/** Structural view of a source message's content-protection flags. */
export interface ProtectedSource {
  has_protected_content?: boolean
  reply_to_message?: { has_protected_content?: boolean }
}

/**
 * True when any message a quote draws from — a source, an album part, or the
 * reply shown in its reply block — is protected (`has_protected_content`: a
 * chat with saving restricted, or a message sent with protect_content). Such a
 * quote may only be delivered protected, and never archived: an archived
 * sticker's file id is reusable from inline mode, the Mini App and `/q_<id>`
 * anywhere else.
 */
export function hasProtectedContent(sources: ProtectedSource[]): boolean {
  return sources.some((m) => m.has_protected_content || m.reply_to_message?.has_protected_content)
}
