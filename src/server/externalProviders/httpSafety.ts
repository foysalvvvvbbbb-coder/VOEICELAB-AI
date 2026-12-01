import type { ExternalProviderFailureCategory } from '../../types/externalStudio.ts';

export interface ExternalProviderErrorMeta {
  httpStatus?: number;
  providerCode?: string;
  failureCategory?: ExternalProviderFailureCategory;
  retryAfterSec?: number;
  isUncertainOutcome?: boolean;
}

export function isCategoryFailoverEligible(category: ExternalProviderFailureCategory): boolean {
  return (
    category === 'quota_exceeded' ||
    category === 'rate_limit' ||
    category === 'invalid_credential' ||
    category === 'account_restricted'
  );
}

export class ExternalProviderApiError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly providerId: string;
  public readonly httpStatus?: number;
  public readonly providerCode?: string;
  public readonly failureCategory: ExternalProviderFailureCategory;
  public readonly retryAfterSec?: number;
  public readonly isFailoverEligible: boolean;
  public readonly isUncertainOutcome: boolean;

  constructor(
    providerId: string,
    statusCode: number,
    code: string,
    message: string,
    meta?: ExternalProviderErrorMeta
  ) {
    super(message);
    this.name = 'ExternalProviderApiError';
    this.providerId = providerId;
    this.statusCode = statusCode;
    this.code = code;
    this.httpStatus = meta?.httpStatus;
    this.providerCode = meta?.providerCode;
    this.failureCategory =
      meta?.failureCategory ||
      (code === 'PROVIDER_RATE_OR_QUOTA_LIMIT' || statusCode === 429
        ? 'rate_limit'
        : code === 'INVALID_PROVIDER_CREDENTIALS' || statusCode === 401
        ? 'invalid_credential'
        : code === 'PROVIDER_TIMEOUT' || code === 'PROVIDER_NETWORK_ERROR'
        ? 'network_or_timeout'
        : statusCode >= 500
        ? 'server_error'
        : 'bad_request_content');
    this.retryAfterSec = meta?.retryAfterSec;
    this.isUncertainOutcome = Boolean(meta?.isUncertainOutcome);
    this.isFailoverEligible =
      !this.isUncertainOutcome && isCategoryFailoverEligible(this.failureCategory);
  }
}

export function sanitizeProviderErrorText(raw: string): string {
  return String(raw || '')
    .replace(/sk-[a-zA-Z0-9_-]{8,}/g, 'sk-[REDACTED]')
    .replace(/xi-api-key['":\s=]+[a-zA-Z0-9_-]{6,}/gi, 'xi-api-key:[REDACTED]')
    .replace(/Bearer\s+[a-zA-Z0-9._-]{8,}/gi, 'Bearer [REDACTED]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 320);
}

export function assertValidAwsRegion(region: string, providerId: string): string {
  const clean = String(region || '').trim().toLowerCase();
  if (!/^[a-z]{2}(-[a-z]+)+-\d{1,2}$/.test(clean)) {
    throw new ExternalProviderApiError(
      providerId,
      400,
      'INVALID_REGION',
      'Invalid AWS region format. Example: us-east-1 or ap-south-1.',
      { failureCategory: 'invalid_credential' }
    );
  }
  return clean;
}

export function assertValidAzureRegion(region: string, providerId: string): string {
  const clean = String(region || '').trim().toLowerCase();
  if (!/^[a-z0-9]{3,32}$/.test(clean)) {
    throw new ExternalProviderApiError(
      providerId,
      400,
      'INVALID_REGION',
      'Invalid Azure region format. Example: southeastasia or eastus.',
      { failureCategory: 'invalid_credential' }
    );
  }
  return clean;
}

export function assertAllowedProviderUrl(
  rawUrl: string,
  allowedHosts: Array<string | RegExp>,
  providerId: string
): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ExternalProviderApiError(providerId, 400, 'INVALID_URL', 'Malformed provider endpoint URL.');
  }
  if (parsed.protocol !== 'https:') {
    throw new ExternalProviderApiError(
      providerId,
      400,
      'INSECURE_PROTOCOL',
      'External provider endpoints must use HTTPS.'
    );
  }
  const host = parsed.hostname.toLowerCase();
  const matched = allowedHosts.some((rule) =>
    typeof rule === 'string' ? host === rule.toLowerCase() : rule.test(host)
  );
  if (!matched) {
    throw new ExternalProviderApiError(
      providerId,
      403,
      'BLOCKED_EXTERNAL_HOST',
      `Blocked outbound request to unverified host "${host}".`
    );
  }
  return parsed;
}

export async function providerFetch(
  providerId: string,
  url: string,
  allowedHosts: Array<string | RegExp>,
  init: RequestInit & { timeoutMs?: number } = {}
): Promise<Response> {
  const safeUrl = assertAllowedProviderUrl(url, allowedHosts, providerId);
  const timeoutMs = init.timeoutMs ?? 60_000;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const method = String(init.method || 'GET').toUpperCase();
  const isMutatingCall = method === 'POST' || method === 'PUT' || method === 'PATCH';

  try {
    const { timeoutMs: _ignored, ...fetchInit } = init;
    const response = await fetch(safeUrl.toString(), {
      ...fetchInit,
      signal: ctrl.signal,
      redirect: 'manual'
    });
    return response;
  } catch (err: any) {
    if (err?.name === 'AbortError') {
      throw new ExternalProviderApiError(
        providerId,
        504,
        'PROVIDER_TIMEOUT',
        `${providerId} request timed out after ${Math.round(timeoutMs / 1000)}s.`,
        {
          failureCategory: 'network_or_timeout',
          isUncertainOutcome: isMutatingCall
        }
      );
    }
    throw new ExternalProviderApiError(
      providerId,
      502,
      'PROVIDER_NETWORK_ERROR',
      sanitizeProviderErrorText(err?.message || `Network error connecting to ${providerId}.`),
      {
        failureCategory: 'network_or_timeout',
        isUncertainOutcome: isMutatingCall
      }
    );
  } finally {
    clearTimeout(timer);
  }
}

function classifyProviderStatusAndBody(
  status: number,
  providerCodeRaw: string,
  detailMsgRaw: string
): {
  code: string;
  statusCode: number;
  category: ExternalProviderFailureCategory;
} {
  const combined = `${providerCodeRaw} ${detailMsgRaw}`.toLowerCase();

  // 1. Account / Plan Quota & Credit Exhaustion (across ElevenLabs, OpenAI, Fish Audio, Azure, Polly, Google, etc.)
  if (
    status === 402 ||
    /quota_exceeded|insufficient_quota|billing_hard_limit|character_limit|exceeded.*quota|credit.*limit|out_of_credits|insufficient_credits|insufficient_balance|wallet.*empty|free_users_not_allowed|payment_required/.test(
      combined
    )
  ) {
    return {
      code: 'PROVIDER_QUOTA_EXHAUSTED',
      statusCode: 429,
      category: 'quota_exceeded'
    };
  }

  // 2. Rate Limit / Throttling (HTTP 429 or AWS ThrottlingException / LimitExceededException / RESOURCE_EXHAUSTED)
  if (
    status === 429 ||
    /rate_limit|too_many_requests|too_many_concurrent_requests|throttling|limitexceeded|resource_exhausted/.test(
      combined
    )
  ) {
    return {
      code: 'PROVIDER_RATE_OR_QUOTA_LIMIT',
      statusCode: 429,
      category: 'rate_limit'
    };
  }

  // 3. Invalid / Expired / Revoked Credentials (401 or AWS InvalidSignature/UnrecognizedClient/API_KEY_INVALID)
  if (
    status === 401 ||
    /invalid_api_key|api_key_invalid|unrecognizedclient|invalidsignature|expiredtoken|unauthorized|authentication_failed|invalid.*token|invalid.*key|revoked/.test(
      combined
    )
  ) {
    return {
      code: 'INVALID_PROVIDER_CREDENTIALS',
      statusCode: 401,
      category: 'invalid_credential'
    };
  }

  // 4. Account Restriction / Permission Denied (403)
  if (
    status === 403 ||
    /account_suspended|account_disabled|detected_unusual_activity|accessdenied|permission_denied|forbidden/.test(
      combined
    )
  ) {
    return {
      code: 'PROVIDER_ACCOUNT_RESTRICTED',
      statusCode: 403,
      category: 'account_restricted'
    };
  }

  // 5. Upstream Server Errors (5xx -> NEVER blindly failover on synthesis!)
  if (status >= 500) {
    return {
      code: 'PROVIDER_UPSTREAM_SERVER_ERROR',
      statusCode: 502,
      category: 'server_error'
    };
  }

  // 6. Resource Not Found or Content Validation Error (e.g., invalid voice_id or bad text -> do NOT failover)
  if (status === 404) {
    return {
      code: 'PROVIDER_RESOURCE_NOT_FOUND',
      statusCode: 404,
      category: 'bad_request_content'
    };
  }

  return {
    code: 'PROVIDER_API_ERROR',
    statusCode: status >= 400 && status < 500 ? 400 : 502,
    category: 'bad_request_content'
  };
}

export async function extractProviderHttpError(
  providerId: string,
  res: Response,
  fallbackAction: string
): Promise<ExternalProviderApiError> {
  const rawBody = await res.text().catch(() => '');
  let detailMsg = '';
  let providerCode = '';
  try {
    const parsed = JSON.parse(rawBody);
    providerCode = String(
      parsed?.detail?.status ||
        parsed?.error?.code ||
        parsed?.error?.status ||
        parsed?.code ||
        parsed?.__type ||
        ''
    ).trim();
    detailMsg =
      parsed?.detail?.message ||
      parsed?.detail?.status ||
      parsed?.error?.message ||
      (typeof parsed?.error === 'string' ? parsed.error : '') ||
      parsed?.message ||
      (typeof parsed?.detail === 'string' ? parsed.detail : '');
  } catch {
    detailMsg = rawBody;
  }

  const headerType = res.headers.get('x-amzn-errortype') || '';
  if (!providerCode && headerType) {
    providerCode = headerType.split(':')[0].trim();
  }

  const retryAfterHeader = res.headers.get('retry-after');
  const retryAfterParsed = retryAfterHeader ? Number(retryAfterHeader) : NaN;
  const retryAfterSec =
    Number.isFinite(retryAfterParsed) && retryAfterParsed > 0
      ? Math.min(3600, Math.round(retryAfterParsed))
      : undefined;

  const cleanDetail = sanitizeProviderErrorText(detailMsg);
  const classified = classifyProviderStatusAndBody(res.status, providerCode, cleanDetail);

  const fallbackMessage =
    classified.category === 'quota_exceeded'
      ? `${providerId} quota or credits exhausted (HTTP ${res.status}).`
      : classified.category === 'rate_limit'
      ? `${providerId} rate limit exceeded (HTTP ${res.status}).`
      : classified.category === 'invalid_credential'
      ? `${providerId} rejected the API credentials (HTTP ${res.status}).`
      : classified.category === 'account_restricted'
      ? `${providerId} account or key permission restricted (HTTP ${res.status}).`
      : classified.category === 'server_error'
      ? `${providerId} upstream server error (HTTP ${res.status}).`
      : `${providerId} failed during ${fallbackAction} (HTTP ${res.status}).`;

  return new ExternalProviderApiError(
    providerId,
    classified.statusCode,
    classified.code,
    cleanDetail || fallbackMessage,
    {
      httpStatus: res.status,
      providerCode: providerCode || undefined,
      failureCategory: classified.category,
      retryAfterSec,
      isUncertainOutcome: classified.category === 'server_error'
    }
  );
}
