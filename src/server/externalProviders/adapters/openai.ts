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
  ProviderSttOutput,
  ProviderSynthesisOutput,
  ProviderTestResult
} from '../types.ts';

const OPENAI_HOSTS = ['api.openai.com'];

const OPENAI_VOICES: Array<{ id: string; name: string; desc: string; gender: string }> = [
  { id: 'alloy', name: 'Alloy', desc: 'Balanced, versatile studio narrator', gender: 'neutral' },
  { id: 'ash', name: 'Ash', desc: 'Clear conversational voice', gender: 'male' },
  { id: 'ballad', name: 'Ballad', desc: 'Warm expressive storyteller', gender: 'male' },
  { id: 'coral', name: 'Coral', desc: 'Bright engaging speaker', gender: 'female' },
  { id: 'echo', name: 'Echo', desc: 'Crisp articulate voice', gender: 'male' },
  { id: 'fable', name: 'Fable', desc: 'Expressive British-leaning cadence', gender: 'neutral' },
  { id: 'nova', name: 'Nova', desc: 'Natural modern female narrator', gender: 'female' },
  { id: 'onyx', name: 'Onyx', desc: 'Deep authoritative baritone', gender: 'male' },
  { id: 'sage', name: 'Sage', desc: 'Calm instructional clarity', gender: 'female' },
  { id: 'shimmer', name: 'Shimmer', desc: 'Warm clear female voice', gender: 'female' },
  { id: 'verse', name: 'Verse', desc: 'Dynamic expressive presenter', gender: 'neutral' },
  { id: 'marin', name: 'Marin', desc: 'High-clarity studio voice', gender: 'female' },
  { id: 'cedar', name: 'Cedar', desc: 'Grounded documentary narrator', gender: 'male' }
];

function requireApiKey(creds: DecryptedProviderCredentials): string {
  const apiKey = String(creds.apiKey || '').trim();
  if (!apiKey) {
    throw new ExternalProviderApiError('openai', 400, 'MISSING_API_KEY', 'OpenAI API Key is required.');
  }
  return apiKey;
}

export const openAiAudioAdapter: ExternalProviderAdapter = {
  providerId: 'openai',

  async testCredentials(creds: DecryptedProviderCredentials): Promise<ProviderTestResult> {
    const apiKey = requireApiKey(creds);
    const res = await providerFetch('openai', 'https://api.openai.com/v1/models', OPENAI_HOSTS, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json'
      },
      timeoutMs: 15_000
    });
    if (!res.ok) {
      throw await extractProviderHttpError('openai', res, 'OpenAI model verification');
    }
    return {
      ok: true,
      message: 'Connected to OpenAI Audio API successfully.'
    };
  },

  async listVoices(_creds: DecryptedProviderCredentials, keyId: string) {
    const voices: ExternalVoiceItem[] = OPENAI_VOICES.map((v) => ({
      voiceId: v.id,
      providerId: 'openai',
      keyId,
      name: v.name,
      category: 'premade',
      isCustomClone: false,
      isDeletable: false,
      description: v.desc,
      languageCode: 'multilingual',
      languageLabel: 'Multilingual',
      gender: v.gender,
      hasPreviewAudio: false,
      supportedModelIds: ['gpt-4o-mini-tts', 'tts-1-hd', 'tts-1']
    }));
    return { voices };
  },

  async synthesizeSpeech(
    creds: DecryptedProviderCredentials,
    params: ExternalTtsSynthesisParams
  ): Promise<ProviderSynthesisOutput> {
    const apiKey = requireApiKey(creds);
    const model = String(params.modelId || 'gpt-4o-mini-tts').trim();
    const payload: Record<string, any> = {
      model,
      voice: params.voiceId || 'alloy',
      input: params.text,
      response_format: 'mp3'
    };
    if (typeof params.speed === 'number') {
      payload.speed = Math.max(0.25, Math.min(4.0, params.speed));
    }
    if (model === 'gpt-4o-mini-tts' && params.instructions && params.instructions.trim()) {
      payload.instructions = params.instructions.trim().slice(0, 600);
    }

    const res = await providerFetch('openai', 'https://api.openai.com/v1/audio/speech', OPENAI_HOSTS, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload),
      timeoutMs: 90_000
    });

    if (!res.ok) {
      throw await extractProviderHttpError('openai', res, 'OpenAI speech generation');
    }

    const buffer = Buffer.from(await res.arrayBuffer());
    return {
      audioBuffer: buffer,
      sourceExt: 'mp3',
      mimeType: 'audio/mpeg',
      remoteModelUsed: model
    };
  },

  async transcribeAudio(
    creds: DecryptedProviderCredentials,
    audioFilePath: string,
    languageCode?: string
  ): Promise<ProviderSttOutput> {
    const apiKey = requireApiKey(creds);
    const fileBuf = await fs.promises.readFile(audioFilePath);
    const formData = new FormData();
    const ext = path.extname(audioFilePath).toLowerCase() === '.mp3' ? 'audio/mpeg' : 'audio/wav';
    formData.append('file', new Blob([fileBuf], { type: ext }), path.basename(audioFilePath));
    formData.append('model', 'whisper-1');
    formData.append('response_format', 'verbose_json');
    formData.append('timestamp_granularities[]', 'word');
    formData.append('timestamp_granularities[]', 'segment');
    if (languageCode && languageCode !== 'auto') {
      formData.append('language', languageCode.split('-')[0].toLowerCase());
    }

    const res = await providerFetch(
      'openai',
      'https://api.openai.com/v1/audio/transcriptions',
      OPENAI_HOSTS,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`
        },
        body: formData,
        timeoutMs: 120_000
      }
    );

    if (!res.ok) {
      throw await extractProviderHttpError('openai', res, 'OpenAI Whisper STT');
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

    const segments = Array.isArray(json?.segments)
      ? json.segments
          .filter((s: any) => s?.text && typeof s.start === 'number' && typeof s.end === 'number')
          .map((s: any) => ({
            startMs: Math.max(0, Math.round(s.start * 1000)),
            endMs: Math.max(50, Math.round(s.end * 1000)),
            text: String(s.text).trim()
          }))
      : undefined;

    return {
      transcript: String(json?.text || '').trim(),
      languageCode: String(json?.language || languageCode || 'auto'),
      words,
      segments,
      modelUsed: 'openai/whisper-1'
    };
  }
};
