import { execFile } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { promisify } from 'util';
import type {
  ExternalApiKeySummary,
  ExternalCredentialScope,
  ExternalKeyCustomLimits,
  ExternalKeyErrorEntry,
  ExternalKeyHealthState,
  ExternalKeyPermissions,
  ExternalKeySelectionStrategy,
  ExternalProviderFailureCategory,
  ExternalProviderId,
  ExternalProviderModelDescriptor,
  ExternalProviderPoolConfig,
  ExternalSharedKeyLimits,
  ExternalTtsGenerationRecord,
  ExternalUsageLedgerEntry,
  ExternalUsageSummaryPayload,
  ExternalVoiceItem
} from '../types/externalStudio.ts';
import type { SrtSegment } from '../types/voicelab.ts';
import {
  ExternalProviderApiError,
  sanitizeProviderErrorText
} from './externalProviders/httpSafety.ts';
import {
  EXTERNAL_PROVIDER_IDS,
  getExternalProviderDescriptor
} from './externalProviders/providerCatalog.ts';
import type { DecryptedProviderCredentials } from './externalProviders/types.ts';
import { resolveRuntimeGeminiApiKey } from './aiPipelines.ts';
import {
  loadEncryptedBlobFromWorkspaceSeedSync,
  saveEncryptedBlobToWorkspaceSeedSync
} from './persistentWorkspaceVault.ts';
import { resolveVoiceLabStoragePaths } from './storagePaths.ts';

const execFileAsync = promisify(execFile);

const SAFE_ID_REGEX = /^[a-zA-Z0-9._-]+$/;
const RESERVATION_TTL_MS = 5 * 60 * 1000;

export interface CallerActorContext {
  uid: string | null;
  email: string | null;
  isOwner: boolean;
  sessionId: string | null;
  firebaseIdToken?: string | null;
}

interface EncryptedCredentialEnvelope {
  ivHex: string;
  tagHex: string;
  ciphertextHex: string;
}

export interface StoredApiKeyRecord {
  keyId: string;
  providerId: ExternalProviderId;
  scope: ExternalCredentialScope;
  label: string;
  maskedHint: string;
  hasSecondaryFields: boolean;
  ownerUid: string | null;
  ownerSessionId: string | null;
  ownerEmail: string | null;
  priority: number;
  isActive: boolean;
  isRevoked: boolean;
  healthState: ExternalKeyHealthState;
  cooldownUntilMs: number | null;
  permissions: ExternalKeyPermissions;
  sharedLimits: ExternalSharedKeyLimits;
  customLimits: ExternalKeyCustomLimits;
  encryptedPayload: EncryptedCredentialEnvelope;
  lastTestedAt: string | null;
  lastTestOk: boolean | null;
  lastTestMessage: string | null;
  remotePlanSummary: string | null;
  remoteQuotaRemaining: number | null;
  remoteQuotaLimit: number | null;
  remoteQuotaResetAt: string | null;
  lastUsedAt: string | null;
  lastErrorAt: string | null;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  errorHistory: ExternalKeyErrorEntry[];
  createdAt: string;
  updatedAt: string;
}

interface StoredGenerationRecord extends ExternalTtsGenerationRecord {
  ownerSessionId: string | null;
}

interface StoredVoiceCacheEntry {
  cacheKey: string;
  providerId: ExternalProviderId;
  keyId: string;
  voices: ExternalVoiceItem[];
  models?: ExternalProviderModelDescriptor[];
  cachedAtMs: number;
}

type StoredUsageLog = ExternalUsageLedgerEntry & { actorSessionId: string | null };

interface StoredPoolConfigEntry extends ExternalProviderPoolConfig {
  roundRobinCursor: number;
}

interface StoredRequestLedgerEntry {
  ledgerKey: string; // `${actorKey}::${providerId}::${clientRequestId}`
  providerId: ExternalProviderId;
  clientRequestId: string;
  status: 'in_progress' | 'completed' | 'uncertain';
  generationId?: string;
  errorMessage?: string;
  updatedAtMs: number;
}

interface InFlightReservation {
  reservationId: string;
  keyId: string;
  providerId: ExternalProviderId;
  actorKey: string;
  charsReserved: number;
  requestsReserved: number;
  operation: ExternalUsageLedgerEntry['operation'];
  createdAtMs: number;
}

interface ExternalStudioPaths {
  rootDir: string;
  audioDir: string;
  uploadsDir: string;
  masterKeyFile: string;
  keysFile: string;
  historyFile: string;
  usageFile: string;
  voiceCacheFile: string;
  poolConfigFile: string;
  requestLedgerFile: string;
}

const inFlightReservations = new Map<string, InFlightReservation>();
const inMemoryRoundRobinCursors = new Map<string, number>();

function getExternalStudioPaths(): ExternalStudioPaths {
  const baseRoot = resolveVoiceLabStoragePaths().rootDir;
  const rootDir = path.join(baseRoot, 'external_studio');
  const audioDir = path.join(rootDir, 'audio');
  const uploadsDir = path.join(rootDir, 'uploads');
  fs.mkdirSync(rootDir, { recursive: true });
  fs.mkdirSync(audioDir, { recursive: true });
  fs.mkdirSync(uploadsDir, { recursive: true });
  return {
    rootDir,
    audioDir,
    uploadsDir,
    masterKeyFile: path.join(rootDir, '.master.key'),
    keysFile: path.join(rootDir, 'keys.enc.json'),
    historyFile: path.join(rootDir, 'history.json'),
    usageFile: path.join(rootDir, 'usage.json'),
    voiceCacheFile: path.join(rootDir, 'voices_cache.json'),
    poolConfigFile: path.join(rootDir, 'pool_policies.json'),
    requestLedgerFile: path.join(rootDir, 'request_ledger.json')
  };
}

let cachedMasterKey: Buffer | null = null;
let cachedLegacyMasterKey: Buffer | null = null;

function resolveLegacyExternalDiskKey(): Buffer | null {
  if (cachedLegacyMasterKey) return cachedLegacyMasterKey;
  const paths = getExternalStudioPaths();
  try {
    if (fs.existsSync(paths.masterKeyFile)) {
      const hex = fs.readFileSync(paths.masterKeyFile, 'utf8').trim();
      if (/^[a-f0-9]{64}$/i.test(hex)) {
        cachedLegacyMasterKey = Buffer.from(hex, 'hex');
        return cachedLegacyMasterKey;
      }
    }
  } catch {
    // Ignore
  }
  return null;
}

function resolveEncryptionMasterKey(): Buffer {
  if (cachedMasterKey) return cachedMasterKey;

  const envKey = String(process.env.EXTERNAL_STUDIO_MASTER_KEY || '').trim();
  if (envKey && !/^(REPLACE_|MY_|YOUR_)/i.test(envKey) && envKey.length >= 16) {
    cachedMasterKey = crypto.createHash('sha256').update(envKey, 'utf8').digest();
    return cachedMasterKey;
  }

  // Deterministic HKDF-SHA256 derivation across code updates and Cloud Run restarts
  const runtimeKey = resolveRuntimeGeminiApiKey();
  if (runtimeKey && runtimeKey !== 'MY_GEMINI_API_KEY' && runtimeKey.length > 16) {
    const derived = crypto.hkdfSync(
      'sha256',
      Buffer.from(runtimeKey, 'utf8'),
      Buffer.from('voicelab-ai-external-studio-salt-v2', 'utf8'),
      Buffer.from('voicelab-ai-external-studio-aes256gcm-master-key-v2', 'utf8'),
      32
    );
    cachedMasterKey = Buffer.from(derived);
    return cachedMasterKey;
  }

  const legacyDisk = resolveLegacyExternalDiskKey();
  if (legacyDisk) {
    cachedMasterKey = legacyDisk;
    return cachedMasterKey;
  }

  const paths = getExternalStudioPaths();
  const fresh = crypto.randomBytes(32);
  fs.writeFileSync(paths.masterKeyFile, fresh.toString('hex'), { encoding: 'utf8', mode: 0o600 });
  cachedMasterKey = fresh;
  return cachedMasterKey;
}

function encryptCredentials(
  creds: DecryptedProviderCredentials,
  aadContext: string
): EncryptedCredentialEnvelope {
  const masterKey = resolveEncryptionMasterKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', masterKey, iv);
  cipher.setAAD(Buffer.from(aadContext, 'utf8'));
  const plaintext = Buffer.from(JSON.stringify(creds), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    ivHex: iv.toString('hex'),
    tagHex: tag.toString('hex'),
    ciphertextHex: encrypted.toString('hex')
  };
}

function decryptWithSpecificKey(
  key: Buffer,
  envelope: EncryptedCredentialEnvelope,
  aadContext: string
): DecryptedProviderCredentials {
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    key,
    Buffer.from(envelope.ivHex, 'hex')
  );
  decipher.setAAD(Buffer.from(aadContext, 'utf8'));
  decipher.setAuthTag(Buffer.from(envelope.tagHex, 'hex'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(envelope.ciphertextHex, 'hex')),
    decipher.final()
  ]);
  return JSON.parse(decrypted.toString('utf8')) as DecryptedProviderCredentials;
}

function decryptCredentials(
  envelope: EncryptedCredentialEnvelope,
  aadContext: string
): DecryptedProviderCredentials {
  const primaryKey = resolveEncryptionMasterKey();
  try {
    return decryptWithSpecificKey(primaryKey, envelope, aadContext);
  } catch (err) {
    const legacyKey = resolveLegacyExternalDiskKey();
    if (legacyKey && !legacyKey.equals(primaryKey)) {
      return decryptWithSpecificKey(legacyKey, envelope, aadContext);
    }
    throw err;
  }
}

export function maskSecretValue(raw: string | undefined): string {
  const clean = String(raw || '').trim();
  if (!clean) return '••••';
  if (clean.startsWith('{')) return 'service-account-json (••••)';
  if (clean.length <= 8) return '••••••••';
  return `${clean.slice(0, 4)}••••${clean.slice(-4)}`;
}

export function resolveSafeExternalChild(baseDir: string, filename: string): string | null {
  const clean = path.basename(String(filename || '').trim());
  if (!clean || !SAFE_ID_REGEX.test(clean) || clean === '.' || clean === '..') {
    return null;
  }
  const baseResolved = path.resolve(baseDir);
  const target = path.resolve(baseResolved, clean);
  if (!target.startsWith(baseResolved + path.sep)) {
    return null;
  }
  return target;
}

function readJsonArraySync<T>(filePath: string): T[] {
  const paths = getExternalStudioPaths();
  try {
    if (fs.existsSync(filePath)) {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed as T[];
      }
    }
  } catch {
    // Fall through to seed backup check
  }

  // If local disk was reset after a code update or container restart, restore from encrypted workspace seed
  if (filePath === paths.keysFile) {
    const restored = loadEncryptedBlobFromWorkspaceSeedSync<T[]>({
      slotKey: 'external_studio::keys',
      vaultCategory: 'external_studio',
      ownerKey: 'global_encrypted_keys'
    });
    if (Array.isArray(restored) && restored.length > 0) {
      try {
        fs.writeFileSync(filePath, JSON.stringify(restored, null, 2), 'utf8');
      } catch {
        // Ignore
      }
      return restored;
    }
  } else if (filePath === paths.poolConfigFile) {
    const restored = loadEncryptedBlobFromWorkspaceSeedSync<T[]>({
      slotKey: 'external_studio::pool_policies',
      vaultCategory: 'external_studio',
      ownerKey: 'global_pool_policies'
    });
    if (Array.isArray(restored) && restored.length > 0) {
      try {
        fs.writeFileSync(filePath, JSON.stringify(restored, null, 2), 'utf8');
      } catch {
        // Ignore
      }
      return restored;
    }
  }
  return [];
}

let writeQueue: Promise<void> = Promise.resolve();

function enqueueAtomicWrite(filePath: string, data: unknown): Promise<void> {
  const paths = getExternalStudioPaths();
  writeQueue = writeQueue.then(async () => {
    const tmp = `${filePath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    await fs.promises.writeFile(tmp, JSON.stringify(data, null, 2), 'utf8');
    await fs.promises.rename(tmp, filePath);

    if (filePath === paths.keysFile) {
      saveEncryptedBlobToWorkspaceSeedSync({
        slotKey: 'external_studio::keys',
        vaultCategory: 'external_studio',
        ownerKey: 'global_encrypted_keys',
        payload: data
      });
    } else if (filePath === paths.poolConfigFile) {
      saveEncryptedBlobToWorkspaceSeedSync({
        slotKey: 'external_studio::pool_policies',
        vaultCategory: 'external_studio',
        ownerKey: 'global_pool_policies',
        payload: data
      });
    }
  });
  return writeQueue;
}

function normalizeKeyRecord(raw: StoredApiKeyRecord): StoredApiKeyRecord {
  const fallbackHealth: ExternalKeyHealthState = raw.isRevoked
    ? 'revoked'
    : !raw.isActive
    ? 'disabled'
    : raw.healthState || 'healthy';
  return {
    ...raw,
    priority: Number.isFinite(Number(raw.priority)) && Number(raw.priority) >= 1 ? Math.round(Number(raw.priority)) : 1,
    healthState: fallbackHealth,
    cooldownUntilMs: typeof raw.cooldownUntilMs === 'number' ? raw.cooldownUntilMs : null,
    customLimits: {
      dailyCharLimit: Math.max(0, Math.round(Number(raw.customLimits?.dailyCharLimit || 0))),
      monthlyCharLimit: Math.max(0, Math.round(Number(raw.customLimits?.monthlyCharLimit || 0))),
      dailyRequestLimit: Math.max(0, Math.round(Number(raw.customLimits?.dailyRequestLimit || 0)))
    },
    remoteQuotaResetAt: raw.remoteQuotaResetAt ?? null,
    lastUsedAt: raw.lastUsedAt ?? null,
    lastErrorAt: raw.lastErrorAt ?? null,
    lastErrorCode: raw.lastErrorCode ?? null,
    lastErrorMessage: raw.lastErrorMessage ?? null,
    errorHistory: Array.isArray(raw.errorHistory) ? raw.errorHistory : []
  };
}

export function getExternalUploadsDir(): string {
  return getExternalStudioPaths().uploadsDir;
}

export function getExternalAudioDir(): string {
  return getExternalStudioPaths().audioDir;
}

export function isOwnedByActor(
  ownerUid: string | null | undefined,
  ownerSessionId: string | null | undefined,
  actor: CallerActorContext
): boolean {
  if (ownerUid) {
    return Boolean(actor.uid && actor.uid === ownerUid);
  }
  if (!actor.uid && ownerSessionId && actor.sessionId) {
    return ownerSessionId === actor.sessionId;
  }
  return false;
}

export function getActorKey(actor: CallerActorContext): string {
  if (actor.uid) return `uid:${actor.uid}`;
  if (actor.sessionId) return `sid:${actor.sessionId}`;
  return 'anon';
}

function sweepStaleReservations(nowMs: number): void {
  for (const [id, r] of inFlightReservations.entries()) {
    if (nowMs - r.createdAtMs > RESERVATION_TTL_MS) {
      inFlightReservations.delete(id);
    }
  }
}

function computeCallerUsageCounters(
  usageLogs: StoredUsageLog[],
  keyId: string,
  actor: CallerActorContext
): { todayChars: number; monthChars: number; todayRequests: number } {
  const now = new Date();
  const startOfDayMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const startOfMonthMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);

  let todayChars = 0;
  let monthChars = 0;
  let todayRequests = 0;

  for (const log of usageLogs) {
    if (log.keyId !== keyId) continue;
    const matchesActor = actor.uid
      ? log.actorUid === actor.uid
      : !log.actorUid && actor.sessionId && log.actorSessionId === actor.sessionId;
    if (!matchesActor) continue;
    if (log.createdAtMs >= startOfMonthMs) {
      monthChars += log.charsUsed || 0;
    }
    if (log.createdAtMs >= startOfDayMs) {
      todayChars += log.charsUsed || 0;
      todayRequests += log.requestsCount || 0;
    }
  }

  return { todayChars, monthChars, todayRequests };
}

function computeKeyTotalUsageCounters(
  usageLogs: StoredUsageLog[],
  keyId: string
): {
  todayChars: number;
  monthChars: number;
  totalChars: number;
  todayRequests: number;
  totalRequests: number;
} {
  const now = new Date();
  const startOfDayMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const startOfMonthMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);

  let todayChars = 0;
  let monthChars = 0;
  let totalChars = 0;
  let todayRequests = 0;
  let totalRequests = 0;

  for (const log of usageLogs) {
    if (log.keyId !== keyId) continue;
    const chars = log.charsUsed || 0;
    const reqs = log.requestsCount || 0;
    totalChars += chars;
    totalRequests += reqs;
    if (log.createdAtMs >= startOfMonthMs) {
      monthChars += chars;
    }
    if (log.createdAtMs >= startOfDayMs) {
      todayChars += chars;
      todayRequests += reqs;
    }
  }

  return { todayChars, monthChars, totalChars, todayRequests, totalRequests };
}

function computeInFlightReserved(
  keyId: string,
  actorKey?: string
): { charsReserved: number; requestsReserved: number } {
  let charsReserved = 0;
  let requestsReserved = 0;
  for (const r of inFlightReservations.values()) {
    if (r.keyId !== keyId) continue;
    if (actorKey && r.actorKey !== actorKey) continue;
    charsReserved += r.charsReserved;
    requestsReserved += r.requestsReserved;
  }
  return { charsReserved, requestsReserved };
}

function canActorAccessKey(record: StoredApiKeyRecord, actor: CallerActorContext): boolean {
  if (record.scope === 'admin') {
    return actor.isOwner;
  }
  if (record.scope === 'personal') {
    return isOwnedByActor(record.ownerUid, record.ownerSessionId, actor);
  }
  if (record.scope === 'shared') {
    if (actor.isOwner) return true;
    if (record.isRevoked || !record.isActive) return false;
    const allowlist = record.sharedLimits?.allowedUserEmails || [];
    if (allowlist.length > 0) {
      const callerEmail = (actor.email || '').toLowerCase();
      return Boolean(callerEmail && allowlist.some((e) => e.toLowerCase() === callerEmail));
    }
    return Boolean(actor.uid || actor.sessionId);
  }
  return false;
}

function toSafeKeySummary(
  rawRecord: StoredApiKeyRecord,
  usageLogs: StoredUsageLog[],
  actor: CallerActorContext
): ExternalApiKeySummary {
  const record = normalizeKeyRecord(rawRecord);
  const callerCounters = computeCallerUsageCounters(usageLogs, record.keyId, actor);
  const keyCounters = computeKeyTotalUsageCounters(usageLogs, record.keyId);
  const isMine = isOwnedByActor(record.ownerUid, record.ownerSessionId, actor);
  const descriptor = getExternalProviderDescriptor(record.providerId);

  return {
    keyId: record.keyId,
    providerId: record.providerId,
    scope: record.scope,
    label: record.label,
    maskedHint: record.scope === 'shared' && !actor.isOwner ? 'admin-shared-pool-key' : record.maskedHint,
    hasSecondaryFields: record.hasSecondaryFields,
    ownerUid: actor.isOwner || isMine ? record.ownerUid : null,
    ownerEmail: actor.isOwner || isMine ? record.ownerEmail : null,
    isCallerOwned: isMine,
    priority: record.priority,
    isActive: record.isActive,
    isRevoked: record.isRevoked,
    healthState: record.isRevoked ? 'revoked' : !record.isActive ? 'disabled' : record.healthState,
    cooldownUntilMs: record.cooldownUntilMs,
    permissions: record.permissions,
    sharedLimits: record.sharedLimits,
    customLimits: record.customLimits,
    lastTestedAt: record.lastTestedAt,
    lastTestOk: record.lastTestOk,
    lastTestMessage: record.lastTestMessage,
    providerSupportsRemoteQuota: Boolean(descriptor?.supportsRemoteQuota),
    remotePlanSummary: record.remotePlanSummary,
    remoteQuotaRemaining: record.remoteQuotaRemaining,
    remoteQuotaLimit: record.remoteQuotaLimit,
    remoteQuotaResetAt: record.remoteQuotaResetAt,
    lastUsedAt: record.lastUsedAt,
    lastErrorAt: record.lastErrorAt,
    lastErrorCode: record.lastErrorCode,
    lastErrorMessage: record.lastErrorMessage,
    errorHistory:
      actor.isOwner || isMine ? record.errorHistory : record.errorHistory.slice(0, 3),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    callerUsageTodayChars: callerCounters.todayChars,
    callerUsageMonthChars: callerCounters.monthChars,
    callerUsageTodayRequests: callerCounters.todayRequests,
    keyUsageTodayChars: keyCounters.todayChars,
    keyUsageMonthChars: keyCounters.monthChars,
    keyUsageTotalChars: keyCounters.totalChars,
    keyUsageTodayRequests: keyCounters.todayRequests,
    keyUsageTotalRequests: keyCounters.totalRequests
  };
}

export function listKeysForActor(
  actor: CallerActorContext,
  providerId?: ExternalProviderId
): ExternalApiKeySummary[] {
  const paths = getExternalStudioPaths();
  const keys = readJsonArraySync<StoredApiKeyRecord>(paths.keysFile).map(normalizeKeyRecord);
  const usageLogs = readJsonArraySync<StoredUsageLog>(paths.usageFile);

  return keys
    .filter((k) => (!providerId || k.providerId === providerId) && canActorAccessKey(k, actor))
    .sort((a, b) => {
      if (a.priority !== b.priority) return a.priority - b.priority;
      return Date.parse(b.createdAt) - Date.parse(a.createdAt);
    })
    .map((k) => toSafeKeySummary(k, usageLogs, actor));
}

export function getProviderPoolConfig(providerId: ExternalProviderId): ExternalProviderPoolConfig {
  const paths = getExternalStudioPaths();
  const list = readJsonArraySync<StoredPoolConfigEntry>(paths.poolConfigFile);
  const found = list.find((c) => c.providerId === providerId);
  if (found) {
    return {
      providerId,
      strategy: found.strategy || 'priority',
      autoFailoverEnabled: found.autoFailoverEnabled !== false,
      updatedAt: found.updatedAt || new Date().toISOString()
    };
  }
  return {
    providerId,
    strategy: 'priority',
    autoFailoverEnabled: true,
    updatedAt: new Date(0).toISOString()
  };
}

export function listAllProviderPoolConfigs(): Record<ExternalProviderId, ExternalProviderPoolConfig> {
  const out = {} as Record<ExternalProviderId, ExternalProviderPoolConfig>;
  for (const pid of EXTERNAL_PROVIDER_IDS) {
    out[pid] = getProviderPoolConfig(pid);
  }
  return out;
}

export async function updateProviderPoolConfig(params: {
  actor: CallerActorContext;
  providerId: ExternalProviderId;
  strategy?: ExternalKeySelectionStrategy;
  autoFailoverEnabled?: boolean;
}): Promise<ExternalProviderPoolConfig> {
  const { actor, providerId, strategy, autoFailoverEnabled } = params;
  const descriptor = getExternalProviderDescriptor(providerId);
  if (!descriptor) {
    throw new ExternalProviderApiError(providerId, 400, 'UNKNOWN_PROVIDER', 'Unsupported provider.');
  }

  // Only Admin/Owner or users with their own keys on that provider may adjust strategy (Shared pool governance stays Owner-restricted if shared keys exist)
  const paths = getExternalStudioPaths();
  const keys = readJsonArraySync<StoredApiKeyRecord>(paths.keysFile).map(normalizeKeyRecord);
  const hasSharedKeys = keys.some((k) => k.providerId === providerId && k.scope === 'shared');
  if (hasSharedKeys && !actor.isOwner) {
    throw new ExternalProviderApiError(
      providerId,
      403,
      'OWNER_REQUIRED',
      'Only the workspace Admin can change pool selection strategy when Shared Pool keys are active.'
    );
  }

  const list = readJsonArraySync<StoredPoolConfigEntry>(paths.poolConfigFile);
  let target = list.find((c) => c.providerId === providerId);
  const nowIso = new Date().toISOString();
  if (!target) {
    target = {
      providerId,
      strategy: 'priority',
      autoFailoverEnabled: true,
      roundRobinCursor: 0,
      updatedAt: nowIso
    };
    list.push(target);
  }

  if (strategy === 'priority' || strategy === 'round_robin' || strategy === 'least_used') {
    target.strategy = strategy;
  }
  if (typeof autoFailoverEnabled === 'boolean') {
    target.autoFailoverEnabled = autoFailoverEnabled;
  }
  target.updatedAt = nowIso;

  await enqueueAtomicWrite(paths.poolConfigFile, list);
  return {
    providerId: target.providerId,
    strategy: target.strategy,
    autoFailoverEnabled: target.autoFailoverEnabled,
    updatedAt: target.updatedAt
  };
}

export async function createExternalApiKey(params: {
  actor: CallerActorContext;
  providerId: ExternalProviderId;
  scope: ExternalCredentialScope;
  label: string;
  priority?: number;
  credentials: DecryptedProviderCredentials;
  permissions?: Partial<ExternalKeyPermissions>;
  sharedLimits?: Partial<ExternalSharedKeyLimits>;
  customLimits?: Partial<ExternalKeyCustomLimits>;
}): Promise<ExternalApiKeySummary> {
  const { actor, providerId, scope, label, credentials } = params;
  const descriptor = getExternalProviderDescriptor(providerId);
  if (!descriptor) {
    throw new ExternalProviderApiError(providerId, 400, 'UNKNOWN_PROVIDER', 'Unsupported provider.');
  }

  if ((scope === 'shared' || scope === 'admin') && !actor.isOwner) {
    throw new ExternalProviderApiError(
      providerId,
      403,
      'OWNER_REQUIRED',
      'Only the workspace Admin/Owner can create Shared or Admin API keys.'
    );
  }

  const sanitizedCreds: DecryptedProviderCredentials = {
    apiKey: credentials.apiKey ? String(credentials.apiKey).trim() : undefined,
    userId: credentials.userId ? String(credentials.userId).trim() : undefined,
    region: credentials.region ? String(credentials.region).trim() : undefined,
    accessKeyId: credentials.accessKeyId ? String(credentials.accessKeyId).trim() : undefined,
    secretAccessKey: credentials.secretAccessKey ? String(credentials.secretAccessKey).trim() : undefined,
    projectId: credentials.projectId ? String(credentials.projectId).trim() : undefined
  };

  for (const field of descriptor.credentialFields) {
    if (field.required && !sanitizedCreds[field.key]) {
      throw new ExternalProviderApiError(
        providerId,
        400,
        'MISSING_CREDENTIAL_FIELD',
        `${field.label} is required.`
      );
    }
  }

  const paths = getExternalStudioPaths();
  const existing = readJsonArraySync<StoredApiKeyRecord>(paths.keysFile).map(normalizeKeyRecord);
  const sameProviderKeys = existing.filter((k) => k.providerId === providerId && canActorAccessKey(k, actor));
  const nextPriority =
    typeof params.priority === 'number' && Number.isFinite(params.priority) && params.priority >= 1
      ? Math.round(params.priority)
      : sameProviderKeys.reduce((max, k) => Math.max(max, k.priority || 0), 0) + 1;

  const keyId = `ek_${providerId}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const aad = `${keyId}:${providerId}:${scope}`;
  const encryptedPayload = encryptCredentials(sanitizedCreds, aad);
  const nowIso = new Date().toISOString();

  const primarySecret = sanitizedCreds.apiKey || sanitizedCreds.accessKeyId || '';
  const record: StoredApiKeyRecord = {
    keyId,
    providerId,
    scope,
    label: (label || `${descriptor.name} Key #${nextPriority}`).trim().slice(0, 80),
    maskedHint: maskSecretValue(primarySecret),
    hasSecondaryFields: Boolean(
      sanitizedCreds.userId || sanitizedCreds.region || sanitizedCreds.secretAccessKey
    ),
    ownerUid: actor.uid,
    ownerSessionId: actor.uid ? null : actor.sessionId,
    ownerEmail: actor.email,
    priority: nextPriority,
    isActive: true,
    isRevoked: false,
    healthState: 'healthy',
    cooldownUntilMs: null,
    permissions: {
      allowTts: params.permissions?.allowTts ?? true,
      allowVoiceList: params.permissions?.allowVoiceList ?? true,
      allowVoiceCloning:
        descriptor.supportsVoiceCloning && (params.permissions?.allowVoiceCloning ?? (scope !== 'shared')),
      allowNativeStt: params.permissions?.allowNativeStt ?? descriptor.supportsNativeStt
    },
    sharedLimits: {
      perUserDailyCharLimit: Math.max(0, Math.round(Number(params.sharedLimits?.perUserDailyCharLimit || 0))),
      perUserMonthlyCharLimit: Math.max(0, Math.round(Number(params.sharedLimits?.perUserMonthlyCharLimit || 0))),
      perUserDailyRequestLimit: Math.max(
        0,
        Math.round(Number(params.sharedLimits?.perUserDailyRequestLimit || 0))
      ),
      allowedUserEmails: Array.isArray(params.sharedLimits?.allowedUserEmails)
        ? params.sharedLimits.allowedUserEmails.map((e) => String(e).trim().toLowerCase()).filter(Boolean)
        : []
    },
    customLimits: {
      dailyCharLimit: Math.max(0, Math.round(Number(params.customLimits?.dailyCharLimit || 0))),
      monthlyCharLimit: Math.max(0, Math.round(Number(params.customLimits?.monthlyCharLimit || 0))),
      dailyRequestLimit: Math.max(0, Math.round(Number(params.customLimits?.dailyRequestLimit || 0)))
    },
    encryptedPayload,
    lastTestedAt: null,
    lastTestOk: null,
    lastTestMessage: null,
    remotePlanSummary: null,
    remoteQuotaRemaining: null,
    remoteQuotaLimit: null,
    remoteQuotaResetAt: null,
    lastUsedAt: null,
    lastErrorAt: null,
    lastErrorCode: null,
    lastErrorMessage: null,
    errorHistory: [],
    createdAt: nowIso,
    updatedAt: nowIso
  };

  existing.unshift(record);
  await enqueueAtomicWrite(paths.keysFile, existing);

  const usageLogs = readJsonArraySync<StoredUsageLog>(paths.usageFile);
  return toSafeKeySummary(record, usageLogs, actor);
}

export async function updateExternalKeyConfig(params: {
  actor: CallerActorContext;
  keyId: string;
  label?: string;
  priority?: number;
  isActive?: boolean;
  isRevoked?: boolean;
  healthState?: ExternalKeyHealthState;
  permissions?: Partial<ExternalKeyPermissions>;
  sharedLimits?: Partial<ExternalSharedKeyLimits>;
  customLimits?: Partial<ExternalKeyCustomLimits>;
}): Promise<ExternalApiKeySummary> {
  const paths = getExternalStudioPaths();
  const keys = readJsonArraySync<StoredApiKeyRecord>(paths.keysFile).map(normalizeKeyRecord);
  const target = keys.find((k) => k.keyId === params.keyId);
  if (!target) {
    throw new ExternalProviderApiError('external', 404, 'KEY_NOT_FOUND', 'API Key record not found.');
  }

  const canManage =
    target.scope === 'personal'
      ? isOwnedByActor(target.ownerUid, target.ownerSessionId, params.actor)
      : params.actor.isOwner;
  if (!canManage) {
    throw new ExternalProviderApiError(
      target.providerId,
      403,
      'FORBIDDEN',
      'You are not authorized to modify this API key.'
    );
  }

  if (typeof params.label === 'string' && params.label.trim()) {
    target.label = params.label.trim().slice(0, 80);
  }
  if (typeof params.priority === 'number' && Number.isFinite(params.priority) && params.priority >= 1) {
    target.priority = Math.round(params.priority);
  }
  if (typeof params.isActive === 'boolean') {
    target.isActive = params.isActive;
    if (params.isActive && !target.isRevoked && target.healthState === 'disabled') {
      target.healthState = 'healthy';
    } else if (!params.isActive && !target.isRevoked) {
      target.healthState = 'disabled';
    }
  }
  if (typeof params.isRevoked === 'boolean') {
    target.isRevoked = params.isRevoked;
    if (params.isRevoked) {
      target.isActive = false;
      target.healthState = 'revoked';
    } else if (target.isActive && target.healthState === 'revoked') {
      target.healthState = 'healthy';
    }
  }
  if (params.healthState === 'healthy' && target.isActive && !target.isRevoked) {
    target.healthState = 'healthy';
    target.cooldownUntilMs = null;
    if (target.remoteQuotaRemaining !== null && target.remoteQuotaRemaining <= 0) {
      target.remoteQuotaRemaining = null;
    }
  }
  if (params.permissions) {
    target.permissions = {
      ...target.permissions,
      ...params.permissions
    };
  }
  if (params.sharedLimits && (target.scope === 'shared' || params.actor.isOwner)) {
    target.sharedLimits = {
      perUserDailyCharLimit:
        typeof params.sharedLimits.perUserDailyCharLimit === 'number'
          ? Math.max(0, Math.round(params.sharedLimits.perUserDailyCharLimit))
          : target.sharedLimits.perUserDailyCharLimit,
      perUserMonthlyCharLimit:
        typeof params.sharedLimits.perUserMonthlyCharLimit === 'number'
          ? Math.max(0, Math.round(params.sharedLimits.perUserMonthlyCharLimit))
          : target.sharedLimits.perUserMonthlyCharLimit,
      perUserDailyRequestLimit:
        typeof params.sharedLimits.perUserDailyRequestLimit === 'number'
          ? Math.max(0, Math.round(params.sharedLimits.perUserDailyRequestLimit))
          : target.sharedLimits.perUserDailyRequestLimit,
      allowedUserEmails: Array.isArray(params.sharedLimits.allowedUserEmails)
        ? params.sharedLimits.allowedUserEmails.map((e) => String(e).trim().toLowerCase()).filter(Boolean)
        : target.sharedLimits.allowedUserEmails
    };
  }
  if (params.customLimits && (target.scope === 'personal' || params.actor.isOwner)) {
    target.customLimits = {
      dailyCharLimit:
        typeof params.customLimits.dailyCharLimit === 'number'
          ? Math.max(0, Math.round(params.customLimits.dailyCharLimit))
          : target.customLimits.dailyCharLimit,
      monthlyCharLimit:
        typeof params.customLimits.monthlyCharLimit === 'number'
          ? Math.max(0, Math.round(params.customLimits.monthlyCharLimit))
          : target.customLimits.monthlyCharLimit,
      dailyRequestLimit:
        typeof params.customLimits.dailyRequestLimit === 'number'
          ? Math.max(0, Math.round(params.customLimits.dailyRequestLimit))
          : target.customLimits.dailyRequestLimit
    };
  }
  target.updatedAt = new Date().toISOString();

  await enqueueAtomicWrite(paths.keysFile, keys);
  const usageLogs = readJsonArraySync<StoredUsageLog>(paths.usageFile);
  return toSafeKeySummary(target, usageLogs, params.actor);
}

export async function recordExternalKeyTestResult(
  keyId: string,
  result: {
    ok: boolean;
    message: string;
    remotePlanSummary?: string | null;
    remoteQuotaRemaining?: number | null;
    remoteQuotaLimit?: number | null;
    remoteQuotaResetAt?: string | null;
    failureCategory?: ExternalProviderFailureCategory;
  }
): Promise<void> {
  const paths = getExternalStudioPaths();
  const keys = readJsonArraySync<StoredApiKeyRecord>(paths.keysFile).map(normalizeKeyRecord);
  const target = keys.find((k) => k.keyId === keyId);
  if (!target) return;

  const nowIso = new Date().toISOString();
  target.lastTestedAt = nowIso;
  target.lastTestOk = result.ok;
  target.lastTestMessage = sanitizeProviderErrorText(result.message).slice(0, 280);
  if (result.remotePlanSummary !== undefined) target.remotePlanSummary = result.remotePlanSummary;
  if (result.remoteQuotaRemaining !== undefined) target.remoteQuotaRemaining = result.remoteQuotaRemaining;
  if (result.remoteQuotaLimit !== undefined) target.remoteQuotaLimit = result.remoteQuotaLimit;
  if (result.remoteQuotaResetAt !== undefined) target.remoteQuotaResetAt = result.remoteQuotaResetAt;

  if (result.ok) {
    if (typeof result.remoteQuotaRemaining === 'number' && result.remoteQuotaRemaining <= 0) {
      target.healthState = 'quota_exhausted';
    } else if (!target.isRevoked && target.isActive) {
      target.healthState = 'healthy';
      target.cooldownUntilMs = null;
    }
  } else {
    target.lastErrorAt = nowIso;
    target.lastErrorMessage = target.lastTestMessage;
    target.lastErrorCode = result.failureCategory || 'TEST_FAILED';
    if (result.failureCategory === 'invalid_credential') target.healthState = 'invalid';
    else if (result.failureCategory === 'quota_exceeded') target.healthState = 'quota_exhausted';
    else if (result.failureCategory === 'account_restricted') target.healthState = 'restricted';
    else if (result.failureCategory === 'rate_limit') {
      target.healthState = 'rate_limited';
      target.cooldownUntilMs = Date.now() + 60_000;
    }
    const entryCategory: ExternalProviderFailureCategory | 'internal' =
      result.failureCategory || 'internal';
    target.errorHistory = [
      {
        timestamp: nowIso,
        code: target.lastErrorCode,
        category: entryCategory,
        message: target.lastTestMessage,
        operation: 'key_test',
        failoverTriggered: false
      },
      ...target.errorHistory
    ].slice(0, 15);
  }

  target.updatedAt = nowIso;
  await enqueueAtomicWrite(paths.keysFile, keys);
}

export async function recordExternalKeyFailure(params: {
  keyId: string;
  error: ExternalProviderApiError;
  operation: string;
  failoverTriggered: boolean;
}): Promise<void> {
  const paths = getExternalStudioPaths();
  const keys = readJsonArraySync<StoredApiKeyRecord>(paths.keysFile).map(normalizeKeyRecord);
  const target = keys.find((k) => k.keyId === params.keyId);
  if (!target) return;

  const nowIso = new Date().toISOString();
  const cleanMsg = sanitizeProviderErrorText(params.error.message);
  target.lastErrorAt = nowIso;
  target.lastErrorCode = params.error.providerCode || params.error.code;
  target.lastErrorMessage = cleanMsg;
  target.updatedAt = nowIso;

  switch (params.error.failureCategory) {
    case 'quota_exceeded':
      target.healthState = 'quota_exhausted';
      target.cooldownUntilMs = target.remoteQuotaResetAt
        ? Date.parse(target.remoteQuotaResetAt)
        : Date.now() + 15 * 60 * 1000;
      if (target.remoteQuotaRemaining !== null && target.remoteQuotaRemaining !== undefined) {
        target.remoteQuotaRemaining = 0;
      }
      break;
    case 'rate_limit':
      target.healthState = 'rate_limited';
      target.cooldownUntilMs = Date.now() + (params.error.retryAfterSec ? params.error.retryAfterSec * 1000 : 60_000);
      break;
    case 'invalid_credential':
      target.healthState = 'invalid';
      target.cooldownUntilMs = null;
      break;
    case 'account_restricted':
      target.healthState = 'restricted';
      target.cooldownUntilMs = null;
      break;
    default:
      break;
  }

  target.errorHistory = [
    {
      timestamp: nowIso,
      code: target.lastErrorCode,
      category: params.error.failureCategory,
      message: cleanMsg,
      operation: params.operation,
      httpStatus: params.error.httpStatus,
      failoverTriggered: params.failoverTriggered
    },
    ...target.errorHistory
  ].slice(0, 15);

  await enqueueAtomicWrite(paths.keysFile, keys);
}

export async function revokeOrDeleteExternalKey(
  actor: CallerActorContext,
  keyId: string,
  hardDelete = false
): Promise<void> {
  const paths = getExternalStudioPaths();
  const keys = readJsonArraySync<StoredApiKeyRecord>(paths.keysFile).map(normalizeKeyRecord);
  const idx = keys.findIndex((k) => k.keyId === keyId);
  if (idx === -1) {
    throw new ExternalProviderApiError('external', 404, 'KEY_NOT_FOUND', 'API Key not found.');
  }
  const target = keys[idx];
  const canManage =
    target.scope === 'personal'
      ? isOwnedByActor(target.ownerUid, target.ownerSessionId, actor)
      : actor.isOwner;
  if (!canManage) {
    throw new ExternalProviderApiError(
      target.providerId,
      403,
      'FORBIDDEN',
      'You are not authorized to revoke or delete this API Key.'
    );
  }

  for (const [resId, resEntry] of inFlightReservations.entries()) {
    if (resEntry.keyId === keyId) {
      inFlightReservations.delete(resId);
    }
  }

  if (hardDelete) {
    keys.splice(idx, 1);
    await invalidateVoiceCacheForKey(keyId);
  } else {
    target.isRevoked = true;
    target.isActive = false;
    target.healthState = 'revoked';
    target.updatedAt = new Date().toISOString();
  }
  await enqueueAtomicWrite(paths.keysFile, keys);
}

function checkCandidateKeyEligibility(params: {
  record: StoredApiKeyRecord;
  actor: CallerActorContext;
  operation: ExternalUsageLedgerEntry['operation'];
  plannedChars: number;
  usageLogs: StoredUsageLog[];
  nowMs: number;
}): { ok: true; keyMonthChars: number } | { ok: false; error: ExternalProviderApiError } {
  const { record, actor, operation, plannedChars, usageLogs, nowMs } = params;
  const providerId = record.providerId;

  if (record.isRevoked || !record.isActive) {
    return {
      ok: false,
      error: new ExternalProviderApiError(
        providerId,
        403,
        'KEY_REVOKED',
        'This API key has been revoked or disabled.'
      )
    };
  }

  if (operation !== 'key_test') {
    if (record.healthState === 'invalid') {
      return {
        ok: false,
        error: new ExternalProviderApiError(
          providerId,
          401,
          'KEY_MARKED_INVALID',
          `Key "${record.label}" is marked invalid after credential rejection.`
        )
      };
    }
    if (record.healthState === 'restricted') {
      return {
        ok: false,
        error: new ExternalProviderApiError(
          providerId,
          403,
          'KEY_MARKED_RESTRICTED',
          `Key "${record.label}" is marked restricted by provider.`
        )
      };
    }
    if (record.healthState === 'quota_exhausted') {
      const resetMs = record.remoteQuotaResetAt
        ? Date.parse(record.remoteQuotaResetAt)
        : record.cooldownUntilMs || Infinity;
      if (!Number.isFinite(resetMs) || nowMs < resetMs) {
        return {
          ok: false,
          error: new ExternalProviderApiError(
            providerId,
            429,
            'KEY_QUOTA_EXHAUSTED',
            `Key "${record.label}" quota is exhausted.`
          )
        };
      }
    }
    if (record.healthState === 'rate_limited' && record.cooldownUntilMs && nowMs < record.cooldownUntilMs) {
      return {
        ok: false,
        error: new ExternalProviderApiError(
          providerId,
          429,
          'KEY_RATE_LIMITED_COOLDOWN',
          `Key "${record.label}" is in rate-limit cooldown.`
        )
      };
    }

    const descriptor = getExternalProviderDescriptor(providerId);
    if (
      descriptor?.supportsRemoteQuota &&
      typeof record.remoteQuotaRemaining === 'number' &&
      record.remoteQuotaRemaining <= 0
    ) {
      const resetMs = record.remoteQuotaResetAt ? Date.parse(record.remoteQuotaResetAt) : Infinity;
      if (!Number.isFinite(resetMs) || nowMs < resetMs) {
        return {
          ok: false,
          error: new ExternalProviderApiError(
            providerId,
            429,
            'REMOTE_QUOTA_EXHAUSTED',
            `Provider reports 0 remaining quota on "${record.label}".`
          )
        };
      }
    }

    if (operation === 'tts' && !record.permissions.allowTts) {
      return {
        ok: false,
        error: new ExternalProviderApiError(providerId, 403, 'PERMISSION_DENIED', 'TTS is disabled on this API key.')
      };
    }
    if (operation === 'voice_list' && !record.permissions.allowVoiceList) {
      return {
        ok: false,
        error: new ExternalProviderApiError(
          providerId,
          403,
          'PERMISSION_DENIED',
          'Voice library access is disabled on this API key.'
        )
      };
    }
    if ((operation === 'voice_clone' || operation === 'voice_delete') && !record.permissions.allowVoiceCloning) {
      return {
        ok: false,
        error: new ExternalProviderApiError(
          providerId,
          403,
          'PERMISSION_DENIED',
          'Voice cloning is not permitted on this API key.'
        )
      };
    }
    if (operation === 'stt' && !record.permissions.allowNativeStt) {
      return {
        ok: false,
        error: new ExternalProviderApiError(
          providerId,
          403,
          'PERMISSION_DENIED',
          'Native STT is not permitted on this API key (use VoiceLab ASR fallback).'
        )
      };
    }
  }

  // Per-Key Custom Limits (Admin/Owner hard cap per key) + In-Flight Reservations
  const keyCounters = computeKeyTotalUsageCounters(usageLogs, record.keyId);
  const keyReserved = computeInFlightReserved(record.keyId);

  if (operation !== 'key_test') {
    const kDailyReq = record.customLimits.dailyRequestLimit;
    const kDailyChar = record.customLimits.dailyCharLimit;
    const kMonthChar = record.customLimits.monthlyCharLimit;

    if (operation !== 'voice_list' && kDailyReq > 0 && keyCounters.todayRequests + keyReserved.requestsReserved + 1 > kDailyReq) {
      return {
        ok: false,
        error: new ExternalProviderApiError(
          providerId,
          429,
          'KEY_CUSTOM_QUOTA_EXCEEDED',
          `Key "${record.label}" daily request limit (${kDailyReq}) reached.`
        )
      };
    }
    if (plannedChars > 0 && kDailyChar > 0 && keyCounters.todayChars + keyReserved.charsReserved + plannedChars > kDailyChar) {
      return {
        ok: false,
        error: new ExternalProviderApiError(
          providerId,
          429,
          'KEY_CUSTOM_QUOTA_EXCEEDED',
          `Key "${record.label}" daily character limit (${kDailyChar.toLocaleString()}) reached.`
        )
      };
    }
    if (plannedChars > 0 && kMonthChar > 0 && keyCounters.monthChars + keyReserved.charsReserved + plannedChars > kMonthChar) {
      return {
        ok: false,
        error: new ExternalProviderApiError(
          providerId,
          429,
          'KEY_CUSTOM_QUOTA_EXCEEDED',
          `Key "${record.label}" monthly character limit (${kMonthChar.toLocaleString()}) reached.`
        )
      };
    }
  }

  // Shared Key Per-User Quotas (with In-Flight Atomic Reservation sum)
  if (record.scope === 'shared' && !actor.isOwner && operation !== 'key_test') {
    const actorCounters = computeCallerUsageCounters(usageLogs, record.keyId, actor);
    const actorReserved = computeInFlightReserved(record.keyId, getActorKey(actor));
    const dailyReqLimit = record.sharedLimits.perUserDailyRequestLimit;
    const dailyCharLimit = record.sharedLimits.perUserDailyCharLimit;
    const monthlyCharLimit = record.sharedLimits.perUserMonthlyCharLimit;

    if (
      operation !== 'voice_list' &&
      dailyReqLimit > 0 &&
      actorCounters.todayRequests + actorReserved.requestsReserved + 1 > dailyReqLimit
    ) {
      return {
        ok: false,
        error: new ExternalProviderApiError(
          providerId,
          429,
          'SHARED_KEY_QUOTA_EXCEEDED',
          `Daily shared-key request limit (${dailyReqLimit}) reached (${actorCounters.todayRequests + actorReserved.requestsReserved} used/reserved today).`
        )
      };
    }
    if (
      plannedChars > 0 &&
      dailyCharLimit > 0 &&
      actorCounters.todayChars + actorReserved.charsReserved + plannedChars > dailyCharLimit
    ) {
      return {
        ok: false,
        error: new ExternalProviderApiError(
          providerId,
          429,
          'SHARED_KEY_QUOTA_EXCEEDED',
          `Daily shared-key character quota (${dailyCharLimit.toLocaleString()}) exceeded (${(
            actorCounters.todayChars + actorReserved.charsReserved
          ).toLocaleString()} used/reserved today, requested ${plannedChars}).`
        )
      };
    }
    if (
      plannedChars > 0 &&
      monthlyCharLimit > 0 &&
      actorCounters.monthChars + actorReserved.charsReserved + plannedChars > monthlyCharLimit
    ) {
      return {
        ok: false,
        error: new ExternalProviderApiError(
          providerId,
          429,
          'SHARED_KEY_QUOTA_EXCEEDED',
          `Monthly shared-key character quota (${monthlyCharLimit.toLocaleString()}) exceeded.`
        )
      };
    }
  }

  return { ok: true, keyMonthChars: keyCounters.monthChars + keyReserved.charsReserved };
}

export function reserveCandidateKeyForOperation(params: {
  actor: CallerActorContext;
  providerId: ExternalProviderId;
  requestedKeyId?: string;
  operation: ExternalUsageLedgerEntry['operation'];
  plannedChars?: number;
  excludeKeyIds?: Set<string>;
  allowFailover?: boolean;
}): {
  reservationId: string;
  keyRecord: StoredApiKeyRecord;
  credentials: DecryptedProviderCredentials;
  strategyUsed: ExternalKeySelectionStrategy;
} {
  const {
    actor,
    providerId,
    requestedKeyId,
    operation,
    plannedChars = 0,
    excludeKeyIds,
    allowFailover = true
  } = params;

  const nowMs = Date.now();
  sweepStaleReservations(nowMs);

  const paths = getExternalStudioPaths();
  const keys = readJsonArraySync<StoredApiKeyRecord>(paths.keysFile).map(normalizeKeyRecord);
  const usageLogs = readJsonArraySync<StoredUsageLog>(paths.usageFile);
  const poolConfig = getProviderPoolConfig(providerId);
  const explicitKeyId =
    requestedKeyId && requestedKeyId.trim() && requestedKeyId.trim() !== 'auto'
      ? requestedKeyId.trim()
      : '';

  // Strict single-key validation if explicitly requested and failover disabled OR forbidden ownership check
  if (explicitKeyId) {
    const target = keys.find((k) => k.keyId === explicitKeyId);
    if (!target || target.providerId !== providerId) {
      throw new ExternalProviderApiError(
        providerId,
        404,
        'KEY_NOT_FOUND',
        `Selected ${providerId} API key was not found.`
      );
    }
    if (target.scope === 'personal' && !isOwnedByActor(target.ownerUid, target.ownerSessionId, actor)) {
      throw new ExternalProviderApiError(
        providerId,
        403,
        'FORBIDDEN_KEY_ACCESS',
        'Access denied: you cannot use another user’s personal API key.'
      );
    }
    if (target.scope === 'admin' && !actor.isOwner) {
      throw new ExternalProviderApiError(
        providerId,
        403,
        'FORBIDDEN_ADMIN_KEY',
        'Access denied: admin keys are restricted to workspace administrators.'
      );
    }
    if (target.scope === 'shared' && !canActorAccessKey(target, actor)) {
      throw new ExternalProviderApiError(
        providerId,
        403,
        target.isRevoked ? 'KEY_REVOKED' : 'FORBIDDEN_SHARED_KEY',
        target.isRevoked
          ? 'This API key has been revoked and can no longer be used.'
          : 'You do not have access permission for this shared API key.'
      );
    }

    if (!excludeKeyIds?.has(target.keyId)) {
      const check = checkCandidateKeyEligibility({
        record: target,
        actor,
        operation,
        plannedChars,
        usageLogs,
        nowMs
      });
      if (check.ok) {
        const reservationId = `res_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
        inFlightReservations.set(reservationId, {
          reservationId,
          keyId: target.keyId,
          providerId,
          actorKey: getActorKey(actor),
          charsReserved: Math.max(0, Math.round(plannedChars)),
          requestsReserved: operation === 'voice_list' ? 0 : 1,
          operation,
          createdAtMs: nowMs
        });
        const aad = `${target.keyId}:${target.providerId}:${target.scope}`;
        return {
          reservationId,
          keyRecord: target,
          credentials: decryptCredentials(target.encryptedPayload, aad),
          strategyUsed: poolConfig.strategy
        };
      }
      if (!allowFailover || !poolConfig.autoFailoverEnabled) {
        throw check.error;
      }
      // If pinned key is exhausted/invalid and failover is enabled, fall through to pool candidates!
    } else if (!allowFailover || !poolConfig.autoFailoverEnabled) {
      throw new ExternalProviderApiError(
        providerId,
        429,
        'FAILOVER_DISABLED',
        `Pinned key "${target.label}" failed and automatic failover is disabled.`
      );
    }
  }

  // Gather all accessible keys in this caller's pool (never crossing private boundaries!)
  const accessible = keys.filter(
    (k) =>
      k.providerId === providerId &&
      canActorAccessKey(k, actor) &&
      !excludeKeyIds?.has(k.keyId)
  );

  if (accessible.length === 0) {
    if (excludeKeyIds && excludeKeyIds.size > 0) {
      throw new ExternalProviderApiError(
        providerId,
        429,
        'ALL_POOL_KEYS_EXHAUSTED',
        `All configured ${providerId} API keys in your pool have failed or exhausted their quota.`
      );
    }
    throw new ExternalProviderApiError(
      providerId,
      400,
      'NO_ACTIVE_API_KEY',
      `No active API key configured for ${providerId}. Add your personal API key or ask an admin to assign a shared key.`
    );
  }

  const eligibleWithMetrics: Array<{ record: StoredApiKeyRecord; keyMonthChars: number }> = [];
  let lastRejection: ExternalProviderApiError | null = null;

  for (const candidate of accessible) {
    const check = checkCandidateKeyEligibility({
      record: candidate,
      actor,
      operation,
      plannedChars,
      usageLogs,
      nowMs
    });
    if (check.ok) {
      eligibleWithMetrics.push({ record: candidate, keyMonthChars: check.keyMonthChars });
    } else {
      lastRejection = check.error;
    }
  }

  if (eligibleWithMetrics.length === 0) {
    throw (
      lastRejection ||
      new ExternalProviderApiError(
        providerId,
        429,
        'NO_ELIGIBLE_POOL_KEY',
        `No eligible ${providerId} API key available right now.`
      )
    );
  }

  // Order eligible candidates by active strategy
  let ordered = [...eligibleWithMetrics];
  if (poolConfig.strategy === 'least_used') {
    ordered.sort((a, b) => {
      if (a.keyMonthChars !== b.keyMonthChars) return a.keyMonthChars - b.keyMonthChars;
      if (a.record.priority !== b.record.priority) return a.record.priority - b.record.priority;
      return a.record.keyId.localeCompare(b.record.keyId);
    });
  } else if (poolConfig.strategy === 'round_robin') {
    ordered.sort((a, b) => {
      if (a.record.priority !== b.record.priority) return a.record.priority - b.record.priority;
      return a.record.keyId.localeCompare(b.record.keyId);
    });
    const cursorKey = `${providerId}::${getActorKey(actor)}`;
    const cursor = inMemoryRoundRobinCursors.get(cursorKey) || 0;
    const idx = cursor % ordered.length;
    inMemoryRoundRobinCursors.set(cursorKey, cursor + 1);
    ordered = [...ordered.slice(idx), ...ordered.slice(0, idx)];
  } else {
    // Priority Based (Default): lowest priority number wins; personal preferred on exact tie
    const scopeRank = (s: ExternalCredentialScope) => (s === 'personal' ? 0 : s === 'shared' ? 1 : 2);
    ordered.sort((a, b) => {
      if (a.record.priority !== b.record.priority) return a.record.priority - b.record.priority;
      const sr = scopeRank(a.record.scope) - scopeRank(b.record.scope);
      if (sr !== 0) return sr;
      return Date.parse(a.record.createdAt) - Date.parse(b.record.createdAt);
    });
  }

  const chosen = ordered[0].record;
  const reservationId = `res_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  inFlightReservations.set(reservationId, {
    reservationId,
    keyId: chosen.keyId,
    providerId,
    actorKey: getActorKey(actor),
    charsReserved: Math.max(0, Math.round(plannedChars)),
    requestsReserved: operation === 'voice_list' ? 0 : 1,
    operation,
    createdAtMs: nowMs
  });

  const aad = `${chosen.keyId}:${chosen.providerId}:${chosen.scope}`;
  return {
    reservationId,
    keyRecord: chosen,
    credentials: decryptCredentials(chosen.encryptedPayload, aad),
    strategyUsed: poolConfig.strategy
  };
}

export function releaseReservation(reservationId: string | undefined): void {
  if (!reservationId) return;
  inFlightReservations.delete(reservationId);
}

export async function commitReservationAndRecordUsage(params: {
  reservationId?: string;
  actor: CallerActorContext;
  providerId: ExternalProviderId;
  keyId: string;
  keyLabel?: string;
  keyScope: ExternalCredentialScope;
  operation: ExternalUsageLedgerEntry['operation'];
  charsUsed: number;
  audioSeconds: number;
  modelId?: string;
}): Promise<void> {
  if (params.reservationId) {
    inFlightReservations.delete(params.reservationId);
  }
  await recordExternalUsage({
    actor: params.actor,
    providerId: params.providerId,
    keyId: params.keyId,
    keyLabel: params.keyLabel,
    keyScope: params.keyScope,
    operation: params.operation,
    charsUsed: params.charsUsed,
    audioSeconds: params.audioSeconds,
    modelId: params.modelId
  });
}

// Legacy synchronous resolver for key_test & non-failover lookups (keeps backward compatibility)
export function resolveAuthorizedKeyAndCredentials(params: {
  actor: CallerActorContext;
  providerId: ExternalProviderId;
  requestedKeyId?: string;
  operation: 'tts' | 'voice_list' | 'voice_clone' | 'voice_delete' | 'stt' | 'key_test';
  plannedChars?: number;
}): {
  keyRecord: StoredApiKeyRecord;
  credentials: DecryptedProviderCredentials;
} {
  const res = reserveCandidateKeyForOperation({
    actor: params.actor,
    providerId: params.providerId,
    requestedKeyId: params.requestedKeyId,
    operation: params.operation,
    plannedChars: params.plannedChars || 0,
    allowFailover: false
  });
  releaseReservation(res.reservationId);
  return { keyRecord: res.keyRecord, credentials: res.credentials };
}

export async function beginIdempotentGenerationRequest(
  actor: CallerActorContext,
  providerId: ExternalProviderId,
  clientRequestId?: string
): Promise<
  | { action: 'proceed'; ledgerKey: string | null }
  | { action: 'replay_completed'; generation: ExternalTtsGenerationRecord }
  | { action: 'blocked_uncertain'; message: string }
  | { action: 'blocked_in_progress'; message: string }
> {
  const cleanId = String(clientRequestId || '').trim();
  if (!cleanId) {
    return { action: 'proceed', ledgerKey: null };
  }

  const paths = getExternalStudioPaths();
  const ledgerKey = `${getActorKey(actor)}::${providerId}::${cleanId}`;
  const entries = readJsonArraySync<StoredRequestLedgerEntry>(paths.requestLedgerFile);
  const existing = entries.find((e) => e.ledgerKey === ledgerKey);

  if (existing) {
    if (existing.status === 'completed' && existing.generationId) {
      const gen = getExternalGenerationIfOwned(actor, existing.generationId);
      if (gen) {
        return { action: 'replay_completed', generation: gen };
      }
    }
    if (existing.status === 'uncertain') {
      return {
        action: 'blocked_uncertain',
        message:
          existing.errorMessage ||
          'Previous attempt for this request ended with an uncertain network/server timeout. Retry automatically blocked to prevent duplicate audio generation and duplicate billing.'
      };
    }
    if (existing.status === 'in_progress' && Date.now() - existing.updatedAtMs < 120_000) {
      return {
        action: 'blocked_in_progress',
        message: 'A generation for this exact request is already in progress.'
      };
    }
  }

  const filtered = entries
    .filter((e) => e.ledgerKey !== ledgerKey && Date.now() - e.updatedAtMs < 24 * 60 * 60 * 1000)
    .slice(0, 299);
  filtered.unshift({
    ledgerKey,
    providerId,
    clientRequestId: cleanId,
    status: 'in_progress',
    updatedAtMs: Date.now()
  });
  await enqueueAtomicWrite(paths.requestLedgerFile, filtered);
  return { action: 'proceed', ledgerKey };
}

export async function updateIdempotentGenerationLedger(
  ledgerKey: string | null,
  update: {
    status: 'completed' | 'uncertain' | 'failed_safe';
    generationId?: string;
    errorMessage?: string;
  }
): Promise<void> {
  if (!ledgerKey) return;
  const paths = getExternalStudioPaths();
  const entries = readJsonArraySync<StoredRequestLedgerEntry>(paths.requestLedgerFile);
  if (update.status === 'failed_safe') {
    const cleaned = entries.filter((e) => e.ledgerKey !== ledgerKey);
    await enqueueAtomicWrite(paths.requestLedgerFile, cleaned);
    return;
  }
  const target = entries.find((e) => e.ledgerKey === ledgerKey);
  if (!target) return;
  target.status = update.status;
  if (update.generationId) target.generationId = update.generationId;
  if (update.errorMessage) target.errorMessage = sanitizeProviderErrorText(update.errorMessage);
  target.updatedAtMs = Date.now();
  await enqueueAtomicWrite(paths.requestLedgerFile, entries);
}

export function getCachedVoicesForKey(
  actor: CallerActorContext,
  providerId: ExternalProviderId,
  keyId: string
): { voices: ExternalVoiceItem[]; models?: ExternalProviderModelDescriptor[] } | null {
  const paths = getExternalStudioPaths();
  const cacheKey = `${getActorKey(actor)}::${keyId}::${providerId}`;
  const entries = readJsonArraySync<StoredVoiceCacheEntry>(paths.voiceCacheFile);
  const found = entries.find((e) => e.cacheKey === cacheKey);
  if (!found) return null;
  if (Date.now() - found.cachedAtMs > 10 * 60 * 1000) return null;
  return { voices: found.voices, models: found.models };
}

export async function saveCachedVoicesForKey(
  actor: CallerActorContext,
  providerId: ExternalProviderId,
  keyId: string,
  voices: ExternalVoiceItem[],
  models?: ExternalProviderModelDescriptor[]
): Promise<void> {
  const paths = getExternalStudioPaths();
  const cacheKey = `${getActorKey(actor)}::${keyId}::${providerId}`;
  const entries = readJsonArraySync<StoredVoiceCacheEntry>(paths.voiceCacheFile).filter(
    (e) => e.cacheKey !== cacheKey && Date.now() - e.cachedAtMs < 60 * 60 * 1000
  );
  entries.unshift({
    cacheKey,
    providerId,
    keyId,
    voices,
    models,
    cachedAtMs: Date.now()
  });
  await enqueueAtomicWrite(paths.voiceCacheFile, entries.slice(0, 80));
}

export async function invalidateVoiceCacheForKey(keyId: string): Promise<void> {
  const paths = getExternalStudioPaths();
  const entries = readJsonArraySync<StoredVoiceCacheEntry>(paths.voiceCacheFile).filter(
    (e) => e.keyId !== keyId
  );
  await enqueueAtomicWrite(paths.voiceCacheFile, entries);
}

export async function convertAndPersistExternalAudio(params: {
  generationId: string;
  rawBuffer: Buffer;
  sourceExt: 'mp3' | 'wav' | 'pcm';
}): Promise<{ wavPath: string; mp3Path: string; durationSeconds: number; sampleRateHz: number }> {
  const audioDir = getExternalAudioDir();
  const wavPath = resolveSafeExternalChild(audioDir, `${params.generationId}.wav`)!;
  const mp3Path = resolveSafeExternalChild(audioDir, `${params.generationId}.mp3`)!;
  const tempRaw = resolveSafeExternalChild(audioDir, `${params.generationId}.raw.${params.sourceExt}`)!;

  await fs.promises.writeFile(tempRaw, params.rawBuffer);

  try {
    await execFileAsync(
      'ffmpeg',
      ['-y', '-i', tempRaw, '-ar', '44100', '-ac', '1', '-c:a', 'pcm_s16le', wavPath],
      { timeout: 60_000 }
    );
    if (params.sourceExt === 'mp3') {
      await fs.promises.copyFile(tempRaw, mp3Path);
    } else {
      await execFileAsync(
        'ffmpeg',
        ['-y', '-i', wavPath, '-ar', '44100', '-b:a', '192k', '-c:a', 'libmp3lame', mp3Path],
        { timeout: 60_000 }
      );
    }

    let durationSeconds = 1;
    let sampleRateHz = 44100;
    try {
      const { stdout } = await execFileAsync(
        'ffprobe',
        ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', wavPath],
        { timeout: 10_000 }
      );
      const parsed = JSON.parse(stdout) as {
        format?: { duration?: string };
        streams?: Array<{ sample_rate?: string; duration?: string }>;
      };
      const dur = Number(parsed?.format?.duration || parsed?.streams?.[0]?.duration || 0);
      if (Number.isFinite(dur) && dur > 0) {
        durationSeconds = Math.round(dur * 100) / 100;
      }
      const sr = Number(parsed?.streams?.[0]?.sample_rate || 44100);
      if (Number.isFinite(sr) && sr > 0) {
        sampleRateHz = sr;
      }
    } catch {
      // Retain default metadata if ffprobe unavailable
    }

    return { wavPath, mp3Path, durationSeconds, sampleRateHz };
  } finally {
    await fs.promises.unlink(tempRaw).catch(() => {});
  }
}

export async function saveExternalGenerationRecord(
  actor: CallerActorContext,
  record: ExternalTtsGenerationRecord
): Promise<void> {
  const paths = getExternalStudioPaths();
  const list = readJsonArraySync<StoredGenerationRecord>(paths.historyFile);
  const stored: StoredGenerationRecord = {
    ...record,
    ownerUid: actor.uid,
    ownerSessionId: actor.uid ? null : actor.sessionId
  };
  list.unshift(stored);
  await enqueueAtomicWrite(paths.historyFile, list.slice(0, 200));
}

export async function attachSrtToExternalGeneration(
  actor: CallerActorContext,
  generationId: string,
  segments: SrtSegment[],
  srtContent: string,
  engineUsed: string
): Promise<void> {
  const paths = getExternalStudioPaths();
  const list = readJsonArraySync<StoredGenerationRecord>(paths.historyFile);
  const found = list.find((g) => g.generationId === generationId);
  if (!found || !isOwnedByActor(found.ownerUid, found.ownerSessionId, actor)) {
    return;
  }
  found.srtSegments = segments;
  found.srtContent = srtContent;
  found.srtEngineUsed = engineUsed;
  await enqueueAtomicWrite(paths.historyFile, list);
}

export function getExternalGenerationIfOwned(
  actor: CallerActorContext,
  generationId: string
): ExternalTtsGenerationRecord | null {
  const paths = getExternalStudioPaths();
  const list = readJsonArraySync<StoredGenerationRecord>(paths.historyFile);
  const found = list.find((g) => g.generationId === generationId);
  if (!found) return null;
  if (!isOwnedByActor(found.ownerUid, found.ownerSessionId, actor)) {
    return null;
  }
  const { ownerSessionId: _sid, ...publicRec } = found;
  return publicRec;
}

export function listExternalHistoryForActor(
  actor: CallerActorContext,
  providerId?: ExternalProviderId
): ExternalTtsGenerationRecord[] {
  const paths = getExternalStudioPaths();
  const list = readJsonArraySync<StoredGenerationRecord>(paths.historyFile);
  return list
    .filter(
      (g) =>
        isOwnedByActor(g.ownerUid, g.ownerSessionId, actor) &&
        (!providerId || g.providerId === providerId)
    )
    .sort((a, b) => b.createdAtMs - a.createdAtMs)
    .slice(0, 50)
    .map(({ ownerSessionId: _sid, ...rest }) => rest);
}

export async function deleteExternalGenerationForActor(
  actor: CallerActorContext,
  generationId: string
): Promise<boolean> {
  const paths = getExternalStudioPaths();
  const list = readJsonArraySync<StoredGenerationRecord>(paths.historyFile);
  const idx = list.findIndex((g) => g.generationId === generationId);
  if (idx === -1) return false;
  const target = list[idx];
  if (!isOwnedByActor(target.ownerUid, target.ownerSessionId, actor)) {
    throw new ExternalProviderApiError(
      target.providerId,
      403,
      'FORBIDDEN',
      'You cannot delete another user’s generated audio.'
    );
  }
  list.splice(idx, 1);
  await enqueueAtomicWrite(paths.historyFile, list);

  for (const ext of ['wav', 'mp3'] as const) {
    const p = resolveSafeExternalChild(paths.audioDir, `${generationId}.${ext}`);
    if (p && fs.existsSync(p)) {
      await fs.promises.unlink(p).catch(() => {});
    }
  }
  return true;
}

export async function recordExternalUsage(params: {
  actor: CallerActorContext;
  providerId: ExternalProviderId;
  keyId: string;
  keyLabel?: string;
  keyScope: ExternalCredentialScope;
  operation: ExternalUsageLedgerEntry['operation'];
  charsUsed: number;
  audioSeconds: number;
  modelId?: string;
}): Promise<void> {
  const paths = getExternalStudioPaths();
  const logs = readJsonArraySync<StoredUsageLog>(paths.usageFile);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  logs.unshift({
    usageId: `eu_${nowMs}_${crypto.randomBytes(3).toString('hex')}`,
    actorUid: params.actor.uid,
    actorSessionId: params.actor.uid ? null : params.actor.sessionId,
    actorEmail: params.actor.email,
    providerId: params.providerId,
    keyId: params.keyId,
    keyLabel: params.keyLabel,
    keyScope: params.keyScope,
    operation: params.operation,
    charsUsed: Math.max(0, Math.round(params.charsUsed)),
    audioSeconds: Math.max(0, Math.round(params.audioSeconds * 100) / 100),
    requestsCount: 1,
    modelId: params.modelId,
    createdAt: nowIso,
    createdAtMs: nowMs
  });
  await enqueueAtomicWrite(paths.usageFile, logs.slice(0, 2000));

  // Update key lastUsedAt and healthy status on successful non-test operation
  if (params.operation !== 'key_test') {
    const keys = readJsonArraySync<StoredApiKeyRecord>(paths.keysFile).map(normalizeKeyRecord);
    const target = keys.find((k) => k.keyId === params.keyId);
    if (target) {
      target.lastUsedAt = nowIso;
      if (target.isActive && !target.isRevoked) {
        target.healthState = 'healthy';
        target.cooldownUntilMs = null;
      }
      if (
        typeof target.remoteQuotaRemaining === 'number' &&
        params.charsUsed > 0
      ) {
        target.remoteQuotaRemaining = Math.max(0, target.remoteQuotaRemaining - Math.round(params.charsUsed));
      }
      target.updatedAt = nowIso;
      await enqueueAtomicWrite(paths.keysFile, keys);
    }
  }
}

export function getUsageSummaryForActor(actor: CallerActorContext): ExternalUsageSummaryPayload {
  const paths = getExternalStudioPaths();
  const logs = readJsonArraySync<StoredUsageLog>(paths.usageFile);
  const keys = readJsonArraySync<StoredApiKeyRecord>(paths.keysFile).map(normalizeKeyRecord);

  const visibleLogs = actor.isOwner
    ? logs
    : logs.filter((l) =>
        actor.uid
          ? l.actorUid === actor.uid
          : !l.actorUid && actor.sessionId && l.actorSessionId === actor.sessionId
      );

  const byProviderMap = new Map<
    ExternalProviderId,
    { requestsCount: number; charsUsed: number; audioSeconds: number }
  >();
  let requestsCount = 0;
  let charsUsed = 0;
  let audioSeconds = 0;
  let clonesCreated = 0;
  let srtJobsRun = 0;

  for (const l of visibleLogs) {
    requestsCount += l.requestsCount || 1;
    charsUsed += l.charsUsed || 0;
    audioSeconds += l.audioSeconds || 0;
    if (l.operation === 'voice_clone') clonesCreated += 1;
    if (l.operation === 'stt') srtJobsRun += 1;

    const bucket = byProviderMap.get(l.providerId) || {
      requestsCount: 0,
      charsUsed: 0,
      audioSeconds: 0
    };
    bucket.requestsCount += l.requestsCount || 1;
    bucket.charsUsed += l.charsUsed || 0;
    bucket.audioSeconds += l.audioSeconds || 0;
    byProviderMap.set(l.providerId, bucket);
  }

  const byProvider = Array.from(byProviderMap.entries()).map(([providerId, stats]) => ({
    providerId,
    providerName: getExternalProviderDescriptor(providerId)?.name || providerId,
    requestsCount: stats.requestsCount,
    charsUsed: stats.charsUsed,
    audioSeconds: Math.round(stats.audioSeconds * 100) / 100
  }));

  const sharedKeyQuotas = keys
    .filter((k) => k.scope === 'shared' && !k.isRevoked && canActorAccessKey(k, actor))
    .map((k) => {
      const counters = computeCallerUsageCounters(logs, k.keyId, actor);
      return {
        keyId: k.keyId,
        providerId: k.providerId,
        label: k.label,
        usedTodayChars: counters.todayChars,
        dailyCharLimit: k.sharedLimits.perUserDailyCharLimit,
        usedMonthChars: counters.monthChars,
        monthlyCharLimit: k.sharedLimits.perUserMonthlyCharLimit,
        usedTodayRequests: counters.todayRequests,
        dailyRequestLimit: k.sharedLimits.perUserDailyRequestLimit
      };
    });

  return {
    caller: {
      uid: actor.uid,
      email: actor.email,
      isOwner: actor.isOwner
    },
    totals: {
      requestsCount,
      charsUsed,
      audioSeconds: Math.round(audioSeconds * 100) / 100,
      clonesCreated,
      srtJobsRun
    },
    byProvider,
    sharedKeyQuotas,
    recentLogs: visibleLogs.slice(0, 40).map(({ actorSessionId: _sid, ...rest }) => rest)
  };
}
