import * as z from 'zod'
import type { UsageRateLimitFailureKind } from '../../../../shared/agent-usage/rate-limits/rate-limit-types'
import {
  InFlightPromiseDedupe,
  stableInFlightKey
} from '../../../../shared/concurrency/in-flight-promise-dedupe'
import { redactString } from '../../../../shared/observability/redactor'
import { lazyZodSchema } from '../../../../shared/schema/lazy-zod-schema'
import { getMainHttpClient } from '../../../network/http-client'
import { parseUsageRetryAfterMs } from '../usage-retry-after'

const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token'
const API_TIMEOUT_MS = 10_000
const MAX_OAUTH_ERROR_BODY_BYTES = 8 * 1024
const MAX_ERROR_MESSAGE_LENGTH = 200
const MAX_REFRESH_ATTEMPTS = 3
const BASE_BACKOFF_MS = 250
const MAX_IN_FLIGHT_RETRY_DELAY_MS = 2_000
const TOKEN_LIKE_PATTERN = /[\w-]{32,}/g

const TERMINAL_OAUTH_ERRORS = new Set([
  'invalid_grant',
  'invalid_client',
  'unauthorized_client',
  'access_denied'
])

const TokenRefreshResponseSchema = lazyZodSchema(() =>
  z.object({
    access_token: z.string().optional().catch(undefined),
    refresh_token: z.string().optional().catch(undefined),
    expires_in: z.number().optional().catch(undefined)
  })
)

const TokenErrorResponseSchema = lazyZodSchema(() =>
  z.object({
    error: z.string().optional().catch(undefined),
    error_description: z.string().optional().catch(undefined)
  })
)

export type RefreshTokenResult = {
  accessToken: string | null
  newRefreshToken: string | null
  expiresIn?: number
  errorCode?: string | null
  status?: number
  failureKind?: UsageRateLimitFailureKind
  terminal?: boolean
  retryAfterMs?: number | null
  errorMessage?: string | null
}

export type GeminiRefreshScope = {
  accountId: string
  runtime: 'host' | 'wsl'
  configDir: string
}

export type GeminiRefreshOptions = {
  signal?: AbortSignal
  scope?: GeminiRefreshScope
  onSuccess?: (result: RefreshTokenResult) => Promise<void>
  sleep?: (ms: number) => Promise<void>
  random?: () => number
}

const geminiRefreshDedupe = new InFlightPromiseDedupe<RefreshTokenResult>(30_000)

export function clearGeminiRefreshDedupeForTesting(): void {
  geminiRefreshDedupe.clear()
}

export function geminiRefreshLockKey(scope: GeminiRefreshScope): string {
  return stableInFlightKey(['gemini', scope.accountId, scope.runtime, scope.configDir])
}

export function requestSignal(signal: AbortSignal | undefined): AbortSignal {
  const timeout = AbortSignal.timeout(API_TIMEOUT_MS)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

export function redactGeminiOAuthError(text: string): string {
  const redacted = redactString(text)
    .replace(/\s+/g, ' ')
    .trim()
    .replace(TOKEN_LIKE_PATTERN, '[redacted]')
  if (redacted.length <= MAX_ERROR_MESSAGE_LENGTH) {
    return redacted
  }
  return `${redacted.slice(0, MAX_ERROR_MESSAGE_LENGTH - 1).trimEnd()}…`
}

async function readBoundedErrorBody(res: Response): Promise<string> {
  const reader = res.body?.getReader?.()
  if (!reader) {
    const raw = await res.text().catch(() => '')
    return raw.slice(0, MAX_OAUTH_ERROR_BODY_BYTES)
  }
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (total < MAX_OAUTH_ERROR_BODY_BYTES) {
      const { done, value } = await reader.read()
      if (done || !value) {
        break
      }
      const remaining = MAX_OAUTH_ERROR_BODY_BYTES - total
      chunks.push(value.byteLength > remaining ? value.subarray(0, remaining) : value)
      total += Math.min(value.byteLength, remaining)
      if (total >= MAX_OAUTH_ERROR_BODY_BYTES) {
        await reader.cancel().catch(() => undefined)
        break
      }
    }
  } catch {
    return ''
  }
  return Buffer.concat(chunks).toString('utf-8')
}

function classifyHttpError(
  status: number,
  bodyText: string,
  retryAfterMs: number | null
): Omit<RefreshTokenResult, 'accessToken' | 'newRefreshToken'> {
  let errorCode: string | null = null
  let description = bodyText
  try {
    const parsed = TokenErrorResponseSchema.safeParse(JSON.parse(bodyText))
    if (parsed.success) {
      errorCode = parsed.data.error ?? null
      if (parsed.data.error_description) {
        description = parsed.data.error_description
      }
    }
  } catch {
    // Non-JSON error body; keep bounded raw text for redaction.
  }

  const normalizedDesc = description.toLowerCase()
  const isTerminalOAuth =
    (errorCode !== null && TERMINAL_OAUTH_ERRORS.has(errorCode)) ||
    status === 400 ||
    status === 401 ||
    normalizedDesc.includes('revoked')

  if (isTerminalOAuth && status !== 429 && status < 500) {
    const detail = redactGeminiOAuthError(errorCode ? `${errorCode}: ${description}` : description)
    return {
      status,
      errorCode,
      failureKind: 'stale-token',
      terminal: true,
      retryAfterMs: null,
      errorMessage: detail
        ? `Token refresh failed (${status}): ${detail}`
        : `Token refresh failed (${status})`
    }
  }

  const failureKind: UsageRateLimitFailureKind =
    status === 429 ? 'rate-limited' : status >= 500 ? 'server' : 'unknown'
  const detail = redactGeminiOAuthError(description)
  return {
    status,
    errorCode,
    failureKind,
    terminal: false,
    retryAfterMs,
    errorMessage: detail
      ? `Token refresh failed (${status}): ${detail}`
      : `Token refresh failed (${status})`
  }
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function computeRetryDelayMs(
  attempt: number,
  retryAfterMs: number | null | undefined,
  random: () => number
): number | null {
  if (typeof retryAfterMs === 'number' && retryAfterMs > MAX_IN_FLIGHT_RETRY_DELAY_MS) {
    // Long Retry-After values belong to the polling gate, not an in-flight sleep.
    return null
  }
  if (typeof retryAfterMs === 'number' && retryAfterMs > 0) {
    return retryAfterMs
  }
  const exp = Math.min(MAX_IN_FLIGHT_RETRY_DELAY_MS, BASE_BACKOFF_MS * 2 ** attempt)
  const jitter = Math.floor(random() * Math.min(250, exp))
  return Math.min(MAX_IN_FLIGHT_RETRY_DELAY_MS, exp + jitter)
}

async function executeRefreshWithRetry(
  refreshToken: string,
  clientId: string,
  clientSecret: string,
  options?: Pick<GeminiRefreshOptions, 'sleep' | 'random'>
): Promise<RefreshTokenResult> {
  const sleep = options?.sleep ?? defaultSleep
  const random = options?.random ?? Math.random
  let lastResult: RefreshTokenResult = {
    accessToken: null,
    newRefreshToken: null,
    failureKind: 'network',
    terminal: false,
    errorMessage: 'Token refresh failed'
  }

  for (let attempt = 0; attempt < MAX_REFRESH_ATTEMPTS; attempt++) {
    try {
      const res = await getMainHttpClient().fetch(GOOGLE_TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: clientId,
          client_secret: clientSecret,
          refresh_token: refreshToken,
          grant_type: 'refresh_token'
        }).toString(),
        // Decoupled from individual caller AbortSignals so one cancel cannot abort shared flight.
        signal: requestSignal(undefined)
      })

      if (res.ok) {
        const parsed = TokenRefreshResponseSchema.safeParse(await res.json())
        return {
          accessToken: parsed.success ? (parsed.data.access_token ?? null) : null,
          newRefreshToken: parsed.success ? (parsed.data.refresh_token ?? null) : null,
          expiresIn: parsed.success ? parsed.data.expires_in : undefined
        }
      }

      const retryAfterMs = parseUsageRetryAfterMs(res.headers.get('retry-after'))
      const bodyText = await readBoundedErrorBody(res)
      const classified = classifyHttpError(res.status, bodyText, retryAfterMs)
      lastResult = { accessToken: null, newRefreshToken: null, ...classified }
      if (classified.terminal) {
        return lastResult
      }
    } catch (err) {
      const rawMessage = err instanceof Error ? err.message : 'Network error'
      lastResult = {
        accessToken: null,
        newRefreshToken: null,
        failureKind: err instanceof SyntaxError ? 'parse' : 'network',
        terminal: false,
        errorMessage: `Token refresh failed: ${redactGeminiOAuthError(rawMessage)}`
      }
    }

    if (attempt + 1 >= MAX_REFRESH_ATTEMPTS) {
      break
    }
    const delayMs = computeRetryDelayMs(attempt, lastResult.retryAfterMs, random)
    if (delayMs === null) {
      break
    }
    await sleep(delayMs)
  }

  return lastResult
}

function raceWithAbortSignal<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) {
    return promise
  }
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (err) => {
        signal.removeEventListener('abort', onAbort)
        reject(err)
      }
    )
  })
}

export async function refreshGeminiTokenSingleFlight(
  refreshToken: string,
  clientId: string,
  clientSecret: string,
  options?: GeminiRefreshOptions
): Promise<RefreshTokenResult> {
  const scope: GeminiRefreshScope = options?.scope ?? {
    accountId: 'default',
    runtime: 'host',
    configDir: 'default'
  }
  const key = geminiRefreshLockKey(scope)
  const flight = geminiRefreshDedupe.run(key, async () => {
    const result = await executeRefreshWithRetry(refreshToken, clientId, clientSecret, options)
    if (result.accessToken && options?.onSuccess) {
      await options.onSuccess(result)
    }
    return result
  })
  return raceWithAbortSignal(flight, options?.signal)
}
