import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mockFetch = vi.fn<typeof fetch>()
const mockExtractOAuthClientCredentials = vi.fn()

vi.mock('../../../network/http-client', () => ({
  getMainHttpClient: () => ({ fetch: mockFetch })
}))

vi.mock('./gemini-cli-oauth-extractor', () => ({
  extractOAuthClientCredentials: mockExtractOAuthClientCredentials
}))

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function jsonResponse(body: unknown, init?: { status?: number; headers?: Record<string, string> }) {
  return new Response(JSON.stringify(body), {
    status: init?.status ?? 200,
    headers: { 'Content-Type': 'application/json', ...init?.headers }
  })
}

describe('Gemini OAuth refresh resilience invariants', () => {
  let tempHome = ''

  beforeEach(async () => {
    vi.resetModules()
    mockFetch.mockReset()
    mockExtractOAuthClientCredentials.mockReset()
    mockExtractOAuthClientCredentials.mockResolvedValue({
      clientId: 'test-client-id',
      clientSecret: 'test-client-secret'
    })
    tempHome = await mkdtemp(join(tmpdir(), 'gemini-refresh-'))
    vi.stubEnv('HOME', tempHome)
    vi.stubEnv('USERPROFILE', tempHome)
    vi.stubEnv('APPDATA', join(tempHome, 'appdata'))
    vi.stubEnv('XDG_DATA_HOME', join(tempHome, 'xdg'))
  })

  afterEach(async () => {
    vi.unstubAllEnvs()
    await rm(tempHome, { recursive: true, force: true })
  })

  it('1. coalesces concurrent refreshes by (provider, accountId, runtime, configDir) and cleans up in finally', async () => {
    const { refreshGeminiTokenSingleFlight } = await import('./gemini-oauth-refresh')

    const gate = deferred<Response>()
    mockFetch.mockReturnValueOnce(gate.promise)

    const scopeA = { accountId: 'acc-1', runtime: 'host' as const, configDir: '/cfg/a' }
    const p1 = refreshGeminiTokenSingleFlight('rt-1', 'cid', 'csec', { scope: scopeA })
    const p2 = refreshGeminiTokenSingleFlight('rt-1', 'cid', 'csec', { scope: scopeA })

    await Promise.resolve()
    expect(mockFetch).toHaveBeenCalledTimes(1)
    gate.resolve(jsonResponse({ access_token: 'at-1', expires_in: 3600 }))

    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1.accessToken).toBe('at-1')
    expect(r2.accessToken).toBe('at-1')

    // After settlement (finally cleanup), a new call starts a fresh upstream request.
    mockFetch.mockResolvedValueOnce(jsonResponse({ access_token: 'at-2', expires_in: 3600 }))
    const r3 = await refreshGeminiTokenSingleFlight('rt-1', 'cid', 'csec', { scope: scopeA })
    expect(r3.accessToken).toBe('at-2')
    expect(mockFetch).toHaveBeenCalledTimes(2)

    // Different runtime or configDir must not coalesce.
    const gHost = deferred<Response>()
    const gWsl = deferred<Response>()
    mockFetch.mockReturnValueOnce(gHost.promise).mockReturnValueOnce(gWsl.promise)
    const pHost = refreshGeminiTokenSingleFlight('rt-1', 'cid', 'csec', {
      scope: { accountId: 'acc-1', runtime: 'host', configDir: '/cfg/a' }
    })
    const pWsl = refreshGeminiTokenSingleFlight('rt-1', 'cid', 'csec', {
      scope: { accountId: 'acc-1', runtime: 'wsl', configDir: '/cfg/a' }
    })
    await Promise.resolve()
    expect(mockFetch).toHaveBeenCalledTimes(4)
    gHost.resolve(jsonResponse({ access_token: 'at-host', expires_in: 3600 }))
    gWsl.resolve(jsonResponse({ access_token: 'at-wsl', expires_in: 3600 }))
    expect((await pHost).accessToken).toBe('at-host')
    expect((await pWsl).accessToken).toBe('at-wsl')
  })

  it('2. isolates caller AbortSignal so one cancelled caller does not abort sibling callers', async () => {
    const { refreshGeminiTokenSingleFlight } = await import('./gemini-oauth-refresh')

    const gate = deferred<Response>()
    mockFetch.mockReturnValueOnce(gate.promise)

    const c1 = new AbortController()
    const scope = { accountId: 'acc-abort', runtime: 'host' as const, configDir: '/cfg/abort' }
    const p1 = refreshGeminiTokenSingleFlight('rt-1', 'cid', 'csec', { scope, signal: c1.signal })
    const p2 = refreshGeminiTokenSingleFlight('rt-1', 'cid', 'csec', { scope })

    c1.abort(new Error('caller-1 cancelled'))
    await expect(p1).rejects.toThrow('caller-1 cancelled')

    // Upstream request signal must remain un-aborted for caller 2.
    const fetchInit = mockFetch.mock.calls[0]?.[1]
    expect(fetchInit?.signal?.aborted).toBe(false)

    gate.resolve(jsonResponse({ access_token: 'shared-ok', expires_in: 3600 }))
    const r2 = await p2
    expect(r2.accessToken).toBe('shared-ok')
  })

  it('3. classifies terminal invalid_grant vs transient errors, honors Retry-After, and redacts secrets', async () => {
    const { refreshGeminiTokenSingleFlight } = await import('./gemini-oauth-refresh')
    const noSleep = vi.fn(async () => undefined)
    const secretToken = 'ya29.a0ARrdaM9_super_secret_token_value_1234567890'

    // Terminal 400 invalid_grant -> 0 retries + redacted errorMessage.
    mockFetch.mockResolvedValueOnce(
      jsonResponse(
        {
          error: 'invalid_grant',
          error_description: `Token has been expired or revoked Bearer ${secretToken}`
        },
        { status: 400 }
      )
    )
    const term = await refreshGeminiTokenSingleFlight('rt-bad', 'cid', 'csec', {
      scope: { accountId: 'acc-term', runtime: 'host', configDir: '/cfg/term' },
      sleep: noSleep
    })
    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(noSleep).not.toHaveBeenCalled()
    expect(term.terminal).toBe(true)
    expect(term.failureKind).toBe('stale-token')
    expect(term.errorMessage).not.toContain(secretToken)

    // Transient 503 -> bounded retry (max 3 attempts) then succeeds on 3rd attempt.
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ error: 'temporarily_unavailable' }, { status: 503 }))
      .mockResolvedValueOnce(jsonResponse({ error: 'temporarily_unavailable' }, { status: 503 }))
      .mockResolvedValueOnce(jsonResponse({ access_token: 'recovered-at', expires_in: 3600 }))
    const recovered = await refreshGeminiTokenSingleFlight('rt-503', 'cid', 'csec', {
      scope: { accountId: 'acc-503', runtime: 'host', configDir: '/cfg/503' },
      sleep: noSleep,
      random: () => 0
    })
    expect(mockFetch).toHaveBeenCalledTimes(4)
    expect(noSleep).toHaveBeenCalledTimes(2)
    expect(recovered.accessToken).toBe('recovered-at')

    // Long 429 Retry-After -> returns immediately with retryAfterMs for polling gate.
    mockFetch.mockResolvedValueOnce(
      jsonResponse(
        { error: 'rate_limit_exceeded' },
        { status: 429, headers: { 'Retry-After': '120' } }
      )
    )
    const rateLimited = await refreshGeminiTokenSingleFlight('rt-429', 'cid', 'csec', {
      scope: { accountId: 'acc-429', runtime: 'host', configDir: '/cfg/429' },
      sleep: noSleep
    })
    expect(mockFetch).toHaveBeenCalledTimes(5)
    expect(rateLimited.terminal).toBe(false)
    expect(rateLimited.failureKind).toBe('rate-limited')
    expect(rateLimited.retryAfterMs).toBe(120_000)
  })

  it('4. atomically persists rotated newRefreshToken before lock release for oauth_creds.json and auth.json', async () => {
    const { fetchGeminiRateLimits, resetAuthJsonRefreshedForTesting } =
      await import('./gemini-usage-fetcher')

    // Case A: oauth_creds.json atomic rotation persistence
    const geminiDir = join(tempHome, '.gemini')
    const credsPath = join(geminiDir, 'oauth_creds.json')
    await mkdir(geminiDir, { recursive: true })
    await writeFile(
      credsPath,
      JSON.stringify({
        access_token: 'old-at',
        refresh_token: 'old-rt',
        expiry_date: 1
      })
    )

    mockFetch
      .mockResolvedValueOnce(
        jsonResponse({
          access_token: 'new-at',
          refresh_token: 'rotated-rt',
          expires_in: 3600
        })
      )
      .mockResolvedValueOnce(jsonResponse({ cloudaicompanionProject: 'proj-1' }))
      .mockResolvedValueOnce(jsonResponse({ buckets: [] }))

    const resA = await fetchGeminiRateLimits(true)
    expect(resA.status).toBe('ok')
    const savedRaw: unknown = JSON.parse(await readFile(credsPath, 'utf-8'))
    expect(savedRaw).toEqual(
      expect.objectContaining({
        access_token: 'new-at',
        refresh_token: 'rotated-rt'
      })
    )

    // Case B: auth.json keeps sourceRefreshToken as cache key while rotating currentRefreshToken in memory
    await rm(credsPath, { force: true })
    resetAuthJsonRefreshedForTesting()
    const authJsonDir = join(tempHome, 'appdata', 'opencode')
    await mkdir(authJsonDir, { recursive: true })
    await writeFile(
      join(authJsonDir, 'auth.json'),
      JSON.stringify({
        google: {
          type: 'oauth',
          access: 'stale-at',
          expires: 1,
          refresh: 'source-rt|proj-2'
        }
      })
    )

    mockFetch.mockReset()
    mockFetch
      // 1st refresh sends source-rt and receives rotated-rt-1
      .mockResolvedValueOnce(
        jsonResponse({ access_token: 'at-1', refresh_token: 'rotated-rt-1', expires_in: 3600 })
      )
      .mockResolvedValueOnce(jsonResponse({ cloudaicompanionProject: 'proj-2' }))
      // Quota returns 401 -> triggers second refresh
      .mockResolvedValueOnce(jsonResponse({ error: 'unauthorized' }, { status: 401 }))
      // 2nd refresh must send rotated-rt-1, not source-rt
      .mockResolvedValueOnce(
        jsonResponse({ access_token: 'at-2', refresh_token: 'rotated-rt-2', expires_in: 3600 })
      )
      .mockResolvedValueOnce(jsonResponse({ cloudaicompanionProject: 'proj-2' }))
      .mockResolvedValueOnce(jsonResponse({ buckets: [] }))

    const resB = await fetchGeminiRateLimits(true)
    expect(resB.status).toBe('ok')
    const secondRefreshInit = mockFetch.mock.calls[3]?.[1]
    const secondRefreshBody = new URLSearchParams(String(secondRefreshInit?.body ?? ''))
    expect(secondRefreshBody.get('refresh_token')).toBe('rotated-rt-1')

    // Next poll reads unchanged auth.json (source-rt) and hits in-memory cache (0 token refreshes).
    mockFetch.mockReset()
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ cloudaicompanionProject: 'proj-2' }))
      .mockResolvedValueOnce(jsonResponse({ buckets: [] }))
    const resC = await fetchGeminiRateLimits(true)
    expect(resC.status).toBe('ok')
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })
})
