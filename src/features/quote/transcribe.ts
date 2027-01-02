import type { Api } from 'grammy'
import { config } from '../../config/env'
import type { QuoteMessage } from '../../services/quote-api/types'

const DOWNLOAD_TIMEOUT_MS = 15_000

export async function downloadTelegramFile(api: Api, fileId: string): Promise<Uint8Array> {
  const { file_path: path } = await api.getFile(fileId)
  if (!path) throw new Error('getFile returned no file_path')
  const response = await fetch(`${config.BOT_API_ROOT}/file/bot${config.BOT_TOKEN}/${path}`, {
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
  })
  if (!response.ok) throw new Error(`file download answered ${response.status}`)
  return new Uint8Array(await response.arrayBuffer())
}

/** quote-asr transcribes only this much of a recording (MAX_SECONDS there). */
const HEARD_SECONDS = 40
const MAX_CHARS = 600

export interface TranscribeDeps {
  /** file_id → the file's bytes. */
  download(fileId: string): Promise<Uint8Array>
  transcribe(audio: Uint8Array): Promise<string>
  /** Best effort: a failed transcript must not fail the quote. */
  onError(error: unknown): void
}

function clip(text: string): string {
  return text.length <= MAX_CHARS ? text : `${text.slice(0, MAX_CHARS).replace(/\s+\S*$/, '')}…`
}

/** Turns each quoted voice message and round video into its words. Mutates `messages`. */
export async function addTranscripts(messages: QuoteMessage[], deps: TranscribeDeps): Promise<void> {
  // One at a time: the service is CPU-bound and shared by every chat.
  for (const message of messages) {
    const spoken = message.voice ?? message.videoNote
    const fileId = spoken?.fileId
    if (!fileId || message.text) continue
    try {
      const text = await deps.transcribe(await deps.download(fileId))
      if (text) {
        const cut = (spoken.duration ?? 0) > HEARD_SECONDS
        message.text = clip(cut ? `${text.replace(/[\s.,;:!?…-]+$/, '')}…` : text)
        if (message.voice) message.voice.transcribed = true
      }
    } catch (error) {
      deps.onError(error)
      // A service that is down would cost a timeout per voice message.
      return
    }
  }
}
