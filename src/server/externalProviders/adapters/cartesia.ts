import fs from 'fs';
import path from 'path';
import type {
  ExternalTtsSynthesisParams,
  ExternalVoiceItem
} from '../../../types/externalStudio.ts';
import type { SrtWordTimestamp } from '../../../types/voicelab.ts';
import {
  ExternalProviderApiError,
  extractProviderHttpError,
  providerFetch
} from '../httpSafety.ts';
import type {
  DecryptedProviderCredentials,
  ExternalProviderAdapter,
  ProviderCloneInput,
  ProviderSttOutput,
  ProviderSynthesisOutput,
  ProviderTestResult
} from '../types.ts';

const CARTESIA_HOSTS = ['api.cartesia.ai'];
const CARTESIA_API_VERSION = '2024-11-13';

function requireApiKey(creds: DecryptedProviderCredentials): string {
  const apiKey = String(creds.apiKey || '').trim();
  if (!apiKey) {
    throw new ExternalProviderApiError('cartesia', 400, 'MISSING_API_KEY', 'Cartesia API Key is required.');
  }
  return apiKey;
}

function cartesiaHeaders(apiKey: string, extra?: Record<string, string>): Record<string, string> {
  return {
    'X-API-Key': apiKey,
    'Cartesia-Version': CARTESIA_API_VERSION,
    ...(extra || {})
  };
}

export const cartesiaAdapter: ExternalProviderAdapter = {
  providerId: 'cartesia',

  async testCredentials(creds: DecryptedProviderCredentials): Promise<ProviderTestResult> {
    const apiKey = requireApiKey(creds);
    const res = await providerFetch('cartesia', 'https://api.cartesia.ai/voices', CARTESIA_HOSTS, {
      method: 'GET',
      headers: cartesiaHeaders(apiKey, { Accept: 'application/json' }),
      timeoutMs: 15_000
    });
    if (!res.ok) {
      throw await extractProviderHttpError('cartesia', res, 'Cartesia verification');
    }
    const list = (await res.json()) as any[];
    return {
      ok: true,
      message: `Connected to Cartesia (${Array.isArray(list) ? list.length : 0} voices accessible).`
    };
  },

  async listVoices(creds: DecryptedProviderCredentials, keyId: string) {
    const apiKey = requireApiKey(creds);
    const res = await providerFetch('cartesia', 'https://api.cartesia.ai/voices', CARTESIA_HOSTS, {
      method: 'GET',
      headers: cartesiaHeaders(apiKey, { Accept: 'application/json' }),
      timeoutMs: 25_000
    });
    if (!res.ok) {
      throw await extractProviderHttpError('cartesia', res, 'Cartesia voice library');
    }
    const list = (await res.json()) as any[];
    const items = Array.isArray(list) ? list : [];
    const voices: ExternalVoiceItem[] = items
      .filter((v) => v && v.id)
      .map((v) => {
        const isClone = Boolean(v.is_owner) || v.is_public === false;
        return {
          voiceId: String(v.id),
          providerId: 'cartesia',
          keyId,
          name: String(v.name || v.id),
          category: isClone ? 'cloned' : 'premade',
          isCustomClone: isClone,
          isDeletable: isClone,
          description: String(v.description || '').trim(),
          languageCode: String(v.language || 'en').toLowerCase(),
          languageLabel: String(v.language || 'en'),
          hasPreviewAudio: false,
          supportedModelIds: ['sonic-2', 'sonic-multilingual']
        };
      });
    return { voices };
  },

  async synthesizeSpeech(
    creds: DecryptedProviderCredentials,
    params: ExternalTtsSynthesisParams
  ): Promise<ProviderSynthesisOutput> {
    const apiKey = requireApiKey(creds);
    const modelId = String(params.modelId || 'sonic-2').trim();
    const body: Record<string, any> = {
      model_id: modelId,
      transcript: params.text,
      voice: {
        mode: 'id',
        id: params.voiceId
      },
      output_format: {
        container: 'wav',
        encoding: 'pcm_s16le',
        sample_rate: 44100
      }
    };
    if (params.languageCode && params.languageCode !== 'auto') {
      body.language = params.languageCode.split('-')[0].toLowerCase();
    }
    if (typeof params.speed === 'number' || (params.emotion && params.emotion.trim())) {
      body.voice.__experimental_controls = {};
      if (typeof params.speed === 'number') {
        const mapped = Math.max(-1, Math.min(1, (params.speed - 1) * 1.5));
        body.voice.__experimental_controls.speed = mapped;
      }
      if (params.emotion && params.emotion.trim()) {
        body.voice.__experimental_controls.emotion = [params.emotion.trim()];
      }
    }

    const res = await providerFetch('cartesia', 'https://api.cartesia.ai/tts/bytes', CARTESIA_HOSTS, {
      method: 'POST',
      headers: cartesiaHeaders(apiKey, { 'Content-Type': 'application/json' }),
      body: JSON.stringify(body),
      timeoutMs: 60_000
    });
    if (!res.ok) {
      throw await extractProviderHttpError('cartesia', res, 'Cartesia TTS');
    }

    const audioBuffer = Buffer.from(await res.arrayBuffer());
    return {
      audioBuffer,
      sourceExt: 'wav',
      mimeType: 'audio/wav',
      remoteModelUsed: modelId
    };
  },

  async cloneVoice(
    creds: DecryptedProviderCredentials,
    keyId: string,
    input: ProviderCloneInput
  ): Promise<ExternalVoiceItem> {
    const apiKey = requireApiKey(creds);
    const buf = await fs.promises.readFile(input.referenceFilePath);
    const formData = new FormData();
    formData.append(
      'clip',
      new Blob([buf], { type: input.mimeType || 'audio/wav' }),
      path.basename(input.referenceFileName || 'clip.wav')
    );
    formData.append('name', input.name.trim().slice(0, 80));
    formData.append('description', (input.description || 'Cloned via VoiceLab External Studio').slice(0, 300));
    formData.append('language', (input.languageCode && input.languageCode !== 'auto' ? input.languageCode : 'en').split('-')[0]);

    const res = await providerFetch('cartesia', 'https://api.cartesia.ai/voices/clone', CARTESIA_HOSTS, {
      method: 'POST',
      headers: cartesiaHeaders(apiKey, { Accept: 'application/json' }),
      body: formData,
      timeoutMs: 60_000
    });
    if (!res.ok) {
      throw await extractProviderHttpError('cartesia', res, 'Cartesia voice clone');
    }
    const created = (await res.json()) as any;
    const voiceId = String(created?.id || '').trim();
    if (!voiceId) {
      throw new ExternalProviderApiError('cartesia', 502, 'CLONE_NO_VOICE_ID', 'Cartesia did not return a voice ID.');
    }
    return {
      voiceId,
      providerId: 'cartesia',
      keyId,
      name: String(created?.name || input.name),
      category: 'cloned',
      isCustomClone: true,
      isDeletable: true,
      description: String(created?.description || input.description || ''),
      languageCode: String(created?.language || input.languageCode || 'en').toLowerCase(),
      languageLabel: String(created?.language || input.languageCode || 'en'),
      hasPreviewAudio: false,
      supportedModelIds: ['sonic-2', 'sonic-multilingual']
    };
  },

  async deleteClonedVoice(creds: DecryptedProviderCredentials, voiceId: string): Promise<void> {
    const apiKey = requireApiKey(creds);
    const res = await providerFetch(
      'cartesia',
      `https://api.cartesia.ai/voices/${encodeURIComponent(voiceId)}`,
      CARTESIA_HOSTS,
      {
        method: 'DELETE',
        headers: cartesiaHeaders(apiKey),
        timeoutMs: 20_000
      }
    );
    if (!res.ok) {
      throw await extractProviderHttpError('cartesia', res, 'Cartesia voice deletion');
    }
  },

  async transcribeAudio(
    creds: DecryptedProviderCredentials,
    audioFilePath: string,
    languageCode?: string
  ): Promise<ProviderSttOutput> {
    const apiKey = requireApiKey(creds);
    const buf = await fs.promises.readFile(audioFilePath);
    const formData = new FormData();
    formData.append('file', new Blob([buf], { type: 'audio/wav' }), path.basename(audioFilePath));
    formData.append('model', 'ink-whisper');
    formData.append('timestamp_granularities[]', 'word');
    if (languageCode && languageCode !== 'auto') {
      formData.append('language', languageCode.split('-')[0].toLowerCase());
    }

    const res = await providerFetch('cartesia', 'https://api.cartesia.ai/stt', CARTESIA_HOSTS, {
      method: 'POST',
      headers: cartesiaHeaders(apiKey, { Accept: 'application/json' }),
      body: formData,
      timeoutMs: 90_000
    });
    if (!res.ok) {
      throw await extractProviderHttpError('cartesia', res, 'Cartesia Ink STT');
    }
    const json = (await res.json()) as any;
    const words: SrtWordTimestamp[] = Array.isArray(json?.words)
      ? json.words
          .filter((w: any) => w?.word && typeof w.start === 'number' && typeof w.end === 'number')
          .map((w: any) => ({
            word: String(w.word).trim(),
            startTimeMs: Math.max(0, Math.round(w.start * 1000)),
            endTimeMs: Math.max(10, Math.round(w.end * 1000))
          }))
      : [];

    return {
      transcript: String(json?.text || '').trim(),
      languageCode: String(json?.language || languageCode || 'auto'),
      words,
      modelUsed: 'cartesia/ink-whisper'
    };
  }
};
