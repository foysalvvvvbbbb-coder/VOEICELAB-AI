import { execFile } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { promisify } from 'util';
import type {
  ExternalApiKeySummary,
  ExternalCredentialScope,
  ExternalKeyPermissions,
  ExternalProviderId,
  ExternalProviderModelDescriptor,
  ExternalSharedKeyLimits,
  ExternalTtsGenerationRecord,
  ExternalUsageLedgerEntry,
  ExternalUsageSummaryPayload,
  ExternalVoiceItem
} from '../types/externalStudio.ts';
import type { SrtSegment } from '../types/voicelab.ts';
import { ExternalProviderApiError } from './externalProviders/httpSafety.ts';
import { getExternalProviderDescriptor } from './externalProviders/providerCatalog.ts';
import type { DecryptedProviderCredentials } from './externalProviders/types.ts';
import { resolveVoiceLabStoragePaths } from './storagePaths.ts';

const execFileAsync = promisify(execFile);

const SAFE_ID_REGEX = /^[a-zA-Z0-9._-]+$/;

export interface CallerActorContext {
  uid: string | null;
  email: string | null;
  isOwner: boolean;
  sessionId: string | null;
}

interface EncryptedCredentialEnvelope {
  ivHex: string;
  tagHex: string;
  ciphertextHex: string;
}

interface StoredApiKeyRecord {
  keyId: string;
  providerId: ExternalProviderId;
  scope: ExternalCredentialScope;
  label: string;
  maskedHint: string;
  hasSecondaryFields: boolean;
  ownerUid: string | null;
  ownerSessionId: string | null;
  ownerEmail: string | null;
  isActive: boolean;
  isRevoked: boolean;
  permissions: ExternalKeyPermissions;
  sharedLimits: ExternalSharedKeyLimits;
  encryptedPayload: EncryptedCredentialEnvelope;
  lastTestedAt: string | null;
  lastTestOk: boolean | null;
  lastTestMessage: string | null;
  remotePlanSummary: string | null;
  remoteQuotaRemaining: number | null;
  remoteQuotaLimit: number | null;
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

interface ExternalStudioPaths {
  rootDir: string;
  audioDir: string;
  uploadsDir: string;
  masterKeyFile: string;
  keysFile: string;
  historyFile: string;
  usageFile: string;
  voiceCacheFile: string;
}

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
    voiceCacheFile: path.join(rootDir, 'voices_cache.json')
  };
}

let cachedMasterKey: Buffer | null = null;

function resolveEncryptionMasterKey(): Buffer {
  if (cachedMasterKey) return cachedMasterKey;

  const envKey = String(process.env.EXTERNAL_STUDIO_MASTER_KEY || '').trim();
  if (envKey && !/^(REPLACE_|MY_|YOUR_)/i.test(envKey) && envKey.length >= 16) {
    cachedMasterKey = crypto.createHash('sha256').update(envKey, 'utf8').digest();
    return cachedMasterKey;
  }

  const paths = getExternalStudioPaths();
  try {
    if (fs.existsSync(paths.masterKeyFile)) {
      const hex = fs.readFileSync(paths.masterKeyFile, 'utf8').trim();
      if (/^[a-f0-9]{64}$/i.test(hex)) {
        cachedMasterKey = Buffer.from(hex, 'hex');
        return cachedMasterKey;
      }
    }
  } catch {
    // Fall through to generate a durable key
  }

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

function decryptCredentials(
  envelope: EncryptedCredentialEnvelope,
  aadContext: string
): DecryptedProviderCredentials {
  const masterKey = resolveEncryptionMasterKey();
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    masterKey,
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
  try {
    if (!fs.existsSync(filePath)) return [];
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

let writeQueue: Promise<void> = Promise.resolve();

function enqueueAtomicWrite(filePath: string, data: unknown): Promise<void> {
  writeQueue = writeQueue.then(async () => {
    const tmp = `${filePath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    await fs.promises.writeFile(tmp, JSON.stringify(data, null, 2), 'utf8');
    await fs.promises.rename(tmp, filePath);
  });
  return writeQueue;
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

function getActorKey(actor: CallerActorContext): string {
  if (actor.uid) return `uid:${actor.uid}`;
  if (actor.sessionId) return `sid:${actor.sessionId}`;
  return 'anon';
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

type StoredUsageLog = ExternalUsageLedgerEntry & { actorSessionId: string | null };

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
  record: StoredApiKeyRecord,
  usageLogs: StoredUsageLog[],
  actor: CallerActorContext
): ExternalApiKeySummary {
  const counters = computeCallerUsageCounters(usageLogs, record.keyId, actor);
  const isMine = isOwnedByActor(record.ownerUid, record.ownerSessionId, actor);
  return {
    keyId: record.keyId,
    providerId: record.providerId,
    scope: record.scope,
    label: record.label,
    maskedHint: record.scope === 'shared' && !actor.isOwner ? 'admin-shared-key' : record.maskedHint,
    hasSecondaryFields: record.hasSecondaryFields,
    ownerUid: actor.isOwner || isMine ? record.ownerUid : null,
    ownerEmail: actor.isOwner || isMine ? record.ownerEmail : null,
    isCallerOwned: isMine,
    isActive: record.isActive,
    isRevoked: record.isRevoked,
    permissions: record.permissions,
    sharedLimits: record.sharedLimits,
    lastTestedAt: record.lastTestedAt,
    lastTestOk: record.lastTestOk,
    lastTestMessage: record.lastTestMessage,
    remotePlanSummary: record.remotePlanSummary,
    remoteQuotaRemaining: record.remoteQuotaRemaining,
    remoteQuotaLimit: record.remoteQuotaLimit,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    callerUsageTodayChars: counters.todayChars,
    callerUsageMonthChars: counters.monthChars,
    callerUsageTodayRequests: counters.todayRequests
  };
}

export function listKeysForActor(
  actor: CallerActorContext,
  providerId?: ExternalProviderId
): ExternalApiKeySummary[] {
  const paths = getExternalStudioPaths();
  const keys = readJsonArraySync<StoredApiKeyRecord>(paths.keysFile);
  const usageLogs = readJsonArraySync<StoredUsageLog>(paths.usageFile);

  return keys
    .filter((k) => (!providerId || k.providerId === providerId) && canActorAccessKey(k, actor))
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
    .map((k) => toSafeKeySummary(k, usageLogs, actor));
}

export async function createExternalApiKey(params: {
  actor: CallerActorContext;
  providerId: ExternalProviderId;
  scope: ExternalCredentialScope;
  label: string;
  credentials: DecryptedProviderCredentials;
  permissions?: Partial<ExternalKeyPermissions>;
  sharedLimits?: Partial<ExternalSharedKeyLimits>;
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

  const keyId = `ek_${providerId}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const aad = `${keyId}:${providerId}:${scope}`;
  const encryptedPayload = encryptCredentials(sanitizedCreds, aad);
  const nowIso = new Date().toISOString();

  const primarySecret = sanitizedCreds.apiKey || sanitizedCreds.accessKeyId || '';
  const record: StoredApiKeyRecord = {
    keyId,
    providerId,
    scope,
    label: (label || `${descriptor.name} Key`).trim().slice(0, 80),
    maskedHint: maskSecretValue(primarySecret),
    hasSecondaryFields: Boolean(
      sanitizedCreds.userId || sanitizedCreds.region || sanitizedCreds.secretAccessKey
    ),
    ownerUid: actor.uid,
    ownerSessionId: actor.uid ? null : actor.sessionId,
    ownerEmail: actor.email,
    isActive: true,
    isRevoked: false,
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
    encryptedPayload,
    lastTestedAt: null,
    lastTestOk: null,
    lastTestMessage: null,
    remotePlanSummary: null,
    remoteQuotaRemaining: null,
    remoteQuotaLimit: null,
    createdAt: nowIso,
    updatedAt: nowIso
  };

  const paths = getExternalStudioPaths();
  const existing = readJsonArraySync<StoredApiKeyRecord>(paths.keysFile);
  existing.unshift(record);
  await enqueueAtomicWrite(paths.keysFile, existing);

  const usageLogs = readJsonArraySync<StoredUsageLog>(paths.usageFile);
  return toSafeKeySummary(record, usageLogs, actor);
}

export async function updateExternalKeyConfig(params: {
  actor: CallerActorContext;
  keyId: string;
  label?: string;
  isActive?: boolean;
  isRevoked?: boolean;
  permissions?: Partial<ExternalKeyPermissions>;
  sharedLimits?: Partial<ExternalSharedKeyLimits>;
}): Promise<ExternalApiKeySummary> {
  const paths = getExternalStudioPaths();
  const keys = readJsonArraySync<StoredApiKeyRecord>(paths.keysFile);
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
  if (typeof params.isActive === 'boolean') {
    target.isActive = params.isActive;
  }
  if (typeof params.isRevoked === 'boolean') {
    target.isRevoked = params.isRevoked;
    if (params.isRevoked) {
      target.isActive = false;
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
  }
): Promise<void> {
  const paths = getExternalStudioPaths();
  const keys = readJsonArraySync<StoredApiKeyRecord>(paths.keysFile);
  const target = keys.find((k) => k.keyId === keyId);
  if (!target) return;
  target.lastTestedAt = new Date().toISOString();
  target.lastTestOk = result.ok;
  target.lastTestMessage = result.message.slice(0, 280);
  if (result.remotePlanSummary !== undefined) target.remotePlanSummary = result.remotePlanSummary;
  if (result.remoteQuotaRemaining !== undefined) target.remoteQuotaRemaining = result.remoteQuotaRemaining;
  if (result.remoteQuotaLimit !== undefined) target.remoteQuotaLimit = result.remoteQuotaLimit;
  target.updatedAt = target.lastTestedAt;
  await enqueueAtomicWrite(paths.keysFile, keys);
}

export async function revokeOrDeleteExternalKey(
  actor: CallerActorContext,
  keyId: string,
  hardDelete = false
): Promise<void> {
  const paths = getExternalStudioPaths();
  const keys = readJsonArraySync<StoredApiKeyRecord>(paths.keysFile);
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

  if (hardDelete) {
    keys.splice(idx, 1);
  } else {
    target.isRevoked = true;
    target.isActive = false;
    target.updatedAt = new Date().toISOString();
  }
  await enqueueAtomicWrite(paths.keysFile, keys);
}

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
  const { actor, providerId, requestedKeyId, operation, plannedChars = 0 } = params;
  const paths = getExternalStudioPaths();
  const keys = readJsonArraySync<StoredApiKeyRecord>(paths.keysFile);
  const usageLogs = readJsonArraySync<StoredUsageLog>(paths.usageFile);

  let selected: StoredApiKeyRecord | undefined;

  if (requestedKeyId && requestedKeyId.trim()) {
    selected = keys.find((k) => k.keyId === requestedKeyId.trim());
    if (!selected || selected.providerId !== providerId) {
      throw new ExternalProviderApiError(
        providerId,
        404,
        'KEY_NOT_FOUND',
        `Selected ${providerId} API key was not found.`
      );
    }
    if (selected.scope === 'personal' && !isOwnedByActor(selected.ownerUid, selected.ownerSessionId, actor)) {
      throw new ExternalProviderApiError(
        providerId,
        403,
        'FORBIDDEN_KEY_ACCESS',
        'Access denied: you cannot use another user’s personal API key.'
      );
    }
    if (selected.scope === 'admin' && !actor.isOwner) {
      throw new ExternalProviderApiError(
        providerId,
        403,
        'FORBIDDEN_ADMIN_KEY',
        'Access denied: admin keys are restricted to workspace administrators.'
      );
    }
    if (selected.scope === 'shared' && !canActorAccessKey(selected, actor)) {
      throw new ExternalProviderApiError(
        providerId,
        selected.isRevoked ? 403 : 403,
        selected.isRevoked ? 'KEY_REVOKED' : 'FORBIDDEN_SHARED_KEY',
        selected.isRevoked
          ? 'This API key has been revoked and can no longer be used.'
          : 'You do not have access permission for this shared API key.'
      );
    }
  } else {
    const personal = keys.find(
      (k) =>
        k.providerId === providerId &&
        k.scope === 'personal' &&
        !k.isRevoked &&
        k.isActive &&
        isOwnedByActor(k.ownerUid, k.ownerSessionId, actor)
    );
    const shared = keys.find(
      (k) =>
        k.providerId === providerId &&
        k.scope === 'shared' &&
        !k.isRevoked &&
        k.isActive &&
        canActorAccessKey(k, actor)
    );
    const admin = actor.isOwner
      ? keys.find((k) => k.providerId === providerId && k.scope === 'admin' && !k.isRevoked && k.isActive)
      : undefined;
    selected = personal || shared || admin;
  }

  if (!selected) {
    throw new ExternalProviderApiError(
      providerId,
      400,
      'NO_ACTIVE_API_KEY',
      `No active API key configured for ${providerId}. Add your personal API key or ask an admin to assign a shared key.`
    );
  }

  if (selected.isRevoked || !selected.isActive) {
    throw new ExternalProviderApiError(
      providerId,
      403,
      'KEY_REVOKED',
      'This API key has been revoked or disabled.'
    );
  }

  if (operation !== 'key_test') {
    if (operation === 'tts' && !selected.permissions.allowTts) {
      throw new ExternalProviderApiError(providerId, 403, 'PERMISSION_DENIED', 'TTS is disabled on this API key.');
    }
    if (operation === 'voice_list' && !selected.permissions.allowVoiceList) {
      throw new ExternalProviderApiError(
        providerId,
        403,
        'PERMISSION_DENIED',
        'Voice library access is disabled on this API key.'
      );
    }
    if ((operation === 'voice_clone' || operation === 'voice_delete') && !selected.permissions.allowVoiceCloning) {
      throw new ExternalProviderApiError(
        providerId,
        403,
        'PERMISSION_DENIED',
        'Voice cloning is not permitted on this shared API key.'
      );
    }
    if (operation === 'stt' && !selected.permissions.allowNativeStt) {
      throw new ExternalProviderApiError(
        providerId,
        403,
        'PERMISSION_DENIED',
        'Native STT is not permitted on this API key (use VoiceLab ASR fallback).'
      );
    }
  }

  // Enforce Shared Key Per-User Quotas (admins bypass user caps if desired, ordinary users strictly enforced)
  if (selected.scope === 'shared' && !actor.isOwner && operation !== 'key_test') {
    const counters = computeCallerUsageCounters(usageLogs, selected.keyId, actor);
    const dailyReqLimit = selected.sharedLimits.perUserDailyRequestLimit;
    const dailyCharLimit = selected.sharedLimits.perUserDailyCharLimit;
    const monthlyCharLimit = selected.sharedLimits.perUserMonthlyCharLimit;

    if (operation !== 'voice_list' && dailyReqLimit > 0 && counters.todayRequests + 1 > dailyReqLimit) {
      throw new ExternalProviderApiError(
        providerId,
        429,
        'SHARED_KEY_QUOTA_EXCEEDED',
        `Daily shared-key request limit (${dailyReqLimit}) reached (${counters.todayRequests} used today).`
      );
    }
    if (plannedChars > 0 && dailyCharLimit > 0 && counters.todayChars + plannedChars > dailyCharLimit) {
      throw new ExternalProviderApiError(
        providerId,
        429,
        'SHARED_KEY_QUOTA_EXCEEDED',
        `Daily shared-key character quota (${dailyCharLimit.toLocaleString()}) exceeded (${counters.todayChars.toLocaleString()} used today, requested ${plannedChars}).`
      );
    }
    if (plannedChars > 0 && monthlyCharLimit > 0 && counters.monthChars + plannedChars > monthlyCharLimit) {
      throw new ExternalProviderApiError(
        providerId,
        429,
        'SHARED_KEY_QUOTA_EXCEEDED',
        `Monthly shared-key character quota (${monthlyCharLimit.toLocaleString()}) exceeded.`
      );
    }
  }

  const aad = `${selected.keyId}:${selected.providerId}:${selected.scope}`;
  const credentials = decryptCredentials(selected.encryptedPayload, aad);
  return { keyRecord: selected, credentials };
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
  keyScope: ExternalCredentialScope;
  operation: ExternalUsageLedgerEntry['operation'];
  charsUsed: number;
  audioSeconds: number;
  modelId?: string;
}): Promise<void> {
  const paths = getExternalStudioPaths();
  const logs = readJsonArraySync<StoredUsageLog>(paths.usageFile);
  const nowMs = Date.now();
  logs.unshift({
    usageId: `eu_${nowMs}_${crypto.randomBytes(3).toString('hex')}`,
    actorUid: params.actor.uid,
    actorSessionId: params.actor.uid ? null : params.actor.sessionId,
    actorEmail: params.actor.email,
    providerId: params.providerId,
    keyId: params.keyId,
    keyScope: params.keyScope,
    operation: params.operation,
    charsUsed: Math.max(0, Math.round(params.charsUsed)),
    audioSeconds: Math.max(0, Math.round(params.audioSeconds * 100) / 100),
    requestsCount: 1,
    modelId: params.modelId,
    createdAt: new Date(nowMs).toISOString(),
    createdAtMs: nowMs
  });
  await enqueueAtomicWrite(paths.usageFile, logs.slice(0, 2000));
}

export function getUsageSummaryForActor(actor: CallerActorContext): ExternalUsageSummaryPayload {
  const paths = getExternalStudioPaths();
  const logs = readJsonArraySync<StoredUsageLog>(paths.usageFile);
  const keys = readJsonArraySync<StoredApiKeyRecord>(paths.keysFile);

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
