import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  clearSession,
  isBooted,
  resetSessionForTests,
  subscribe,
  MAX_REFRESH_RETRY_WAIT_MS,
  REFRESH_TIMEOUT_MS,
  getAccessToken,
  getSessionUser,
  MAX_CONSECUTIVE_TRANSIENT_REFRESH_FAILURES,
  onSessionEnd,
  refreshSession,
  setSession,
} from './session'

function authResponse(token: string) {
  return new Response(
    JSON.stringify({ accessToken: token, user: { id: 'u1', displayName: 'Maya' } }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  )
}

describe('session', () => {
  afterEach(() => clearSession())

  it('FR-4: two concurrent refreshSession() calls send one request', async () => {
    const fetchStub = vi.fn(async (request: Request) => {
      void request
      await new Promise((resolve) => setTimeout(resolve, 5))
      return authResponse('t1')
    })

    const [a, b] = await Promise.all([
      refreshSession({ fetch: fetchStub, baseUrl: 'http://localhost' }),
      refreshSession({ fetch: fetchStub, baseUrl: 'http://localhost' }),
    ])

    expect(a).toBe('t1')
    expect(b).toBe('t1')
    expect(fetchStub).toHaveBeenCalledTimes(1)
    expect(fetchStub.mock.calls[0][0].url).toContain('/api/v1/auth/refresh')
    expect(getAccessToken()).toBe('t1')
  })

  it('FR-4: a refresh refused by the server clears the session', async () => {
    setSession('old', { id: 'u1' })
    const fetchStub = vi.fn(async () => new Response('{}', { status: 401 }))

    expect(await refreshSession({ fetch: fetchStub, baseUrl: 'http://localhost' })).toBeNull()
    expect(getAccessToken()).toBeNull()
  })

  describe('14yq6g334r6: a busy server (503) never signs the user out', () => {
    const base = 'http://localhost'
    const busy = (retryAfter?: string) =>
      new Response('{}', {
        status: 503,
        headers: retryAfter === undefined ? {} : { 'Retry-After': retryAfter },
      })

    afterEach(() => {
      vi.useRealTimers()
    })

    it('retries once after Retry-After and keeps the session when the retry succeeds', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout'] })
      setSession('old', { id: 'u1' })
      const fetchStub = vi
        .fn<(request: Request) => Promise<Response>>()
        .mockResolvedValueOnce(busy('1'))
        .mockResolvedValueOnce(authResponse('t2'))

      const pending = refreshSession({ fetch: fetchStub, baseUrl: base })
      await vi.advanceTimersByTimeAsync(999)
      expect(fetchStub).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)

      expect(await pending).toBe('t2')
      expect(fetchStub).toHaveBeenCalledTimes(2)
      expect(getAccessToken()).toBe('t2')
    })

    it('keeps the session when the one retry is busy too, and does not retry again', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout'] })
      setSession('old', { id: 'u1' })
      const fetchStub = vi.fn(async () => busy('1'))

      const pending = refreshSession({ fetch: fetchStub, baseUrl: base })
      await vi.advanceTimersByTimeAsync(10_000)

      expect(await pending).toBeNull()
      expect(fetchStub).toHaveBeenCalledTimes(2)
      expect(getAccessToken()).toBe('old')
    })

    it('caps a long Retry-After at 5 s', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout'] })
      setSession('old', { id: 'u1' })
      const fetchStub = vi
        .fn<(request: Request) => Promise<Response>>()
        .mockResolvedValueOnce(busy('3600'))
        .mockResolvedValueOnce(authResponse('t2'))

      const pending = refreshSession({ fetch: fetchStub, baseUrl: base })
      await vi.advanceTimersByTimeAsync(4_999)
      expect(fetchStub).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)

      expect(await pending).toBe('t2')
    })

    it('waits 1 s when Retry-After is missing', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout'] })
      const fetchStub = vi
        .fn<(request: Request) => Promise<Response>>()
        .mockResolvedValueOnce(busy())
        .mockResolvedValueOnce(authResponse('t2'))

      const pending = refreshSession({ fetch: fetchStub, baseUrl: base })
      await vi.advanceTimersByTimeAsync(999)
      expect(fetchStub).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)

      expect(await pending).toBe('t2')
    })

    it('a 500 or a network error is retried once and, the first time, keeps the session', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout'] })
      setSession('old', { id: 'u1' })
      const fiveHundred = vi.fn(async () => new Response('{}', { status: 500 }))
      let pending = refreshSession({ fetch: fiveHundred, baseUrl: base })
      await vi.advanceTimersByTimeAsync(10_000)
      expect(await pending).toBeNull()
      expect(fiveHundred).toHaveBeenCalledTimes(2)
      expect(getAccessToken()).toBe('old')

      const offline = vi.fn(async () => {
        throw new TypeError('network down')
      })
      pending = refreshSession({ fetch: offline, baseUrl: base })
      await vi.advanceTimersByTimeAsync(10_000)
      expect(await pending).toBeNull()
      expect(offline).toHaveBeenCalledTimes(2)
      expect(getAccessToken()).toBe('old')
    })
  })

  /**
   * PR #36 review: a refresh failure other than 401 kept the access token the server had just
   * rejected, so the user stayed "signed in" with a dead session. A definitive answer now clears it
   * at once; a transient one is retried and clears only after MAX_CONSECUTIVE_TRANSIENT_REFRESH_FAILURES
   * refreshes in a row end without a token.
   */
  describe('PR #36: a dead session ends, a transient failure does not end it early', () => {
    const base = 'http://localhost'
    const status = (code: number) => new Response('{}', { status: code })

    afterEach(() => {
      vi.useRealTimers()
      onSessionEnd(null)
    })

    async function refreshWith(fetchStub: (request: Request) => Promise<Response>) {
      const pending = refreshSession({ fetch: fetchStub, baseUrl: base })
      await vi.advanceTimersByTimeAsync(10_000)
      return pending
    }

    it.each([400, 401, 403, 404, 409, 422])(
      'a %i clears the session at once, with no retry',
      async (code) => {
        vi.useFakeTimers({ toFake: ['setTimeout'] })
        setSession('dead', { id: 'u1' })
        const hook = vi.fn()
        onSessionEnd(hook)
        const fetchStub = vi.fn(async () => status(code))

        expect(await refreshWith(fetchStub)).toBeNull()
        expect(fetchStub).toHaveBeenCalledTimes(1)
        expect(getAccessToken()).toBeNull()
        expect(getSessionUser()).toBeNull()
        expect(hook).toHaveBeenCalledTimes(1)
      },
    )

    it.each([
      ['a 200 with no body', () => new Response(null, { status: 200 })],
      ['a 200 without accessToken', () => new Response('{}', { status: 200 })],
      ['a 204', () => new Response(null, { status: 204 })],
    ])('%s clears the session at once, with no retry', async (_name, answer) => {
      vi.useFakeTimers({ toFake: ['setTimeout'] })
      setSession('dead', { id: 'u1' })
      const fetchStub = vi.fn(async () => answer())

      expect(await refreshWith(fetchStub)).toBeNull()
      expect(fetchStub).toHaveBeenCalledTimes(1)
      expect(getAccessToken()).toBeNull()
    })

    it.each([
      ['a 503', () => status(503)],
      ['a 500', () => status(500)],
      ['a 502', () => status(502)],
      ['a 429', () => status(429)],
      ['a 408', () => status(408)],
      // 14yq6g334bn part 3: the server answered OK, so it may have rotated the refresh cookie before the body was lost
      // or garbled (a proxy page, a cut connection); a retry with that cookie can still succeed.
      [
        'a 200 whose body is not JSON',
        () =>
          new Response('<html>proxy</html>', {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
      ],
      [
        'a network error',
        () => {
          throw new TypeError('network down')
        },
      ],
    ])(
      '%s is transient: retried, and a good retry keeps the user signed in',
      async (_name, first) => {
        vi.useFakeTimers({ toFake: ['setTimeout'] })
        setSession('old', { id: 'u1' })
        const hook = vi.fn()
        onSessionEnd(hook)
        const fetchStub = vi
          .fn<(request: Request) => Promise<Response>>()
          .mockImplementationOnce(async () => first())
          .mockResolvedValueOnce(authResponse('t2'))

        expect(await refreshWith(fetchStub)).toBe('t2')
        expect(fetchStub).toHaveBeenCalledTimes(2)
        expect(getAccessToken()).toBe('t2')
        expect(hook).not.toHaveBeenCalled()
      },
    )

    it('a definitive answer on the retry clears the session', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout'] })
      setSession('old', { id: 'u1' })
      const fetchStub = vi
        .fn<(request: Request) => Promise<Response>>()
        .mockResolvedValueOnce(status(503))
        .mockResolvedValueOnce(status(403))

      expect(await refreshWith(fetchStub)).toBeNull()
      expect(getAccessToken()).toBeNull()
    })

    it('transient failures keep the session until that many refreshes in a row fail, then clear it', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout'] })
      setSession('old', { id: 'u1' })
      const hook = vi.fn()
      onSessionEnd(hook)
      const busy = vi.fn(async () => status(503))

      for (let i = 1; i < MAX_CONSECUTIVE_TRANSIENT_REFRESH_FAILURES; i++) {
        expect(await refreshWith(busy)).toBeNull()
        expect(getAccessToken()).toBe('old')
        expect(hook).not.toHaveBeenCalled()
      }
      expect(await refreshWith(busy)).toBeNull()
      expect(busy).toHaveBeenCalledTimes(2 * MAX_CONSECUTIVE_TRANSIENT_REFRESH_FAILURES)
      expect(getAccessToken()).toBeNull()
      expect(getSessionUser()).toBeNull()
      expect(hook).toHaveBeenCalledTimes(1)
    })

    it('a successful refresh resets the count of transient failures', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout'] })
      setSession('old', { id: 'u1' })
      const busy = async () => status(503)
      for (let i = 1; i < MAX_CONSECUTIVE_TRANSIENT_REFRESH_FAILURES; i++) await refreshWith(busy)
      expect(await refreshWith(async () => authResponse('t2'))).toBe('t2')
      for (let i = 1; i < MAX_CONSECUTIVE_TRANSIENT_REFRESH_FAILURES; i++) {
        expect(await refreshWith(busy)).toBeNull()
      }
      expect(getAccessToken()).toBe('t2')
    })

    it('a new sign-in starts the count again', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout'] })
      setSession('old', { id: 'u1' })
      const busy = async () => status(503)
      for (let i = 1; i < MAX_CONSECUTIVE_TRANSIENT_REFRESH_FAILURES; i++) await refreshWith(busy)
      setSession('signed-in-again', { id: 'u1' })
      for (let i = 1; i < MAX_CONSECUTIVE_TRANSIENT_REFRESH_FAILURES; i++) await refreshWith(busy)
      expect(getAccessToken()).toBe('signed-in-again')
    })
  })

  describe('14yq6g3353g: a refresh that settles after sign-out does not sign the user back in', () => {
    const base = 'http://localhost'

    afterEach(() => {
      vi.useRealTimers()
    })

    it('a refresh waiting to retry when the user signs out stays signed out', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout'] })
      setSession('old', { id: 'u1' })
      const fetchStub = vi
        .fn<(request: Request) => Promise<Response>>()
        .mockResolvedValueOnce(new Response('{}', { status: 503, headers: { 'Retry-After': '1' } }))
        .mockResolvedValueOnce(authResponse('t2'))

      const pending = refreshSession({ fetch: fetchStub, baseUrl: base })
      await vi.advanceTimersByTimeAsync(10)
      clearSession() // useSignOut
      await vi.advanceTimersByTimeAsync(2_000)

      expect(await pending).toBeNull()
      expect(fetchStub).toHaveBeenCalledTimes(1) // no retry after sign-out
      expect(getAccessToken()).toBeNull()
      expect(getSessionUser()).toBeNull()
    })

    it('a refresh whose answer arrives after the user signed out stays signed out', async () => {
      setSession('old', { id: 'u1' })
      let answer: (response: Response) => void = () => {}
      const fetchStub = vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            answer = resolve
          }),
      )

      const pending = refreshSession({ fetch: fetchStub, baseUrl: base })
      await vi.waitFor(() => expect(fetchStub).toHaveBeenCalledTimes(1))
      clearSession() // useSignOut
      answer(authResponse('t2'))

      expect(await pending).toBeNull()
      expect(getAccessToken()).toBeNull()
      expect(getSessionUser()).toBeNull()
    })

    it('a refresh that starts after sign-out still signs in', async () => {
      setSession('old', { id: 'u1' })
      clearSession()

      expect(await refreshSession({ fetch: async () => authResponse('t3'), baseUrl: base })).toBe(
        't3',
      )
      expect(getAccessToken()).toBe('t3')
    })
  })

  /**
   * 14yq6g334bn part 3 (PR #36, #39 and PR C reviews). A refresh runs under the cross-tab Web Lock 'taskflow-refresh',
   * so a hung one blocked every tab; sign-out and sign-in now also end any refresh already running in this tab.
   */
  describe('14yq6g334bn part 3: a hung or outdated refresh lets go', () => {
    const base = 'http://localhost'
    const settled = <T>(promise: Promise<T>) =>
      Promise.race([
        promise,
        new Promise<'still waiting'>((resolve) => setTimeout(() => resolve('still waiting'), 50)),
      ])

    /** A Web Locks stand-in: one holder per name at a time, in request order; a signal aborts a wait. */
    function installLocks({ honourSignal = true } = {}) {
      let tail: Promise<unknown> = Promise.resolve()
      const locks = {
        request(name: string, a: unknown, b?: unknown) {
          const callback = (typeof a === 'function' ? a : b) as (lock: { name: string }) => unknown
          const signal =
            typeof a === 'function' || !honourSignal
              ? undefined
              : (a as { signal?: AbortSignal }).signal
          const before = tail
          let release!: () => void
          tail = before.then(() => new Promise<void>((resolve) => (release = resolve)))
          return new Promise((resolve, reject) => {
            let granted = false
            signal?.addEventListener('abort', () => {
              if (granted) return
              reject(new DOMException('The lock request was aborted', 'AbortError'))
            })
            void before.then(async () => {
              if (signal?.aborted) return release()
              granted = true
              try {
                resolve(await callback({ name }))
              } catch (error) {
                reject(error)
              } finally {
                release()
              }
            })
          })
        },
      }
      Object.defineProperty(navigator, 'locks', { value: locks, configurable: true })
      return locks
    }

    /** Another tab holding the refresh lock until released. */
    function holdLockElsewhere(locks: ReturnType<typeof installLocks>) {
      let release!: () => void
      void locks.request(
        'taskflow-refresh',
        () => new Promise<void>((resolve) => (release = resolve)),
      )
      return () => release()
    }

    afterEach(() => {
      vi.useRealTimers()
      Reflect.deleteProperty(navigator, 'locks')
    })

    it('a refresh that never answers is given up after REFRESH_TIMEOUT_MS, as transient, and frees the lock', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      installLocks()
      setSession('old', { id: 'u1' })
      const sent: Request[] = []
      // It ignores the abort, like a fetch stuck below the browser: the timeout must not depend on it.
      const hung = vi.fn((request: Request) => {
        sent.push(request)
        return new Promise<Response>(() => {})
      })

      const pending = refreshSession({ fetch: hung, baseUrl: base })
      await vi.advanceTimersByTimeAsync(REFRESH_TIMEOUT_MS - 1)
      expect(hung).toHaveBeenCalledTimes(1)
      expect(sent[0].signal.aborted).toBe(false)
      await vi.advanceTimersByTimeAsync(2 * REFRESH_TIMEOUT_MS + MAX_REFRESH_RETRY_WAIT_MS)

      expect(await pending).toBeNull()
      expect(hung).toHaveBeenCalledTimes(2) // the one retry, then kept as a transient failure
      expect(sent.every((request) => request.signal.aborted)).toBe(true) // a real fetch is cancelled
      expect(getAccessToken()).toBe('old')
      const next = refreshSession({ fetch: async () => authResponse('t2'), baseUrl: base })
      await vi.advanceTimersByTimeAsync(0)
      expect(await next).toBe('t2') // the cross-tab lock was released
    })

    it('a refresh that answers in time is not cut off', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const slow = vi.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, REFRESH_TIMEOUT_MS - 10))
        return authResponse('t2')
      })

      const pending = refreshSession({ fetch: slow, baseUrl: base })
      await vi.advanceTimersByTimeAsync(REFRESH_TIMEOUT_MS + 100)

      expect(await pending).toBe('t2')
      expect(slow).toHaveBeenCalledTimes(1)
    })

    it('signing out while another tab holds the lock: the waiting refresh sends nothing, even after the lock frees', async () => {
      // A lock wait that cannot be called off, so this checks the epoch alone: it is taken before the wait.
      const locks = installLocks({ honourSignal: false })
      setSession('old', { id: 'u1' })
      const release = holdLockElsewhere(locks)
      const fetchStub = vi.fn(async () => authResponse('t2'))

      const pending = refreshSession({ fetch: fetchStub, baseUrl: base })
      await Promise.resolve()
      clearSession() // useSignOut
      release()

      expect(await pending).toBeNull()
      expect(fetchStub).not.toHaveBeenCalled()
      expect(getAccessToken()).toBeNull()
      expect(getSessionUser()).toBeNull()
    })

    it("signing out ends the wait for another tab's lock at once", async () => {
      const locks = installLocks()
      setSession('old', { id: 'u1' })
      const release = holdLockElsewhere(locks)
      const fetchStub = vi.fn(async () => authResponse('t2'))

      const pending = refreshSession({ fetch: fetchStub, baseUrl: base })
      await Promise.resolve()
      clearSession()

      expect(await settled(pending)).toBeNull() // the other tab still holds the lock
      release()
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(fetchStub).not.toHaveBeenCalled()
    })

    it('after sign-out, refreshSession() starts a new refresh instead of answering with the old one', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      setSession('old', { id: 'u1' })
      let answer!: (response: Response) => void
      const fetchStub = vi
        .fn<(request: Request) => Promise<Response>>()
        .mockResolvedValueOnce(new Response('{}', { status: 503, headers: { 'Retry-After': '5' } }))
        .mockImplementationOnce(() => new Promise<Response>((resolve) => (answer = resolve)))

      const old = refreshSession({ fetch: fetchStub, baseUrl: base })
      await vi.advanceTimersByTimeAsync(10) // the old one now waits 5 s to retry
      clearSession()
      const fresh = refreshSession({ fetch: fetchStub, baseUrl: base })

      expect(fresh).not.toBe(old)
      await vi.advanceTimersByTimeAsync(0)
      expect(await old).toBeNull() // it settles without waiting out its 5 s
      expect(refreshSession({ fetch: fetchStub, baseUrl: base })).toBe(fresh) // the old one's end did not drop it
      answer(authResponse('t3'))
      expect(await fresh).toBe('t3')
      expect(fetchStub).toHaveBeenCalledTimes(2) // the old one never retried
      expect(getAccessToken()).toBe('t3')
    })

    it('a refresh called off by sign-out leaves later state alone when it settles, and sign-out itself boots', async () => {
      const listener = vi.fn()
      const unsubscribe = subscribe(listener)
      const old = refreshSession({ fetch: () => new Promise<Response>(() => {}), baseUrl: base })
      clearSession()
      expect(isBooted()).toBe(true) // signed out: the app knows where it stands
      resetSessionForTests() // a fresh page (the test setup does this between tests)
      listener.mockClear()

      expect(await old).toBeNull()
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(isBooted()).toBe(false)
      expect(listener).not.toHaveBeenCalled()
      unsubscribe()
    })

    it.each([
      ['refused', () => new Response('{}', { status: 401 })],
      ['answered with another token', () => authResponse('stale')],
    ])('a refresh %s after a sign-in leaves the new session alone', async (_name, late) => {
      let answer!: (response: Response) => void
      const fetchStub = vi.fn(() => new Promise<Response>((resolve) => (answer = resolve)))

      const pending = refreshSession({ fetch: fetchStub, baseUrl: base }) // the boot refresh, no cookie yet
      await vi.waitFor(() => expect(fetchStub).toHaveBeenCalledTimes(1))
      setSession('signed-in', { id: 'u2' }) // SignInPage
      answer(late())

      expect(await pending).toBeNull()
      expect(getAccessToken()).toBe('signed-in')
      expect(getSessionUser()).toEqual({ id: 'u2' })
    })
  })

  it('NFR-2: the token is never written to localStorage, sessionStorage or a cookie', async () => {
    await refreshSession({
      fetch: async () => authResponse('secret-token'),
      baseUrl: 'http://localhost',
    })
    setSession('another-secret', { id: 'u1' })

    const dump = JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage })
    expect(dump).not.toContain('secret')
    expect(document.cookie).not.toContain('secret')
  })

  it('runs the session-end hook when the session is cleared or the user changes', async () => {
    const { onSessionEnd } = await import('./session')
    const hook = vi.fn()
    onSessionEnd(hook)
    setSession('t1', { id: 'u1' })
    setSession('t2', { id: 'u2' })
    expect(hook).toHaveBeenCalledTimes(1)
    clearSession()
    expect(hook).toHaveBeenCalledTimes(2)
    onSessionEnd(null)
  })
})
