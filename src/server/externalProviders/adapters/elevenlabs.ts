import fs from 'fs';
import path from 'path';
import type {
  ExternalProviderModelDescriptor,
  ExternalTtsSynthesisParams,
  ExternalVoiceItem
} from '../../../types/externalStudio.ts';
import type { SrtWordTimestamp } from '../../../types/voicelab.ts';
import {
  ExternalProviderApiError,
  extractProviderHttpError,
  providerFetch
} from '../httpSafety.ts';
import { getExternalModelDescriptor } from '../providerCatalog.ts';
import type {
  DecryptedProviderCredentials,
  ExternalProviderAdapter,
  ProviderCloneInput,
  ProviderSttOutput,
  ProviderSynthesisOutput,
  ProviderTestResult
} from '../types.ts';

const ELEVENLABS_API_HOSTS = ['api.elevenlabs.io'];
const ELEVENLABS_PREVIEW_HOSTS = ['api.elevenlabs.io', 'storage.googleapis.com'];

function requireApiKey(creds: DecryptedProviderCredentials): string {
  const apiKey = String(creds.apiKey || '').trim();
  if (!apiKey) {
    throw new ExternalProviderApiError(
      'elevenlabs',
      400,
      'MISSING_API_KEY',
      'ElevenLabs API Key is required.'
    );
  }
  return apiKey;
}

function mapModelCapabilities(modelId: string, name: string, description: string, maxChars: number, languages: Array<{ language_id?: string; name?: string }>): ExternalProviderModelDescriptor {
  const lower = modelId.toLowerCase();
  const supportsBengali =
    lower.includes('v3') ||
    lower.includes('multilingual_v2') ||
    lower.includes('flash_v2_5') ||
    lower.includes('turbo_v2_5') ||
    languages.some((l) => String(l.language_id || '').toLowerCase() === 'bn');

  const isV3 = lower === 'eleven_v3' || lower.startsWith('eleven_v3');
  const isMultilingualV2 = lower.includes('multilingual_v2');
  const isFlashOrTurbo = lower.includes('flash') || lower.includes('turbo');

  const langLabel =
    languages.length > 0
      ? `${languages.length} Languages${supportsBengali ? ' (incl. Bengali)' : ''}`
      : supportsBengali
      ? 'Multilingual (incl. Bengali)'
      : 'English';

  return {
    modelId,
    name: name || modelId,
    description: description || 'ElevenLabs neural synthesis model.',
    supportsBengali,
    languagesLabel: langLabel,
    maxCharsPerRequest: maxChars > 0 ? maxChars : 5000,
    parameters: {
      stability: true,
      similarityBoost: !isV3,
      style: isMultilingualV2,
      useSpeakerBoost: isMultilingualV2,
      speed: !isV3 && (isMultilingualV2 || isFlashOrTurbo),
      speedMin: 0.7,
      speedMax: 1.2,
      pitch: false,
      instructions: false,
      voiceStyleTag: false,
      emotion: false
    }
  };
}

function mapVoiceObject(v: any, keyId: string): ExternalVoiceItem {
  const voiceId = String(v?.voice_id || '').trim();
  const rawCat = String(v?.category || 'premade').toLowerCase();
  const category: ExternalVoiceItem['category'] =
    rawCat === 'cloned'
      ? 'cloned'
      : rawCat === 'generated'
      ? 'generated'
      : rawCat === 'professional'
      ? 'professional'
      : 'premade';
  const labels =
    v?.labels && typeof v.labels === 'object'
      ? Object.fromEntries(
          Object.entries(v.labels)
            .filter(([, val]) => typeof val === 'string')
            .map(([k, val]) => [k, String(val)])
        )
      : {};
  const langRaw = String(labels.language || labels.lang || 'multilingual').trim();
  const previewUrl = typeof v?.preview_url === 'string' ? v.preview_url.trim() : '';
  const isCustomClone = category === 'cloned' || category === 'generated';

  return {
    voiceId,
    providerId: 'elevenlabs',
    keyId,
    name: String(v?.name || 'Unnamed Voice').trim(),
    category,
    isCustomClone,
    isDeletable: isCustomClone,
    description: String(v?.description || labels.description || '').trim(),
    languageCode: langRaw.toLowerCase(),
    languageLabel: langRaw || 'Multilingual',
    gender: labels.gender || undefined,
    accent: labels.accent || undefined,
    previewUrl: previewUrl || undefined,
    hasPreviewAudio: Boolean(previewUrl),
    supportedModelIds: Array.isArray(v?.high_quality_base_model_ids)
      ? v.high_quality_base_model_ids.map(String)
      : [],
    labels
  };
}

function getElevenLabsVoicePriorityScore(v: ExternalVoiceItem): number {
  const name = `${v.name}`.toLowerCase();
  const meta = `${v.description || ''} ${Object.values(v.labels || {}).join(' ')}`.toLowerCase();
  const lang = `${v.languageCode || ''} ${v.languageLabel || ''}`.toLowerCase();

  if (/bunty.*punch|punch.*bunty|বান্টি.*পাঞ্চ/i.test(name)) return 0;
  if (/\bbunty\b|bunty|বান্টি/i.test(name)) return 1;
  if (/\bpunch\b|punch|পাঞ্চ/i.test(name)) return 2;
  if (/subhajit|subhojit|shubhajit|shubhojit|shuvojeet|subhajeet|শুভজিৎ|শুভজিত/i.test(name)) return 3;
  if (/bunty|punch|subhajit|subhojit|shubhajit|shubhojit|বান্টি|পাঞ্চ|শুভজিৎ/i.test(meta)) return 4;
  if (/\bbn\b|bengali|bangla|বাংলা/i.test(lang) || /\bbn\b|bengali|bangla|বাংলা/i.test(meta)) return 5;
  if (v.isCustomClone) return 6;
  return 7;
}

export const elevenLabsAdapter: ExternalProviderAdapter = {
  providerId: 'elevenlabs',

  async testCredentials(creds: DecryptedProviderCredentials): Promise<ProviderTestResult> {
    const apiKey = requireApiKey(creds);
    const res = await providerFetch(
      'elevenlabs',
      'https://api.elevenlabs.io/v1/user/subscription',
      ELEVENLABS_API_HOSTS,
      {
        method: 'GET',
        headers: {
          'xi-api-key': apiKey,
          Accept: 'application/json'
        },
        timeoutMs: 15_000
      }
    );

    if (!res.ok) {
      throw await extractProviderHttpError('elevenlabs', res, 'credential verification');
    }

    const data = (await res.json()) as any;
    const tier = String(data?.tier || 'active');
    const used = Number(data?.character_count ?? 0);
    const limit = Number(data?.character_limit ?? 0);
    const remaining = limit > 0 ? Math.max(0, limit - used) : null;
    const resetUnix = Number(data?.next_character_count_reset_unix ?? 0);
    const resetAt =
      Number.isFinite(resetUnix) && resetUnix > 0 ? new Date(resetUnix * 1000).toISOString() : null;

    return {
      ok: true,
      message: `Connected to ElevenLabs (${tier} tier${
        remaining !== null ? `, ${remaining.toLocaleString()} chars remaining` : ''
      }).`,
      remotePlanSummary: tier,
      remoteQuotaRemaining: remaining,
      remoteQuotaLimit: limit > 0 ? limit : null,
      remoteQuotaResetAt: resetAt
    };
  },

  async listVoices(creds: DecryptedProviderCredentials, keyId: string) {
    const apiKey = requireApiKey(creds);
    const [voicesRes, modelsRes] = await Promise.all([
      providerFetch('elevenlabs', 'https://api.elevenlabs.io/v1/voices', ELEVENLABS_API_HOSTS, {
        method: 'GET',
        headers: {
          'xi-api-key': apiKey,
          Accept: 'application/json'
        },
        timeoutMs: 25_000
      }),
      providerFetch('elevenlabs', 'https://api.elevenlabs.io/v1/models', ELEVENLABS_API_HOSTS, {
        method: 'GET',
        headers: {
          'xi-api-key': apiKey,
          Accept: 'application/json'
        },
        timeoutMs: 20_000
      }).catch(() => null)
    ]);

    if (!voicesRes.ok) {
      throw await extractProviderHttpError('elevenlabs', voicesRes, 'voice library fetch');
    }

    const voicesJson = (await voicesRes.json()) as { voices?: any[] };
    const rawVoices = Array.isArray(voicesJson?.voices)
      ? voicesJson.voices
          .map((v) => mapVoiceObject(v, keyId))
          .filter((v) => Boolean(v.voiceId))
      : [];
    const voices = rawVoices
      .map((voice, idx) => ({ voice, idx, score: getElevenLabsVoicePriorityScore(voice) }))
      .sort((a, b) => (a.score !== b.score ? a.score - b.score : a.idx - b.idx))
      .map((entry) => entry.voice);

    let models: ExternalProviderModelDescriptor[] | undefined;
    if (modelsRes && modelsRes.ok) {
      const rawModels = (await modelsRes.json().catch(() => [])) as any[];
      if (Array.isArray(rawModels)) {
        const ttsModels = rawModels
          .filter((m) => m && m.can_do_text_to_speech !== false && typeof m.model_id === 'string')
          .map((m) =>
            mapModelCapabilities(
              String(m.model_id),
              String(m.name || m.model_id),
              String(m.description || ''),
              Number(m.max_characters_request_free_user || m.max_characters_request_subscribed_user || 5000),
              Array.isArray(m.languages) ? m.languages : []
            )
          );
        if (ttsModels.length > 0) {
          models = ttsModels;
        }
      }
    }

    return { voices, models };
  },

  async fetchPreviewAudio(
    creds: DecryptedProviderCredentials,
    voiceId: string,
    previewUrl?: string
  ): Promise<{ buffer: Buffer; mimeType: string } | null> {
    const apiKey = requireApiKey(creds);
    let targetUrl = previewUrl ? previewUrl.trim() : '';

    if (!targetUrl) {
      const voiceRes = await providerFetch(
        'elevenlabs',
        `https://api.elevenlabs.io/v1/voices/${encodeURIComponent(voiceId)}`,
        ELEVENLABS_API_HOSTS,
        {
          method: 'GET',
          headers: {
            'xi-api-key': apiKey,
            Accept: 'application/json'
          },
          timeoutMs: 15_000
        }
      );
      if (!voiceRes.ok) {
        throw await extractProviderHttpError('elevenlabs', voiceRes, 'voice preview lookup');
      }
      const voiceJson = (await voiceRes.json()) as any;
      targetUrl = typeof voiceJson?.preview_url === 'string' ? voiceJson.preview_url.trim() : '';
    }

    if (!targetUrl) return null;

    const audioRes = await providerFetch('elevenlabs', targetUrl, ELEVENLABS_PREVIEW_HOSTS, {
      method: 'GET',
      timeoutMs: 20_000
    });
    if (!audioRes.ok) {
      throw await extractProviderHttpError('elevenlabs', audioRes, 'voice preview fetch');
    }
    const arr = await audioRes.arrayBuffer();
    const mimeType = audioRes.headers.get('content-type') || 'audio/mpeg';
    return {
      buffer: Buffer.from(arr),
      mimeType
    };
  },

  async synthesizeSpeech(
    creds: DecryptedProviderCredentials,
    params: ExternalTtsSynthesisParams
  ): Promise<ProviderSynthesisOutput> {
    const apiKey = requireApiKey(creds);
    const voiceId = String(params.voiceId || '').trim();
    if (!voiceId) {
      throw new ExternalProviderApiError('elevenlabs', 400, 'MISSING_VOICE_ID', 'Select an ElevenLabs voice first.');
    }

    const modelId = String(params.modelId || 'eleven_multilingual_v2').trim();
    const modelMeta = getExternalModelDescriptor('elevenlabs', modelId);
    const supports = modelMeta?.parameters || {
      stability: true,
      similarityBoost: true,
      style: false,
      useSpeakerBoost: false,
      speed: true,
      speedMin: 0.7,
      speedMax: 1.2
    };

    const voiceSettings: Record<string, number | boolean> = {};
    if (supports.stability && typeof params.stability === 'number') {
      voiceSettings.stability = Math.max(0, Math.min(1, params.stability));
    }
    if (supports.similarityBoost && typeof params.similarityBoost === 'number') {
      voiceSettings.similarity_boost = Math.max(0, Math.min(1, params.similarityBoost));
    }
    if (supports.style && typeof params.style === 'number') {
      voiceSettings.style = Math.max(0, Math.min(1, params.style));
    }
    if (supports.useSpeakerBoost && typeof params.useSpeakerBoost === 'boolean') {
      voiceSettings.use_speaker_boost = params.useSpeakerBoost;
    }
    if (supports.speed && typeof params.speed === 'number') {
      const minSpd = supports.speedMin ?? 0.7;
      const maxSpd = supports.speedMax ?? 1.2;
      voiceSettings.speed = Math.max(minSpd, Math.min(maxSpd, params.speed));
    }

    const bodyPayload: Record<string, any> = {
      text: params.text,
      model_id: modelId
    };
    if (Object.keys(voiceSettings).length > 0) {
      bodyPayload.voice_settings = voiceSettings;
    }

    const lowerModel = modelId.toLowerCase();
    if (
      params.languageCode &&
      params.languageCode !== 'auto' &&
      (lowerModel.includes('turbo_v2_5') || lowerModel.includes('flash_v2_5'))
    ) {
      bodyPayload.language_code = params.languageCode.split('-')[0].toLowerCase();
    }

    const res = await providerFetch(
      'elevenlabs',
      `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}?output_format=mp3_44100_128`,
      ELEVENLABS_API_HOSTS,
      {
        method: 'POST',
        headers: {
          'xi-api-key': apiKey,
          'Content-Type': 'application/json',
          Accept: 'audio/mpeg'
        },
        body: JSON.stringify(bodyPayload),
        timeoutMs: 90_000
      }
    );

    if (!res.ok) {
      throw await extractProviderHttpError('elevenlabs', res, 'TTS generation');
    }

    const buffer = Buffer.from(await res.arrayBuffer());
    if (buffer.length < 128) {
      throw new ExternalProviderApiError(
        'elevenlabs',
        502,
        'EMPTY_AUDIO_RESPONSE',
        'ElevenLabs returned an empty audio stream.'
      );
    }

    return {
      audioBuffer: buffer,
      sourceExt: 'mp3',
      mimeType: 'audio/mpeg',
      remoteModelUsed: modelId
    };
  },

  async cloneVoice(
    creds: DecryptedProviderCredentials,
    keyId: string,
    input: ProviderCloneInput
  ): Promise<ExternalVoiceItem> {
    const apiKey = requireApiKey(creds);
    const fileBuf = await fs.promises.readFile(input.referenceFilePath);
    const formData = new FormData();
    formData.append('name', input.name.trim().slice(0, 80));
    if (input.description.trim()) {
      formData.append('description', input.description.trim().slice(0, 500));
    }
    const cleanFileName = path.basename(input.referenceFileName || 'reference.wav');
    formData.append('files', new Blob([fileBuf], { type: input.mimeType || 'audio/wav' }), cleanFileName);
    if (input.languageCode && input.languageCode !== 'auto') {
      formData.append('labels', JSON.stringify({ language: input.languageCode }));
    }

    const res = await providerFetch(
      'elevenlabs',
      'https://api.elevenlabs.io/v1/voices/add',
      ELEVENLABS_API_HOSTS,
      {
        method: 'POST',
        headers: {
          'xi-api-key': apiKey,
          Accept: 'application/json'
        },
        body: formData,
        timeoutMs: 90_000
      }
    );

    if (!res.ok) {
      throw await extractProviderHttpError('elevenlabs', res, 'voice cloning');
    }

    const created = (await res.json()) as { voice_id?: string };
    const voiceId = String(created?.voice_id || '').trim();
    if (!voiceId) {
      throw new ExternalProviderApiError(
        'elevenlabs',
        502,
        'CLONE_NO_VOICE_ID',
        'ElevenLabs clone succeeded without returning a voice_id.'
      );
    }

    // Fetch canonical metadata for the newly cloned voice
    const detailRes = await providerFetch(
      'elevenlabs',
      `https://api.elevenlabs.io/v1/voices/${encodeURIComponent(voiceId)}`,
      ELEVENLABS_API_HOSTS,
      {
        method: 'GET',
        headers: {
          'xi-api-key': apiKey,
          Accept: 'application/json'
        },
        timeoutMs: 15_000
      }
    ).catch(() => null);

    if (detailRes && detailRes.ok) {
      const detailJson = await detailRes.json();
      return mapVoiceObject(detailJson, keyId);
    }

    return {
      voiceId,
      providerId: 'elevenlabs',
      keyId,
      name: input.name.trim(),
      category: 'cloned',
      isCustomClone: true,
      isDeletable: true,
      description: input.description.trim(),
      languageCode: input.languageCode || 'multilingual',
      languageLabel: input.languageCode || 'Multilingual',
      hasPreviewAudio: false,
      supportedModelIds: ['eleven_multilingual_v2', 'eleven_flash_v2_5', 'eleven_v3']
    };
  },

  async deleteClonedVoice(creds: DecryptedProviderCredentials, voiceId: string): Promise<void> {
    const apiKey = requireApiKey(creds);
    const res = await providerFetch(
      'elevenlabs',
      `https://api.elevenlabs.io/v1/voices/${encodeURIComponent(voiceId)}`,
      ELEVENLABS_API_HOSTS,
      {
        method: 'DELETE',
        headers: {
          'xi-api-key': apiKey,
          Accept: 'application/json'
        },
        timeoutMs: 20_000
      }
    );
    if (!res.ok) {
      throw await extractProviderHttpError('elevenlabs', res, 'cloned voice deletion');
    }
  },

  async transcribeAudio(
    creds: DecryptedProviderCredentials,
    audioFilePath: string,
    languageCode?: string
  ): Promise<ProviderSttOutput> {
    const apiKey = requireApiKey(creds);
    const fileBuf = await fs.promises.readFile(audioFilePath);
    const formData = new FormData();
    formData.append('model_id', 'scribe_v1');
    formData.append('timestamps_granularity', 'word');
    if (languageCode && languageCode !== 'auto') {
      formData.append('language_code', languageCode.split('-')[0].toLowerCase());
    }
    const ext = path.extname(audioFilePath).toLowerCase() === '.mp3' ? 'audio/mpeg' : 'audio/wav';
    formData.append('file', new Blob([fileBuf], { type: ext }), path.basename(audioFilePath));

    const res = await providerFetch(
      'elevenlabs',
      'https://api.elevenlabs.io/v1/speech-to-text',
      ELEVENLABS_API_HOSTS,
      {
        method: 'POST',
        headers: {
          'xi-api-key': apiKey,
          Accept: 'application/json'
        },
        body: formData,
        timeoutMs: 120_000
      }
    );

    if (!res.ok) {
      throw await extractProviderHttpError('elevenlabs', res, 'ElevenLabs Scribe STT');
    }

    const json = (await res.json()) as {
      text?: string;
      language_code?: string;
      words?: Array<{ text?: string; start?: number; end?: number; type?: string }>;
    };

    const words: SrtWordTimestamp[] = Array.isArray(json?.words)
      ? json.words
          .filter(
            (w) =>
              w &&
              (w.type === undefined || w.type === 'word') &&
              typeof w.text === 'string' &&
              w.text.trim().length > 0 &&
              typeof w.start === 'number' &&
              typeof w.end === 'number'
          )
          .map((w) => ({
            word: String(w.text).trim(),
            startTimeMs: Math.max(0, Math.round(Number(w.start) * 1000)),
            endTimeMs: Math.max(10, Math.round(Number(w.end) * 1000))
          }))
      : [];

    return {
      transcript: String(json?.text || words.map((w) => w.word).join(' ')).trim(),
      languageCode: String(json?.language_code || languageCode || 'auto'),
      words,
      modelUsed: 'elevenlabs/scribe_v1'
    };
  }
};
