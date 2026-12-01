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
  ProviderSynthesisOutput,
  ProviderTestResult
} from '../types.ts';

const MURF_HOSTS = ['api.murf.ai', /^[a-z0-9-]+\.murf\.ai$/i, 'storage.googleapis.com'];

function requireApiKey(creds: DecryptedProviderCredentials): string {
  const apiKey = String(creds.apiKey || '').trim();
  if (!apiKey) {
    throw new ExternalProviderApiError('murf_ai', 400, 'MISSING_API_KEY', 'Murf AI API Key is required.');
  }
  return apiKey;
}

export const murfAiAdapter: ExternalProviderAdapter = {
  providerId: 'murf_ai',

  async testCredentials(creds: DecryptedProviderCredentials): Promise<ProviderTestResult> {
    const apiKey = requireApiKey(creds);
    const res = await providerFetch('murf_ai', 'https://api.murf.ai/v1/speech/voices', ['api.murf.ai'], {
      method: 'GET',
      headers: {
        'api-key': apiKey,
        Accept: 'application/json'
      },
      timeoutMs: 15_000
    });
    if (!res.ok) {
      throw await extractProviderHttpError('murf_ai', res, 'Murf AI verification');
    }
    const list = (await res.json()) as any[];
    return {
      ok: true,
      message: `Connected to Murf AI (${Array.isArray(list) ? list.length : 0} voices accessible).`
    };
  },

  async listVoices(creds: DecryptedProviderCredentials, keyId: string) {
    const apiKey = requireApiKey(creds);
    const res = await providerFetch('murf_ai', 'https://api.murf.ai/v1/speech/voices', ['api.murf.ai'], {
      method: 'GET',
      headers: {
        'api-key': apiKey,
        Accept: 'application/json'
      },
      timeoutMs: 25_000
    });
    if (!res.ok) {
      throw await extractProviderHttpError('murf_ai', res, 'Murf voice list');
    }
    const list = (await res.json()) as any[];
    const voices: ExternalVoiceItem[] = (Array.isArray(list) ? list : [])
      .filter((v) => v?.voiceId)
      .map((v) => {
        const styles = Array.isArray(v.availableStyles) ? v.availableStyles.join(', ') : '';
        return {
          voiceId: String(v.voiceId),
          providerId: 'murf_ai',
          keyId,
          name: `${v.displayName || v.voiceId} (${v.locale || 'en-US'})`,
          category: 'premade',
          isCustomClone: false,
          isDeletable: false,
          description: styles ? `Murf Gen2 · Styles: ${styles}` : String(v.description || v.locale || 'Murf Voice'),
          languageCode: String(v.locale || 'en-US').toLowerCase(),
          languageLabel: String(v.displayLanguage || v.locale || 'English'),
          gender: v.gender ? String(v.gender).toLowerCase() : undefined,
          accent: v.accent || undefined,
          hasPreviewAudio: false,
          supportedModelIds: ['GEN2'],
          labels: styles ? { styles } : undefined
        };
      });
    return { voices };
  },

  async synthesizeSpeech(
    creds: DecryptedProviderCredentials,
    params: ExternalTtsSynthesisParams
  ): Promise<ProviderSynthesisOutput> {
    const apiKey = requireApiKey(creds);
    const rate = typeof params.speed === 'number' ? Math.round((params.speed - 1) * 50) : 0;
    const pitch = typeof params.pitch === 'number' ? Math.round(params.pitch) : 0;

    const payload: Record<string, any> = {
      text: params.text,
      voiceId: params.voiceId,
      modelVersion: 'GEN2',
      format: 'MP3',
      rate: Math.max(-50, Math.min(50, rate)),
      pitch: Math.max(-50, Math.min(50, pitch)),
      encodeAsBase64: true
    };
    if (params.voiceStyleTag && params.voiceStyleTag.trim()) {
      payload.style = params.voiceStyleTag.trim();
    }

    const res = await providerFetch('murf_ai', 'https://api.murf.ai/v1/speech/generate', ['api.murf.ai'], {
      method: 'POST',
      headers: {
        'api-key': apiKey,
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: JSON.stringify(payload),
      timeoutMs: 90_000
    });
    if (!res.ok) {
      throw await extractProviderHttpError('murf_ai', res, 'Murf AI generation');
    }

    const json = (await res.json()) as { encodedAudio?: string; audioFile?: string };
    let audioBuffer: Buffer | null = null;
    if (json?.encodedAudio) {
      audioBuffer = Buffer.from(json.encodedAudio, 'base64');
    } else if (json?.audioFile) {
      const dlRes = await providerFetch('murf_ai', json.audioFile, MURF_HOSTS, {
        method: 'GET',
        timeoutMs: 30_000
      });
      if (!dlRes.ok) {
        throw await extractProviderHttpError('murf_ai', dlRes, 'Murf audio download');
      }
      audioBuffer = Buffer.from(await dlRes.arrayBuffer());
    }

    if (!audioBuffer || audioBuffer.length < 128) {
      throw new ExternalProviderApiError('murf_ai', 502, 'EMPTY_AUDIO_RESPONSE', 'Murf AI did not return audio data.');
    }

    return {
      audioBuffer,
      sourceExt: 'mp3',
      mimeType: 'audio/mpeg',
      remoteModelUsed: 'murf/GEN2'
    };
  }
};
