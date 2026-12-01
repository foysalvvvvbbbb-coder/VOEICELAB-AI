import { execFile } from 'child_process';
import crypto from 'crypto';
import express from 'express';
import fs from 'fs';
import multer from 'multer';
import path from 'path';
import { promisify } from 'util';
import type {
  ExternalCredentialScope,
  ExternalProviderId,
  ExternalSrtGenerationResult,
  ExternalTtsSynthesisParams
} from '../types/externalStudio.ts';
import type { SrtSegment, SrtWordTimestamp } from '../types/voicelab.ts';
import { executeMultilingualSrtPipeline } from './aiPipelines.ts';
import {
  enforceAndValidateSrtTimelineIntegrity,
  formatSegmentsToSrt,
  msToSrtTimestamp
} from './audioDsp.ts';
import { ExternalProviderApiError } from './externalProviders/httpSafety.ts';
import {
  EXTERNAL_PROVIDER_CATALOG,
  getExternalModelDescriptor,
  getExternalProviderDescriptor
} from './externalProviders/providerCatalog.ts';
import { getExternalProviderAdapter } from './externalProviders/registry.ts';
import {
  attachSrtToExternalGeneration,
  type CallerActorContext,
  convertAndPersistExternalAudio,
  createExternalApiKey,
  deleteExternalGenerationForActor,
  getCachedVoicesForKey,
  getExternalAudioDir,
  getExternalGenerationIfOwned,
  getExternalUploadsDir,
  getUsageSummaryForActor,
  invalidateVoiceCacheForKey,
  listExternalHistoryForActor,
  listKeysForActor,
  recordExternalKeyTestResult,
  recordExternalUsage,
  resolveAuthorizedKeyAndCredentials,
  resolveSafeExternalChild,
  revokeOrDeleteExternalKey,
  saveCachedVoicesForKey,
  saveExternalGenerationRecord,
  updateExternalKeyConfig
} from './externalStudioStore.ts';

const execFileAsync = promisify(execFile);

const ALLOWED_AUDIO_EXTS = new Set(['.wav', '.mp3', '.m4a', '.flac', '.ogg', '.aac', '.webm', '.mp4']);

function wrapTwoLines(words: string[], maxLineChars: number): string {
  const full = words.join(' ').replace(/\s+/g, ' ').trim();
  if (Array.from(full).length <= maxLineChars || words.length <= 1) return full;

  let bestIdx = Math.ceil(words.length / 2);
  let bestDiff = Infinity;
  for (let i = 1; i < words.length; i++) {
    const l1 = words.slice(0, i).join(' ');
    const l2 = words.slice(i).join(' ');
    const len1 = Array.from(l1).length;
    const len2 = Array.from(l2).length;
    if (len1 <= maxLineChars && len2 <= maxLineChars) {
      const diff = Math.abs(len1 - len2);
      if (diff < bestDiff) {
        bestDiff = diff;
        bestIdx = i;
      }
    }
  }
  return `${words.slice(0, bestIdx).join(' ')}\n${words.slice(bestIdx).join(' ')}`;
}

function buildSrtSegmentsFromWordTimestamps(
  words: SrtWordTimestamp[],
  languageCode: string,
  durationSec: number
): SrtSegment[] {
  if (words.length === 0) return [];
  const maxLineChars = languageCode.startsWith('en') ? 42 : 36;
  const maxBlockChars = maxLineChars * 2;
  const segments: SrtSegment[] = [];

  let bucket: SrtWordTimestamp[] = [];
  let charSum = 0;

  const flushBucket = () => {
    if (bucket.length === 0) return;
    const startMs = Math.max(0, bucket[0].startTimeMs);
    const endMs = Math.max(startMs + 80, bucket[bucket.length - 1].endTimeMs);
    const text = wrapTwoLines(
      bucket.map((w) => w.word),
      maxLineChars
    );
    segments.push({
      id: segments.length + 1,
      startTimeMs: startMs,
      endTimeMs: endMs,
      startTimestamp: msToSrtTimestamp(startMs),
      endTimestamp: msToSrtTimestamp(endMs),
      text,
      timingSource: 'word-timestamps'
    });
    bucket = [];
    charSum = 0;
  };

  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const prev = bucket[bucket.length - 1];
    const gapFromPrev = prev ? w.startTimeMs - prev.endTimeMs : 0;
    const wLen = Array.from(w.word).length + 1;
    const blockSpan = bucket.length > 0 ? w.endTimeMs - bucket[0].startTimeMs : 0;

    if (bucket.length > 0 && (gapFromPrev > 650 || charSum + wLen > maxBlockChars || blockSpan > 5500)) {
      flushBucket();
    }

    bucket.push(w);
    charSum += wLen;

    if (/[.!?।॥]$/.test(w.word) && bucket.length >= 2) {
      flushBucket();
    }
  }
  flushBucket();

  const { segments: validated } = enforceAndValidateSrtTimelineIntegrity(
    segments,
    Math.max(1, durationSec),
    words.map((w) => w.word).join(' ')
  );
  return validated;
}

async function probeAudioDurationSeconds(filePath: string): Promise<number> {
  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      ['-v', 'quiet', '-print_format', 'json', '-show_format', filePath],
      { timeout: 10_000 }
    );
    const parsed = JSON.parse(stdout) as { format?: { duration?: string } };
    const dur = Number(parsed?.format?.duration || 0);
    if (Number.isFinite(dur) && dur > 0) return dur;
  } catch {
    // Fallback below
  }
  return 2.0;
}

export interface ExternalStudioMiddlewareDeps {
  requireAuthenticatedSession: express.RequestHandler;
  resolveCallerActor: (req: express.Request) => Promise<CallerActorContext>;
}

export function createExternalStudioRouter(deps: ExternalStudioMiddlewareDeps): express.Router {
  const router = express.Router();

  const uploadStorage = multer.diskStorage({
    destination: (_req, _file, cb) => {
      cb(null, getExternalUploadsDir());
    },
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname || '').toLowerCase() || '.wav';
      const safeExt = ALLOWED_AUDIO_EXTS.has(ext) ? ext : '.wav';
      cb(null, `extup_${Date.now()}_${crypto.randomBytes(4).toString('hex')}${safeExt}`);
    }
  });

  const uploadExternalAudio = multer({
    storage: uploadStorage,
    limits: { fileSize: 50 * 1024 * 1024, files: 1 }
  });

  function sendRouterError(res: express.Response, err: unknown) {
    if (err instanceof ExternalProviderApiError) {
      res.status(err.statusCode).type('application/json').json({
        error: err.message,
        code: err.code,
        providerId: err.providerId
      });
      return;
    }
    const msg = err instanceof Error ? err.message : 'External Voice Studio operation failed.';
    res.status(400).type('application/json').json({
      error: msg,
      code: 'EXTERNAL_STUDIO_ERROR'
    });
  }

  // 1. Catalog of all 10 providers + caller's available keys summary
  router.get('/providers', async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const keys = listKeysForActor(actor);
      res.status(200).type('application/json').json({
        providers: EXTERNAL_PROVIDER_CATALOG,
        keys
      });
    } catch (err) {
      sendRouterError(res, err);
    }
  });

  // 2. API Key Management (Strictly isolated & encrypted; never returns raw keys)
  router.get('/keys', async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const providerId = typeof req.query.providerId === 'string'
        ? (req.query.providerId as ExternalProviderId)
        : undefined;
      res.status(200).type('application/json').json({
        keys: listKeysForActor(actor, providerId)
      });
    } catch (err) {
      sendRouterError(res, err);
    }
  });

  router.post('/keys', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const body = req.body || {};
      const providerId = String(body.providerId || '').trim() as ExternalProviderId;
      const scope = (String(body.scope || 'personal').trim() || 'personal') as ExternalCredentialScope;
      const label = String(body.label || '').trim();
      const credentials = body.credentials && typeof body.credentials === 'object' ? body.credentials : {};

      const created = await createExternalApiKey({
        actor,
        providerId,
        scope,
        label,
        credentials,
        permissions: body.permissions,
        sharedLimits: body.sharedLimits
      });

      res.status(201).type('application/json').json({ key: created });
    } catch (err) {
      sendRouterError(res, err);
    }
  });

  router.post('/keys/:keyId/test', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const keyId = String(req.params.keyId || '').trim();
      const allKeys = listKeysForActor(actor);
      const targetSummary = allKeys.find((k) => k.keyId === keyId);
      if (!targetSummary) {
        res.status(404).type('application/json').json({ error: 'API Key not found or unauthorized.' });
        return;
      }

      const { keyRecord, credentials } = resolveAuthorizedKeyAndCredentials({
        actor,
        providerId: targetSummary.providerId,
        requestedKeyId: keyId,
        operation: 'key_test'
      });

      const adapter = getExternalProviderAdapter(keyRecord.providerId);
      const testRes = await adapter.testCredentials(credentials);
      await recordExternalKeyTestResult(keyRecord.keyId, testRes);
      await recordExternalUsage({
        actor,
        providerId: keyRecord.providerId,
        keyId: keyRecord.keyId,
        keyScope: keyRecord.scope,
        operation: 'key_test',
        charsUsed: 0,
        audioSeconds: 0
      });

      const refreshed = listKeysForActor(actor).find((k) => k.keyId === keyId);
      res.status(200).type('application/json').json({
        testResult: testRes,
        key: refreshed
      });
    } catch (err) {
      const actor = await deps.resolveCallerActor(req).catch(() => null);
      const keyId = String(req.params.keyId || '').trim();
      if (actor && keyId && err instanceof Error) {
        await recordExternalKeyTestResult(keyId, {
          ok: false,
          message: err.message
        }).catch(() => {});
      }
      sendRouterError(res, err);
    }
  });

  router.patch('/keys/:keyId', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const updated = await updateExternalKeyConfig({
        actor,
        keyId: String(req.params.keyId || '').trim(),
        label: req.body?.label,
        isActive: req.body?.isActive,
        isRevoked: req.body?.isRevoked,
        permissions: req.body?.permissions,
        sharedLimits: req.body?.sharedLimits
      });
      res.status(200).type('application/json').json({ key: updated });
    } catch (err) {
      sendRouterError(res, err);
    }
  });

  router.delete('/keys/:keyId', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const hard = req.query.hard === '1' || req.query.hard === 'true';
      await revokeOrDeleteExternalKey(actor, String(req.params.keyId || '').trim(), hard);
      res.status(200).type('application/json').json({ ok: true, revoked: !hard, deleted: hard });
    } catch (err) {
      sendRouterError(res, err);
    }
  });

  // 3. Generation History & Usage Summary
  router.get('/history', async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const providerId = typeof req.query.providerId === 'string'
        ? (req.query.providerId as ExternalProviderId)
        : undefined;
      res.status(200).type('application/json').json({
        history: listExternalHistoryForActor(actor, providerId)
      });
    } catch (err) {
      sendRouterError(res, err);
    }
  });

  router.delete('/history/:generationId', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const deleted = await deleteExternalGenerationForActor(
        actor,
        String(req.params.generationId || '').trim()
      );
      if (!deleted) {
        res.status(404).type('application/json').json({ error: 'Generation record not found.' });
        return;
      }
      res.status(200).type('application/json').json({ ok: true });
    } catch (err) {
      sendRouterError(res, err);
    }
  });

  router.get('/usage', async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      res.status(200).type('application/json').json(getUsageSummaryForActor(actor));
    } catch (err) {
      sendRouterError(res, err);
    }
  });

  // 4. Protected Private Audio Playback & WAV/MP3 Downloads
  router.get('/audio/:generationId/:format', async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const generationId = String(req.params.generationId || '').trim();
      const format = req.params.format === 'mp3' ? 'mp3' : 'wav';
      const record = getExternalGenerationIfOwned(actor, generationId);
      if (!record) {
        res.status(403).type('application/json').json({
          error: 'Access denied or generated audio record does not exist.'
        });
        return;
      }

      const filePath = resolveSafeExternalChild(getExternalAudioDir(), `${generationId}.${format}`);
      if (!filePath || !fs.existsSync(filePath)) {
        res.status(404).type('application/json').json({ error: 'Audio file not found.' });
        return;
      }

      const stat = await fs.promises.stat(filePath);
      res.setHeader('Content-Type', format === 'mp3' ? 'audio/mpeg' : 'audio/wav');
      res.setHeader('Content-Length', String(stat.size));
      res.setHeader('Accept-Ranges', 'bytes');
      if (req.query.download === '1' || req.query.download === 'true') {
        res.setHeader(
          'Content-Disposition',
          `attachment; filename="${record.providerId}_${generationId}.${format}"`
        );
      }
      fs.createReadStream(filePath).pipe(res);
    } catch (err) {
      sendRouterError(res, err);
    }
  });

  // 5. Provider Voice Library & Live Models
  router.get('/:providerId/voices', async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const providerId = String(req.params.providerId || '').trim() as ExternalProviderId;
      const descriptor = getExternalProviderDescriptor(providerId);
      if (!descriptor) {
        res.status(400).type('application/json').json({ error: 'Unknown provider.' });
        return;
      }

      const requestedKeyId = typeof req.query.keyId === 'string' ? req.query.keyId : undefined;
      const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';

      const { keyRecord, credentials } = resolveAuthorizedKeyAndCredentials({
        actor,
        providerId,
        requestedKeyId,
        operation: 'voice_list'
      });

      if (!forceRefresh) {
        const cached = getCachedVoicesForKey(actor, providerId, keyRecord.keyId);
        if (cached) {
          res.status(200).type('application/json').json({
            providerId,
            keyId: keyRecord.keyId,
            voices: cached.voices,
            models: cached.models && cached.models.length > 0 ? cached.models : descriptor.defaultModels,
            cached: true
          });
          return;
        }
      }

      const adapter = getExternalProviderAdapter(providerId);
      const result = await adapter.listVoices(credentials, keyRecord.keyId);
      await saveCachedVoicesForKey(actor, providerId, keyRecord.keyId, result.voices, result.models);
      await recordExternalUsage({
        actor,
        providerId,
        keyId: keyRecord.keyId,
        keyScope: keyRecord.scope,
        operation: 'voice_list',
        charsUsed: 0,
        audioSeconds: 0
      });

      res.status(200).type('application/json').json({
        providerId,
        keyId: keyRecord.keyId,
        voices: result.voices,
        models: result.models && result.models.length > 0 ? result.models : descriptor.defaultModels,
        cached: false
      });
    } catch (err) {
      sendRouterError(res, err);
    }
  });

  router.get('/:providerId/voices/:voiceId/preview', async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const providerId = String(req.params.providerId || '').trim() as ExternalProviderId;
      const voiceId = String(req.params.voiceId || '').trim();
      const requestedKeyId = typeof req.query.keyId === 'string' ? req.query.keyId : undefined;

      const { keyRecord, credentials } = resolveAuthorizedKeyAndCredentials({
        actor,
        providerId,
        requestedKeyId,
        operation: 'voice_list'
      });

      const adapter = getExternalProviderAdapter(providerId);
      const cached = getCachedVoicesForKey(actor, providerId, keyRecord.keyId);
      const cachedVoice = cached?.voices.find((v) => v.voiceId === voiceId);

      if (adapter.fetchPreviewAudio) {
        const preview = await adapter.fetchPreviewAudio(credentials, voiceId, cachedVoice?.previewUrl);
        if (preview) {
          res.setHeader('Content-Type', preview.mimeType || 'audio/mpeg');
          res.setHeader('Content-Length', String(preview.buffer.length));
          res.status(200).send(preview.buffer);
          return;
        }
      }

      // Fallback: synthesize a short sample line using that voice if provider has no static preview URL
      const descriptor = getExternalProviderDescriptor(providerId);
      const defaultModel = descriptor?.defaultModels[0]?.modelId || '';
      const sampleText =
        cachedVoice?.languageCode?.startsWith('bn')
          ? 'নমস্কার, এটি একটি কণ্ঠস্বরের নমুনা।'
          : 'Hello, this is a preview of this external studio voice.';
      const synth = await adapter.synthesizeSpeech(credentials, {
        keyId: keyRecord.keyId,
        voiceId,
        modelId: defaultModel,
        text: sampleText
      });
      res.setHeader('Content-Type', synth.mimeType || 'audio/mpeg');
      res.setHeader('Content-Length', String(synth.audioBuffer.length));
      res.status(200).send(synth.audioBuffer);
    } catch (err) {
      sendRouterError(res, err);
    }
  });

  // 6. External Text-to-Speech Generation
  router.post('/:providerId/tts', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const providerId = String(req.params.providerId || '').trim() as ExternalProviderId;
      const descriptor = getExternalProviderDescriptor(providerId);
      if (!descriptor) {
        res.status(400).type('application/json').json({ error: 'Unknown provider.' });
        return;
      }

      const body = (req.body || {}) as Partial<ExternalTtsSynthesisParams>;
      const text = String(body.text || '').trim();
      if (!text) {
        res.status(400).type('application/json').json({ error: 'Input text cannot be empty.' });
        return;
      }

      const modelId = String(body.modelId || descriptor.defaultModels[0]?.modelId || '').trim();
      const modelMeta = getExternalModelDescriptor(providerId, modelId);
      const maxChars = modelMeta?.maxCharsPerRequest || 10000;
      if (text.length > maxChars) {
        res.status(400).type('application/json').json({
          error: `Text length (${text.length}) exceeds ${modelMeta?.name || modelId} limit of ${maxChars} characters.`
        });
        return;
      }

      const voiceId = String(body.voiceId || '').trim();
      if (!voiceId) {
        res.status(400).type('application/json').json({ error: 'Please select a voice first.' });
        return;
      }

      const { keyRecord, credentials } = resolveAuthorizedKeyAndCredentials({
        actor,
        providerId,
        requestedKeyId: body.keyId,
        operation: 'tts',
        plannedChars: text.length
      });

      const adapter = getExternalProviderAdapter(providerId);
      const synth = await adapter.synthesizeSpeech(credentials, {
        keyId: keyRecord.keyId,
        voiceId,
        voiceName: body.voiceName,
        modelId,
        text,
        languageCode: body.languageCode,
        stability: body.stability,
        similarityBoost: body.similarityBoost,
        style: body.style,
        useSpeakerBoost: body.useSpeakerBoost,
        speed: body.speed,
        pitch: body.pitch,
        instructions: body.instructions,
        voiceStyleTag: body.voiceStyleTag,
        emotion: body.emotion
      });

      const generationId = `eg_${providerId}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
      const persisted = await convertAndPersistExternalAudio({
        generationId,
        rawBuffer: synth.audioBuffer,
        sourceExt: synth.sourceExt
      });

      const nowMs = Date.now();
      const parametersUsed: Record<string, string | number | boolean> = { modelId };
      if (typeof body.stability === 'number') parametersUsed.stability = body.stability;
      if (typeof body.similarityBoost === 'number') parametersUsed.similarityBoost = body.similarityBoost;
      if (typeof body.style === 'number') parametersUsed.style = body.style;
      if (typeof body.useSpeakerBoost === 'boolean') parametersUsed.useSpeakerBoost = body.useSpeakerBoost;
      if (typeof body.speed === 'number') parametersUsed.speed = body.speed;
      if (typeof body.pitch === 'number') parametersUsed.pitch = body.pitch;
      if (body.voiceStyleTag) parametersUsed.voiceStyleTag = body.voiceStyleTag;
      if (body.emotion) parametersUsed.emotion = body.emotion;

      const record = {
        generationId,
        providerId,
        providerName: descriptor.name,
        keyId: keyRecord.keyId,
        keyScope: keyRecord.scope,
        ownerUid: actor.uid,
        voiceId,
        voiceName: String(body.voiceName || voiceId).trim(),
        modelId: synth.remoteModelUsed || modelId,
        languageCode: String(body.languageCode || 'auto'),
        text,
        textPreview: text.slice(0, 120),
        charCount: text.length,
        durationSeconds: persisted.durationSeconds,
        sampleRateHz: persisted.sampleRateHz,
        wavUrl: `/api/external-studio/audio/${generationId}/wav`,
        mp3Url: `/api/external-studio/audio/${generationId}/mp3`,
        parametersUsed,
        createdAt: new Date(nowMs).toISOString(),
        createdAtMs: nowMs
      };

      await saveExternalGenerationRecord(actor, record);
      await recordExternalUsage({
        actor,
        providerId,
        keyId: keyRecord.keyId,
        keyScope: keyRecord.scope,
        operation: 'tts',
        charsUsed: text.length,
        audioSeconds: persisted.durationSeconds,
        modelId: record.modelId
      });

      res.status(200).type('application/json').json({ generation: record });
    } catch (err) {
      sendRouterError(res, err);
    }
  });

  // 7. External Voice Cloning (Strictly guarded to capable providers & permitted keys)
  router.post(
    '/:providerId/clone',
    deps.requireAuthenticatedSession,
    uploadExternalAudio.single('referenceAudio'),
    async (req, res) => {
      const uploadedFile = req.file;
      try {
        const actor = await deps.resolveCallerActor(req);
        const providerId = String(req.params.providerId || '').trim() as ExternalProviderId;
        const descriptor = getExternalProviderDescriptor(providerId);
        if (!descriptor) {
          res.status(400).type('application/json').json({ error: 'Unknown provider.' });
          return;
        }
        if (!descriptor.supportsVoiceCloning) {
          res.status(400).type('application/json').json({
            error: `${descriptor.name} does not support instant voice cloning via its public API.`
          });
          return;
        }
        if (!uploadedFile) {
          res.status(400).type('application/json').json({
            error: 'Reference audio file is required for voice cloning.'
          });
          return;
        }

        const consentConfirmed =
          req.body?.consentConfirmed === true || req.body?.consentConfirmed === 'true';
        if (!consentConfirmed) {
          res.status(400).type('application/json').json({
            error: 'Explicit voice owner consent confirmation is required before cloning.'
          });
          return;
        }

        const name = String(req.body?.name || '').trim();
        if (!name) {
          res.status(400).type('application/json').json({ error: 'Voice name is required.' });
          return;
        }

        const { keyRecord, credentials } = resolveAuthorizedKeyAndCredentials({
          actor,
          providerId,
          requestedKeyId: typeof req.body?.keyId === 'string' ? req.body.keyId : undefined,
          operation: 'voice_clone'
        });

        const adapter = getExternalProviderAdapter(providerId);
        if (!adapter.cloneVoice) {
          res.status(400).type('application/json').json({
            error: `${descriptor.name} adapter does not support voice cloning.`
          });
          return;
        }

        const clonedVoice = await adapter.cloneVoice(credentials, keyRecord.keyId, {
          name,
          description: String(req.body?.description || '').trim(),
          languageCode: String(req.body?.languageCode || 'auto').trim(),
          referenceFilePath: uploadedFile.path,
          referenceFileName: uploadedFile.originalname || 'reference.wav',
          mimeType: uploadedFile.mimetype || 'audio/wav'
        });

        await invalidateVoiceCacheForKey(keyRecord.keyId);
        await recordExternalUsage({
          actor,
          providerId,
          keyId: keyRecord.keyId,
          keyScope: keyRecord.scope,
          operation: 'voice_clone',
          charsUsed: 0,
          audioSeconds: 0
        });

        res.status(201).type('application/json').json({ voice: clonedVoice });
      } catch (err) {
        sendRouterError(res, err);
      } finally {
        if (uploadedFile?.path) {
          await fs.promises.unlink(uploadedFile.path).catch(() => {});
        }
      }
    }
  );

  router.delete('/:providerId/voices/:voiceId', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const providerId = String(req.params.providerId || '').trim() as ExternalProviderId;
      const voiceId = String(req.params.voiceId || '').trim();
      const descriptor = getExternalProviderDescriptor(providerId);
      if (!descriptor || !descriptor.supportsCloneDeletion) {
        res.status(400).type('application/json').json({
          error: 'Voice deletion is not supported for this provider.'
        });
        return;
      }

      const requestedKeyId = typeof req.query.keyId === 'string' ? req.query.keyId : undefined;
      const { keyRecord, credentials } = resolveAuthorizedKeyAndCredentials({
        actor,
        providerId,
        requestedKeyId,
        operation: 'voice_delete'
      });

      const adapter = getExternalProviderAdapter(providerId);
      if (!adapter.deleteClonedVoice) {
        res.status(400).type('application/json').json({ error: 'Clone deletion unavailable.' });
        return;
      }

      await adapter.deleteClonedVoice(credentials, voiceId);
      await invalidateVoiceCacheForKey(keyRecord.keyId);
      await recordExternalUsage({
        actor,
        providerId,
        keyId: keyRecord.keyId,
        keyScope: keyRecord.scope,
        operation: 'voice_delete',
        charsUsed: 0,
        audioSeconds: 0
      });

      res.status(200).type('application/json').json({ ok: true });
    } catch (err) {
      sendRouterError(res, err);
    }
  });

  // 8. Audio-to-SRT inside External Voice Studio (from generated audio ID OR uploaded audio)
  router.post(
    '/:providerId/srt',
    deps.requireAuthenticatedSession,
    uploadExternalAudio.single('audio'),
    async (req, res) => {
      const uploadedFile = req.file;
      try {
        const startMs = Date.now();
        const actor = await deps.resolveCallerActor(req);
        const providerId = String(req.params.providerId || '').trim() as ExternalProviderId;
        const descriptor = getExternalProviderDescriptor(providerId);
        if (!descriptor) {
          res.status(400).type('application/json').json({ error: 'Unknown provider.' });
          return;
        }

        const generationId = String(req.body?.generationId || '').trim();
        const requestedLanguage = String(req.body?.languageCode || 'auto').trim();
        const sttPreference = String(req.body?.sttPreference || 'auto').trim(); // 'auto' | 'native' | 'voicelab'
        const requestedKeyId = typeof req.body?.keyId === 'string' ? req.body.keyId : undefined;

        let targetAudioPath = '';
        let targetFileName = 'external_audio.wav';
        let durationSeconds = 2;

        if (generationId) {
          const genRecord = getExternalGenerationIfOwned(actor, generationId);
          if (!genRecord) {
            res.status(403).type('application/json').json({
              error: 'Generated audio not found or you do not have ownership permission.'
            });
            return;
          }
          const wavCandidate = resolveSafeExternalChild(getExternalAudioDir(), `${generationId}.wav`);
          if (!wavCandidate || !fs.existsSync(wavCandidate)) {
            res.status(404).type('application/json').json({ error: 'Generated WAV file missing.' });
            return;
          }
          targetAudioPath = wavCandidate;
          targetFileName = `${generationId}.wav`;
          durationSeconds = genRecord.durationSeconds || (await probeAudioDurationSeconds(wavCandidate));
        } else if (uploadedFile) {
          targetAudioPath = uploadedFile.path;
          targetFileName = uploadedFile.originalname || 'uploaded_audio.wav';
          durationSeconds = await probeAudioDurationSeconds(uploadedFile.path);
        } else {
          res.status(400).type('application/json').json({
            error: 'Provide either a generationId from External Studio TTS or an uploaded audio file.'
          });
          return;
        }

        let srtResult: ExternalSrtGenerationResult | null = null;
        const adapter = getExternalProviderAdapter(providerId);

        const canTryNative =
          sttPreference !== 'voicelab' &&
          descriptor.supportsNativeStt &&
          Boolean(adapter.transcribeAudio);

        if (canTryNative && adapter.transcribeAudio) {
          try {
            const { keyRecord, credentials } = resolveAuthorizedKeyAndCredentials({
              actor,
              providerId,
              requestedKeyId,
              operation: 'stt'
            });
            const sttOut = await adapter.transcribeAudio(
              credentials,
              targetAudioPath,
              requestedLanguage
            );

            let finalSegments: SrtSegment[] = [];
            if (sttOut.words.length > 0) {
              finalSegments = buildSrtSegmentsFromWordTimestamps(
                sttOut.words,
                sttOut.languageCode || requestedLanguage,
                durationSeconds
              );
            } else if (sttOut.segments && sttOut.segments.length > 0) {
              const rawSegs: SrtSegment[] = sttOut.segments.map((s, idx) => ({
                id: idx + 1,
                startTimeMs: s.startMs,
                endTimeMs: s.endMs,
                startTimestamp: msToSrtTimestamp(s.startMs),
                endTimestamp: msToSrtTimestamp(s.endMs),
                text: s.text,
                timingSource: 'word-timestamps'
              }));
              finalSegments = enforceAndValidateSrtTimelineIntegrity(
                rawSegs,
                durationSeconds,
                sttOut.transcript
              ).segments;
            } else if (sttOut.transcript.trim()) {
              const totalMs = Math.max(1000, Math.round(durationSeconds * 1000));
              finalSegments = enforceAndValidateSrtTimelineIntegrity(
                [
                  {
                    id: 1,
                    startTimeMs: 0,
                    endTimeMs: totalMs,
                    startTimestamp: msToSrtTimestamp(0),
                    endTimestamp: msToSrtTimestamp(totalMs),
                    text: sttOut.transcript.trim(),
                    timingSource: 'acoustic-energy-aligned'
                  }
                ],
                durationSeconds,
                sttOut.transcript
              ).segments;
            }

            if (finalSegments.length > 0) {
              const rawSrtContent = formatSegmentsToSrt(finalSegments);
              await recordExternalUsage({
                actor,
                providerId,
                keyId: keyRecord.keyId,
                keyScope: keyRecord.scope,
                operation: 'stt',
                charsUsed: sttOut.transcript.length,
                audioSeconds: durationSeconds,
                modelId: sttOut.modelUsed
              });
              srtResult = {
                generationId: generationId || undefined,
                providerId,
                engineUsed: 'provider-native-stt',
                engineLabel: `${descriptor.nativeSttLabel} (${sttOut.modelUsed})`,
                languageDetected: sttOut.languageCode || requestedLanguage,
                durationSeconds,
                segments: finalSegments,
                rawSrtContent,
                processingTimeMs: Date.now() - startMs
              };
            }
          } catch (nativeErr) {
            if (sttPreference === 'native') {
              throw nativeErr;
            }
            // Otherwise cleanly fall back to VoiceLab Multilingual ASR Engine
          }
        }

        if (!srtResult) {
          const voiceLabRes = await executeMultilingualSrtPipeline({
            jobId: `extsrt_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
            filePath: targetAudioPath,
            originalFileName: targetFileName,
            durationSeconds,
            requestedLanguage: requestedLanguage || 'auto',
            audioPreviewUrl: generationId
              ? `/api/external-studio/audio/${generationId}/wav`
              : ''
          });

          srtResult = {
            generationId: generationId || undefined,
            providerId,
            engineUsed: 'voicelab-asr-fallback',
            engineLabel: `VoiceLab Multilingual ASR (${voiceLabRes.modelUsed})`,
            languageDetected: voiceLabRes.detectedLanguageName || voiceLabRes.detectedLanguageCode,
            durationSeconds: voiceLabRes.durationSeconds,
            segments: voiceLabRes.segments,
            rawSrtContent: voiceLabRes.rawSrtContent,
            processingTimeMs: Date.now() - startMs
          };
        }

        if (generationId && srtResult.segments.length > 0) {
          await attachSrtToExternalGeneration(
            actor,
            generationId,
            srtResult.segments,
            srtResult.rawSrtContent,
            srtResult.engineLabel
          );
        }

        res.status(200).type('application/json').json({ srtResult });
      } catch (err) {
        sendRouterError(res, err);
      } finally {
        if (uploadedFile?.path) {
          await fs.promises.unlink(uploadedFile.path).catch(() => {});
        }
      }
    }
  );

  router.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (err instanceof multer.MulterError) {
      res.status(400).type('application/json').json({
        error: err.message || 'Invalid file upload field or size.',
        code: 'UPLOAD_VALIDATION_ERROR'
      });
      return;
    }
    sendRouterError(res, err);
  });

  return router;
}
