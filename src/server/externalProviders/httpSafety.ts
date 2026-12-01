export class ExternalProviderApiError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly providerId: string;

  constructor(providerId: string, statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'ExternalProviderApiError';
    this.providerId = providerId;
    this.statusCode = statusCode;
    this.code = code;
  }
}

export function sanitizeProviderErrorText(raw: string): string {
  return String(raw || '')
    .replace(/sk-[a-zA-Z0-9_-]{8,}/g, 'sk-[REDACTED]')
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
      'Invalid AWS region format. Example: us-east-1 or ap-south-1.'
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
      'Invalid Azure region format. Example: southeastasia or eastus.'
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
        `${providerId} request timed out after ${Math.round(timeoutMs / 1000)}s.`
      );
    }
    throw new ExternalProviderApiError(
      providerId,
      502,
      'PROVIDER_NETWORK_ERROR',
      sanitizeProviderErrorText(err?.message || `Network error connecting to ${providerId}.`)
    );
  } finally {
    clearTimeout(timer);
  }
}

export async function extractProviderHttpError(
  providerId: string,
  res: Response,
  fallbackAction: string
): Promise<ExternalProviderApiError> {
  const rawBody = await res.text().catch(() => '');
  let detailMsg = '';
  try {
    const parsed = JSON.parse(rawBody);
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
  const cleanDetail = sanitizeProviderErrorText(detailMsg);

  if (res.status === 401 || res.status === 403) {
    return new ExternalProviderApiError(
      providerId,
      401,
      'INVALID_PROVIDER_CREDENTIALS',
      cleanDetail || `${providerId} rejected the API credentials (HTTP ${res.status}).`
    );
  }
  if (res.status === 429) {
    return new ExternalProviderApiError(
      providerId,
      429,
      'PROVIDER_RATE_OR_QUOTA_LIMIT',
      cleanDetail || `${providerId} quota or rate limit exceeded (HTTP 429).`
    );
  }
  if (res.status === 404) {
    return new ExternalProviderApiError(
      providerId,
      404,
      'PROVIDER_RESOURCE_NOT_FOUND',
      cleanDetail || `${providerId} resource not found during ${fallbackAction}.`
    );
  }
  const mappedStatus = res.status >= 400 && res.status < 500 ? 400 : 502;
  return new ExternalProviderApiError(
    providerId,
    mappedStatus,
    'PROVIDER_API_ERROR',
    cleanDetail || `${providerId} failed during ${fallbackAction} (HTTP ${res.status}).`
  );
}
