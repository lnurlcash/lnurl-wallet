import {afterEach, describe, expect, it, vi} from 'vitest'
import {
  buildNoteUrl,
  fetchNoteInfo,
  fetchNoteInfoByHash,
  meltNote,
  requestInvoice,
  sendNoteInternally,
  withNewK1,
  withoutK1,
  withoutSignature
} from './index'

// A URL whose parsed `href` cannot be read back, while the original input
// still parses. Every part setter or searchParams mutator on one must be
// refused before anything changes.
const BAD = 'https://poison.example/cb'
const UNREADABLE = 'https://[unreadable'
const real = URL
const mutations: string[] = []

class StubUrl extends real {
  constructor(input: string | URL, base?: string | URL) {
    if (String(input) === UNREADABLE) throw new TypeError('Invalid URL')
    super(input, base)
  }
  override get href(): string {
    return this.hostname === 'poison.example' ? UNREADABLE : super.href
  }
  override get searchParams(): URLSearchParams {
    const params = super.searchParams
    for (const name of ['set', 'append', 'delete', 'sort'] as const) {
      const original = params[name].bind(params) as (...a: string[]) => void
      ;(params as any)[name] = (...a: string[]) => {
        mutations.push(name)
        original(...a)
      }
    }
    return params
  }
}

const stub = () => {
  mutations.length = 0
  vi.stubGlobal('URL', StubUrl)
}
afterEach(() => vi.unstubAllGlobals())

const K1 = 'a'.repeat(64)
const refused = async (run: () => unknown) => {
  const fetchSpy = vi.fn()
  vi.stubGlobal('fetch', fetchSpy)
  let error: unknown
  try {
    await run()
  } catch (err) {
    error = err
  }
  expect(error).toBeInstanceOf(Error)
  expect((error as Error).name).not.toBe('AbortError')
  expect(mutations).toEqual([])
  expect(fetchSpy).not.toHaveBeenCalled()
}

describe('a URL that cannot be read back is refused before it is changed', () => {
  it('requestInvoice', async () => {
    stub()
    await refused(() => requestInvoice(BAD, 1000))
  })
  it('sendNoteInternally', async () => {
    stub()
    await refused(() =>
      sendNoteInternally(
        {
          callback: BAD,
          withdrawLink: 'lnurlw://mint.example/w',
          minSendable: 1000,
          maxSendable: 1_000_000
        },
        'https://mint.example/w',
        K1,
        1000
      )
    )
  })
  it('fetchNoteInfoByHash', async () => {
    stub()
    await refused(() => fetchNoteInfoByHash(`${BAD}?k1=${K1}`, K1))
  })
  it('fetchNoteInfo', async () => {
    stub()
    await refused(() => fetchNoteInfo(`${BAD}?k1=${K1}`))
  })
  it('meltNote', async () => {
    stub()
    await refused(() => meltNote(BAD, K1, 'lnbc1'))
  })
  it('buildNoteUrl', async () => {
    stub()
    await refused(() => buildNoteUrl(BAD, K1, 1000))
  })
  it('withNewK1', async () => {
    stub()
    await refused(() => withNewK1(BAD, K1, 1000))
  })
  it('withoutK1', async () => {
    stub()
    await refused(() => withoutK1(BAD, 1000))
  })
  it('withoutSignature', async () => {
    stub()
    await refused(() => withoutSignature(`${BAD}?c=x`))
  })
})

describe('ordinary URLs are built as before', () => {
  it('gives the same output with and without the stub', () => {
    const url = 'https://mint.example/w?k1=abc'
    const plain = [
      buildNoteUrl(url, K1, 1000),
      withNewK1(url, K1, 1000),
      withoutK1(url, 1000),
      withoutSignature(url)
    ]
    stub()
    expect([
      buildNoteUrl(url, K1, 1000),
      withNewK1(url, K1, 1000),
      withoutK1(url, 1000),
      withoutSignature(url)
    ]).toEqual(plain)
  })
})
