import createClient from 'openapi-fetch'
import type { components, paths } from './schema'
import { DEFAULT_RETRY_WAIT_MS, MAX_RETRY_WAIT_MS, retryWaitMs, sleep } from './retryAfter'

/**
 * AD-2: the access token lives only in this module's memory. It is never written to localStorage,
 * sessionStorage or a cookie. `refreshSession()` is the only caller of POST /auth/refresh and its
 * concurrent callers share one in-flight promise (the backend revokes the whole session family on
 * a reused refresh token).
 */
export type SessionUser = components['schemas']['UserResponse']
type Fetcher = (request: Request) => Promise<Response>

let accessToken: string | null = null
let user: SessionUser | null = null
let booted = false
let inflight: Promise<string | null> | null = null
let sessionEndHook: (() => void) | null = null
/** Refreshes in a row that ended on a transient failure; any token, sign-in or clear resets it. */
let transientFailures = 0
/**
 * Bumped by every clearSession() and setSession() (a sign-out or a sign-in). A refresh remembers it when it is asked
 * for, before it waits for the cross-tab lock, and drops its result if it changed: a refresh still running when the
 * user signs out cannot sign them back in (14yq6g3353g), and one from before a sign-in cannot end or replace the new
 * session (14yq6g334bn part 3).
 */
let sessionEpoch = 0
/** Calls off the refresh this tab is running: its wait for the lock, its request and its retry wait. */
let refreshAbort: AbortController | null = null
const listeners = new Set<() => void>()

function notify() {
  listeners.forEach((listener) => listener())
}

export function getAccessToken(): string | null {
  return accessToken
}

export function getSessionUser(): SessionUser | null {
  return user
}

/** True once the first refresh settled (or a sign-in happened): the app knows whether it is signed in. */
export function isBooted(): boolean {
  return booted
}

export function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** Registered once by providers: clears the query cache when a session ends or the user changes. */
export function onSessionEnd(hook: (() => void) | null) {
  sessionEndHook = hook
}

/**
 * A sign-out or a sign-in: whatever refresh this tab is running belongs to the session before it. It is called off,
 * and the next refreshSession() starts a new one instead of answering with it (14yq6g334bn part 3).
 */
function endRunningRefresh() {
  sessionEpoch += 1
  refreshAbort?.abort()
  refreshAbort = null
  inflight = null
}

/** A sign-in (SignInPage, SignUpPage). */
export function setSession(token: string, nextUser: SessionUser | null) {
  endRunningRefresh()
  applySession(token, nextUser)
}

function applySession(token: string, nextUser: SessionUser | null) {
  const changed = user?.id != null && nextUser?.id != null && user.id !== nextUser.id
  accessToken = token
  user = nextUser ?? user
  booted = true
  transientFailures = 0
  if (changed) sessionEndHook?.()
  notify()
}

/** A sign-out (useSignOut). */
export function clearSession() {
  endRunningRefresh()
  dropSession()
}

function dropSession() {
  const had = accessToken !== null || user !== null
  accessToken = null
  user = null
  // Signed out: the app knows where it stands, even if a boot refresh was called off before it settled.
  booted = true
  transientFailures = 0
  if (had) sessionEndHook?.()
  notify()
}

type RefreshOptions = { fetch?: Fetcher; baseUrl?: string }

/** Longest wait honoured from a 503's Retry-After, and the wait when it is missing or unreadable. */
export const MAX_REFRESH_RETRY_WAIT_MS = MAX_RETRY_WAIT_MS
const DEFAULT_REFRESH_RETRY_WAIT_MS = DEFAULT_RETRY_WAIT_MS

/**
 * How long one refresh request may take before it is given up as transient (14yq6g334bn part 3). The refresh holds the
 * cross-tab lock, so without it one hung request blocked the refresh of every tab. Two attempts and the wait between
 * them stay well inside the server's 30 s reuse grace (decision 010), so a retry after a lost answer is still honoured.
 */
export const REFRESH_TIMEOUT_MS = 10_000

/**
 * Refreshes in a row that may end on a transient failure before the session is cleared. Below it, a
 * blip (a busy or restarting server, a dropped connection) keeps the user signed in and the next
 * API call refreshes again; at it, the session is treated as dead and the app goes to sign-in.
 */
export const MAX_CONSECUTIVE_TRANSIENT_REFRESH_FAILURES = 3

type Attempt =
  | { kind: 'ok'; token: string; user: SessionUser | null }
  | { kind: 'definitive' }
  | { kind: 'transient'; waitMs: number }

/** A 5xx, 408 or 429 may succeed if asked again; any other non-2xx answer will not. */
function isTransientStatus(status: number): boolean {
  return status >= 500 || status === 408 || status === 429
}

type PlainClient = ReturnType<typeof createClient<paths>>

/**
 * One refresh request, given up after REFRESH_TIMEOUT_MS or when `cancel` aborts. Either way it answers transient at
 * once, whether or not the fetch honours the abort; the abort also cancels a real fetch.
 */
async function attempt(plain: PlainClient, cancel: AbortSignal): Promise<Attempt> {
  const request = new AbortController()
  const stop = () => request.abort()
  cancel.addEventListener('abort', stop)
  if (cancel.aborted) stop()
  let timer: ReturnType<typeof setTimeout> | undefined
  const givenUp = new Promise<Attempt>((resolve) => {
    const transient = () => resolve({ kind: 'transient', waitMs: DEFAULT_REFRESH_RETRY_WAIT_MS })
    if (request.signal.aborted) return transient()
    request.signal.addEventListener('abort', transient, { once: true })
    timer = setTimeout(stop, REFRESH_TIMEOUT_MS)
  })
  try {
    return await Promise.race([send(plain, request.signal), givenUp])
  } finally {
    clearTimeout(timer)
    cancel.removeEventListener('abort', stop)
  }
}

async function send(plain: PlainClient, signal: AbortSignal): Promise<Attempt> {
  try {
    const { data, response } = await plain.POST('/api/v1/auth/refresh', { signal })
    if (response.ok) {
      // A 2xx without a token is not a session either: asking again will not make one.
      return data?.accessToken
        ? { kind: 'ok', token: data.accessToken, user: data.user ?? null }
        : { kind: 'definitive' }
    }
    if (isTransientStatus(response.status)) {
      return { kind: 'transient', waitMs: retryWaitMs(response) }
    }
    return { kind: 'definitive' }
  } catch {
    // The network, or a body that is not JSON (also on a 2xx: the server may have rotated the cookie before the body
    // was lost, and a retry with it can still succeed): the server may answer next time.
    return { kind: 'transient', waitMs: DEFAULT_REFRESH_RETRY_WAIT_MS }
  }
}

/**
 * 14yq6g334r6 and PR #36: a definitive failure (401, any other 4xx but 408/429, a 2xx without a
 * token) clears the session at once, so the user is never left "signed in" with a token the server
 * rejected. A transient one (5xx, 408, 429, the network) is retried once after Retry-After
 * (capped); if the retry is transient too the session is kept, until
 * MAX_CONSECUTIVE_TRANSIENT_REFRESH_FAILURES refreshes in a row have ended that way.
 */
async function doRefresh(
  fetcher: Fetcher,
  baseUrl: string,
  epoch: number,
  cancel: AbortSignal,
): Promise<string | null> {
  // Signed in or out while this refresh waited for the lock: it is not about the current session.
  if (epoch !== sessionEpoch) return null
  // A client without the auth middleware: no circular import and no 401 loop.
  const plain = createClient<paths>({ baseUrl, fetch: fetcher })
  let result = await attempt(plain, cancel)
  if (result.kind === 'transient') {
    await sleep(result.waitMs, cancel)
    if (epoch !== sessionEpoch) return null
    result = await attempt(plain, cancel)
  }
  // The session was cleared (signed out) while this refresh ran: whatever it got, it is not ours.
  if (epoch !== sessionEpoch) return null
  if (result.kind === 'ok') {
    applySession(result.token, result.user)
    return result.token
  }
  if (result.kind === 'transient') {
    transientFailures += 1
    if (transientFailures < MAX_CONSECUTIVE_TRANSIENT_REFRESH_FAILURES) return null
  }
  dropSession()
  return null
}

export function refreshSession(options: RefreshOptions = {}): Promise<string | null> {
  if (inflight) return inflight
  const run = options.fetch ?? ((request: Request) => globalThis.fetch(request))
  const baseUrl = options.baseUrl ?? ''
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined
  const epoch = sessionEpoch
  const abort = new AbortController()
  refreshAbort = abort
  const refresh = () => doRefresh(run, baseUrl, epoch, abort.signal)
  const promise = (async (): Promise<string | null> => {
    if (!locks) return refresh()
    try {
      return (await locks.request('taskflow-refresh', { signal: abort.signal }, refresh)) as
        string | null
    } catch (error) {
      // A sign-out or sign-in called off the wait for the lock (another tab may hold it for a while).
      if (abort.signal.aborted) return null
      throw error
    }
  })()
  const tracked: Promise<string | null> = promise.finally(() => {
    // Called off by a sign-out or sign-in (which set booted and notified themselves), or by a test reset: it no
    // longer owns the slot, and settling late must not touch the state of what came after (a newer refresh, a
    // fresh page in the next test).
    if (inflight !== tracked) return
    inflight = null
    if (refreshAbort === abort) refreshAbort = null
    booted = true
    notify()
  })
  inflight = tracked
  return tracked
}

/** Test helper: back to the state of a freshly loaded page. */
export function resetSessionForTests() {
  accessToken = null
  user = null
  booted = false
  inflight = null
  refreshAbort?.abort()
  refreshAbort = null
  sessionEndHook = null
  transientFailures = 0
}
