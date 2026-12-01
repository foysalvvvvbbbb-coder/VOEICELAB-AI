import crypto from 'crypto';
import dns from 'dns';
import fs from 'fs';
import net from 'net';
import path from 'path';
import zlib from 'zlib';
import { resolveRuntimeGeminiApiKey } from '../aiPipelines.ts';
import { resolveVoiceLabStoragePaths } from '../storagePaths.ts';

export interface EncryptedEnvelope {
  ivHex: string;
  tagHex: string;
  ciphertextHex: string;
}

const KEY_FILE_NAME = '.dev_master.key';
let cachedMasterKey: Buffer | null = null;
let cachedLegacyDiskKey: Buffer | null = null;

export function getDevModeRootDir(): string {
  const baseRoot = resolveVoiceLabStoragePaths().rootDir;
  const dir = path.join(baseRoot, 'production_studio', 'developer_mode');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function resolveAppletSaltIdentity(): string {
  try {
    const cfgPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
    if (fs.existsSync(cfgPath)) {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      const pid = String(parsed?.projectId || '').trim();
      const dbId = String(parsed?.firestoreDatabaseId || '').trim();
      if (pid || dbId) {
        return `voicelab-applet::${pid}::${dbId}`;
      }
    }
  } catch {
    // Ignore
  }
  return (
    process.env.APPLET_ID ||
    process.env.K_CONFIGURATION ||
    process.env.K_SERVICE ||
    'voicelab-ai-deterministic-vault-salt-v2'
  );
}

function resolveLegacyDiskMasterKey(): Buffer | null {
  if (cachedLegacyDiskKey) return cachedLegacyDiskKey;
  try {
    const rootDir = getDevModeRootDir();
    const keyPath = path.join(rootDir, KEY_FILE_NAME);
    if (fs.existsSync(keyPath)) {
      const rawHex = fs.readFileSync(keyPath, 'utf8').trim();
      if (/^[a-fA-F0-9]{64}$/.test(rawHex)) {
        cachedLegacyDiskKey = Buffer.from(rawHex, 'hex');
        return cachedLegacyDiskKey;
      }
    }
  } catch {
    // Ignore
  }
  return null;
}

export function resolveDevEncryptionMasterKey(): Buffer {
  if (cachedMasterKey) return cachedMasterKey;

  const envKey = String(process.env.EXTERNAL_STUDIO_MASTER_KEY || '').trim();
  if (envKey && !/^(REPLACE_|MY_|YOUR_)/i.test(envKey) && envKey.length >= 16) {
    cachedMasterKey = crypto
      .createHash('sha256')
      .update(`voicelab-dev-mode-v1::${envKey}`)
      .digest();
    return cachedMasterKey;
  }

  // Deterministic HKDF-SHA256 derivation across code updates, restarts, and Cloud Run revisions
  const runtimeKey = resolveRuntimeGeminiApiKey();
  const salt = resolveAppletSaltIdentity();
  if (runtimeKey && runtimeKey !== 'MY_GEMINI_API_KEY' && runtimeKey.length > 16) {
    const derived = crypto.hkdfSync(
      'sha256',
      Buffer.from(runtimeKey, 'utf8'),
      Buffer.from(salt, 'utf8'),
      Buffer.from('voicelab-ai-devmode-aes256gcm-master-key-v2', 'utf8'),
      32
    );
    cachedMasterKey = Buffer.from(derived);
    return cachedMasterKey;
  }

  const existingDisk = resolveLegacyDiskMasterKey();
  if (existingDisk) {
    cachedMasterKey = existingDisk;
    return cachedMasterKey;
  }

  const rootDir = getDevModeRootDir();
  const keyPath = path.join(rootDir, KEY_FILE_NAME);
  const fresh = crypto.randomBytes(32);
  fs.writeFileSync(keyPath, fresh.toString('hex'), { encoding: 'utf8', mode: 0o600 });
  try {
    fs.chmodSync(keyPath, 0o600);
  } catch {
    // Best-effort permission hardening
  }
  cachedMasterKey = fresh;
  return cachedMasterKey;
}

export function encryptDevSecretPayload<T extends object>(
  payload: T,
  aadContext: string
): EncryptedEnvelope {
  const key = resolveDevEncryptionMasterKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(aadContext, 'utf8'));
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    ivHex: iv.toString('hex'),
    tagHex: tag.toString('hex'),
    ciphertextHex: ciphertext.toString('hex')
  };
}

function attemptDecryptWithKey<T extends object>(
  key: Buffer,
  envelope: EncryptedEnvelope,
  aadContext: string
): T {
  const iv = Buffer.from(envelope.ivHex, 'hex');
  const tag = Buffer.from(envelope.tagHex, 'hex');
  const ciphertext = Buffer.from(envelope.ciphertextHex, 'hex');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(Buffer.from(aadContext, 'utf8'));
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return JSON.parse(plaintext.toString('utf8')) as T;
}

export function decryptDevSecretPayload<T extends object>(
  envelope: EncryptedEnvelope,
  aadContext: string
): T {
  const primaryKey = resolveDevEncryptionMasterKey();
  try {
    return attemptDecryptWithKey<T>(primaryKey, envelope, aadContext);
  } catch (primaryErr) {
    const legacyKey = resolveLegacyDiskMasterKey();
    if (legacyKey && !legacyKey.equals(primaryKey)) {
      return attemptDecryptWithKey<T>(legacyKey, envelope, aadContext);
    }
    throw primaryErr;
  }
}

export function encryptCompressedVaultBuffer(
  payload: unknown,
  aadContext = 'voicelab-vault-blob-v1'
): { buffer: Buffer; sha256: string } {
  const key = resolveDevEncryptionMasterKey();
  const rawJson = Buffer.from(JSON.stringify(payload), 'utf8');
  const compressed = zlib.gzipSync(rawJson, { level: 6 });
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(aadContext, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(compressed), cipher.final()]);
  const tag = cipher.getAuthTag();
  // Binary layout: [4-byte magic 'VLV1'][12-byte IV][16-byte AuthTag][Ciphertext]
  const magic = Buffer.from('VLV1', 'ascii');
  const combined = Buffer.concat([magic, iv, tag, ciphertext]);
  const sha256 = crypto.createHash('sha256').update(combined).digest('hex');
  return { buffer: combined, sha256 };
}

export function decryptCompressedVaultBuffer<T = any>(
  encryptedBuf: Buffer,
  aadContext = 'voicelab-vault-blob-v1'
): T | null {
  if (!Buffer.isBuffer(encryptedBuf) || encryptedBuf.length < 33) return null;
  if (encryptedBuf.toString('ascii', 0, 4) !== 'VLV1') return null;
  const iv = encryptedBuf.subarray(4, 16);
  const tag = encryptedBuf.subarray(16, 32);
  const ciphertext = encryptedBuf.subarray(32);

  const tryKey = (key: Buffer): T | null => {
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAAD(Buffer.from(aadContext, 'utf8'));
      decipher.setAuthTag(tag);
      const compressed = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
      const decompressed = zlib.gunzipSync(compressed);
      return JSON.parse(decompressed.toString('utf8')) as T;
    } catch {
      return null;
    }
  };

  const primaryKey = resolveDevEncryptionMasterKey();
  const res = tryKey(primaryKey);
  if (res !== null) return res;

  const legacyKey = resolveLegacyDiskMasterKey();
  if (legacyKey && !legacyKey.equals(primaryKey)) {
    return tryKey(legacyKey);
  }
  return null;
}

export function maskSecretValue(raw: string | undefined | null): string {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s.length <= 6) {
    return '••••••';
  }
  if (s.length <= 10) {
    return `${s.slice(0, 2)}••••${s.slice(-2)}`;
  }
  return `${s.slice(0, 4)}••••••••${s.slice(-4)}`;
}

export function scrubSecretsFromText(
  rawText: unknown,
  explicitSecrets: Array<string | undefined | null> = []
): string {
  let msg = typeof rawText === 'string' ? rawText : String(rawText || '');
  if (!msg) return '';

  // Scrub any exact known secret values >= 6 chars first
  for (const sec of explicitSecrets) {
    const clean = String(sec || '').trim();
    if (clean.length >= 6) {
      msg = msg.split(clean).join('[REDACTED_SECRET]');
    }
  }

  // Scrub well-known token / header patterns
  msg = msg
    .replace(/(authorization\s*[:=]\s*bearer\s+)[^\s"',;]+/gi, '$1[REDACTED]')
    .replace(/(bearer\s+)[a-zA-Z0-9._~+/=-]{8,}/gi, '$1[REDACTED]')
    .replace(/(x-api-key\s*[:=]\s*)[^\s"',;]+/gi, '$1[REDACTED]')
    .replace(/(x-goog-api-key\s*[:=]\s*)[^\s"',;]+/gi, '$1[REDACTED]')
    .replace(/\b(sk-[a-zA-Z0-9_-]{8,})\b/g, '[REDACTED_KEY]')
    .replace(/\b(AIza[0-9A-Za-z_-]{16,})\b/g, '[REDACTED_GOOGLE_KEY]')
    .replace(/([?&](?:key|api_key|token|access_token|secret)=)[^&\s]+/gi, '$1[REDACTED]');

  return msg.slice(0, 2400);
}

const BLOCKED_METADATA_HOSTS = new Set([
  '169.254.169.254',
  'metadata.google.internal',
  'metadata',
  '100.100.100.200'
]);

function isPrivateOrBlockedIpv4(ip: string): boolean {
  const parts = ip.split('.').map((n) => Number(n));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a >= 224) return true; // multicast / reserved
  return false;
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '::1' || lower === '[::1]';
}

function isPrivateOrBlockedIp(ip: string, allowLoopback: boolean): boolean {
  const normalized = ip.toLowerCase().replace(/^::ffff:/, '');
  if (normalized === '127.0.0.1' || normalized === '::1') {
    return !allowLoopback;
  }
  if (net.isIPv4(normalized)) {
    return isPrivateOrBlockedIpv4(normalized);
  }
  if (net.isIPv6(normalized)) {
    if (
      normalized === '::' ||
      normalized.startsWith('fc') ||
      normalized.startsWith('fd') ||
      normalized.startsWith('fe80') ||
      normalized.startsWith('ff')
    ) {
      return true;
    }
    return false;
  }
  return true;
}

export class DevEndpointSecurityError extends Error {
  statusCode: number;
  code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

export async function validateOutboundEndpointUrl(
  rawUrl: string,
  options: { allowLocalhostHttp?: boolean } = { allowLocalhostHttp: true }
): Promise<URL> {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) {
    throw new DevEndpointSecurityError(400, 'INVALID_ENDPOINT_URL', 'Base URL is required.');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new DevEndpointSecurityError(
      400,
      'INVALID_ENDPOINT_URL',
      'Endpoint URL must be a valid absolute URL starting with https:// (or http://localhost for local runtimes).'
    );
  }

  if (parsed.username || parsed.password) {
    throw new DevEndpointSecurityError(
      400,
      'CREDENTIALS_IN_URL_BLOCKED',
      'Credentials embedded in URL are not allowed. Use the API Key or Auth Token fields instead.'
    );
  }

  const hostname = parsed.hostname.toLowerCase();
  if (!hostname || BLOCKED_METADATA_HOSTS.has(hostname)) {
    throw new DevEndpointSecurityError(
      400,
      'SSRF_BLOCKED_HOST',
      'Blocked internal or cloud metadata endpoint hostname.'
    );
  }

  const loopback = isLoopbackHost(hostname);
  const allowLocalhostHttp = options.allowLocalhostHttp !== false;

  if (parsed.protocol === 'https:') {
    // HTTPS allowed for remote hosts (and localhost HTTPS if user configured one)
  } else if (parsed.protocol === 'http:' && loopback && allowLocalhostHttp) {
    // Explicit local dev HTTP allowed for local LLM / local MCP bridges (localhost / 127.0.0.1)
  } else {
    throw new DevEndpointSecurityError(
      400,
      'HTTPS_REQUIRED',
      parsed.protocol === 'http:'
        ? 'External provider and MCP URLs must use HTTPS (plain HTTP is restricted to localhost / 127.0.0.1).'
        : `Unsupported URL protocol "${parsed.protocol}". Use HTTPS.`
    );
  }

  // Literal IP validation
  if (net.isIP(hostname.replace(/^\[|\]$/g, ''))) {
    const cleanIp = hostname.replace(/^\[|\]$/g, '');
    if (isPrivateOrBlockedIp(cleanIp, loopback && allowLocalhostHttp)) {
      throw new DevEndpointSecurityError(
        400,
        'SSRF_BLOCKED_IP',
        'Private network, link-local, or reserved IP addresses are blocked.'
      );
    }
    return parsed;
  }

  // DNS resolution check for non-loopback hostnames to mitigate DNS-rebinding SSRF
  if (!loopback) {
    try {
      const resolved = await dns.promises.lookup(hostname, { all: true });
      for (const entry of resolved) {
        if (isPrivateOrBlockedIp(entry.address, false)) {
          throw new DevEndpointSecurityError(
            400,
            'SSRF_DNS_BLOCKED',
            'Target domain resolves to a private or blocked network address.'
          );
        }
      }
    } catch (err) {
      if (err instanceof DevEndpointSecurityError) throw err;
      // Allow fetch itself to surface clear DNS/NXDOMAIN network errors when unreachable
    }
  }

  return parsed;
}

export function normalizeBaseUrl(rawUrl: string): string {
  return String(rawUrl || '').trim().replace(/\/+$/, '');
}

export async function safeOutboundFetch(
  targetUrl: string,
  init: RequestInit & {
    timeoutMs?: number;
    allowLocalhostHttp?: boolean;
    externalSignal?: AbortSignal;
    secretsToScrub?: Array<string | undefined | null>;
  } = {}
): Promise<Response> {
  const {
    timeoutMs = 30_000,
    allowLocalhostHttp = true,
    externalSignal,
    secretsToScrub = [],
    ...fetchInit
  } = init;

  const parsed = await validateOutboundEndpointUrl(targetUrl, { allowLocalhostHttp });

  const timeoutController = new AbortController();
  const timer = setTimeout(() => timeoutController.abort(), timeoutMs);

  let signal: AbortSignal = timeoutController.signal;
  if (externalSignal) {
    if (typeof AbortSignal.any === 'function') {
      signal = AbortSignal.any([externalSignal, timeoutController.signal]);
    } else {
      if (externalSignal.aborted) {
        clearTimeout(timer);
        const abortErr = new Error('Operation aborted by user.');
        abortErr.name = 'AbortError';
        throw abortErr;
      }
      externalSignal.addEventListener('abort', () => timeoutController.abort(), { once: true });
    }
  }

  try {
    const resp = await fetch(parsed.toString(), {
      ...fetchInit,
      redirect: 'manual',
      signal
    });
    if (resp.status >= 300 && resp.status < 400) {
      throw new DevEndpointSecurityError(
        400,
        'REDIRECT_BLOCKED',
        'Provider endpoint attempted an HTTP redirect, which is blocked for security. Please enter the final canonical endpoint URL.'
      );
    }
    return resp;
  } catch (err: any) {
    if (err instanceof DevEndpointSecurityError) {
      throw err;
    }
    if (externalSignal?.aborted) {
      const abortErr = new Error('Request cancelled.');
      abortErr.name = 'AbortError';
      throw abortErr;
    }
    if (err?.name === 'AbortError' || timeoutController.signal.aborted) {
      throw new DevEndpointSecurityError(
        504,
        'UPSTREAM_TIMEOUT',
        `Request timed out after ${Math.round(timeoutMs / 1000)}s waiting for upstream endpoint.`
      );
    }
    throw new DevEndpointSecurityError(
      502,
      'UPSTREAM_NETWORK_ERROR',
      scrubSecretsFromText(err?.message || 'Unable to connect to remote endpoint.', secretsToScrub)
    );
  } finally {
    clearTimeout(timer);
  }
}

export async function readBoundedResponseText(
  response: Response,
  maxBytes = 2 * 1024 * 1024
): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) {
    const txt = await response.text();
    return txt.slice(0, maxBytes);
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        const allow = value.subarray(0, value.byteLength - (total - maxBytes));
        if (allow.byteLength > 0) chunks.push(allow);
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Ignore
    }
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
}
