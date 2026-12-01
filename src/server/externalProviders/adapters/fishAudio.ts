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

const FISH_HOSTS = ['api.fish.audio'];

function requireApiKey(creds: DecryptedProviderCredentials): string {
  const apiKey = String(creds.apiKey || '').trim();
  if (!apiKey) {
    throw new ExternalProviderApiError('fish_audio', 400, 'MISSING_API_KEY', 'Fish Audio API Key is required.');
  }
  return apiKey;
}

export const fishAudioAdapter: ExternalProviderAdapter = {
  providerId: 'fish_audio',

  async testCredentials(creds: DecryptedProviderCredentials): Promise<ProviderTestResult> {
    const apiKey = requireApiKey(creds);
    const res = await providerFetch('fish_audio', 'https://api.fish.audio/wallet/self/api-credit', FISH_HOSTS, {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
      timeoutMs: 15_000
    });
    if (!res.ok) {
      // Fallback check against /model?self=true if wallet endpoint differs by tier
      const modelCheck = await providerFetch(
        'fish_audio',
        'https://api.fish.audio/model?page_size=5&page_number=1',
        FISH_HOSTS,
        {
          method: 'GET',
          headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
          timeoutMs: 15_000
        }
      );
      if (!modelCheck.ok) {
        throw await extractProviderHttpError('fish_audio', modelCheck, 'Fish Audio verification');
      }
      return {
        ok: true,
        message: 'Connected to Fish Audio API successfully.'
      };
    }
    const json = (await res.json().catch(() => ({}))) as { credit?: number };
    return {
      ok: true,
      message: `Connected to Fish Audio${
        typeof json?.credit === 'number' ? ` (credit: ${json.credit})` : ''
      }.`
    };
  },

  async listVoices(creds: DecryptedProviderCredentials, keyId: string) {
    const apiKey = requireApiKey(creds);
    const [selfRes, publicRes] = await Promise.all([
      providerFetch('fish_audio', 'https://api.fish.audio/model?self=true&page_size=50', FISH_HOSTS, {
        method: 'GET',
        headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
        timeoutMs: 20_000
      }).catch(() => null),
      providerFetch('fish_audio', 'https://api.fish.audio/model?page_size=40&sort_by=task_count', FISH_HOSTS, {
        method: 'GET',
        headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
        timeoutMs: 25_000
      })
    ]);

    if (!publicRes.ok) {
      throw await extractProviderHttpError('fish_audio', publicRes, 'Fish Audio model library');
    }

    const selfJson =
      selfRes && selfRes.ok ? ((await selfRes.json().catch(() => ({}))) as { items?: any[] }) : { items: [] };
    const pubJson = (await publicRes.json().catch(() => ({}))) as { items?: any[] };

    const seen = new Set<string>();
    const voices: ExternalVoiceItem[] = [];

    const pushModel = (m: any, isMine: boolean) => {
      const id = String(m?._id || m?.id || '').trim();
      if (!id || seen.has(id)) return;
      seen.add(id);
      const langs = Array.isArray(m?.languages) ? m.languages : ['multilingual'];
      voices.push({
        voiceId: id,
        providerId: 'fish_audio',
        keyId,
        name: String(m?.title || m?.name || id),
        category: isMine ? 'cloned' : 'premade',
        isCustomClone: isMine,
        isDeletable: isMine,
        description: String(m?.description || 'Fish Audio Voice Model').slice(0, 180),
        languageCode: String(langs[0] || 'multilingual').toLowerCase(),
        languageLabel: langs.join(', '),
        hasPreviewAudio: false,
        supportedModelIds: ['s1', 'speech-1.6']
      });
    };

    for (const m of Array.isArray(selfJson?.items) ? selfJson.items : []) {
      pushModel(m, true);
    }
    for (const m of Array.isArray(pubJson?.items) ? pubJson.items : []) {
      pushModel(m, false);
    }

    return { voices };
  },

  async synthesizeSpeech(
    creds: DecryptedProviderCredentials,
    params: ExternalTtsSynthesisParams
  ): Promise<ProviderSynthesisOutput> {
    const apiKey = requireApiKey(creds);
    const model = params.modelId === 'speech-1.6' ? 'speech-1.6' : 's1';
    const body: Record<string, any> = {
      text: params.text,
      reference_id: params.voiceId,
      format: 'mp3',
      mp3_bitrate: 128
    };
    if (typeof params.speed === 'number') {
      body.prosody = { speed: Math.max(0.5, Math.min(2.0, params.speed)), volume: 0 };
    }

    const res = await providerFetch('fish_audio', 'https://api.fish.audio/v1/tts', FISH_HOSTS, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        model
      },
      body: JSON.stringify(body),
      timeoutMs: 90_000
    });
    if (!res.ok) {
      throw await extractProviderHttpError('fish_audio', res, 'Fish Audio TTS');
    }
    const audioBuffer = Buffer.from(await res.arrayBuffer());
    return {
      audioBuffer,
      sourceExt: 'mp3',
      mimeType: 'audio/mpeg',
      remoteModelUsed: `fish/${model}`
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
    formData.append('type', 'tts');
    formData.append('title', input.name.trim().slice(0, 80));
    formData.append('description', (input.description || 'Created from VoiceLab External Studio').slice(0, 300));
    formData.append('visibility', 'private');
    formData.append('train_mode', 'fast');
    formData.append(
      'voices',
      new Blob([buf], { type: input.mimeType || 'audio/wav' }),
      path.basename(input.referenceFileName || 'voice.wav')
    );

    const res = await providerFetch('fish_audio', 'https://api.fish.audio/model', FISH_HOSTS, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json'
      },
      body: formData,
      timeoutMs: 90_000
    });
    if (!res.ok) {
      throw await extractProviderHttpError('fish_audio', res, 'Fish Audio model creation');
    }
    const created = (await res.json()) as any;
    const voiceId = String(created?._id || created?.id || '').trim();
    if (!voiceId) {
      throw new ExternalProviderApiError('fish_audio', 502, 'CLONE_NO_VOICE_ID', 'Fish Audio did not return a model ID.');
    }
    return {
      voiceId,
      providerId: 'fish_audio',
      keyId,
      name: String(created?.title || input.name),
      category: 'cloned',
      isCustomClone: true,
      isDeletable: true,
      description: String(created?.description || input.description || ''),
      languageCode: input.languageCode || 'multilingual',
      languageLabel: input.languageCode || 'Multilingual',
      hasPreviewAudio: false,
      supportedModelIds: ['s1', 'speech-1.6']
    };
  },

  async deleteClonedVoice(creds: DecryptedProviderCredentials, voiceId: string): Promise<void> {
    const apiKey = requireApiKey(creds);
    const res = await providerFetch(
      'fish_audio',
      `https://api.fish.audio/model/${encodeURIComponent(voiceId)}`,
      FISH_HOSTS,
      {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
        timeoutMs: 20_000
      }
    );
    if (!res.ok) {
      throw await extractProviderHttpError('fish_audio', res, 'Fish Audio model deletion');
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
    formData.append('audio', new Blob([buf], { type: 'audio/wav' }), path.basename(audioFilePath));
    if (languageCode && languageCode !== 'auto') {
      formData.append('language', languageCode.split('-')[0].toLowerCase());
    }

    const res = await providerFetch('fish_audio', 'https://api.fish.audio/v1/asr', FISH_HOSTS, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json'
      },
      body: formData,
      timeoutMs: 90_000
    });
    if (!res.ok) {
      throw await extractProviderHttpError('fish_audio', res, 'Fish Audio ASR');
    }
    const json = (await res.json()) as any;
    const segments = Array.isArray(json?.segments)
      ? json.segments
          .filter((s: any) => s?.text && typeof s.start === 'number' && typeof s.end === 'number')
          .map((s: any) => ({
            startMs: Math.max(0, Math.round(s.start * 1000)),
            endMs: Math.max(50, Math.round(s.end * 1000)),
            text: String(s.text).trim()
          }))
      : undefined;

    const words: SrtWordTimestamp[] = [];
    return {
      transcript: String(json?.text || '').trim(),
      languageCode: String(languageCode || 'auto'),
      words,
      segments,
      modelUsed: 'fish-audio/v1-asr'
    };
  }
};
