import { execFile } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts';
import type {
  ProductionAssetRef,
  ProductionProject,
  ProductionTimelineTrack
} from '../../types/productionStudio.ts';
import type { CloningLanguageCode, SavedVoiceProfile } from '../../types/voicelab.ts';
import {
  type CallerActorContext,
  listKeysForActor,
  resolveAuthorizedKeyAndCredentials
} from '../externalStudioStore.ts';
import { getExternalProviderAdapter } from '../externalProviders/registry.ts';
import {
  executeSameLanguageVoiceCloning,
  resolveRuntimeGeminiApiKey
} from '../aiPipelines.ts';
import { inspectAndValidateAudioFile } from '../audioDsp.ts';
import {
  getProductionProjectForActor,
  ProductionStudioError,
  saveProjectAssetForActor,
  updateProductionProject
} from '../productionStudioStore.ts';
import { resolveVoiceLabStoragePaths } from '../storagePaths.ts';
import {
  type AudioIntegrityReport,
  inspectAudioFileIntegrity
} from './audioIntegrityGuard.ts';
import {
  applyPronunciationLexiconForTts,
  type PronunciationApplyResult
} from './pronunciationDictionaryStore.ts';

const execFileAsync = promisify(execFile);

export interface EdgeNeuralVoiceDescriptor {
  voiceId: string;
  name: string;
  locale: string;
  language: 'bn' | 'en' | 'hi' | 'ar';
  gender: 'male' | 'female';
  styleNotes: string;
}

export const BUILTIN_EDGE_NEURAL_VOICES: EdgeNeuralVoiceDescriptor[] = [
  {
    voiceId: 'bn-BD-PradeepNeural',
    name: 'Pradeep (Bangla BD Male)',
    locale: 'bn-BD',
    language: 'bn',
    gender: 'male',
    styleNotes: 'Clear documentary & explainer Bengali narrator'
  },
  {
    voiceId: 'bn-BD-NabanitaNeural',
    name: 'Nabanita (Bangla BD Female)',
    locale: 'bn-BD',
    language: 'bn',
    gender: 'female',
    styleNotes: 'Warm natural Bangladeshi Bengali narrator'
  },
  {
    voiceId: 'bn-IN-BashkarNeural',
    name: 'Bashkar (Bangla IN Male)',
    locale: 'bn-IN',
    language: 'bn',
    gender: 'male',
    styleNotes: 'Broadcast Bengali male voice'
  },
  {
    voiceId: 'bn-IN-TanishaaNeural',
    name: 'Tanishaa (Bangla IN Female)',
    locale: 'bn-IN',
    language: 'bn',
    gender: 'female',
    styleNotes: 'Expressive Bengali female storytelling voice'
  },
  {
    voiceId: 'en-US-AndrewNeural',
    name: 'Andrew (English US Male)',
    locale: 'en-US',
    language: 'en',
    gender: 'male',
    styleNotes: 'Natural studio English narration'
  },
  {
    voiceId: 'en-US-AvaNeural',
    name: 'Ava (English US Female)',
    locale: 'en-US',
    language: 'en',
    gender: 'female',
    styleNotes: 'Crisp expressive English presenter'
  },
  {
    voiceId: 'hi-IN-MadhurNeural',
    name: 'Madhur (Hindi IN Male)',
    locale: 'hi-IN',
    language: 'hi',
    gender: 'male',
    styleNotes: 'Natural Hindi male narrator'
  },
  {
    voiceId: 'hi-IN-SwaraNeural',
    name: 'Swara (Hindi IN Female)',
    locale: 'hi-IN',
    language: 'hi',
    gender: 'female',
    styleNotes: 'Warm Hindi female narrator'
  },
  {
    voiceId: 'ar-SA-HamedNeural',
    name: 'Hamed (Arabic SA Male)',
    locale: 'ar-SA',
    language: 'ar',
    gender: 'male',
    styleNotes: 'Clear classical/MSA Arabic narrator'
  },
  {
    voiceId: 'ar-SA-ZariyahNeural',
    name: 'Zariyah (Arabic SA Female)',
    locale: 'ar-SA',
    language: 'ar',
    gender: 'female',
    styleNotes: 'Warm Arabic female narrator'
  }
];

export interface VoiceStudioCapabilitiesSummary {
  ttsEngines: Array<{
    engineId: 'edge-neural' | 'gemini-tts' | 'external-provider';
    label: string;
    available: boolean;
    reason?: string;
    voicesCount: number;
  }>;
  builtinNeuralVoices: EdgeNeuralVoiceDescriptor[];
  authorizedClonedVoices: Array<{
    voiceId: string;
    name: string;
    language: CloningLanguageCode;
    visibility: string;
    consentConfirmed: boolean;
    isCallerOwned: boolean;
    qualityGrade: string;
    hasConditioningAudio: boolean;
  }>;
  externalProviders: Array<{
    providerId: string;
    keyId: string;
    label: string;
    healthState: string;
  }>;
}

export interface GeneratedTtsSegmentResult {
  segmentIndex: number;
  sceneId?: string;
  originalText: string;
  spokenText: string;
  engineUsed: string;
  voiceUsed: string;
  durationSec: number;
  retriesUsed: number;
  integrity: AudioIntegrityReport;
  filePath: string;
}

export interface ValidatedVoiceProductionResult {
  originalScript: string;
  spokenScript: string;
  pronunciationReport: PronunciationApplyResult;
  engineUsed: string;
  voiceUsed: string;
  language: string;
  durationSec: number;
  wavBuffer: Buffer;
  integrity: AudioIntegrityReport;
  segments: Array<{
    segmentIndex: number;
    sceneId?: string;
    originalText: string;
    spokenText: string;
    startMs: number;
    endMs: number;
    durationSec: number;
    retriesUsed: number;
    integrityPassed: boolean;
  }>;
  savedAsset?: ProductionAssetRef;
  project?: ProductionProject;
}

function detectLanguageCode(text: string, explicit?: string): 'bn' | 'en' | 'hi' | 'ar' {
  const norm = String(explicit || '').trim().toLowerCase();
  if (norm === 'bn' || norm.startsWith('bn-') || norm === 'bengali' || norm === 'bangla') return 'bn';
  if (norm === 'hi' || norm.startsWith('hi-') || norm === 'hindi') return 'hi';
  if (norm === 'ar' || norm.startsWith('ar-') || norm === 'arabic') return 'ar';
  if (norm === 'en' || norm.startsWith('en-') || norm === 'english') return 'en';

  if (/[\u0980-\u09FF]/.test(text)) return 'bn';
  if (/[\u0600-\u06FF]/.test(text)) return 'ar';
  if (/[\u0900-\u097F]/.test(text)) return 'hi';
  return 'en';
}

function pickDefaultEdgeVoice(language: 'bn' | 'en' | 'hi' | 'ar', preferredVoice?: string): EdgeNeuralVoiceDescriptor {
  const clean = String(preferredVoice || '').trim().toLowerCase();
  if (clean) {
    const exact = BUILTIN_EDGE_NEURAL_VOICES.find(
      (v) => v.voiceId.toLowerCase() === clean || v.name.toLowerCase().includes(clean)
    );
    if (exact) return exact;
    if (clean.includes('female') || clean.includes('nabanita') || clean.includes('tanishaa') || clean.includes('ava') || clean.includes('swara')) {
      const fem = BUILTIN_EDGE_NEURAL_VOICES.find((v) => v.language === language && v.gender === 'female');
      if (fem) return fem;
    }
  }
  return (
    BUILTIN_EDGE_NEURAL_VOICES.find((v) => v.language === language) ||
    BUILTIN_EDGE_NEURAL_VOICES[0]
  );
}

/**
 * Splits script into clean speakable chunks (max ~420 chars) respecting Bengali dari (।) and sentence punctuation.
 */
export function splitNarrationIntoSpeakableChunks(text: string, maxChars = 420): string[] {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  if (clean.length <= maxChars) return [clean];

  const rawSentences = clean
    .split(/(?<=[।.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const chunks: string[] = [];
  let current = '';

  for (const sent of rawSentences) {
    if (sent.length > maxChars) {
      if (current) {
        chunks.push(current);
        current = '';
      }
      // Split long sentence on commas/semicolons or spaces
      const subParts = sent.split(/(?<=[,;—\-])\s+/).filter(Boolean);
      let subCur = '';
      for (const part of subParts) {
        if ((subCur + ' ' + part).trim().length <= maxChars) {
          subCur = (subCur + ' ' + part).trim();
        } else {
          if (subCur) chunks.push(subCur);
          subCur = part.slice(0, maxChars);
        }
      }
      if (subCur) chunks.push(subCur);
      continue;
    }

    if (!current) {
      current = sent;
    } else if ((current + ' ' + sent).length <= maxChars) {
      current = `${current} ${sent}`;
    } else {
      chunks.push(current);
      current = sent;
    }
  }

  if (current) chunks.push(current);
  return chunks.length > 0 ? chunks : [clean.slice(0, maxChars)];
}

/**
 * Reads all saved voice cloning profiles from persistent index and voice vault.
 */
function loadSavedVoiceProfilesFromDisk(): SavedVoiceProfile[] {
  const storage = resolveVoiceLabStoragePaths();
  const profiles: SavedVoiceProfile[] = [];
  const seen = new Set<string>();

  try {
    if (fs.existsSync(storage.savedVoicesIndexFile)) {
      const raw = fs.readFileSync(storage.savedVoicesIndexFile, 'utf8');
      const parsed = JSON.parse(raw);
      const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.voices) ? parsed.voices : [];
      for (const item of list) {
        if (item?.voiceId && !seen.has(item.voiceId)) {
          seen.add(item.voiceId);
          profiles.push(item as SavedVoiceProfile);
        }
      }
    }
  } catch {
    // Continue scanning voice vault directory
  }

  // Also scan voice_vault/<uid>/<voiceId>/profile.json (and metadata.json fallback) for persisted profiles
  try {
    if (fs.existsSync(storage.voiceVaultDir)) {
      const ownerDirs = fs.readdirSync(storage.voiceVaultDir);
      for (const ownerDir of ownerDirs) {
        const ownerPath = path.join(storage.voiceVaultDir, ownerDir);
        if (!fs.statSync(ownerPath).isDirectory()) continue;
        const voiceDirs = fs.readdirSync(ownerPath);
        for (const vDir of voiceDirs) {
          const profilePath = path.join(ownerPath, vDir, 'profile.json');
          const metaPath = path.join(ownerPath, vDir, 'metadata.json');
          const resolvedMeta = fs.existsSync(profilePath)
            ? profilePath
            : fs.existsSync(metaPath)
            ? metaPath
            : null;
          if (!resolvedMeta) continue;
          try {
            const parsed = JSON.parse(fs.readFileSync(resolvedMeta, 'utf8')) as SavedVoiceProfile;
            if (parsed?.voiceId && !seen.has(parsed.voiceId)) {
              seen.add(parsed.voiceId);
              profiles.push(parsed);
            }
          } catch {
            // Skip unreadable metadata
          }
        }
      }
    }
  } catch {
    // Ignore
  }

  return profiles;
}

function isVoiceAuthorizedForActor(profile: SavedVoiceProfile, actor: CallerActorContext): boolean {
  const ownerUid = profile.ownerUid || profile.owner_user_id || null;
  const isCallerOwned = Boolean(actor.uid && ownerUid && actor.uid === ownerUid);
  const isPublicChar =
    profile.visibility === 'PUBLIC_CHARACTER_VOICE' || profile.isPublicCharacter === true;
  return isCallerOwned || isPublicChar;
}

function resolveConditioningWavForVoice(profile: SavedVoiceProfile): string | null {
  const storage = resolveVoiceLabStoragePaths();
  const vaultRoot = path.resolve(storage.voiceVaultDir);
  const candidates: string[] = [];

  if (profile.storageKey) {
    const keyVaultPath = path.resolve(vaultRoot, profile.storageKey);
    const keyRootPath = path.resolve(storage.rootDir, profile.storageKey);
    candidates.push(keyVaultPath);
    candidates.push(path.join(keyVaultPath, 'reference.wav'));
    candidates.push(path.join(keyVaultPath, 'prompt_5s.wav'));
    candidates.push(path.join(keyVaultPath, 'prompt_10s.wav'));
    candidates.push(keyRootPath);
  }
  const ownerUid = profile.ownerUid || profile.owner_user_id || '';
  if (ownerUid && profile.voiceId) {
    const dir = path.resolve(vaultRoot, ownerUid, profile.voiceId);
    candidates.push(path.join(dir, 'reference.wav'));
    candidates.push(path.join(dir, 'prompt_5s.wav'));
    candidates.push(path.join(dir, 'prompt_10s.wav'));
    candidates.push(path.join(dir, 'conditioning.wav'));
  }

  for (const cand of candidates) {
    if (
      (cand.startsWith(vaultRoot + path.sep) || cand.startsWith(path.resolve(storage.rootDir) + path.sep)) &&
      fs.existsSync(cand) &&
      fs.statSync(cand).isFile() &&
      fs.statSync(cand).size > 512
    ) {
      return cand;
    }
  }
  return null;
}

export function listAvailableVoiceStudioCapabilities(
  actor: CallerActorContext
): VoiceStudioCapabilitiesSummary {
  const geminiKey = resolveRuntimeGeminiApiKey();
  const geminiReady = Boolean(geminiKey && geminiKey !== 'MY_GEMINI_API_KEY' && geminiKey.length > 16);

  const allProfiles = loadSavedVoiceProfilesFromDisk();
  const authorizedClonedVoices = allProfiles
    .filter((p) => isVoiceAuthorizedForActor(p, actor) && p.consentConfirmed === true)
    .map((p) => {
      const condPath = resolveConditioningWavForVoice(p);
      const ownerUid = p.ownerUid || p.owner_user_id || null;
      return {
        voiceId: p.voiceId,
        name: p.name,
        language: p.language,
        visibility: p.visibility || (p.isPublicCharacter ? 'PUBLIC_CHARACTER_VOICE' : 'PRIVATE_USER_VOICE'),
        consentConfirmed: Boolean(p.consentConfirmed),
        isCallerOwned: Boolean(actor.uid && ownerUid && actor.uid === ownerUid),
        qualityGrade: p.qualityGrade || 'Good',
        hasConditioningAudio: Boolean(condPath)
      };
    });

  const externalKeys = listKeysForActor(actor).filter((k) => k.isActive && !k.isRevoked);
  const externalProviders = externalKeys.map((k) => ({
    providerId: k.providerId,
    keyId: k.keyId,
    label: k.label,
    healthState: k.healthState
  }));

  return {
    ttsEngines: [
      {
        engineId: 'edge-neural',
        label: 'VoiceLab Built-in Neural TTS (Edge Neural)',
        available: true,
        voicesCount: BUILTIN_EDGE_NEURAL_VOICES.length
      },
      {
        engineId: 'gemini-tts',
        label: 'Gemini Neural Speech TTS',
        available: geminiReady,
        reason: geminiReady ? undefined : 'GEMINI_API_KEY not configured in runtime environment',
        voicesCount: geminiReady ? 5 : 0
      },
      {
        engineId: 'external-provider',
        label: 'Connected External Voice Studio Providers',
        available: externalProviders.length > 0,
        reason:
          externalProviders.length > 0
            ? undefined
            : 'No active External Voice Studio provider keys connected',
        voicesCount: externalProviders.length
      }
    ],
    builtinNeuralVoices: BUILTIN_EDGE_NEURAL_VOICES,
    authorizedClonedVoices,
    externalProviders
  };
}

/**
 * Converts any valid audio file to canonical 24kHz mono 16-bit PCM WAV using FFmpeg (no shell interpolation).
 */
async function convertAudioFileToCanonicalWav(
  inputPath: string,
  outputWavPath: string,
  options: { speed?: number } = {}
): Promise<void> {
  const args: string[] = ['-y', '-v', 'error', '-i', inputPath];
  const speed = Number(options.speed);
  if (Number.isFinite(speed) && speed >= 0.7 && speed <= 1.4 && Math.abs(speed - 1.0) > 0.02) {
    args.push('-af', `atempo=${speed.toFixed(2)}`);
  }
  args.push('-ac', '1', '-ar', '24000', '-sample_fmt', 's16', '-f', 'wav', outputWavPath);
  await execFileAsync('ffmpeg', args, { timeout: 25_000 });
}

/**
 * Synthesizes real neural speech for a single chunk via Microsoft Edge Neural TTS.
 */
async function synthesizeEdgeNeuralChunkToFile(params: {
  text: string;
  voiceId: string;
  speed?: number;
  pitchHzDelta?: number;
  outMp3Path: string;
}): Promise<void> {
  const tts = new MsEdgeTTS();
  await tts.setMetadata(params.voiceId, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);

  const speed = Number(params.speed ?? 1.0);
  const ratePct = Math.max(-35, Math.min(40, Math.round((speed - 1) * 100)));
  const rateStr = `${ratePct >= 0 ? '+' : ''}${ratePct}%`;
  const pitchDelta = Number(params.pitchHzDelta ?? 0);
  const pitchStr = `${pitchDelta >= 0 ? '+' : ''}${Math.round(pitchDelta)}Hz`;

  const { audioStream } = tts.toStream(params.text, {
    rate: rateStr,
    pitch: pitchStr
  });

  const chunks: Buffer[] = [];
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('Edge Neural TTS synthesis timed out after 25s.'));
    }, 25_000);
    audioStream.on('data', (chunk: Buffer) => {
      if (Buffer.isBuffer(chunk)) chunks.push(chunk);
      else chunks.push(Buffer.from(chunk));
    });
    audioStream.on('end', () => {
      clearTimeout(timer);
      resolve();
    });
    audioStream.on('error', (err: any) => {
      clearTimeout(timer);
      reject(err);
    });
  });

  const merged = Buffer.concat(chunks);
  if (merged.length < 512) {
    throw new Error('Edge Neural TTS returned an empty or truncated audio stream.');
  }
  await fs.promises.writeFile(params.outMp3Path, merged);
}

/**
 * Synthesizes via connected External Voice Studio provider (server-side credentials only; keys never exposed).
 */
async function synthesizeExternalProviderChunkToFile(params: {
  actor: CallerActorContext;
  providerId: string;
  keyId?: string;
  voiceId: string;
  text: string;
  language: string;
  speed?: number;
  outAudioPath: string;
}): Promise<{ voiceLabel: string; providerLabel: string }> {
  const keys = listKeysForActor(params.actor).filter(
    (k) =>
      k.isActive &&
      !k.isRevoked &&
      k.providerId === params.providerId &&
      (!params.keyId || k.keyId === params.keyId)
  );
  if (keys.length === 0) {
    throw new ProductionStudioError(
      400,
      'EXTERNAL_PROVIDER_NOT_CONFIGURED',
      `No active API key found for external Voice Studio provider "${params.providerId}".`
    );
  }
  const chosenKey = keys[0];
  const resolved = resolveAuthorizedKeyAndCredentials({
    actor: params.actor,
    requestedKeyId: chosenKey.keyId,
    providerId: chosenKey.providerId,
    operation: 'tts',
    plannedChars: params.text.length
  });
  const adapter = getExternalProviderAdapter(chosenKey.providerId);
  const synth = await adapter.synthesizeSpeech(resolved.credentials, {
    text: params.text,
    voiceId: params.voiceId,
    modelId: 'default',
    languageCode: params.language,
    speed: params.speed
  });
  await fs.promises.writeFile(params.outAudioPath, synth.audioBuffer);
  return {
    voiceLabel: `${chosenKey.providerId}:${params.voiceId}`,
    providerLabel: chosenKey.providerId
  };
}

/**
 * Merges multiple validated 24kHz mono WAV segment files with exact inter-segment silence gaps using FFmpeg.
 */
async function mergeValidatedWavSegments(params: {
  segmentPaths: string[];
  pauseMsBetweenSegments: number;
  outputWavPath: string;
  workDir: string;
}): Promise<void> {
  if (params.segmentPaths.length === 0) {
    throw new Error('Cannot merge zero audio segments.');
  }
  if (params.segmentPaths.length === 1) {
    await fs.promises.copyFile(params.segmentPaths[0], params.outputWavPath);
    return;
  }

  const pauseSec = Math.max(0.08, Math.min(2.5, (params.pauseMsBetweenSegments || 260) / 1000));
  const silencePath = path.join(params.workDir, 'inter_segment_silence.wav');
  await execFileAsync(
    'ffmpeg',
    [
      '-y',
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'anullsrc=r=24000:cl=mono',
      '-t',
      pauseSec.toFixed(3),
      '-ac',
      '1',
      '-ar',
      '24000',
      '-sample_fmt',
      's16',
      '-f',
      'wav',
      silencePath
    ],
    { timeout: 10_000 }
  );

  const concatListPath = path.join(params.workDir, 'concat_list.txt');
  const lines: string[] = [];
  for (let i = 0; i < params.segmentPaths.length; i++) {
    const escaped = params.segmentPaths[i].replace(/'/g, "'\\''");
    lines.push(`file '${escaped}'`);
    if (i < params.segmentPaths.length - 1) {
      const escSil = silencePath.replace(/'/g, "'\\''");
      lines.push(`file '${escSil}'`);
    }
  }
  await fs.promises.writeFile(concatListPath, lines.join('\n'), 'utf8');

  await execFileAsync(
    'ffmpeg',
    [
      '-y',
      '-v',
      'error',
      '-f',
      'concat',
      '-safe',
      '0',
      '-i',
      concatListPath,
      '-ac',
      '1',
      '-ar',
      '24000',
      '-sample_fmt',
      's16',
      '-f',
      'wav',
      params.outputWavPath
    ],
    { timeout: 30_000 }
  );
}

/**
 * Helper to attach a generated audio asset onto a role-separated timeline audio track in a project.
 */
export async function attachAudioAssetToProjectTimeline(params: {
  actor: CallerActorContext;
  projectId: string;
  asset: ProductionAssetRef;
  role: 'narration' | 'background-music' | 'ambient' | 'sfx' | 'transition';
  sceneId?: string;
  startMs?: number;
  durationMs?: number;
  volume?: number;
  replaceRoleTrackClips?: boolean;
}): Promise<ProductionProject> {
  const project = getProductionProjectForActor(params.actor, params.projectId);
  const trackIdByRole: Record<typeof params.role, { id: string; name: string; defaultVol: number }> = {
    narration: { id: 'track_audio_narration', name: 'Voice Narration', defaultVol: 1.0 },
    'background-music': { id: 'track_audio_bgm', name: 'Background Music', defaultVol: 0.16 },
    ambient: { id: 'track_audio_ambient', name: 'Ambient Bed', defaultVol: 0.14 },
    sfx: { id: 'track_audio_sfx', name: 'Sound Effects', defaultVol: 0.45 },
    transition: { id: 'track_audio_sfx', name: 'Sound Effects', defaultVol: 0.45 }
  };

  let resolvedStartMs = Math.max(0, Math.round(params.startMs ?? 0));
  if (params.sceneId && params.startMs === undefined) {
    const ordered = [...(project.scenes || [])].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    let cursor = 0;
    for (const sc of ordered) {
      if (sc.sceneId === params.sceneId) {
        resolvedStartMs = cursor;
        break;
      }
      cursor += Math.max(500, Math.round(sc.durationMs || 4000));
    }
  }

  const targetMeta = trackIdByRole[params.role];
  const clipDurMs = Math.max(
    400,
    Math.round(params.durationMs ?? (params.asset.durationSec ? params.asset.durationSec * 1000 : project.timeline.totalDurationMs))
  );
  const newClip = {
    clipId: `clip_${params.role}_${params.sceneId ? `${params.sceneId}_` : ''}${params.asset.assetId}`,
    ...(params.sceneId ? { sceneId: params.sceneId } : {}),
    assetId: params.asset.assetId,
    label: params.asset.name,
    startMs: resolvedStartMs,
    durationMs: clipDurMs,
    volume: typeof params.volume === 'number' ? Math.max(0, Math.min(1.5, params.volume)) : targetMeta.defaultVol,
    muted: false
  };

  let tracks: ProductionTimelineTrack[] = [...(project.timeline.tracks || [])];
  // Match either exact trackId or first generic 'audio' track for narration
  let targetIdx = tracks.findIndex((t) => t.trackId === targetMeta.id);
  if (targetIdx === -1 && params.role === 'narration') {
    targetIdx = tracks.findIndex(
      (t) =>
        t.kind === 'audio' &&
        !t.trackId.includes('bgm') &&
        !t.trackId.includes('ambient') &&
        !t.trackId.includes('sfx')
    );
  }

  if (targetIdx === -1) {
    tracks.push({
      trackId: targetMeta.id,
      name: targetMeta.name,
      kind: 'audio',
      muted: false,
      locked: false,
      clips: [newClip]
    });
  } else {
    const existingTrack = tracks[targetIdx];
    const nextClips = params.replaceRoleTrackClips
      ? [newClip]
      : [...existingTrack.clips.filter((c) => c.assetId !== params.asset.assetId), newClip];
    tracks[targetIdx] = {
      ...existingTrack,
      name: params.role === 'narration' ? targetMeta.name : existingTrack.name || targetMeta.name,
      clips: nextClips
    };
  }

  return updateProductionProject(params.actor, project.projectId, {
    timeline: {
      ...project.timeline,
      tracks
    }
  });
}

/**
 * Generates REAL, integrity-verified Text-to-Speech audio with Pronunciation Dictionary lookup,
 * chunked synthesis, per-segment validation & selective retry, and optional direct project integration.
 * NEVER falls back to synthetic "po-po-po" oscillator tones.
 */
export async function generateValidatedTtsAudio(
  actor: CallerActorContext,
  params: {
    text: string;
    language?: string;
    voiceId?: string;
    engine?: 'auto' | 'edge-neural' | 'external-provider';
    externalProviderId?: string;
    externalKeyId?: string;
    speakingSpeed?: number;
    emotionStyle?: 'neutral' | 'calm' | 'enthusiastic' | 'serious' | 'storytelling';
    pauseMsBetweenChunks?: number;
    projectId?: string;
    sceneId?: string;
    startMs?: number;
    replaceRoleTrackClips?: boolean;
    assetFileName?: string;
    attachToTimeline?: boolean;
  }
): Promise<ValidatedVoiceProductionResult> {
  const originalScript = String(params.text || '').trim();
  if (!originalScript) {
    throw new ProductionStudioError(400, 'EMPTY_TTS_SCRIPT', 'TTS script text cannot be empty.');
  }

  const lang = detectLanguageCode(originalScript, params.language);
  const pronunciationReport = applyPronunciationLexiconForTts(originalScript, actor, lang);
  const spokenScript = pronunciationReport.spokenScript;

  const chunks = splitNarrationIntoSpeakableChunks(spokenScript, 420);
  const originalChunks = splitNarrationIntoSpeakableChunks(originalScript, 420);
  const voiceDescriptor = pickDefaultEdgeVoice(lang, params.voiceId);
  const speed = Math.max(0.75, Math.min(1.35, Number(params.speakingSpeed ?? 1.0)));
  const pitchHzDelta =
    params.emotionStyle === 'calm'
      ? -4
      : params.emotionStyle === 'serious'
      ? -6
      : params.emotionStyle === 'enthusiastic'
      ? 5
      : 0;
  const pauseMs = Math.max(120, Math.min(1500, Number(params.pauseMsBetweenChunks ?? 240)));

  const workDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'voicelab_tts_prod_'));

  try {
    const segmentResults: GeneratedTtsSegmentResult[] = [];
    let engineUsed = 'edge-neural-tts';
    let voiceUsed = voiceDescriptor.voiceId;

    for (let idx = 0; idx < chunks.length; idx++) {
      const chunkSpoken = chunks[idx];
      const chunkOriginal = originalChunks[idx] || chunkSpoken;
      let passedSegment: GeneratedTtsSegmentResult | null = null;
      let lastErrMsg = '';

      for (let attempt = 0; attempt <= 2; attempt++) {
        const rawPath = path.join(workDir, `seg_${idx}_try_${attempt}.mp3`);
        const wavPath = path.join(workDir, `seg_${idx}_try_${attempt}.wav`);
        try {
          if (params.engine === 'external-provider' && params.externalProviderId && attempt === 0) {
            const extOut = await synthesizeExternalProviderChunkToFile({
              actor,
              providerId: params.externalProviderId,
              keyId: params.externalKeyId,
              voiceId: params.voiceId || voiceDescriptor.voiceId,
              text: chunkSpoken,
              language: lang,
              speed,
              outAudioPath: rawPath
            });
            engineUsed = `external:${extOut.providerLabel}`;
            voiceUsed = extOut.voiceLabel;
            await convertAudioFileToCanonicalWav(rawPath, wavPath);
          } else {
            // Try primary voice on attempt 0-1, alternate voice of same language on attempt 2
            const candidateVoice =
              attempt === 2
                ? BUILTIN_EDGE_NEURAL_VOICES.find(
                    (v) => v.language === lang && v.voiceId !== voiceDescriptor.voiceId
                  ) || voiceDescriptor
                : voiceDescriptor;
            await synthesizeEdgeNeuralChunkToFile({
              text: chunkSpoken,
              voiceId: candidateVoice.voiceId,
              speed,
              pitchHzDelta,
              outMp3Path: rawPath
            });
            engineUsed = 'voicelab-edge-neural-tts';
            voiceUsed = candidateVoice.voiceId;
            await convertAudioFileToCanonicalWav(rawPath, wavPath);
          }

          const integrity = await inspectAudioFileIntegrity(wavPath, {
            expectSpeechNarration: true,
            minDurationSec: 0.35,
            minSampleRateHz: 16000
          });

          if (!integrity.passed) {
            lastErrMsg = integrity.summary;
            continue;
          }

          passedSegment = {
            segmentIndex: idx,
            originalText: chunkOriginal,
            spokenText: chunkSpoken,
            engineUsed,
            voiceUsed,
            durationSec: integrity.durationSec,
            retriesUsed: attempt,
            integrity,
            filePath: wavPath
          };
          break;
        } catch (err: any) {
          lastErrMsg = err?.message || 'Speech synthesis attempt failed.';
        }
      }

      if (!passedSegment) {
        throw new ProductionStudioError(
          502,
          'TTS_SEGMENT_VALIDATION_FAILED',
          `Speech synthesis failed validation for segment ${idx + 1}/${chunks.length} after retries: ${lastErrMsg}. Refusing to emit synthetic placeholder audio.`
        );
      }

      segmentResults.push(passedSegment);
    }

    const mergedWavPath = path.join(workDir, 'merged_narration.wav');
    await mergeValidatedWavSegments({
      segmentPaths: segmentResults.map((s) => s.filePath),
      pauseMsBetweenSegments: pauseMs,
      outputWavPath: mergedWavPath,
      workDir
    });

    const mergedIntegrity = await inspectAudioFileIntegrity(mergedWavPath, {
      expectSpeechNarration: true,
      minDurationSec: 0.4,
      minSampleRateHz: 16000
    });

    if (!mergedIntegrity.passed) {
      throw new ProductionStudioError(
        502,
        'TTS_MERGED_AUDIO_INTEGRITY_FAILED',
        `Final merged narration audio failed integrity inspection: ${mergedIntegrity.summary}`
      );
    }

    const wavBuffer = await fs.promises.readFile(mergedWavPath);

    let cursorMs = 0;
    const timelineSegments = segmentResults.map((s) => {
      const startMs = cursorMs;
      const durMs = Math.round(s.durationSec * 1000);
      const endMs = startMs + durMs;
      cursorMs = endMs + pauseMs;
      return {
        segmentIndex: s.segmentIndex,
        sceneId: s.sceneId,
        originalText: s.originalText,
        spokenText: s.spokenText,
        startMs,
        endMs,
        durationSec: s.durationSec,
        retriesUsed: s.retriesUsed,
        integrityPassed: s.integrity.passed
      };
    });

    let savedAsset: ProductionAssetRef | undefined;
    let updatedProject: ProductionProject | undefined;

    if (params.projectId) {
      const safeName =
        params.assetFileName ||
        `voicelab_narration_${params.projectId}_${Date.now()}.wav`;
      const saved = await saveProjectAssetForActor(actor, params.projectId, {
        buffer: wavBuffer,
        originalName: safeName,
        mimeType: 'audio/wav',
        sourceOrigin: engineUsed.startsWith('external:') ? 'external-voice-studio' : 'voicelab-tts',
        durationSec: mergedIntegrity.durationSec,
        voicelabVoiceName: `${voiceUsed} (${engineUsed})`
      });
      savedAsset = saved.asset;
      updatedProject = saved.project;

      if (params.attachToTimeline !== false) {
        updatedProject = await attachAudioAssetToProjectTimeline({
          actor,
          projectId: params.projectId,
          asset: saved.asset,
          role: 'narration',
          sceneId: params.sceneId,
          startMs: params.startMs,
          durationMs: Math.round(mergedIntegrity.durationSec * 1000),
          volume: 1.0,
          replaceRoleTrackClips:
            typeof params.replaceRoleTrackClips === 'boolean'
              ? params.replaceRoleTrackClips
              : !params.sceneId
        });
      }
    }

    return {
      originalScript,
      spokenScript,
      pronunciationReport,
      engineUsed,
      voiceUsed,
      language: lang,
      durationSec: mergedIntegrity.durationSec,
      wavBuffer,
      integrity: mergedIntegrity,
      segments: timelineSegments,
      savedAsset,
      project: updatedProject
    };
  } finally {
    await fs.promises.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Generates speech using an AUTHORIZED, CONSENTED saved VoiceLab cloned voice profile.
 * Strictly enforces ownership/public-character access, explicit consentConfirmed flag,
 * and same-language compatibility.
 */
export async function generateAuthorizedClonedVoiceSpeech(
  actor: CallerActorContext,
  params: {
    savedVoiceId: string;
    text: string;
    language?: CloningLanguageCode;
    speakingSpeed?: number;
    projectId?: string;
    attachToTimeline?: boolean;
  }
): Promise<ValidatedVoiceProductionResult> {
  const voiceId = String(params.savedVoiceId || '').trim();
  const originalScript = String(params.text || '').trim();
  if (!voiceId) {
    throw new ProductionStudioError(400, 'MISSING_SAVED_VOICE_ID', 'savedVoiceId is required for voice cloning.');
  }
  if (!originalScript) {
    throw new ProductionStudioError(400, 'EMPTY_CLONE_SCRIPT', 'Narration script text cannot be empty.');
  }

  const allProfiles = loadSavedVoiceProfilesFromDisk();
  const profile = allProfiles.find((p) => p.voiceId === voiceId);
  if (!profile) {
    throw new ProductionStudioError(
      404,
      'VOICE_PROFILE_NOT_FOUND',
      `Saved voice profile "${voiceId}" was not found.`
    );
  }

  if (!isVoiceAuthorizedForActor(profile, actor)) {
    throw new ProductionStudioError(
      403,
      'VOICE_CLONING_UNAUTHORIZED',
      `Access denied: Voice profile "${profile.name}" belongs to another user and is not a public authorized voice.`
    );
  }

  if (profile.consentConfirmed !== true) {
    throw new ProductionStudioError(
      403,
      'VOICE_CLONING_CONSENT_REQUIRED',
      `Voice profile "${profile.name}" does not have verified speaker consent (consentConfirmed=true).`
    );
  }

  const targetLang: CloningLanguageCode = params.language || profile.language;
  if (targetLang !== profile.language) {
    throw new ProductionStudioError(
      400,
      'VOICE_CLONING_LANGUAGE_MISMATCH',
      `Same-language policy: Voice "${profile.name}" is registered for "${profile.language}", cannot clone directly into "${targetLang}".`
    );
  }

  const condPath = resolveConditioningWavForVoice(profile);
  if (!condPath) {
    throw new ProductionStudioError(
      404,
      'VOICE_CONDITIONING_MISSING',
      `Conditioning audio file for voice "${profile.name}" is missing from the voice vault.`
    );
  }

  const pronunciationReport = applyPronunciationLexiconForTts(originalScript, actor, targetLang);
  const spokenScript = pronunciationReport.spokenScript;

  const storage = resolveVoiceLabStoragePaths();
  const jobId = `prod_clone_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const refAnalysis = await inspectAndValidateAudioFile(
    condPath,
    profile.voiceId,
    path.basename(condPath),
    'audio/wav',
    ''
  );

  const cloneRes = await executeSameLanguageVoiceCloning({
    jobId,
    referenceFilePath: condPath,
    preConditionedPromptPath: condPath,
    savedVoiceId: profile.voiceId,
    referenceAnalysis: refAnalysis,
    language: targetLang,
    text: spokenScript,
    referenceTranscript: profile.referenceTranscript || undefined,
    audioQuality: 'studio',
    speakingSpeed: params.speakingSpeed,
    preservePitchContour: true,
    preserveSpectralTimbre: true,
    outputDir: storage.generatedDir
  });

  const wavFilename = path.basename(String(cloneRes.wavUrl || '').split('?')[0]);
  const generatedPath = path.resolve(storage.generatedDir, wavFilename);
  if (!generatedPath.startsWith(path.resolve(storage.generatedDir) + path.sep) || !fs.existsSync(generatedPath)) {
    throw new ProductionStudioError(
      502,
      'CLONE_OUTPUT_MISSING',
      'Voice cloning completed but output WAV could not be located on disk.'
    );
  }

  const integrity = await inspectAudioFileIntegrity(generatedPath, {
    expectSpeechNarration: true,
    minDurationSec: 0.4,
    minSampleRateHz: 16000
  });
  if (!integrity.passed) {
    throw new ProductionStudioError(
      502,
      'CLONE_AUDIO_INTEGRITY_FAILED',
      `Cloned voice output failed speech integrity validation: ${integrity.summary}`
    );
  }

  const wavBuffer = await fs.promises.readFile(generatedPath);
  let savedAsset: ProductionAssetRef | undefined;
  let updatedProject: ProductionProject | undefined;

  if (params.projectId) {
    const saved = await saveProjectAssetForActor(actor, params.projectId, {
      buffer: wavBuffer,
      originalName: `voicelab_cloned_${profile.name.replace(/\s+/g, '_')}_${Date.now()}.wav`,
      mimeType: 'audio/wav',
      sourceOrigin: 'voicelab-tts',
      durationSec: integrity.durationSec,
      voicelabJobId: jobId,
      voicelabVoiceName: `${profile.name} (Authorized Cloned Voice)`
    });
    savedAsset = saved.asset;
    updatedProject = saved.project;

    if (params.attachToTimeline !== false) {
      updatedProject = await attachAudioAssetToProjectTimeline({
        actor,
        projectId: params.projectId,
        asset: saved.asset,
        role: 'narration',
        startMs: 0,
        durationMs: Math.round(integrity.durationSec * 1000),
        volume: 1.0,
        replaceRoleTrackClips: true
      });
    }
  }

  return {
    originalScript,
    spokenScript,
    pronunciationReport,
    engineUsed: cloneRes.routedModelUsed || cloneRes.cloningMode || 'voicelab-same-language-cloning',
    voiceUsed: `${profile.name} (${profile.voiceId})`,
    language: targetLang,
    durationSec: integrity.durationSec,
    wavBuffer,
    integrity,
    segments: [
      {
        segmentIndex: 0,
        originalText: originalScript,
        spokenText: spokenScript,
        startMs: 0,
        endMs: Math.round(integrity.durationSec * 1000),
        durationSec: integrity.durationSec,
        retriesUsed: 0,
        integrityPassed: integrity.passed
      }
    ],
    savedAsset,
    project: updatedProject
  };
}

/**
 * Full Autonomous Voice-Over Production workflow for a Production Studio project:
 * Prepares per-scene narration segments -> consults Pronunciation Dictionary (preserving original script) ->
 * generates & validates each scene segment individually (retrying only failed segments) ->
 * merges into a synchronized master WAV -> optionally updates scene durations to match natural speech ->
 * saves directly into Project Audio Assets & attaches to Narration timeline track.
 */
export async function produceFullProjectVoiceOver(
  actor: CallerActorContext,
  params: {
    projectId: string;
    language?: string;
    voiceId?: string;
    speakingSpeed?: number;
    emotionStyle?: 'neutral' | 'calm' | 'enthusiastic' | 'serious' | 'storytelling';
    syncSceneDurationsToSpeech?: boolean;
    pauseMsBetweenScenes?: number;
  }
): Promise<ValidatedVoiceProductionResult> {
  const project = getProductionProjectForActor(actor, params.projectId);
  const orderedScenes = [...(project.scenes || [])].sort((a, b) => a.order - b.order);

  const sceneScripts = orderedScenes.map((sc, idx) => {
    const seg = (project.script || []).find((s) => s.sceneId === sc.sceneId);
    const headlineLayer = sc.layers.find((l) => l.type === 'text' && l.props?.text);
    const text = String(
      seg?.narrationText || sc.notes || headlineLayer?.props?.text || sc.title || `Scene ${idx + 1}`
    ).trim();
    return {
      sceneId: sc.sceneId,
      title: sc.title,
      originalText: text
    };
  });

  if (sceneScripts.length === 0) {
    throw new ProductionStudioError(
      400,
      'NO_SCENES_FOR_VOICEOVER',
      'Project has no scenes or narration script to generate a voice-over.'
    );
  }

  const combinedOriginal = sceneScripts.map((s) => s.originalText).join(' ');
  const lang = detectLanguageCode(combinedOriginal, params.language);
  const fullPronunciation = applyPronunciationLexiconForTts(combinedOriginal, actor, lang);
  const voiceDescriptor = pickDefaultEdgeVoice(lang, params.voiceId);
  const speed = Math.max(0.75, Math.min(1.35, Number(params.speakingSpeed ?? 1.0)));
  const pauseMs = Math.max(150, Math.min(1200, Number(params.pauseMsBetweenScenes ?? 300)));
  const pitchHzDelta =
    params.emotionStyle === 'calm'
      ? -4
      : params.emotionStyle === 'serious'
      ? -6
      : params.emotionStyle === 'enthusiastic'
      ? 5
      : 0;

  const workDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'voicelab_vo_prod_'));

  try {
    const segResults: GeneratedTtsSegmentResult[] = [];
    let activeVoiceId = voiceDescriptor.voiceId;

    for (let i = 0; i < sceneScripts.length; i++) {
      const scItem = sceneScripts[i];
      const lex = applyPronunciationLexiconForTts(scItem.originalText, actor, lang);
      let okSeg: GeneratedTtsSegmentResult | null = null;
      let lastErr = '';

      for (let attempt = 0; attempt <= 2; attempt++) {
        const rawMp3 = path.join(workDir, `scene_${i}_try_${attempt}.mp3`);
        const wavPath = path.join(workDir, `scene_${i}_try_${attempt}.wav`);
        try {
          const candVoice =
            attempt === 2
              ? BUILTIN_EDGE_NEURAL_VOICES.find(
                  (v) => v.language === lang && v.voiceId !== voiceDescriptor.voiceId
                ) || voiceDescriptor
              : voiceDescriptor;
          await synthesizeEdgeNeuralChunkToFile({
            text: lex.spokenScript,
            voiceId: candVoice.voiceId,
            speed,
            pitchHzDelta,
            outMp3Path: rawMp3
          });
          await convertAudioFileToCanonicalWav(rawMp3, wavPath);

          const integrity = await inspectAudioFileIntegrity(wavPath, {
            expectSpeechNarration: true,
            minDurationSec: 0.35,
            minSampleRateHz: 16000
          });
          if (!integrity.passed) {
            lastErr = integrity.summary;
            continue;
          }
          activeVoiceId = candVoice.voiceId;
          okSeg = {
            segmentIndex: i,
            sceneId: scItem.sceneId,
            originalText: scItem.originalText,
            spokenText: lex.spokenScript,
            engineUsed: 'voicelab-edge-neural-tts',
            voiceUsed: candVoice.voiceId,
            durationSec: integrity.durationSec,
            retriesUsed: attempt,
            integrity,
            filePath: wavPath
          };
          break;
        } catch (err: any) {
          lastErr = err?.message || 'Scene voice-over synthesis error.';
        }
      }

      if (!okSeg) {
        throw new ProductionStudioError(
          502,
          'VOICEOVER_SEGMENT_FAILED',
          `Voice-over failed validation on scene "${scItem.sceneId}" after retries: ${lastErr}`
        );
      }
      segResults.push(okSeg);
    }

    const mergedPath = path.join(workDir, 'project_voiceover_master.wav');
    await mergeValidatedWavSegments({
      segmentPaths: segResults.map((s) => s.filePath),
      pauseMsBetweenSegments: pauseMs,
      outputWavPath: mergedPath,
      workDir
    });

    const masterIntegrity = await inspectAudioFileIntegrity(mergedPath, {
      expectSpeechNarration: true,
      minDurationSec: 0.45,
      minSampleRateHz: 16000
    });
    if (!masterIntegrity.passed) {
      throw new ProductionStudioError(
        502,
        'VOICEOVER_MASTER_INTEGRITY_FAILED',
        `Merged project voice-over failed integrity check: ${masterIntegrity.summary}`
      );
    }

    const wavBuffer = await fs.promises.readFile(mergedPath);

    let cursorMs = 0;
    const timelineSegments = segResults.map((s) => {
      const startMs = cursorMs;
      const durMs = Math.round(s.durationSec * 1000);
      const endMs = startMs + durMs;
      cursorMs = endMs + pauseMs;
      return {
        segmentIndex: s.segmentIndex,
        sceneId: s.sceneId,
        originalText: s.originalText,
        spokenText: s.spokenText,
        startMs,
        endMs,
        durationSec: s.durationSec,
        retriesUsed: s.retriesUsed,
        integrityPassed: s.integrity.passed
      };
    });

    // Save into Project Audio Assets
    const saved = await saveProjectAssetForActor(actor, project.projectId, {
      buffer: wavBuffer,
      originalName: `voicelab_voiceover_${project.projectId}.wav`,
      mimeType: 'audio/wav',
      sourceOrigin: 'voicelab-tts',
      durationSec: masterIntegrity.durationSec,
      voicelabVoiceName: `${activeVoiceId} (VoiceLab Neural Voice-Over)`
    });

    // Optionally synchronize scene durations so video & speech stay tightly aligned
    if (params.syncSceneDurationsToSpeech) {
      const latestProj = getProductionProjectForActor(actor, project.projectId);
      const nextScenes = latestProj.scenes.map((sc) => {
        const match = timelineSegments.find((seg) => seg.sceneId === sc.sceneId);
        if (!match) return sc;
        const targetDurMs = Math.max(2000, Math.round(match.durationSec * 1000 + pauseMs));
        return {
          ...sc,
          durationMs: targetDurMs,
          layers: sc.layers.map((ly) => ({
            ...ly,
            endMs: Math.max(ly.startMs + 400, targetDurMs)
          }))
        };
      });
      await updateProductionProject(actor, project.projectId, {
        scenes: nextScenes
      });
    }

    const finalProject = await attachAudioAssetToProjectTimeline({
      actor,
      projectId: project.projectId,
      asset: saved.asset,
      role: 'narration',
      startMs: 0,
      durationMs: Math.round(masterIntegrity.durationSec * 1000),
      volume: 1.0,
      replaceRoleTrackClips: true
    });

    return {
      originalScript: combinedOriginal,
      spokenScript: fullPronunciation.spokenScript,
      pronunciationReport: fullPronunciation,
      engineUsed: 'voicelab-edge-neural-tts',
      voiceUsed: activeVoiceId,
      language: lang,
      durationSec: masterIntegrity.durationSec,
      wavBuffer,
      integrity: masterIntegrity,
      segments: timelineSegments,
      savedAsset: saved.asset,
      project: finalProject
    };
  } finally {
    await fs.promises.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}
