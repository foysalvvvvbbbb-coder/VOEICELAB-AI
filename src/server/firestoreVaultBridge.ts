import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import type { CloningLanguageCode, SavedVoiceProfile, SavedVoiceSourceType } from '../types/voicelab.ts';

const execFileAsync = promisify(execFile);

const MAX_CHUNK_BYTES = 380 * 1024; // 380 KB raw FLAC binary per Firestore doc (well below 512 KB rule cap & 1 MiB doc cap)
const MAX_CHUNKS_PER_ASSET = 28; // Safely below 32 limit in firestore.rules

interface FirebaseAppletConfig {
  projectId?: string;
  firestoreDatabaseId?: string;
}

function loadFirebaseTarget(): { projectId: string; databaseId: string; docsBaseUrl: string } | null {
  try {
    const cfgPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
    let parsed: FirebaseAppletConfig | null = null;
    if (fs.existsSync(cfgPath)) {
      parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as FirebaseAppletConfig;
    }
    const projectId = String(
      parsed?.projectId ||
        process.env.FIREBASE_PROJECT_ID ||
        process.env.VITE_FIREBASE_PROJECT_ID ||
        ''
    ).trim();
    if (!projectId) return null;
    const databaseId =
      String(
        parsed?.firestoreDatabaseId ||
          process.env.FIREBASE_DATABASE_ID ||
          process.env.VITE_FIREBASE_DATABASE_ID ||
          process.env.VITE_FIRESTORE_DATABASE_ID ||
          '(default)'
      ).trim() || '(default)';
    const docsBaseUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
      projectId
    )}/databases/${encodeURIComponent(databaseId)}/documents`;
    return { projectId, databaseId, docsBaseUrl };
  } catch {
    return null;
  }
}

let cachedFirebaseTarget: { projectId: string; databaseId: string; docsBaseUrl: string } | null = null;

function getFirebaseTarget(): { projectId: string; databaseId: string; docsBaseUrl: string } | null {
  if (cachedFirebaseTarget) return cachedFirebaseTarget;
  cachedFirebaseTarget = loadFirebaseTarget();
  return cachedFirebaseTarget;
}

export function extractBearerTokenFromAuthHeader(authHeader: string | undefined): string | null {
  const raw = String(authHeader || '').trim();
  if (!raw.toLowerCase().startsWith('bearer ')) return null;
  const tok = raw.slice(7).trim();
  return tok.length >= 32 ? tok : null;
}

function docResourceName(relativePath: string): string {
  const target = getFirebaseTarget();
  if (!target) {
    throw new Error('Firebase configuration unavailable.');
  }
  const cleanRel = relativePath.replace(/^\/+/, '');
  return `projects/${target.projectId}/databases/${target.databaseId}/documents/${cleanRel}`;
}

function decodeFsValue(val: any): any {
  if (!val || typeof val !== 'object') return undefined;
  if ('stringValue' in val) return String(val.stringValue);
  if ('integerValue' in val) return Number(val.integerValue);
  if ('doubleValue' in val) return Number(val.doubleValue);
  if ('booleanValue' in val) return Boolean(val.booleanValue);
  if ('timestampValue' in val) return String(val.timestampValue);
  if ('bytesValue' in val) {
    return Buffer.from(String(val.bytesValue || ''), 'base64');
  }
  if ('nullValue' in val) return null;
  return undefined;
}

function decodeFsDocument(doc: any): Record<string, any> | null {
  if (!doc || typeof doc !== 'object' || !doc.fields) return null;
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(doc.fields)) {
    out[k] = decodeFsValue(v);
  }
  if (typeof doc.name === 'string') {
    out.__docId = path.posix.basename(doc.name);
  }
  return out;
}

function mapDecodedProfile(raw: Record<string, any>): SavedVoiceProfile | null {
  const voiceId = String(raw.voiceId || raw.__docId || '').trim();
  const ownerUid = String(raw.ownerUid || '').trim();
  const language = String(raw.language || '').trim() as CloningLanguageCode;
  if (!voiceId || !ownerUid || !['bn', 'hi', 'en'].includes(language)) return null;

  const nowIso = new Date().toISOString();
  const rawVis = String(raw.visibility || '').trim();
  const isFoysalDefault = voiceId === 'vp_bn_1794905577684_a81f8b';
  const visibility: 'PRIVATE_USER_VOICE' | 'PUBLIC_CHARACTER_VOICE' =
    rawVis === 'PUBLIC_CHARACTER_VOICE' || isFoysalDefault
      ? 'PUBLIC_CHARACTER_VOICE'
      : 'PRIVATE_USER_VOICE';
  const createdAt = String(raw.createdAt || nowIso);

  const refSha = String(raw.speakerConditioningSha256 || '');
  const promptSha = String(raw.promptConditioningSha256 || '');
  let refTranscript = String(raw.referenceTranscript || '');
  if (
    refSha === 'ebacbb359845f8a4b4cd6486f452dff1a084634901a74f51466880872fa5ec7f' &&
    (!refTranscript.trim() || refTranscript.includes('একপাশে পানি'))
  ) {
    refTranscript =
      'আমাদের দেশে প্রতিটা পরিবারে অন্তত একজন মানুষ থাকেন, যিনি এমবিবিএস না পইড়াও দেশের সব ডাক্তারের চেয়ে বেশি জানেন। তার একমাত্র রেফারেন্স হইলো তার কোনো এক ভাইরা বা তার';
  }

  return {
    voiceId,
    resource_id: voiceId,
    ownerUid,
    owner_user_id: ownerUid,
    ownerEmail: String(raw.ownerEmail || ''),
    visibility,
    isPublicCharacter: visibility === 'PUBLIC_CHARACTER_VOICE',
    name: String(raw.name || 'Saved Voice'),
    language,
    languageName: String(raw.languageName || language),
    conditioningMethod: String(raw.conditioningMethod || 'zero-shot-canonical-wav-v1'),
    modelCheckpoint: String(raw.modelCheckpoint || 'Mode 2 Zero-Shot Neural'),
    speakerConditioningSha256: refSha,
    promptConditioningSha256: promptSha,
    referenceTranscript: refTranscript,
    referenceDurationSec: Number(raw.referenceDurationSec) || 1,
    promptDurationSec: Number(raw.promptDurationSec) || 1,
    fundamentalFreqHz: Number(raw.fundamentalFreqHz) || 0,
    pitchMinHz: Number(raw.pitchMinHz) || 0,
    pitchMaxHz: Number(raw.pitchMaxHz) || 0,
    spectralWarmthRatio: Number(raw.spectralWarmthRatio) || 0,
    estimatedSnrDb: Number(raw.estimatedSnrDb) || 0,
    qualityGrade: (raw.qualityGrade as SavedVoiceProfile['qualityGrade']) || 'Good',
    sourceType: (raw.sourceType as SavedVoiceSourceType) || 'reference_upload',
    sourceFileName: String(raw.sourceFileName || `${voiceId}.wav`),
    storageKey: String(raw.storageKey || `${ownerUid}/${voiceId}`),
    consentConfirmed: Boolean(raw.consentConfirmed),
    usageCount: Math.max(0, Math.round(Number(raw.usageCount) || 0)),
    hasConditioningAudio: true,
    lastUsedAt: String(raw.lastUsedAt || nowIso),
    created_at: createdAt,
    createdAt,
    updatedAt: String(raw.updatedAt || nowIso)
  };
}

async function firestoreFetchJson(
  url: string,
  bearerToken: string,
  init: RequestInit = {}
): Promise<any> {
  const resp = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${bearerToken}`,
      'Content-Type': 'application/json',
      ...(init.headers || {})
    },
    signal: AbortSignal.timeout(25_000)
  });
  const text = await resp.text();
  let parsed: any = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  if (!resp.ok) {
    const errMsg =
      parsed?.error?.message ||
      parsed?.[0]?.error?.message ||
      text ||
      `Firestore REST HTTP ${resp.status}`;
    const err = new Error(errMsg) as Error & { httpStatus?: number };
    err.httpStatus = resp.status;
    throw err;
  }
  return parsed;
}

async function commitWritesInBatches(
  bearerToken: string,
  writes: any[],
  batchSize = 6
): Promise<void> {
  const target = getFirebaseTarget();
  if (!target || writes.length === 0) return;
  const commitUrl = `${target.docsBaseUrl}:commit`;
  for (let i = 0; i < writes.length; i += batchSize) {
    const slice = writes.slice(i, i + batchSize);
    await firestoreFetchJson(commitUrl, bearerToken, {
      method: 'POST',
      body: JSON.stringify({ writes: slice })
    });
  }
}

async function encodeCanonicalFlacFromWav(
  wavPath: string,
  flacPath: string,
  maxSeconds?: number
): Promise<Buffer> {
  const args = ['-y', '-i', wavPath];
  if (maxSeconds && maxSeconds > 0) {
    args.push('-t', String(maxSeconds));
  }
  args.push('-ar', '24000', '-ac', '1', '-c:a', 'flac', '-compression_level', '8', flacPath);
  await execFileAsync('ffmpeg', args, { timeout: 25_000 });
  return fs.promises.readFile(flacPath);
}

function buildProfileDocumentFields(profile: SavedVoiceProfile): Record<string, any> {
  const refDur = Math.max(0.1, Math.min(1800, Number(profile.referenceDurationSec) || 1));
  const promptDur = Math.max(0.1, Math.min(60, Number(profile.promptDurationSec) || 1));
  const allowedGrades = ['Studio Grade', 'Good', 'Acceptable (Noisy)', 'Poor / Corrupted'];
  const qualityGrade = allowedGrades.includes(profile.qualityGrade) ? profile.qualityGrade : 'Good';
  const allowedSources = ['cloned_output', 'reference_upload', 'microphone', 'studio_sample'];
  const sourceType = allowedSources.includes(profile.sourceType)
    ? profile.sourceType
    : 'reference_upload';

  const visibility =
    profile.visibility === 'PUBLIC_CHARACTER_VOICE'
      ? 'PUBLIC_CHARACTER_VOICE'
      : 'PRIVATE_USER_VOICE';

  return {
    voiceId: { stringValue: String(profile.voiceId).slice(0, 128) },
    ownerUid: { stringValue: String(profile.ownerUid).slice(0, 128) },
    ownerEmail: { stringValue: String(profile.ownerEmail).slice(0, 254) },
    name: { stringValue: (String(profile.name || 'Saved Voice').trim() || 'Saved Voice').slice(0, 80) },
    language: { stringValue: profile.language },
    languageName: { stringValue: (String(profile.languageName || profile.language).trim() || 'Voice').slice(0, 64) },
    visibility: { stringValue: visibility },
    conditioningMethod: {
      stringValue: (String(profile.conditioningMethod || 'zero-shot-canonical-wav-v1').trim() || 'zero-shot-canonical-wav-v1').slice(0, 80)
    },
    modelCheckpoint: {
      stringValue: (String(profile.modelCheckpoint || 'Mode 2 Zero-Shot Neural').trim() || 'Mode 2 Zero-Shot Neural').slice(0, 160)
    },
    speakerConditioningSha256: { stringValue: profile.speakerConditioningSha256 },
    promptConditioningSha256: { stringValue: profile.promptConditioningSha256 },
    referenceTranscript: { stringValue: String(profile.referenceTranscript || '').slice(0, 1000) },
    referenceDurationSec: { doubleValue: refDur },
    promptDurationSec: { doubleValue: promptDur },
    fundamentalFreqHz: { doubleValue: Math.max(0, Math.min(1000, Number(profile.fundamentalFreqHz) || 0)) },
    pitchMinHz: { doubleValue: Math.max(0, Math.min(1000, Number(profile.pitchMinHz) || 0)) },
    pitchMaxHz: { doubleValue: Math.max(0, Math.min(2000, Number(profile.pitchMaxHz) || 0)) },
    spectralWarmthRatio: { doubleValue: Math.max(0, Math.min(1000, Number(profile.spectralWarmthRatio) || 0)) },
    estimatedSnrDb: { doubleValue: Math.max(-100, Math.min(200, Number(profile.estimatedSnrDb) || 0)) },
    qualityGrade: { stringValue: qualityGrade },
    sourceType: { stringValue: sourceType },
    sourceFileName: {
      stringValue: (String(profile.sourceFileName || `${profile.voiceId}.wav`).trim() || `${profile.voiceId}.wav`).slice(0, 160)
    },
    storageKey: {
      stringValue: String(profile.storageKey || `${profile.ownerUid}/${profile.voiceId}`).slice(0, 200)
    },
    consentConfirmed: { booleanValue: true },
    usageCount: { integerValue: '0' }
  };
}

function buildConditioningChunkWrites(params: {
  voiceId: string;
  ownerUid: string;
  assetKind: 'prompt_flac' | 'ref_flac';
  flacBytes: Buffer;
  targetWavSha256: string;
}): any[] {
  const assetSha256 = crypto.createHash('sha256').update(params.flacBytes).digest('hex');
  const slices: Buffer[] = [];
  for (let offset = 0; offset < params.flacBytes.length; offset += MAX_CHUNK_BYTES) {
    slices.push(params.flacBytes.subarray(offset, offset + MAX_CHUNK_BYTES));
  }
  if (slices.length === 0 || slices.length > MAX_CHUNKS_PER_ASSET) {
    throw new Error(
      `Conditioning audio ${params.assetKind} produced invalid chunk count (${slices.length}).`
    );
  }

  const prefix = params.assetKind === 'prompt_flac' ? 'prompt' : 'ref';
  const totalChunks = slices.length;

  return slices.map((slice, idx) => {
    const chunkId = `${prefix}_${String(idx).padStart(3, '0')}`;
    return {
      update: {
        name: docResourceName(`savedVoices/${params.voiceId}/conditioningChunks/${chunkId}`),
        fields: {
          chunkId: { stringValue: chunkId },
          voiceId: { stringValue: params.voiceId },
          ownerUid: { stringValue: params.ownerUid },
          assetKind: { stringValue: params.assetKind },
          codec: { stringValue: 'flac' },
          chunkIndex: { integerValue: String(idx) },
          totalChunks: { integerValue: String(totalChunks) },
          assetSha256: { stringValue: assetSha256 },
          targetWavSha256: { stringValue: params.targetWavSha256 },
          payload: { bytesValue: slice.toString('base64') }
        }
      },
      updateTransforms: [{ fieldPath: 'createdAt', setToServerValue: 'REQUEST_TIME' }]
    };
  });
}

export async function persistSavedVoiceAndAudioToFirestore(params: {
  bearerToken: string | null;
  profile: SavedVoiceProfile;
  refWavPath: string;
  promptWavPath: string;
  vaultDir: string;
  replaceExisting?: boolean;
}): Promise<{ synced: boolean; uploadedChunks: number; error?: string }> {
  const target = getFirebaseTarget();
  if (!target || !params.bearerToken) {
    return { synced: false, uploadedChunks: 0, error: 'Missing Firebase config or user token.' };
  }

  try {
    const promptFlacPath = path.join(params.vaultDir, 'prompt_5s.flac');
    const refFlacPath = path.join(params.vaultDir, 'reference.flac');

    const promptFlacBytes = await encodeCanonicalFlacFromWav(params.promptWavPath, promptFlacPath);
    let refFlacBytes = await encodeCanonicalFlacFromWav(params.refWavPath, refFlacPath);
    // If a full uploaded reference exceeds ~10.5 MB FLAC (very long recording), keep first 60s lossless for cloud vault
    if (refFlacBytes.length > MAX_CHUNK_BYTES * MAX_CHUNKS_PER_ASSET) {
      refFlacBytes = await encodeCanonicalFlacFromWav(params.refWavPath, refFlacPath, 60);
    }

    // Ensure parent profile doc exists FIRST (required by firestore.rules Master Gate on subcollection create)
    const profileUrl = `${target.docsBaseUrl}/savedVoices/${encodeURIComponent(params.profile.voiceId)}`;
    let parentExists = false;
    try {
      await firestoreFetchJson(profileUrl, params.bearerToken, { method: 'GET' });
      parentExists = true;
    } catch (err: any) {
      if (err?.httpStatus !== 404) {
        throw err;
      }
    }

    if (!parentExists) {
      await commitWritesInBatches(params.bearerToken, [
        {
          update: {
            name: docResourceName(`savedVoices/${params.profile.voiceId}`),
            fields: buildProfileDocumentFields(params.profile)
          },
          currentDocument: { exists: false },
          updateTransforms: [
            { fieldPath: 'createdAt', setToServerValue: 'REQUEST_TIME' },
            { fieldPath: 'updatedAt', setToServerValue: 'REQUEST_TIME' },
            { fieldPath: 'lastUsedAt', setToServerValue: 'REQUEST_TIME' }
          ]
        }
      ]);
    } else if (params.replaceExisting) {
      const fullFields = buildProfileDocumentFields(params.profile);
      const restoreFieldKeys = [
        'speakerConditioningSha256',
        'promptConditioningSha256',
        'referenceDurationSec',
        'promptDurationSec',
        'fundamentalFreqHz',
        'pitchMinHz',
        'pitchMaxHz',
        'spectralWarmthRatio',
        'estimatedSnrDb',
        'qualityGrade'
      ] as const;
      const restoreFields: Record<string, any> = {};
      for (const k of restoreFieldKeys) {
        restoreFields[k] = fullFields[k];
      }
      await commitWritesInBatches(params.bearerToken, [
        {
          update: {
            name: docResourceName(`savedVoices/${params.profile.voiceId}`),
            fields: restoreFields
          },
          updateMask: { fieldPaths: [...restoreFieldKeys, 'updatedAt'] },
          currentDocument: { exists: true },
          updateTransforms: [{ fieldPath: 'updatedAt', setToServerValue: 'REQUEST_TIME' }]
        }
      ]);
    }

    // Check which chunks already exist so backfills/retries are idempotent, or delete stale chunks on restore
    const existingChunks = await queryVoiceConditioningChunks(
      params.bearerToken,
      params.profile.voiceId,
      params.profile.ownerUid
    ).catch(() => []);
    if (params.replaceExisting && existingChunks.length > 0) {
      const staleDeletes = existingChunks.map((c) => ({
        delete: docResourceName(`savedVoices/${params.profile.voiceId}/conditioningChunks/${c.chunkId}`)
      }));
      await commitWritesInBatches(params.bearerToken, staleDeletes, 10);
    }
    const existingChunkIds = params.replaceExisting
      ? new Set<string>()
      : new Set(existingChunks.map((c) => c.chunkId));

    const promptWrites = buildConditioningChunkWrites({
      voiceId: params.profile.voiceId,
      ownerUid: params.profile.ownerUid,
      assetKind: 'prompt_flac',
      flacBytes: promptFlacBytes,
      targetWavSha256: params.profile.promptConditioningSha256
    });
    const refWrites = buildConditioningChunkWrites({
      voiceId: params.profile.voiceId,
      ownerUid: params.profile.ownerUid,
      assetKind: 'ref_flac',
      flacBytes: refFlacBytes,
      targetWavSha256: params.profile.speakerConditioningSha256
    });

    const pendingWrites = [...promptWrites, ...refWrites].filter((w) => {
      const cid = String(w?.update?.fields?.chunkId?.stringValue || '');
      return cid && !existingChunkIds.has(cid);
    });

    if (pendingWrites.length > 0) {
      // Subcollection rule only allows create (update: if false), so enforce exists: false on new chunks
      const strictCreateWrites = pendingWrites.map((w) => ({
        ...w,
        currentDocument: { exists: false }
      }));
      await commitWritesInBatches(params.bearerToken, strictCreateWrites, 5);
    }

    return { synced: true, uploadedChunks: pendingWrites.length };
  } catch (err: any) {
    return {
      synced: false,
      uploadedChunks: 0,
      error: err?.message || 'Firestore voice persistence failed.'
    };
  }
}

interface RawConditioningChunk {
  chunkId: string;
  assetKind: 'prompt_flac' | 'ref_flac';
  chunkIndex: number;
  totalChunks: number;
  assetSha256: string;
  targetWavSha256: string;
  payload: Buffer;
}

async function queryVoiceConditioningChunks(
  bearerToken: string,
  voiceId: string,
  ownerUid: string
): Promise<RawConditioningChunk[]> {
  const target = getFirebaseTarget();
  if (!target) return [];
  const queryUrl = `${target.docsBaseUrl}/savedVoices/${encodeURIComponent(voiceId)}:runQuery`;
  const rows = await firestoreFetchJson(queryUrl, bearerToken, {
    method: 'POST',
    body: JSON.stringify({
      structuredQuery: {
        from: [{ collectionId: 'conditioningChunks' }],
        where: {
          fieldFilter: {
            field: { fieldPath: 'ownerUid' },
            op: 'EQUAL',
            value: { stringValue: ownerUid }
          }
        }
      }
    })
  });

  if (!Array.isArray(rows)) return [];
  const out: RawConditioningChunk[] = [];
  for (const row of rows) {
    const decoded = decodeFsDocument(row?.document);
    if (!decoded || !(decoded.payload instanceof Buffer)) continue;
    const assetKind = decoded.assetKind === 'prompt_flac' ? 'prompt_flac' : 'ref_flac';
    out.push({
      chunkId: String(decoded.chunkId || decoded.__docId || ''),
      assetKind,
      chunkIndex: Number(decoded.chunkIndex) || 0,
      totalChunks: Number(decoded.totalChunks) || 1,
      assetSha256: String(decoded.assetSha256 || ''),
      targetWavSha256: String(decoded.targetWavSha256 || ''),
      payload: decoded.payload
    });
  }
  return out;
}

export async function listUserSavedVoicesFromFirestore(
  bearerToken: string | null,
  ownerUid: string
): Promise<SavedVoiceProfile[]> {
  const target = getFirebaseTarget();
  if (!target || !bearerToken || !ownerUid) return [];
  try {
    const queryUrl = `${target.docsBaseUrl}:runQuery`;
    const rows = await firestoreFetchJson(queryUrl, bearerToken, {
      method: 'POST',
      body: JSON.stringify({
        structuredQuery: {
          from: [{ collectionId: 'savedVoices' }],
          where: {
            fieldFilter: {
              field: { fieldPath: 'ownerUid' },
              op: 'EQUAL',
              value: { stringValue: ownerUid }
            }
          }
        }
      })
    });
    if (!Array.isArray(rows)) return [];
    const profiles: SavedVoiceProfile[] = [];
    for (const row of rows) {
      const decoded = decodeFsDocument(row?.document);
      if (!decoded) continue;
      const mapped = mapDecodedProfile(decoded);
      if (mapped && mapped.ownerUid === ownerUid) {
        profiles.push(mapped);
      }
    }
    return profiles;
  } catch (err) {
    console.warn('[VoiceLab FirestoreVault] Failed listing cloud savedVoices:', err);
    return [];
  }
}

export async function fetchSingleSavedVoiceFromFirestore(
  bearerToken: string | null,
  voiceId: string
): Promise<SavedVoiceProfile | null> {
  const target = getFirebaseTarget();
  if (!target || !bearerToken || !voiceId) return null;
  try {
    const url = `${target.docsBaseUrl}/savedVoices/${encodeURIComponent(voiceId)}`;
    const doc = await firestoreFetchJson(url, bearerToken, { method: 'GET' });
    const decoded = decodeFsDocument(doc);
    return decoded ? mapDecodedProfile(decoded) : null;
  } catch {
    return null;
  }
}

export async function checkCloudConditioningExists(
  bearerToken: string | null,
  voiceId: string,
  ownerUid: string
): Promise<boolean> {
  const target = getFirebaseTarget();
  if (!target || !bearerToken || !voiceId || !ownerUid) return false;
  try {
    const queryUrl = `${target.docsBaseUrl}/savedVoices/${encodeURIComponent(voiceId)}:runQuery`;
    const rows = await firestoreFetchJson(queryUrl, bearerToken, {
      method: 'POST',
      body: JSON.stringify({
        structuredQuery: {
          from: [{ collectionId: 'conditioningChunks' }],
          where: {
            fieldFilter: {
              field: { fieldPath: 'ownerUid' },
              op: 'EQUAL',
              value: { stringValue: ownerUid }
            }
          },
          limit: 1
        }
      })
    });
    return Array.isArray(rows) && rows.some((r) => Boolean(r?.document));
  } catch {
    return false;
  }
}

function reassembleFlacChunks(chunks: RawConditioningChunk[], expectedSha?: string): Buffer | null {
  if (chunks.length === 0) return null;
  const sorted = [...chunks].sort((a, b) => a.chunkIndex - b.chunkIndex);
  const totalExpected = sorted[0].totalChunks;
  if (sorted.length < totalExpected) return null;
  const deduped: Buffer[] = [];
  for (let i = 0; i < totalExpected; i++) {
    const match = sorted.find((c) => c.chunkIndex === i);
    if (!match) return null;
    deduped.push(match.payload);
  }
  const combined = Buffer.concat(deduped);
  const actualSha = crypto.createHash('sha256').update(combined).digest('hex');
  const targetSha = sorted[0].assetSha256 || expectedSha;
  if (targetSha && actualSha !== targetSha) {
    throw new Error('Cloud conditioning audio SHA-256 verification failed.');
  }
  return combined;
}

export async function hydrateSavedVoiceFilesFromFirestore(params: {
  bearerToken: string | null;
  voiceId: string;
  ownerUid: string;
  vaultDir: string;
  refWavPath: string;
  promptWavPath: string;
}): Promise<{
  hydrated: boolean;
  profile: SavedVoiceProfile | null;
}> {
  if (!getFirebaseTarget() || !params.bearerToken) {
    return { hydrated: false, profile: null };
  }

  const profile = await fetchSingleSavedVoiceFromFirestore(params.bearerToken, params.voiceId);
  if (!profile || profile.ownerUid !== params.ownerUid) {
    return { hydrated: false, profile: null };
  }

  const chunks = await queryVoiceConditioningChunks(
    params.bearerToken,
    params.voiceId,
    params.ownerUid
  );
  if (chunks.length === 0) {
    return { hydrated: false, profile };
  }

  const promptChunks = chunks.filter((c) => c.assetKind === 'prompt_flac');
  const refChunks = chunks.filter((c) => c.assetKind === 'ref_flac');

  const promptFlac = reassembleFlacChunks(promptChunks);
  const refFlac = reassembleFlacChunks(refChunks);

  if (!promptFlac && !refFlac) {
    return { hydrated: false, profile };
  }

  await fs.promises.mkdir(params.vaultDir, { recursive: true });

  if (promptFlac) {
    const promptFlacPath = path.join(params.vaultDir, 'prompt_5s.flac');
    await fs.promises.writeFile(promptFlacPath, promptFlac);
    await execFileAsync(
      'ffmpeg',
      ['-y', '-i', promptFlacPath, '-ar', '24000', '-ac', '1', '-c:a', 'pcm_s16le', params.promptWavPath],
      { timeout: 20_000 }
    );
  }

  if (refFlac) {
    const refFlacPath = path.join(params.vaultDir, 'reference.flac');
    await fs.promises.writeFile(refFlacPath, refFlac);
    await execFileAsync(
      'ffmpeg',
      ['-y', '-i', refFlacPath, '-ar', '24000', '-ac', '1', '-c:a', 'pcm_s16le', params.refWavPath],
      { timeout: 25_000 }
    );
  } else if (fs.existsSync(params.promptWavPath)) {
    await fs.promises.copyFile(params.promptWavPath, params.refWavPath);
  }

  if (!fs.existsSync(params.promptWavPath) && fs.existsSync(params.refWavPath)) {
    await fs.promises.copyFile(params.refWavPath, params.promptWavPath);
  }

  const ok = fs.existsSync(params.refWavPath) && fs.existsSync(params.promptWavPath);
  return { hydrated: ok, profile };
}

export async function renameSavedVoiceInFirestore(
  bearerToken: string | null,
  voiceId: string,
  nextName: string
): Promise<void> {
  if (!getFirebaseTarget() || !bearerToken) return;
  await commitWritesInBatches(bearerToken, [
    {
      update: {
        name: docResourceName(`savedVoices/${voiceId}`),
        fields: {
          name: { stringValue: nextName.trim().slice(0, 80) }
        }
      },
      updateMask: { fieldPaths: ['name', 'updatedAt'] },
      currentDocument: { exists: true },
      updateTransforms: [{ fieldPath: 'updatedAt', setToServerValue: 'REQUEST_TIME' }]
    }
  ]);
}

export async function incrementSavedVoiceUsageInFirestore(
  bearerToken: string | null,
  voiceId: string
): Promise<void> {
  if (!getFirebaseTarget() || !bearerToken) return;
  await commitWritesInBatches(bearerToken, [
    {
      update: {
        name: docResourceName(`savedVoices/${voiceId}`),
        fields: {}
      },
      updateMask: { fieldPaths: ['usageCount', 'lastUsedAt', 'updatedAt'] },
      currentDocument: { exists: true },
      updateTransforms: [
        { fieldPath: 'usageCount', increment: { integerValue: '1' } },
        { fieldPath: 'lastUsedAt', setToServerValue: 'REQUEST_TIME' },
        { fieldPath: 'updatedAt', setToServerValue: 'REQUEST_TIME' }
      ]
    }
  ]).catch(() => {});
}

export async function deleteSavedVoiceFromFirestore(
  bearerToken: string | null,
  voiceId: string,
  ownerUid: string
): Promise<void> {
  if (!getFirebaseTarget() || !bearerToken) return;
  const chunks = await queryVoiceConditioningChunks(bearerToken, voiceId, ownerUid).catch(() => []);
  const deletes: any[] = chunks.map((c) => ({
    delete: docResourceName(`savedVoices/${voiceId}/conditioningChunks/${c.chunkId}`)
  }));
  deletes.push({
    delete: docResourceName(`savedVoices/${voiceId}`)
  });
  await commitWritesInBatches(bearerToken, deletes, 10).catch((err) => {
    console.warn('[VoiceLab FirestoreVault] Cloud delete warning:', err);
  });
}
