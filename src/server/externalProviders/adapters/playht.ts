import fs from 'fs';
import path from 'path';
import type {
  ExternalTtsSynthesisParams,
  ExternalVoiceItem
} from '../../../types/externalStudio.ts';
import {
  ExternalProviderApiError,
  extractProviderHttpError,
  providerFetch
} from '../httpSafety.ts';
import type {
  DecryptedProviderCredentials,
  ExternalProviderAdapter,
  ProviderCloneInput,
  ProviderSynthesisOutput,
  ProviderTestResult
} from '../types.ts';

const PLAYHT_HOSTS = ['api.play.ht'];

function getPlayHtCreds(creds: DecryptedProviderCredentials): { apiKey: string; userId: string } {
  const apiKey = String(creds.apiKey || '').trim();
  const userId = String(creds.userId || '').trim();
  if (!apiKey || !userId) {
    throw new ExternalProviderApiError(
      'playht',
      400,
      'MISSING_PLAYHT_CREDENTIALS',
      'Both PlayHT Secret API Key and User ID (X-USER-ID) are required.'
    );
  }
  return { apiKey, userId };
}

function playHtHeaders(apiKey: string, userId: string, extra?: Record<string, string>): Record<string, string> {
  return {
    Authorization: `Bearer ${apiKey}`,
    'X-USER-ID': userId,
    ...(extra || {})
  };
}

export const playHtAdapter: ExternalProviderAdapter = {
  providerId: 'playht',

  async testCredentials(creds: DecryptedProviderCredentials): Promise<ProviderTestResult> {
    const { apiKey, userId } = getPlayHtCreds(creds);
    const res = await providerFetch('playht', 'https://api.play.ht/api/v2/cloned-voices', PLAYHT_HOSTS, {
      method: 'GET',
      headers: playHtHeaders(apiKey, userId, { Accept: 'application/json' }),
      timeoutMs: 15_000
    });
    if (!res.ok) {
      throw await extractProviderHttpError('playht', res, 'PlayHT verification');
    }
    const cloned = (await res.json().catch(() => [])) as any[];
    return {
      ok: true,
      message: `Connected to PlayHT (${Array.isArray(cloned) ? cloned.length : 0} cloned voices on account).`
    };
  },

  async listVoices(creds: DecryptedProviderCredentials, keyId: string) {
    const { apiKey, userId } = getPlayHtCreds(creds);
    const [clonedRes, stockRes] = await Promise.all([
      providerFetch('playht', 'https://api.play.ht/api/v2/cloned-voices', PLAYHT_HOSTS, {
        method: 'GET',
        headers: playHtHeaders(apiKey, userId, { Accept: 'application/json' }),
        timeoutMs: 20_000
      }),
      providerFetch('playht', 'https://api.play.ht/api/v2/voices', PLAYHT_HOSTS, {
        method: 'GET',
        headers: playHtHeaders(apiKey, userId, { Accept: 'application/json' }),
        timeoutMs: 25_000
      }).catch(() => null)
    ]);

    if (!clonedRes.ok) {
      throw await extractProviderHttpError('playht', clonedRes, 'PlayHT voice list');
    }

    const clonedJson = (await clonedRes.json().catch(() => [])) as any[];
    const stockJson =
      stockRes && stockRes.ok ? ((await stockRes.json().catch(() => [])) as any[]) : [];

    const voices: ExternalVoiceItem[] = [];
    for (const v of Array.isArray(clonedJson) ? clonedJson : []) {
      if (!v?.id) continue;
      voices.push({
        voiceId: String(v.id),
        providerId: 'playht',
        keyId,
        name: String(v.name || v.id),
        category: 'cloned',
        isCustomClone: true,
        isDeletable: true,
        description: 'PlayHT Cloned Voice',
        languageCode: 'multilingual',
        languageLabel: 'Multilingual',
        hasPreviewAudio: false,
        supportedModelIds: ['Play3.0-mini', 'PlayDialog']
      });
    }
    for (const v of Array.isArray(stockJson) ? stockJson : []) {
      if (!v?.id) continue;
      voices.push({
        voiceId: String(v.id),
        providerId: 'playht',
        keyId,
        name: String(v.name || v.id),
        category: 'premade',
        isCustomClone: false,
        isDeletable: false,
        description: [v.gender, v.accent, v.style].filter(Boolean).join(' · ') || 'PlayHT Voice',
        languageCode: String(v.language_code || v.language || 'en').toLowerCase(),
        languageLabel: String(v.language || v.language_code || 'English'),
        gender: v.gender ? String(v.gender).toLowerCase() : undefined,
        previewUrl: typeof v.sample === 'string' ? v.sample : undefined,
        hasPreviewAudio: typeof v.sample === 'string' && v.sample.startsWith('https://'),
        supportedModelIds: ['Play3.0-mini', 'PlayDialog']
      });
    }
    return { voices };
  },

  async synthesizeSpeech(
    creds: DecryptedProviderCredentials,
    params: ExternalTtsSynthesisParams
  ): Promise<ProviderSynthesisOutput> {
    const { apiKey, userId } = getPlayHtCreds(creds);
    const engine = params.modelId || 'Play3.0-mini';
    const body: Record<string, any> = {
      text: params.text,
      voice: params.voiceId,
      voice_engine: engine,
      output_format: 'mp3',
      speed: typeof params.speed === 'number' ? Math.max(0.5, Math.min(2.0, params.speed)) : 1.0
    };
    if (params.languageCode && params.languageCode !== 'auto') {
      body.language = params.languageCode.split('-')[0].toLowerCase();
    }

    const res = await providerFetch('playht', 'https://api.play.ht/api/v2/tts/stream', PLAYHT_HOSTS, {
      method: 'POST',
      headers: playHtHeaders(apiKey, userId, {
        'Content-Type': 'application/json',
        Accept: 'audio/mpeg'
      }),
      body: JSON.stringify(body),
      timeoutMs: 90_000
    });
    if (!res.ok) {
      throw await extractProviderHttpError('playht', res, 'PlayHT TTS stream');
    }
    const audioBuffer = Buffer.from(await res.arrayBuffer());
    return {
      audioBuffer,
      sourceExt: 'mp3',
      mimeType: 'audio/mpeg',
      remoteModelUsed: engine
    };
  },

  async cloneVoice(
    creds: DecryptedProviderCredentials,
    keyId: string,
    input: ProviderCloneInput
  ): Promise<ExternalVoiceItem> {
    const { apiKey, userId } = getPlayHtCreds(creds);
    const buf = await fs.promises.readFile(input.referenceFilePath);
    const formData = new FormData();
    formData.append(
      'sample_file',
      new Blob([buf], { type: input.mimeType || 'audio/wav' }),
      path.basename(input.referenceFileName || 'sample.wav')
    );
    formData.append('voice_name', input.name.trim().slice(0, 80));

    const res = await providerFetch(
      'playht',
      'https://api.play.ht/api/v2/cloned-voices/instant',
      PLAYHT_HOSTS,
      {
        method: 'POST',
        headers: playHtHeaders(apiKey, userId, { Accept: 'application/json' }),
        body: formData,
        timeoutMs: 90_000
      }
    );
    if (!res.ok) {
      throw await extractProviderHttpError('playht', res, 'PlayHT instant voice clone');
    }
    const created = (await res.json()) as any;
    const voiceId = String(created?.id || '').trim();
    if (!voiceId) {
      throw new ExternalProviderApiError('playht', 502, 'CLONE_NO_VOICE_ID', 'PlayHT did not return a voice ID.');
    }
    return {
      voiceId,
      providerId: 'playht',
      keyId,
      name: String(created?.name || input.name),
      category: 'cloned',
      isCustomClone: true,
      isDeletable: true,
      description: 'PlayHT Instant Cloned Voice',
      languageCode: input.languageCode || 'multilingual',
      languageLabel: input.languageCode || 'Multilingual',
      hasPreviewAudio: false,
      supportedModelIds: ['Play3.0-mini', 'PlayDialog']
    };
  },

  async deleteClonedVoice(creds: DecryptedProviderCredentials, voiceId: string): Promise<void> {
    const { apiKey, userId } = getPlayHtCreds(creds);
    const res = await providerFetch(
      'playht',
      'https://api.play.ht/api/v2/cloned-voices/',
      PLAYHT_HOSTS,
      {
        method: 'DELETE',
        headers: playHtHeaders(apiKey, userId, {
          'Content-Type': 'application/json',
          Accept: 'application/json'
        }),
        body: JSON.stringify({ voice_id: voiceId }),
        timeoutMs: 20_000
      }
    );
    if (!res.ok) {
      throw await extractProviderHttpError('playht', res, 'PlayHT cloned voice delete');
    }
  }
};
