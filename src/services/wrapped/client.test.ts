import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../config/env', () => ({ config: { WRAPPED_API_URI: 'http://wrapped:4890', WRAPPED_API_KEY: 'k' } }))
vi.mock('../../core/logger', () => ({ logger: { child: () => ({ warn: vi.fn() }) } }))
import { config } from '../../config/env'
import { fetchMuseumPoster } from './client'

const cfg = config as { WRAPPED_API_URI?: string }
type Call = [string, { method?: string; headers: Record<string, string> }]

afterEach(() => {
  vi.unstubAllGlobals()
  cfg.WRAPPED_API_URI = 'http://wrapped:4890'
})

describe('fetchMuseumPoster', () => {
  it('asks for a build, then fetches its poster without waiting for the rest', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ v: '1797673672296' }))
      .mockResolvedValueOnce(new Response(new Uint8Array([9, 8, 7])))
    vi.stubGlobal('fetch', fetchMock)

    const result = await fetchMuseumPoster(-1001234567890)

    expect(result).toEqual({ status: 'ready', poster: new Uint8Array([9, 8, 7]) })
    const [build, poster] = fetchMock.mock.calls as unknown as [Call, Call]
    expect(build[0]).toBe('http://wrapped:4890/museums/-1001234567890?wait=poster')
    expect(build[1].method).toBe('POST')
    expect(build[1].headers['x-wrapped-key']).toBe('k')
    expect(poster[0]).toBe('http://wrapped:4890/museums/-1001234567890/1797673672296/poster.jpg')
  })

  it('tells a chat with too few quotes apart from a failure', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'too_little' }, { status: 422 })))
    expect(await fetchMuseumPoster(-1)).toEqual({ status: 'too_little' })
  })

  it('is unavailable when the builder is busy, broken, unreachable or off', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'busy' }, { status: 503 })))
    expect(await fetchMuseumPoster(-1)).toEqual({ status: 'unavailable' })

    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ v: '../../etc' })))
    expect(await fetchMuseumPoster(-1)).toEqual({ status: 'unavailable' })

    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new TypeError('fetch failed'))))
    expect(await fetchMuseumPoster(-1)).toEqual({ status: 'unavailable' })

    const never = vi.fn()
    vi.stubGlobal('fetch', never)
    cfg.WRAPPED_API_URI = undefined
    expect(await fetchMuseumPoster(-1)).toEqual({ status: 'unavailable' })
    expect(never).not.toHaveBeenCalled()
  })
})
