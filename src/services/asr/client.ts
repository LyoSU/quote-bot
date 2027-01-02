/** HTTP client for quote-asr, the speech-to-text service (TinyASR). */

/** `langs`: what the chat is likely to speak, to choose the language of short recordings. */
export type Transcribe = (audio: Uint8Array, langs?: string[]) => Promise<string>

export interface AsrClientOptions {
  uri: string
  key?: string
  timeoutMs?: number
  fetch?: typeof fetch
}

export function createAsrClient({ uri, key, timeoutMs = 20_000, fetch: request = fetch }: AsrClientOptions): Transcribe {
  return async (audio, langs = []) => {
    const response = await request(`${uri}/transcribe`, {
      method: 'POST',
      headers: {
        'content-type': 'application/octet-stream',
        ...(key ? { 'x-asr-key': key } : {}),
        ...(langs.length ? { 'x-asr-langs': langs.join(',') } : {}),
      },
      body: new Uint8Array(audio),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok) throw new Error(`quote-asr answered ${response.status}`)
    const body = (await response.json()) as { text?: unknown }
    return typeof body.text === 'string' ? body.text.trim() : ''
  }
}
