import fs from 'fs';
import path from 'path';
import type { VoiceLabImportableAudioItem } from '../types/productionStudio.ts';
import {
  type CallerActorContext,
  getExternalAudioDir,
  getExternalGenerationIfOwned,
  listExternalHistoryForActor
} from './externalStudioStore.ts';
import { resolveVoiceLabStoragePaths } from './storagePaths.ts';

const SAFE_ID_REGEX = /^[a-zA-Z0-9._-]+$/;

interface RawVoiceLabGeneratedHistoryEntry {
  jobId?: string;
  ownerUid?: string | null;
  owner_user_id?: string | null;
  ownerSessionId?: string | null;
  createdAtMs?: number;
  expiresAtMs?: number;
  spokenTextPreview?: string;
  result?: {
    jobId?: string;
    wavUrl?: string;
    engine?: string;
    engineUsed?: string;
    language?: string;
    voiceName?: string;
    characterVoiceName?: string;
    durationSec?: number;
    createdAt?: string;
    createdAtMs?: number;
  };
}

export class VoiceLabAdapterError extends Error {
  statusCode: number;
  code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

function isVoiceLabEntryOwnedByActor(
  entry: RawVoiceLabGeneratedHistoryEntry,
  actor: CallerActorContext
): boolean {
  const uid = entry.ownerUid || entry.owner_user_id || null;
  if (uid) {
    return Boolean(actor.uid && actor.uid === uid);
  }
  if (!actor.uid && actor.sessionId && entry.ownerSessionId) {
    return entry.ownerSessionId === actor.sessionId;
  }
  return false;
}

function resolveSafeChild(baseDir: string, filename: string): string | null {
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

function loadRawVoiceLabGeneratedHistory(): RawVoiceLabGeneratedHistoryEntry[] {
  try {
    const indexPath = resolveVoiceLabStoragePaths().generatedHistoryIndexFile;
    if (!fs.existsSync(indexPath)) return [];
    const raw = fs.readFileSync(indexPath, 'utf8');
    if (!raw.trim()) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as RawVoiceLabGeneratedHistoryEntry[]) : [];
  } catch {
    return [];
  }
}

export function extractWavDurationSeconds(buffer: Buffer): number | undefined {
  try {
    if (
      buffer.length >= 44 &&
      buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buffer.subarray(8, 12).toString('ascii') === 'WAVE'
    ) {
      let offset = 12;
      let byteRate = 0;
      let dataSize = 0;
      while (offset + 8 <= buffer.length) {
        const chunkId = buffer.subarray(offset, offset + 4).toString('ascii');
        const chunkSize = buffer.readUInt32LE(offset + 4);
        if (chunkId === 'fmt ' && offset + 24 <= buffer.length) {
          byteRate = buffer.readUInt32LE(offset + 16);
        } else if (chunkId === 'data') {
          dataSize = chunkSize;
          break;
        }
        offset += 8 + chunkSize + (chunkSize % 2);
      }
      if (byteRate > 0 && dataSize > 0) {
        return Number((dataSize / byteRate).toFixed(2));
      }
    }
  } catch {
    // Fallback below
  }
  return undefined;
}

export function listImportableVoiceLabAudioForActor(
  actor: CallerActorContext
): VoiceLabImportableAudioItem[] {
  const items: VoiceLabImportableAudioItem[] = [];
  const storage = resolveVoiceLabStoragePaths();
  const nowMs = Date.now();

  // 1. Built-in VoiceLab TTS & Cloning history (CosyVoice3, FOYSAL BANGLA, OpenVoice V2, XTTS-v2)
  const rawHistory = loadRawVoiceLabGeneratedHistory();
  for (const entry of rawHistory) {
    if (!isVoiceLabEntryOwnedByActor(entry, actor)) continue;
    if (entry.expiresAtMs && entry.expiresAtMs < nowMs) continue;
    const jobId = String(entry.jobId || entry.result?.jobId || '').trim();
    const wavUrl = String(entry.result?.wavUrl || '').trim();
    if (!jobId || !wavUrl.startsWith('/api/audio/generated/')) continue;
    const filename = path.basename(wavUrl.split('?')[0]);
    const filePath = resolveSafeChild(storage.generatedDir, filename);
    if (!filePath || !fs.existsSync(filePath)) continue;

    let sizeBytes = 0;
    try {
      sizeBytes = fs.statSync(filePath).size;
    } catch {
      continue;
    }

    const isMp3 = filename.toLowerCase().endsWith('.mp3');
    items.push({
      id: jobId,
      sourceType: 'voicelab-tts',
      title: entry.spokenTextPreview?.trim() || `VoiceLab TTS (${jobId})`,
      voiceName:
        entry.result?.characterVoiceName ||
        entry.result?.voiceName ||
        entry.result?.engineUsed ||
        'VoiceLab Character Voice',
      engineLabel: entry.result?.engineUsed || entry.result?.engine || 'CosyVoice3 / VoiceLab',
      language: entry.result?.language || 'bn',
      mimeType: isMp3 ? 'audio/mpeg' : 'audio/wav',
      durationSec: entry.result?.durationSec,
      sizeBytes,
      createdAt:
        entry.result?.createdAt ||
        (entry.createdAtMs ? new Date(entry.createdAtMs).toISOString() : new Date().toISOString()),
      previewUrl: wavUrl
    });
  }

  // 2. External Voice Studio history (strictly owned by caller)
  const extHistory = listExternalHistoryForActor(actor);
  const extAudioDir = getExternalAudioDir();
  for (const rec of extHistory) {
    const wavPath = resolveSafeChild(extAudioDir, `${rec.generationId}.wav`);
    const mp3Path = resolveSafeChild(extAudioDir, `${rec.generationId}.mp3`);
    const useWav = Boolean(wavPath && fs.existsSync(wavPath));
    const useMp3 = !useWav && Boolean(mp3Path && fs.existsSync(mp3Path));
    const filePath = useWav ? wavPath : useMp3 ? mp3Path : null;
    if (!filePath) continue;
    const ext = useMp3 ? 'mp3' : 'wav';
    let sizeBytes = 0;
    try {
      sizeBytes = fs.statSync(filePath).size;
    } catch {
      continue;
    }
    items.push({
      id: rec.generationId,
      sourceType: 'external-voice-studio',
      title: rec.textPreview?.trim() || `${rec.providerName} (${rec.voiceName})`,
      voiceName: rec.voiceName || rec.providerName,
      engineLabel: rec.providerName,
      language: rec.languageCode || 'bn',
      mimeType: ext === 'mp3' ? 'audio/mpeg' : 'audio/wav',
      durationSec: rec.durationSeconds,
      sizeBytes,
      createdAt: rec.createdAt,
      previewUrl: ext === 'mp3' ? rec.mp3Url || rec.wavUrl : rec.wavUrl || rec.mp3Url
    });
  }

  return items.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
}

export async function resolveOwnedVoiceLabAudioBuffer(
  actor: CallerActorContext,
  params: {
    sourceId: string;
    sourceType: 'voicelab-tts' | 'external-voice-studio';
  }
): Promise<{
  buffer: Buffer;
  mimeType: string;
  ext: '.wav' | '.mp3';
  title: string;
  voiceName: string;
  engineLabel: string;
  durationSec?: number;
}> {
  const cleanId = String(params.sourceId || '').trim();
  if (!cleanId || !SAFE_ID_REGEX.test(cleanId)) {
    throw new VoiceLabAdapterError(400, 'INVALID_SOURCE_AUDIO_ID', 'Invalid VoiceLab audio ID.');
  }

  if (params.sourceType === 'external-voice-studio') {
    const rec = getExternalGenerationIfOwned(actor, cleanId);
    if (!rec) {
      // Check if record exists for another user to return 403 instead of leaking details
      const extDir = getExternalAudioDir();
      const wavExists = Boolean(resolveSafeChild(extDir, `${cleanId}.wav`) && fs.existsSync(resolveSafeChild(extDir, `${cleanId}.wav`)!));
      const mp3Exists = Boolean(resolveSafeChild(extDir, `${cleanId}.mp3`) && fs.existsSync(resolveSafeChild(extDir, `${cleanId}.mp3`)!));
      if (wavExists || mp3Exists) {
        throw new VoiceLabAdapterError(
          403,
          'VOICELAB_AUDIO_FORBIDDEN',
          'Access denied: You do not own this External Voice Studio audio clip.'
        );
      }
      throw new VoiceLabAdapterError(
        404,
        'VOICELAB_AUDIO_NOT_FOUND',
        'External Voice Studio audio clip not found.'
      );
    }
    const extDir = getExternalAudioDir();
    const wavPath = resolveSafeChild(extDir, `${rec.generationId}.wav`);
    const mp3Path = resolveSafeChild(extDir, `${rec.generationId}.mp3`);
    const useWav = Boolean(wavPath && fs.existsSync(wavPath));
    const useMp3 = !useWav && Boolean(mp3Path && fs.existsSync(mp3Path));
    const filePath = useWav ? wavPath : useMp3 ? mp3Path : null;
    if (!filePath) {
      throw new VoiceLabAdapterError(404, 'AUDIO_FILE_MISSING', 'Audio file is missing on disk.');
    }
    const ext = useMp3 ? 'mp3' : 'wav';
    const buffer = await fs.promises.readFile(filePath);
    return {
      buffer,
      mimeType: ext === 'mp3' ? 'audio/mpeg' : 'audio/wav',
      ext: ext === 'mp3' ? '.mp3' : '.wav',
      title: rec.textPreview || `${rec.providerName} ${rec.voiceName}`,
      voiceName: rec.voiceName || rec.providerName,
      engineLabel: rec.providerName,
      durationSec: rec.durationSeconds || extractWavDurationSeconds(buffer)
    };
  }

  // Built-in VoiceLab TTS / Cloning audio
  const rawHistory = loadRawVoiceLabGeneratedHistory();
  const match = rawHistory.find(
    (e) => String(e.jobId || e.result?.jobId || '').trim() === cleanId
  );
  if (!match) {
    throw new VoiceLabAdapterError(
      404,
      'VOICELAB_AUDIO_NOT_FOUND',
      'VoiceLab TTS audio entry not found or expired.'
    );
  }
  if (!isVoiceLabEntryOwnedByActor(match, actor)) {
    throw new VoiceLabAdapterError(
      403,
      'VOICELAB_AUDIO_FORBIDDEN',
      'Access denied: You do not own this VoiceLab TTS audio output.'
    );
  }

  const wavUrl = String(match.result?.wavUrl || '').trim();
  if (!wavUrl.startsWith('/api/audio/generated/')) {
    throw new VoiceLabAdapterError(400, 'INVALID_AUDIO_SOURCE', 'Unsupported VoiceLab audio path.');
  }
  const filename = path.basename(wavUrl.split('?')[0]);
  const filePath = resolveSafeChild(resolveVoiceLabStoragePaths().generatedDir, filename);
  if (!filePath || !fs.existsSync(filePath)) {
    throw new VoiceLabAdapterError(
      404,
      'AUDIO_FILE_MISSING',
      'Generated VoiceLab audio file is no longer available on disk.'
    );
  }
  const buffer = await fs.promises.readFile(filePath);
  const isMp3 = filename.toLowerCase().endsWith('.mp3');
  return {
    buffer,
    mimeType: isMp3 ? 'audio/mpeg' : 'audio/wav',
    ext: isMp3 ? '.mp3' : '.wav',
    title: match.spokenTextPreview || `VoiceLab TTS (${cleanId})`,
    voiceName:
      match.result?.characterVoiceName ||
      match.result?.voiceName ||
      match.result?.engineUsed ||
      'VoiceLab Character Voice',
    engineLabel: match.result?.engineUsed || match.result?.engine || 'VoiceLab TTS',
    durationSec: match.result?.durationSec || extractWavDurationSeconds(buffer)
  };
}
