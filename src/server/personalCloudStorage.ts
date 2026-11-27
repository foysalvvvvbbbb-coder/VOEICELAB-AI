import fs from 'fs';
import path from 'path';

export interface PersonalCloudConfig {
  enabled: boolean;
  configured: boolean;
  baseUrl: string | null;
  authToken: string | null;
  timeoutMs: number;
}

export interface PersonalCloudHealthSnapshot {
  enabled: boolean;
  configured: boolean;
  reachable: boolean;
  mode: 'local-first-with-cloud-sync' | 'local-only';
  latencyMs: number | null;
  lastCheckedAt: string | null;
  detail: string;
}

let cachedProbe: { checkedAtMs: number; snapshot: PersonalCloudHealthSnapshot } | null = null;
const PROBE_CACHE_TTL_MS = 30_000;

function readPersonalCloudConfig(): PersonalCloudConfig {
  const enabledFlag = String(process.env.PERSONAL_CLOUD_ENABLED || '').trim().toLowerCase();
  const enabled = enabledFlag === 'true' || enabledFlag === '1' || enabledFlag === 'yes';
  const rawBaseUrl = String(process.env.PERSONAL_CLOUD_BASE_URL || '').trim();
  const rawToken = String(process.env.PERSONAL_CLOUD_AUTH_TOKEN || '').trim();
  const parsedTimeout = Number(process.env.PERSONAL_CLOUD_TIMEOUT_MS || 5000);
  const timeoutMs = Number.isFinite(parsedTimeout)
    ? Math.max(1500, Math.min(20_000, Math.round(parsedTimeout)))
    : 5000;

  let normalizedBaseUrl: string | null = null;
  if (rawBaseUrl) {
    try {
      const parsed = new URL(rawBaseUrl);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        normalizedBaseUrl = parsed.origin + parsed.pathname.replace(/\/+$/, '');
      }
    } catch {
      normalizedBaseUrl = null;
    }
  }

  return {
    enabled,
    configured: Boolean(enabled && normalizedBaseUrl),
    baseUrl: normalizedBaseUrl,
    authToken: rawToken || null,
    timeoutMs
  };
}

function buildHeaders(cfg: PersonalCloudConfig, contentType?: string): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/json, application/octet-stream'
  };
  if (contentType) {
    headers['Content-Type'] = contentType;
  }
  if (cfg.authToken) {
    headers['Authorization'] = `Bearer ${cfg.authToken}`;
    headers['X-Personal-Cloud-Token'] = cfg.authToken;
  }
  return headers;
}

function sanitizeKeySegment(seg: string): string | null {
  const clean = String(seg || '').trim();
  if (!/^[a-zA-Z0-9._-]{2,128}$/.test(clean) || clean.includes('..')) {
    return null;
  }
  return clean;
}

/**
 * Checks reachability of optional Personal Cloud HTTP gateway without exposing
 * endpoint URLs, credentials, or tokens in the returned status snapshot.
 */
export async function probePersonalCloudHealth(
  forceRefresh = false
): Promise<PersonalCloudHealthSnapshot> {
  const cfg = readPersonalCloudConfig();
  if (!cfg.enabled) {
    return {
      enabled: false,
      configured: false,
      reachable: false,
      mode: 'local-only',
      latencyMs: null,
      lastCheckedAt: null,
      detail: 'Personal Cloud integration disabled (local-first + Firestore Vault active).'
    };
  }

  if (!cfg.configured || !cfg.baseUrl) {
    return {
      enabled: true,
      configured: false,
      reachable: false,
      mode: 'local-only',
      latencyMs: null,
      lastCheckedAt: new Date().toISOString(),
      detail: 'PERSONAL_CLOUD_ENABLED=true but PERSONAL_CLOUD_BASE_URL is missing or invalid; using local fallback.'
    };
  }

  if (!forceRefresh && cachedProbe && Date.now() - cachedProbe.checkedAtMs < PROBE_CACHE_TTL_MS) {
    return cachedProbe.snapshot;
  }

  const startedAt = Date.now();
  let reachable = false;
  let detail = 'Personal Cloud endpoint unreachable; local fallback active.';

  for (const probePath of ['/health', '/api/health', '/']) {
    try {
      const resp = await fetch(`${cfg.baseUrl}${probePath}`, {
        method: 'GET',
        headers: buildHeaders(cfg),
        signal: AbortSignal.timeout(cfg.timeoutMs)
      });
      if (resp.ok || resp.status === 204 || resp.status === 401 || resp.status === 403) {
        // 401/403 means endpoint is reachable over network even if probe path differs
        reachable = resp.ok || resp.status === 204;
        detail = reachable
          ? 'Personal Cloud storage gateway reachable (local-first sync ready).'
          : `Personal Cloud responded HTTP ${resp.status}; falling back to local storage.`;
        if (reachable) break;
      }
    } catch {
      // Try next probe path or fall back cleanly
    }
  }

  const snapshot: PersonalCloudHealthSnapshot = {
    enabled: true,
    configured: true,
    reachable,
    mode: reachable ? 'local-first-with-cloud-sync' : 'local-only',
    latencyMs: Date.now() - startedAt,
    lastCheckedAt: new Date().toISOString(),
    detail
  };

  cachedProbe = { checkedAtMs: Date.now(), snapshot };
  return snapshot;
}

export async function syncVoiceVaultToPersonalCloud(params: {
  ownerUid: string;
  voiceId: string;
  profileJson: Record<string, any>;
  refWavPath: string;
  promptWavPath: string;
}): Promise<{ synced: boolean; fallback: 'local' | 'none'; detail: string }> {
  const health = await probePersonalCloudHealth(false);
  const cfg = readPersonalCloudConfig();
  if (!health.reachable || !cfg.baseUrl) {
    return { synced: false, fallback: 'local', detail: health.detail };
  }

  const uid = sanitizeKeySegment(params.ownerUid);
  const voiceId = sanitizeKeySegment(params.voiceId);
  if (!uid || !voiceId) {
    return { synced: false, fallback: 'local', detail: 'Invalid voice identifier for Personal Cloud sync.' };
  }

  try {
    const basePrefix = `${cfg.baseUrl}/voicelab/voices/${encodeURIComponent(uid)}/${encodeURIComponent(voiceId)}`;
    const jsonResp = await fetch(`${basePrefix}/profile.json`, {
      method: 'PUT',
      headers: buildHeaders(cfg, 'application/json'),
      body: JSON.stringify(params.profileJson),
      signal: AbortSignal.timeout(cfg.timeoutMs)
    });
    if (!jsonResp.ok) {
      return {
        synced: false,
        fallback: 'local',
        detail: `Personal Cloud metadata sync returned HTTP ${jsonResp.status}.`
      };
    }

    if (fs.existsSync(params.refWavPath)) {
      const refBuf = await fs.promises.readFile(params.refWavPath);
      await fetch(`${basePrefix}/reference.wav`, {
        method: 'PUT',
        headers: buildHeaders(cfg, 'audio/wav'),
        body: refBuf,
        signal: AbortSignal.timeout(Math.max(cfg.timeoutMs, 15_000))
      });
    }

    if (fs.existsSync(params.promptWavPath)) {
      const promptBuf = await fs.promises.readFile(params.promptWavPath);
      await fetch(`${basePrefix}/prompt_5s.wav`, {
        method: 'PUT',
        headers: buildHeaders(cfg, 'audio/wav'),
        body: promptBuf,
        signal: AbortSignal.timeout(Math.max(cfg.timeoutMs, 15_000))
      });
    }

    return {
      synced: true,
      fallback: 'none',
      detail: 'Synced saved voice profile & conditioning audio to Personal Cloud.'
    };
  } catch {
    return {
      synced: false,
      fallback: 'local',
      detail: 'Personal Cloud upload timed out or failed; preserved locally.'
    };
  }
}

export async function hydrateVoiceVaultFromPersonalCloud(params: {
  ownerUid: string;
  voiceId: string;
  vaultDir: string;
  refWavPath: string;
  promptWavPath: string;
}): Promise<{ hydrated: boolean; profileJson?: any }> {
  const health = await probePersonalCloudHealth(false);
  const cfg = readPersonalCloudConfig();
  if (!health.reachable || !cfg.baseUrl) {
    return { hydrated: false };
  }

  const uid = sanitizeKeySegment(params.ownerUid);
  const voiceId = sanitizeKeySegment(params.voiceId);
  if (!uid || !voiceId) {
    return { hydrated: false };
  }

  try {
    const basePrefix = `${cfg.baseUrl}/voicelab/voices/${encodeURIComponent(uid)}/${encodeURIComponent(voiceId)}`;
    const metaResp = await fetch(`${basePrefix}/profile.json`, {
      method: 'GET',
      headers: buildHeaders(cfg),
      signal: AbortSignal.timeout(cfg.timeoutMs)
    });
    if (!metaResp.ok) {
      return { hydrated: false };
    }
    const profileJson = await metaResp.json();
    await fs.promises.mkdir(params.vaultDir, { recursive: true });
    await fs.promises.writeFile(
      path.join(params.vaultDir, 'profile.json'),
      JSON.stringify(profileJson, null, 2),
      'utf8'
    );

    const refResp = await fetch(`${basePrefix}/reference.wav`, {
      method: 'GET',
      headers: buildHeaders(cfg),
      signal: AbortSignal.timeout(Math.max(cfg.timeoutMs, 15_000))
    });
    if (refResp.ok) {
      const buf = Buffer.from(await refResp.arrayBuffer());
      if (buf.length > 1000) {
        await fs.promises.writeFile(params.refWavPath, buf);
      }
    }

    const promptResp = await fetch(`${basePrefix}/prompt_5s.wav`, {
      method: 'GET',
      headers: buildHeaders(cfg),
      signal: AbortSignal.timeout(Math.max(cfg.timeoutMs, 15_000))
    });
    if (promptResp.ok) {
      const buf = Buffer.from(await promptResp.arrayBuffer());
      if (buf.length > 1000) {
        await fs.promises.writeFile(params.promptWavPath, buf);
      }
    }

    return {
      hydrated: fs.existsSync(params.refWavPath),
      profileJson
    };
  } catch {
    return { hydrated: false };
  }
}

export async function deleteVoiceVaultFromPersonalCloud(
  ownerUid: string,
  voiceId: string
): Promise<boolean> {
  const health = await probePersonalCloudHealth(false);
  const cfg = readPersonalCloudConfig();
  if (!health.reachable || !cfg.baseUrl) {
    return false;
  }
  const uid = sanitizeKeySegment(ownerUid);
  const cleanVoiceId = sanitizeKeySegment(voiceId);
  if (!uid || !cleanVoiceId) {
    return false;
  }
  try {
    const basePrefix = `${cfg.baseUrl}/voicelab/voices/${encodeURIComponent(uid)}/${encodeURIComponent(cleanVoiceId)}`;
    await Promise.allSettled([
      fetch(`${basePrefix}/profile.json`, {
        method: 'DELETE',
        headers: buildHeaders(cfg),
        signal: AbortSignal.timeout(cfg.timeoutMs)
      }),
      fetch(`${basePrefix}/reference.wav`, {
        method: 'DELETE',
        headers: buildHeaders(cfg),
        signal: AbortSignal.timeout(cfg.timeoutMs)
      }),
      fetch(`${basePrefix}/prompt_5s.wav`, {
        method: 'DELETE',
        headers: buildHeaders(cfg),
        signal: AbortSignal.timeout(cfg.timeoutMs)
      })
    ]);
    return true;
  } catch {
    return false;
  }
}
