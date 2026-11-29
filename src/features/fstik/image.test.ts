import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Api } from 'grammy'
import { downloadTelegramFile } from './image'

const MiB = 1024 * 1024
const api = (file_size?: number) => ({ getFile: vi.fn(async () => ({ file_id: 'f', file_unique_id: 'u', file_path: 'documents/a.png', file_size })) }) as unknown as Api

/** A body of `chunks` × 1 MiB with no content-length, counting how much was pulled. */
function streamed(chunks: number): { res: Response; pulled: () => number } {
  let n = 0
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (n++ >= chunks) controller.close()
      else controller.enqueue(new Uint8Array(MiB))
    },
  })
  return { res: new Response(body), pulled: () => n }
}

afterEach(() => vi.unstubAllGlobals())

describe('downloadTelegramFile', () => {
  it('rejects a file whose reported size is over the cap without downloading it', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    await expect(downloadTelegramFile(api(30 * MiB), 'f')).rejects.toThrow('file too large')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('stops reading an unsized body as soon as it passes the cap', async () => {
    const { res, pulled } = streamed(100)
    vi.stubGlobal('fetch', vi.fn(async () => res))
    await expect(downloadTelegramFile(api(), 'f')).rejects.toThrow('file too large')
    expect(pulled()).toBeLessThan(30)
  })

  it('returns a body under the cap intact', async () => {
    const { res } = streamed(3)
    vi.stubGlobal('fetch', vi.fn(async () => res))
    expect((await downloadTelegramFile(api(), 'f')).length).toBe(3 * MiB)
  })
})
