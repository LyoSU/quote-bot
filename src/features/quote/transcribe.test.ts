import { describe, expect, it, vi } from 'vitest'
import type { QuoteMessage } from '../../services/quote-api/types'
import { addTranscripts } from './transcribe'

const voice = (extra: Partial<QuoteMessage> = {}): QuoteMessage => ({
  voice: { duration: 5, fileId: 'f1' },
  ...extra,
})

const deps = (transcribe: () => Promise<string>) => ({
  download: vi.fn(async () => new Uint8Array([1])),
  transcribe: vi.fn(transcribe),
  onError: vi.fn(),
})

describe('addTranscripts', () => {
  it('puts the transcript under the waveform', async () => {
    const messages = [voice()]
    await addTranscripts(messages, deps(async () => 'привіт'))
    expect(messages[0]?.text).toBe('привіт')
    expect(messages[0]?.voice?.transcribed).toBe(true)
  })

  it('leaves captions alone', async () => {
    const d = deps(async () => 'x')
    const messages = [voice({ text: 'caption' })]
    await addTranscripts(messages, d)
    expect(messages[0]?.text).toBe('caption')
    expect(d.download).not.toHaveBeenCalled()
  })

  it('marks a recording longer than what is transcribed', async () => {
    const messages = [voice({ voice: { duration: 381, fileId: 'f2' } })]
    await addTranscripts(messages, deps(async () => 'і тоді я кажу.'))
    expect(messages[0]?.text).toBe('і тоді я кажу…')
  })

  it('hears a round video too', async () => {
    const messages: QuoteMessage[] = [{ videoNote: { duration: 12, fileId: 'n1' } }]
    const d = deps(async () => 'привіт із кружка')
    await addTranscripts(messages, d)
    expect(d.download).toHaveBeenCalledWith('n1')
    expect(messages[0]?.text).toBe('привіт із кружка')
  })

  it('clips a long transcript at a word boundary', async () => {
    const messages = [voice()]
    await addTranscripts(messages, deps(async () => 'слово '.repeat(200)))
    expect(messages[0]?.text?.length).toBeLessThanOrEqual(601)
    expect(messages[0]?.text?.endsWith('слово…')).toBe(true)
  })

  it('keeps the quote when the service fails', async () => {
    const d = deps(async () => Promise.reject(new Error('down')))
    const messages = [voice()]
    await addTranscripts(messages, d)
    expect(messages[0]?.text).toBeUndefined()
    expect(d.onError).toHaveBeenCalledOnce()
  })
})
