/**
 * Safe API JSON client with:
 * 1. Same-origin relative URL normalization
 * 2. credentials: 'include' for cross-site iframe & top-level Partitioned cookies
 * 3. Pre-mutation GET /api/auth/session warmup (prevents Nginx Lua Auth Bridge cache-miss on POST multipart uploads)
 * 4. Hidden iframe Auth Bridge auto-recovery if __SECURE-aistudio_auth_token expired
 * 5. Dual-transport HMAC-signed session token (HttpOnly Cookie + X-VoiceLab-Session header)
 * 6. Real byte-level upload progress via XMLHttpRequest.upload.onprogress + X-VoiceLab-Operation-Id correlation
 */
function normalizeApiBaseUrl(): string {
  const raw =
    typeof import.meta !== 'undefined' && import.meta.env && import.meta.env.VITE_API_BASE_URL
      ? String(import.meta.env.VITE_API_BASE_URL).trim()
      : '';

  if (
    !raw ||
    raw === '/' ||
    raw === '""' ||
    raw === "''" ||
    /^(same-origin|relative|none|null|undefined)$/i.test(raw) ||
    /^(MY_|YOUR_|REPLACE_)/i.test(raw)
  ) {
    return '';
  }

  const stripped = raw.replace(/\/+$/, '');

  if (
    typeof window !== 'undefined' &&
    window.location.hostname !== 'localhost' &&
    window.location.hostname !== '127.0.0.1' &&
    /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(stripped)
  ) {
    return '';
  }

  return stripped;
}

const RAW_API_BASE = normalizeApiBaseUrl();

const SESSION_TOKEN_STORAGE_KEY = 'voicelab_session_token_v1';

function readStoredSessionToken(): string | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    const raw = window.localStorage.getItem(SESSION_TOKEN_STORAGE_KEY);
    return raw && raw.trim() ? raw.trim() : null;
  } catch {
    return null;
  }
}

function updateCachedSessionToken(token: string | null): void {
  const clean = token && token.trim() ? token.trim() : null;
  cachedSessionToken = clean;
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    if (clean) {
      window.localStorage.setItem(SESSION_TOKEN_STORAGE_KEY, clean);
    } else {
      window.localStorage.removeItem(SESSION_TOKEN_STORAGE_KEY);
    }
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

// In-memory + localStorage-backed signed session token (never logged or exposed)
let cachedSessionToken: string | null = readStoredSessionToken();
let lastSessionVerifiedAtMs = 0;
let inflightSessionHandshake: Promise<boolean> | null = null;
let firebaseIdTokenProvider: (() => Promise<string | null>) | null = null;

export function registerFirebaseIdTokenProvider(
  provider: (() => Promise<string | null>) | null
): void {
  firebaseIdTokenProvider = provider;
}

// Keep session & Nginx Lua auth_token_cache (300s TTL) warm by refreshing if > 180s old
const SESSION_WARM_TTL_MS = 180_000;

export function resolveApiUrl(url: string): string {
  if (!RAW_API_BASE || /^https?:\/\//i.test(url)) {
    return url;
  }
  return url.startsWith('/') ? `${RAW_API_BASE}${url}` : `${RAW_API_BASE}/${url}`;
}

export function getCachedSessionTokenHeader(): string | null {
  return cachedSessionToken;
}

export function clearCachedSessionToken(): void {
  updateCachedSessionToken(null);
  lastSessionVerifiedAtMs = 0;
}

/**
 * Appends the signed session token (`st=...`) and optional `download=1` query parameter
 * to `/api/audio/...` and `/api/voices/.../preview` URLs so mobile Chrome `<audio>` elements
 * and fallback download links authenticate seamlessly even when third-party iframe cookies are blocked.
 */
export function buildAuthenticatedMediaUrl(rawUrl: string | undefined | null, download = false): string {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.startsWith('blob:') || trimmed.startsWith('data:')) {
    return trimmed;
  }

  const resolved = resolveApiUrl(trimmed);
  try {
    const baseOrigin =
      typeof window !== 'undefined' && window.location?.origin
        ? window.location.origin
        : 'http://localhost:3000';
    const parsed = new URL(resolved, baseOrigin);
    if (download) {
      parsed.searchParams.set('download', '1');
    }
    const tok = cachedSessionToken || readStoredSessionToken();
    if (
      tok &&
      (parsed.pathname.startsWith('/api/audio/') ||
        parsed.pathname.startsWith('/api/voices/') ||
        parsed.pathname.startsWith('/api/tts/') ||
        parsed.pathname.startsWith('/api/external-studio/'))
    ) {
      parsed.searchParams.set('st', tok);
    }
    if (/^https?:\/\//i.test(resolved)) {
      return parsed.toString();
    }
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return resolved;
  }
}

/**
 * Downloads an audio file using an authenticated `fetch()` request with `X-VoiceLab-Session`
 * and `Authorization: Bearer` headers, validates that the payload is genuine binary audio
 * (not an HTML error page), and triggers a client-side `blob:` download so Android Chrome
 * saves the `.wav` / `.mp3` directly without a second unauthenticated Download Manager request.
 */
export async function downloadAuthenticatedAudioBlob(
  rawUrl: string,
  suggestedFilename: string
): Promise<void> {
  if (!rawUrl || typeof rawUrl !== 'string') {
    throw new Error('Audio download URL is missing.');
  }

  await ensureSessionInitialized(false);

  const attemptFetch = async (): Promise<Response> => {
    const targetUrl = buildAuthenticatedMediaUrl(rawUrl, true);
    const headers = new Headers({
      Accept: 'audio/wav, audio/mpeg, audio/*, application/octet-stream;q=0.9, */*;q=0.8',
      'X-Requested-With': 'VoiceLab-Web-Client'
    });
    const tok = cachedSessionToken || readStoredSessionToken();
    if (tok) {
      headers.set('X-VoiceLab-Session', tok);
    }
    if (firebaseIdTokenProvider) {
      try {
        const idToken = await firebaseIdTokenProvider();
        if (idToken) {
          headers.set('Authorization', `Bearer ${idToken}`);
        }
      } catch {
        // Proceed with session token
      }
    }
    return fetch(targetUrl, {
      method: 'GET',
      headers,
      credentials: 'include',
      cache: 'no-store'
    });
  };

  let response = await attemptFetch();
  const initialCt = (response.headers.get('content-type') || '').toLowerCase();

  if (response.status === 401 || response.status === 403 || initialCt.includes('text/html')) {
    await recoverAuthBridgeSessionViaHiddenIframe().catch(() => false);
    await ensureSessionInitialized(true);
    response = await attemptFetch();
  }

  const refreshedToken = response.headers.get('x-voicelab-session-token');
  if (refreshedToken) {
    updateCachedSessionToken(refreshedToken);
    lastSessionVerifiedAtMs = Date.now();
  }

  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  if (!response.ok || contentType.includes('text/html') || contentType.includes('application/json')) {
    let errDetail = `Audio download failed (HTTP ${response.status}).`;
    try {
      const errText = (await response.text()).trim();
      if (errText.startsWith('{')) {
        const parsed = JSON.parse(errText);
        if (parsed?.error) errDetail = parsed.error;
      }
    } catch {
      // Ignore parse error
    }
    throw new Error(errDetail);
  }

  const rawBlob = await response.blob();
  if (!rawBlob || rawBlob.size === 0) {
    throw new Error('Downloaded audio file is empty.');
  }

  const cleanFilename = (suggestedFilename || 'voicelab_audio.wav')
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/\.html?$/i, '');
  const isMp3 = cleanFilename.toLowerCase().endsWith('.mp3') || contentType.includes('audio/mpeg');
  const mimeType = isMp3 ? 'audio/mpeg' : 'audio/wav';
  const finalFilename =
    cleanFilename.toLowerCase().endsWith('.wav') || cleanFilename.toLowerCase().endsWith('.mp3')
      ? cleanFilename
      : `${cleanFilename}.${isMp3 ? 'mp3' : 'wav'}`;

  const typedBlob = new Blob([rawBlob], { type: mimeType });
  const blobUrl = URL.createObjectURL(typedBlob);

  try {
    const anchor = document.createElement('a');
    anchor.href = blobUrl;
    anchor.download = finalFilename;
    anchor.rel = 'noopener';
    anchor.style.display = 'none';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  } finally {
    window.setTimeout(() => {
      try {
        URL.revokeObjectURL(blobUrl);
      } catch {
        // Ignore revoke error
      }
    }, 45_000);
  }
}

/**
 * Mounts a hidden 1x1 document iframe to /api/auth/session so the browser can complete
 * the Google AI Studio Auth Bridge 302 redirect flow and re-mint the Partitioned
 * __SECURE-aistudio_auth_token cookie when expired or cleared.
 */
async function recoverAuthBridgeSessionViaHiddenIframe(): Promise<boolean> {
  if (typeof document === 'undefined' || !document.body) {
    return false;
  }
  return new Promise<boolean>((resolve) => {
    const iframe = document.createElement('iframe');
    iframe.style.position = 'fixed';
    iframe.style.width = '1px';
    iframe.style.height = '1px';
    iframe.style.opacity = '0';
    iframe.style.pointerEvents = 'none';
    iframe.style.border = '0';
    iframe.setAttribute('aria-hidden', 'true');

    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        iframe.remove();
      } catch {
        // Ignore removal errors
      }
      resolve(ok);
    };

    const timer = window.setTimeout(() => finish(false), 4500);
    iframe.onload = () => {
      // Allow a brief tick for Set-Cookie headers from the iframe navigation to commit
      window.setTimeout(() => finish(true), 250);
    };
    iframe.onerror = () => finish(false);

    iframe.src = `${resolveApiUrl('/api/auth/session')}?__reauth=${Date.now()}`;
    document.body.appendChild(iframe);
  });
}

function isWarmupHtmlResponse(status: number, contentType: string, rawText: string): boolean {
  const trimmed = rawText.trimStart();
  const lower = trimmed.toLowerCase();
  const isHtml =
    contentType.toLowerCase().includes('text/html') ||
    lower.startsWith('<!doctype') ||
    lower.startsWith('<html');
  if (!isHtml) return false;
  if (trimmed.includes('__cookie_check') || trimmed.includes('applet-auth-bridge')) {
    return false;
  }
  return (
    trimmed.includes('Starting Server') ||
    lower.includes('starting server') ||
    lower.includes('warmup') ||
    lower.includes('warming up') ||
    status === 502 ||
    status === 503 ||
    status === 504
  );
}

async function waitForServerWarmupReady(
  signal?: AbortSignal | null,
  onRetry?: (attempt: number, reason: string) => void
): Promise<boolean> {
  const healthUrl = resolveApiUrl('/api/health');
  const maxChecks = 20; // Up to ~30 seconds for cold container startup
  for (let i = 0; i < maxChecks; i++) {
    if (signal?.aborted) {
      const abortErr = new Error('The operation was aborted.');
      abortErr.name = 'AbortError';
      throw abortErr;
    }
    onRetry?.(i + 1, 'Server warming up — waiting for backend readiness');
    try {
      const res = await fetch(healthUrl, {
        method: 'GET',
        credentials: 'include',
        cache: 'no-store',
        signal,
        headers: {
          Accept: 'application/json',
          'X-Requested-With': 'VoiceLab-Web-Client'
        }
      });
      const ct = (res.headers.get('content-type') || '').toLowerCase();
      const body = (await res.text()).trimStart();
      if (res.ok && (ct.includes('application/json') || body.startsWith('{'))) {
        return true;
      }
    } catch (err: any) {
      if (err?.name === 'AbortError' || signal?.aborted) {
        throw err;
      }
    }
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, 1500);
      const onAbort = () => {
        clearTimeout(timer);
        const abortErr = new Error('The operation was aborted.');
        abortErr.name = 'AbortError';
        reject(abortErr);
      };
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }
  return false;
}

/**
 * Performs a lightweight GET /api/auth/session handshake.
 * Ensures both the Express session cookie (voicelab_sid) and the AI Studio Nginx
 * Auth Bridge Lua cache (auth_token_cache, 300s TTL) are warm before a POST upload begins.
 */
export async function ensureSessionInitialized(force = false): Promise<boolean> {
  const now = Date.now();
  if (!force && cachedSessionToken && now - lastSessionVerifiedAtMs < SESSION_WARM_TTL_MS) {
    return true;
  }
  if (inflightSessionHandshake) {
    return inflightSessionHandshake;
  }

  inflightSessionHandshake = (async () => {
    try {
      const sessionUrl = resolveApiUrl('/api/auth/session');
      const headers = new Headers({
        Accept: 'application/json',
        'X-Requested-With': 'VoiceLab-Web-Client'
      });
      if (cachedSessionToken) {
        headers.set('X-VoiceLab-Session', cachedSessionToken);
      }

      let res = await fetch(sessionUrl, {
        method: 'GET',
        headers,
        credentials: 'include',
        cache: 'no-store'
      });

      let contentType = (res.headers.get('content-type') || '').toLowerCase();
      let rawText = await res.text();
      let trimmed = rawText.trimStart();

      // If proxy returned "Starting Server..." warmup page, wait for /api/health JSON first
      if (isWarmupHtmlResponse(res.status, contentType, rawText)) {
        const ready = await waitForServerWarmupReady();
        if (ready) {
          res = await fetch(sessionUrl, {
            method: 'GET',
            headers,
            credentials: 'include',
            cache: 'no-store'
          });
          contentType = (res.headers.get('content-type') || '').toLowerCase();
          rawText = await res.text();
          trimmed = rawText.trimStart();
        }
      }

      const isHtml =
        contentType.includes('text/html') ||
        trimmed.toLowerCase().startsWith('<!doctype') ||
        trimmed.toLowerCase().startsWith('<html');

      if (isHtml || res.redirected) {
        // Attempt silent hidden-iframe recovery for AI Studio Auth Bridge cookie expiration
        const recovered = await recoverAuthBridgeSessionViaHiddenIframe();
        if (recovered) {
          const retryRes = await fetch(sessionUrl, {
            method: 'GET',
            headers,
            credentials: 'include',
            cache: 'no-store'
          });
          const retryText = (await retryRes.text()).trimStart();
          if (retryRes.ok && retryText.startsWith('{')) {
            const parsedRetry = JSON.parse(retryText);
            const headerTok = retryRes.headers.get('x-voicelab-session-token');
            if (parsedRetry?.sessionToken || headerTok) {
              updateCachedSessionToken(parsedRetry.sessionToken || headerTok);
            }
            lastSessionVerifiedAtMs = Date.now();
            return true;
          }
        }
        return false;
      }

      if (res.ok && trimmed.startsWith('{')) {
        const parsed = JSON.parse(trimmed);
        const headerTok = res.headers.get('x-voicelab-session-token');
        if (parsed?.sessionToken || headerTok) {
          updateCachedSessionToken(parsed.sessionToken || headerTok);
        }
        lastSessionVerifiedAtMs = Date.now();
        return true;
      }
      return false;
    } catch {
      return false;
    } finally {
      inflightSessionHandshake = null;
    }
  })();

  return inflightSessionHandshake;
}

export interface ApiRequestOptions extends RequestInit {
  operationId?: string;
  onUploadProgress?: (loadedBytes: number, totalBytes: number) => void;
  onRetry?: (attempt: number, reason: string) => void;
}

interface RawTransportResponse {
  status: number;
  ok: boolean;
  redirected: boolean;
  responseUrl: string;
  contentType: string;
  refreshedSessionToken: string | null;
  rawText: string;
}

/**
 * Executes an HTTP request using XMLHttpRequest when FormData upload byte progress is needed,
 * or standard fetch() otherwise. Preserves credentials: 'include' and AbortSignal cancellation.
 */
function executeTransportRequest(
  targetUrl: string,
  method: string,
  headers: Headers,
  options: ApiRequestOptions
): Promise<RawTransportResponse> {
  const isMultipartUploadWithProgress =
    typeof XMLHttpRequest !== 'undefined' &&
    typeof FormData !== 'undefined' &&
    options.body instanceof FormData &&
    typeof options.onUploadProgress === 'function';

  if (isMultipartUploadWithProgress) {
    return new Promise<RawTransportResponse>((resolve, reject) => {
      if (options.signal?.aborted) {
        const abortErr = new Error('The operation was aborted.');
        abortErr.name = 'AbortError';
        reject(abortErr);
        return;
      }

      const xhr = new XMLHttpRequest();
      xhr.open(method, targetUrl, true);
      xhr.withCredentials = true;

      headers.forEach((value, key) => {
        if (key.toLowerCase() !== 'content-type') {
          xhr.setRequestHeader(key, value);
        }
      });

      const onAbortSignal = () => {
        try {
          xhr.abort();
        } catch {
          // Ignore
        }
      };

      if (options.signal) {
        options.signal.addEventListener('abort', onAbortSignal, { once: true });
      }

      if (xhr.upload && options.onUploadProgress) {
        xhr.upload.onprogress = (ev: ProgressEvent) => {
          if (ev.lengthComputable && ev.total > 0) {
            options.onUploadProgress?.(ev.loaded, ev.total);
          }
        };
      }

      xhr.onload = () => {
        if (options.signal) {
          options.signal.removeEventListener('abort', onAbortSignal);
        }
        const status = xhr.status;
        const ok = status >= 200 && status < 300;
        const responseUrl = xhr.responseURL || targetUrl;
        const redirected = Boolean(
          xhr.responseURL &&
            !xhr.responseURL.endsWith(targetUrl) &&
            xhr.responseURL.includes('__cookie_check')
        );
        const contentType = (xhr.getResponseHeader('content-type') || '').toLowerCase();
        const refreshedSessionToken = xhr.getResponseHeader('x-voicelab-session-token');
        resolve({
          status,
          ok,
          redirected,
          responseUrl,
          contentType,
          refreshedSessionToken,
          rawText: xhr.responseText || ''
        });
      };

      xhr.onerror = () => {
        if (options.signal) {
          options.signal.removeEventListener('abort', onAbortSignal);
        }
        const offlineHint =
          typeof navigator !== 'undefined' && !navigator.onLine
            ? 'Your device is offline.'
            : 'The network connection was interrupted.';
        reject(new Error(`Network error while uploading to ${targetUrl}: ${offlineHint}`));
      };

      xhr.onabort = () => {
        if (options.signal) {
          options.signal.removeEventListener('abort', onAbortSignal);
        }
        const abortErr = new Error('The operation was aborted.');
        abortErr.name = 'AbortError';
        reject(abortErr);
      };

      xhr.send(options.body as FormData);
    });
  }

  return (async () => {
    try {
      const response = await fetch(targetUrl, {
        ...options,
        headers,
        credentials: 'include'
      });
      const rawText = await response.text();
      return {
        status: response.status,
        ok: response.ok,
        redirected: response.redirected,
        responseUrl: response.url || targetUrl,
        contentType: (response.headers.get('content-type') || '').toLowerCase(),
        refreshedSessionToken: response.headers.get('x-voicelab-session-token'),
        rawText
      };
    } catch (err: any) {
      if (err?.name === 'AbortError') {
        throw err;
      }
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        throw new Error(
          `Network connection interrupted while requesting ${targetUrl} (device offline).`
        );
      }
      throw new Error(
        err?.message || `Network connection error while communicating with ${targetUrl}.`
      );
    }
  })();
}

export async function fetchApiJson<T = any>(
  url: string,
  options: ApiRequestOptions = {},
  maxWarmupRetries = 5
): Promise<T> {
  const targetUrl = resolveApiUrl(url);
  const method = String(options.method || 'GET').toUpperCase();
  const isMutation =
    method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE';

  // Always warm the GET session & Nginx auth_token_cache before any POST/DELETE request
  if (isMutation && !targetUrl.endsWith('/api/auth/session')) {
    await ensureSessionInitialized(false);
  }

  const headers = new Headers(options.headers || {});
  if (!headers.has('Accept')) {
    headers.set('Accept', 'application/json');
  }
  if (!headers.has('X-Requested-With')) {
    headers.set('X-Requested-With', 'VoiceLab-Web-Client');
  }
  if (options.operationId) {
    headers.set('X-VoiceLab-Operation-Id', options.operationId);
  }

  // Never manually set Content-Type on FormData; browser must generate the multipart boundary
  if (typeof FormData !== 'undefined' && options.body instanceof FormData) {
    headers.delete('Content-Type');
  }

  if (firebaseIdTokenProvider && !headers.has('Authorization')) {
    try {
      const idToken = await firebaseIdTokenProvider();
      if (idToken) {
        headers.set('Authorization', `Bearer ${idToken}`);
      }
    } catch {
      // Proceed without Firebase Bearer token if unavailable
    }
  }

  let attempt = 0;
  let authRecoveryAttempted = false;

  while (true) {
    if (cachedSessionToken) {
      headers.set('X-VoiceLab-Session', cachedSessionToken);
    }

    let response: RawTransportResponse;
    try {
      response = await executeTransportRequest(targetUrl, method, headers, options);
    } catch (transportErr: any) {
      if (
        transportErr?.name !== 'AbortError' &&
        !options.signal?.aborted &&
        (typeof navigator === 'undefined' || navigator.onLine) &&
        attempt < 2
      ) {
        attempt++;
        const ready = await waitForServerWarmupReady(options.signal, options.onRetry);
        if (ready) {
          await ensureSessionInitialized(true);
          continue;
        }
      }
      throw transportErr;
    }

    if (response.refreshedSessionToken) {
      updateCachedSessionToken(response.refreshedSessionToken);
      lastSessionVerifiedAtMs = Date.now();
    }

    const contentType = response.contentType;
    const rawText = response.rawText;
    const trimmed = rawText.trimStart();

    const isHtmlPayload =
      contentType.includes('text/html') ||
      trimmed.toLowerCase().startsWith('<!doctype') ||
      trimmed.toLowerCase().startsWith('<html');

    if (isHtmlPayload) {
      const isCookieCheckOrAuth =
        response.redirected ||
        response.responseUrl.includes('__cookie_check') ||
        response.responseUrl.includes('applet-auth-bridge') ||
        trimmed.includes('cookie_check');

      if (isCookieCheckOrAuth) {
        if (!authRecoveryAttempted) {
          authRecoveryAttempted = true;
          options.onRetry?.(1, 'Refreshing session credentials');
          const recovered = await recoverAuthBridgeSessionViaHiddenIframe();
          if (recovered) {
            await ensureSessionInitialized(true);
            continue;
          }
        }
        throw new Error(
          `Session authentication check intercepted the API request to ${url}. Please refresh the page and try again.`
        );
      }

      const isWarmupPage =
        isWarmupHtmlResponse(response.status, contentType, rawText) ||
        response.status === 502 ||
        response.status === 503 ||
        response.status === 504;

      if (isWarmupPage && attempt < maxWarmupRetries) {
        attempt++;
        const ready = await waitForServerWarmupReady(options.signal, options.onRetry);
        if (ready) {
          await ensureSessionInitialized(true);
          continue;
        }
        await new Promise((resolve) => setTimeout(resolve, 1200 * attempt));
        continue;
      }

      const titleMatch = trimmed.match(/<title[^>]*>([^<]+)<\/title>/i);
      const htmlTitle = titleMatch ? titleMatch[1].trim() : `HTTP ${response.status}`;
      throw new Error(
        `API endpoint ${url} returned an HTML document (${htmlTitle}) instead of JSON. The server may be restarting—please try again in a moment.`
      );
    }

    if (response.status === 401 && !authRecoveryAttempted) {
      authRecoveryAttempted = true;
      if (trimmed.includes('SESSION_EXPIRED') || trimmed.includes('SESSION_UNAUTHORIZED')) {
        updateCachedSessionToken(null);
      }
      options.onRetry?.(1, 'Re-initializing session');
      const reinitialized = await ensureSessionInitialized(true);
      if (reinitialized) {
        continue;
      }
    }

    if (!trimmed) {
      throw new Error(
        `API endpoint ${url} returned an empty response body (HTTP ${response.status}).`
      );
    }

    let parsed: any;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error(
        `Invalid JSON response from ${url} (HTTP ${response.status}, Content-Type: ${
          contentType || 'unknown'
        }).`
      );
    }

    if (!response.ok) {
      const apiErr = new Error(
        parsed?.error || parsed?.message || `API request to ${url} failed with HTTP ${response.status}.`
      ) as Error & { status?: number; payload?: any };
      apiErr.status = response.status;
      apiErr.payload = parsed;
      throw apiErr;
    }

    lastSessionVerifiedAtMs = Date.now();
    return parsed as T;
  }
}
