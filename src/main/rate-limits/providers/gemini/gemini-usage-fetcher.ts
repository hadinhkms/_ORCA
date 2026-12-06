import * as z from 'zod'
import { getMainHttpClient } from '../../../network/http-client'
import { lazyZodSchema } from '../../../../shared/schema/lazy-zod-schema'
import type {
  ProviderRateLimits,
  UsageRateLimitFailureKind
} from '../../../../shared/agent-usage/rate-limits/rate-limit-types'
import {
  GEMINI_OAUTH_CREDS_DIR,
  loadProjectId,
  readAuthJson,
  readGeminiCredentials,
  saveGeminiCredentials,
  requestSignal,
  tryRefreshTokenFromBundle,
  type GeminiCredentials,
  type GeminiCredentialsSnapshot,
  type GoogleAuthEntry,
  type RefreshTokenResult
} from './gemini-oauth-sources'
import { redactGeminiOAuthError } from './gemini-oauth-refresh'
import {
  buildRateLimitBucket,
  deduplicateBuckets,
  deriveSessionSummary
} from './gemini-bucket-formatting'
import { classifyThrownUsageRequestError } from '../usage-request-failure-kind'

const RETRIEVE_QUOTA_URL = 'https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota'

const QuotaBucketSchema = lazyZodSchema(() =>
  z.object({ remainingFraction: z.number().finite(), resetTime: z.string(), modelId: z.string() })
)
type QuotaBucket = z.infer<typeof QuotaBucketSchema>

function parseQuotaResponse(data: unknown): QuotaBucket[] {
  let rawBuckets: unknown[] = []
  if (Array.isArray(data)) {
    rawBuckets = data
  } else if (data && typeof data === 'object' && 'buckets' in data && Array.isArray(data.buckets)) {
    rawBuckets = data.buckets
  }
  return rawBuckets.flatMap((bucket) => {
    const parsed = QuotaBucketSchema.safeParse(bucket)
    return parsed.success ? [parsed.data] : []
  })
}

function geminiError(err: unknown, failureKind?: UsageRateLimitFailureKind): ProviderRateLimits {
  const message = err instanceof Error ? redactGeminiOAuthError(err.message) : 'Unknown error'
  return {
    provider: 'gemini',
    session: null,
    weekly: null,
    updatedAt: Date.now(),
    error: message || 'Unknown error',
    status: 'error',
    ...(failureKind ? { usageMetadata: { failureKind } } : {})
  }
}

async function fetchQuota(
  accessToken: string,
  projectId: string,
  signal: AbortSignal | undefined
): Promise<ProviderRateLimits> {
  try {
    const res = await getMainHttpClient().fetch(RETRIEVE_QUOTA_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
      body: JSON.stringify({ project: projectId }),
      signal: requestSignal(signal)
    })
    if (!res.ok) {
      return {
        provider: 'gemini',
        session: null,
        weekly: null,
        updatedAt: Date.now(),
        error: `Quota fetch failed (${res.status})`,
        status: 'error'
      }
    }
    const data: unknown = await res.json()
    const buckets = deduplicateBuckets(
      parseQuotaResponse(data).map((b) => ({ ...buildRateLimitBucket(b), modelId: b.modelId }))
    )
    return {
      provider: 'gemini',
      session: deriveSessionSummary(buckets),
      weekly: null,
      buckets,
      updatedAt: Date.now(),
      error: null,
      status: 'ok'
    }
  } catch (err) {
    return geminiError(err, classifyThrownUsageRequestError(err))
  }
}

function tokenRefreshFailed(refreshed?: RefreshTokenResult | null): ProviderRateLimits {
  const retryAtMs =
    refreshed?.retryAfterMs && refreshed.retryAfterMs > 0
      ? Date.now() + refreshed.retryAfterMs
      : undefined
  const usageMetadata =
    refreshed?.failureKind || retryAtMs
      ? {
          ...(refreshed?.failureKind ? { failureKind: refreshed.failureKind } : {}),
          ...(retryAtMs ? { retryAtMs } : {})
        }
      : undefined
  return {
    provider: 'gemini',
    session: null,
    weekly: null,
    updatedAt: Date.now(),
    error: refreshed?.errorMessage || 'Token refresh failed',
    status: 'error',
    ...(usageMetadata ? { usageMetadata } : {})
  }
}

function projectIdNotFound(): ProviderRateLimits {
  return {
    provider: 'gemini',
    session: null,
    weekly: null,
    updatedAt: Date.now(),
    error: 'Gemini project ID not found',
    status: 'error'
  }
}

function expiryFrom(expiresIn: number | undefined, fallback: number): number {
  return expiresIn ? Date.now() + expiresIn * 1000 : fallback
}

// OpenCode's auth.json is not ours to rewrite, so keep sourceRefreshToken as cache key while rotating currentRefreshToken in memory.
let authJsonRefreshed: {
  sourceRefreshToken: string
  currentRefreshToken: string
  accessToken: string
  expiresAt: number
} | null = null

export function resetAuthJsonRefreshedForTesting(): void {
  authJsonRefreshed = null
}

async function refreshAuthJsonToken(
  sourceRefreshToken: string,
  allowCliOAuth: boolean,
  signal: AbortSignal | undefined
): Promise<RefreshTokenResult | null> {
  const tokenToSend =
    authJsonRefreshed?.sourceRefreshToken === sourceRefreshToken
      ? authJsonRefreshed.currentRefreshToken
      : sourceRefreshToken
  return tryRefreshTokenFromBundle(tokenToSend, allowCliOAuth, signal, {
    scope: { accountId: 'auth-json', runtime: 'host', configDir: 'opencode-auth-json' },
    onSuccess: async (refreshed) => {
      if (!refreshed.accessToken) {
        return
      }
      authJsonRefreshed = {
        sourceRefreshToken,
        currentRefreshToken: refreshed.newRefreshToken ?? tokenToSend,
        accessToken: refreshed.accessToken,
        expiresAt: refreshed.expiresIn ? expiryFrom(refreshed.expiresIn, 0) : 0
      }
    }
  })
}

async function fetchViaAuthJson(
  auth: GoogleAuthEntry,
  geminiCliOAuthEnabled: boolean,
  signal: AbortSignal | undefined
): Promise<ProviderRateLimits> {
  const sourceRefreshToken = (auth.refresh || '').split('|')[0] ?? ''
  let accessToken: string | null = auth.access
  if (auth.expires < Date.now() || !accessToken) {
    const cached = authJsonRefreshed
    if (cached?.sourceRefreshToken === sourceRefreshToken && cached.expiresAt > Date.now()) {
      accessToken = cached.accessToken
    } else {
      const refreshed = await refreshAuthJsonToken(
        sourceRefreshToken,
        geminiCliOAuthEnabled,
        signal
      )
      if (!refreshed?.accessToken) {
        return tokenRefreshFailed(refreshed)
      }
      accessToken = refreshed.accessToken
    }
  }
  const fallbackProjectId =
    (auth.refresh || '').split('|')[1] || (auth.refresh || '').split('|')[2] || ''
  const projectId = await loadProjectId(accessToken, signal).catch(() => fallbackProjectId)
  if (!projectId) {
    return projectIdNotFound()
  }
  const result = await fetchQuota(accessToken, projectId, signal)
  if (result.status !== 'error' || !result.error?.includes('401') || signal?.aborted) {
    return result
  }
  const retried = await refreshAuthJsonToken(sourceRefreshToken, geminiCliOAuthEnabled, signal)
  if (!retried?.accessToken) {
    return result
  }
  const retryProjectId = await loadProjectId(retried.accessToken, signal).catch(() => projectId)
  return fetchQuota(retried.accessToken, retryProjectId, signal)
}

async function fetchViaOauthCreds(
  snapshot: GeminiCredentialsSnapshot,
  geminiCliOAuthEnabled: boolean,
  signal: AbortSignal | undefined
): Promise<ProviderRateLimits> {
  let current = snapshot
  // Gemini CLI may sign in or out meanwhile; only an unchanged file takes the refreshed token.
  const refresh = async (): Promise<RefreshTokenResult | null> =>
    tryRefreshTokenFromBundle(current.credentials.refresh_token, geminiCliOAuthEnabled, signal, {
      scope: { accountId: 'oauth-creds', runtime: 'host', configDir: GEMINI_OAUTH_CREDS_DIR },
      onSuccess: async (refreshed) => {
        if (!refreshed.accessToken) {
          return
        }
        const credentials: GeminiCredentials = {
          ...current.credentials,
          access_token: refreshed.accessToken,
          ...(refreshed.newRefreshToken ? { refresh_token: refreshed.newRefreshToken } : {}),
          expiry_date: expiryFrom(refreshed.expiresIn, current.credentials.expiry_date)
        }
        current = (await saveGeminiCredentials(credentials, current.raw)) ?? {
          ...current,
          credentials
        }
      }
    })
  let accessToken: string | null = current.credentials.access_token
  if (current.credentials.expiry_date < Date.now()) {
    const refreshed = await refresh()
    if (!refreshed?.accessToken) {
      return tokenRefreshFailed(refreshed)
    }
    accessToken = refreshed.accessToken
  }
  const projectId = await loadProjectId(accessToken, signal).catch(() => '')
  if (!projectId) {
    return projectIdNotFound()
  }
  const result = await fetchQuota(accessToken, projectId, signal)
  if (result.status !== 'error' || !result.error?.includes('401') || signal?.aborted) {
    return result
  }
  const retried = await refresh()
  if (!retried?.accessToken) {
    return result
  }
  const retryProjectId = await loadProjectId(retried.accessToken, signal).catch(() => '')
  return retryProjectId ? fetchQuota(retried.accessToken, retryProjectId, signal) : result
}

export async function fetchGeminiRateLimits(
  geminiCliOAuthEnabled = false,
  signal?: AbortSignal
): Promise<ProviderRateLimits> {
  if (!geminiCliOAuthEnabled) {
    // OAuth sources include other apps' macOS folders; background polling requires user opt-in.
    return {
      provider: 'gemini',
      session: null,
      weekly: null,
      updatedAt: Date.now(),
      error: 'Gemini CLI OAuth is disabled in settings',
      status: 'unavailable'
    }
  }

  try {
    const authJson = await readAuthJson()
    if (authJson?.google?.type === 'oauth') {
      return await fetchViaAuthJson(authJson.google, geminiCliOAuthEnabled, signal)
    }
    const snapshot = await readGeminiCredentials()
    if (!snapshot) {
      return {
        provider: 'gemini',
        session: null,
        weekly: null,
        updatedAt: Date.now(),
        error: 'Gemini CLI credentials not found',
        status: 'unavailable'
      }
    }
    return await fetchViaOauthCreds(snapshot, geminiCliOAuthEnabled, signal)
  } catch (err) {
    return geminiError(err)
  }
}
