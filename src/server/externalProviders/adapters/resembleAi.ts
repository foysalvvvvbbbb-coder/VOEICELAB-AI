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

const RESEMBLE_HOSTS = ['app.resemble.ai', 'f.cluster.resemble.ai'];

function requireApiKey(creds: DecryptedProviderCredentials): string {
  const apiKey = String(creds.apiKey || '').trim();
  if (!apiKey) {
    throw new ExternalProviderApiError(
      'resemble_ai',
      400,
      'MISSING_API_KEY',
      'Resemble AI API Token is required.'
    );
  }
  return apiKey;
}

export const resembleAiAdapter: ExternalProviderAdapter = {
  providerId: 'resemble_ai',

  async testCredentials(creds: DecryptedProviderCredentials): Promise<ProviderTestResult> {
    const apiKey = requireApiKey(creds);
    const res = await providerFetch(
      'resemble_ai',
      'https://app.resemble.ai/api/v2/voices?page=1&page_size=25',
      RESEMBLE_HOSTS,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          Accept: 'application/json'
        },
        timeoutMs: 15_000
      }
    );
    if (!res.ok) {
      throw await extractProviderHttpError('resemble_ai', res, 'Resemble AI verification');
    }
    const json = (await res.json()) as { items?: any[] };
    return {
      ok: true,
      message: `Connected to Resemble AI (${Array.isArray(json?.items) ? json.items.length : 0} voices listed).`
    };
  },

  async listVoices(creds: DecryptedProviderCredentials, keyId: string) {
    const apiKey = requireApiKey(creds);
    const res = await providerFetch(
      'resemble_ai',
      'https://app.resemble.ai/api/v2/voices?page=1&page_size=100',
      RESEMBLE_HOSTS,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          Accept: 'application/json'
        },
        timeoutMs: 25_000
      }
    );
    if (!res.ok) {
      throw await extractProviderHttpError('resemble_ai', res, 'Resemble AI voice library');
    }
    const json = (await res.json()) as { items?: any[] };
    const voices: ExternalVoiceItem[] = (Array.isArray(json?.items) ? json.items : [])
      .filter((v) => v?.uuid)
      .map((v) => {
        const isClone = String(v?.voice_type || '').toLowerCase() !== 'stock';
        return {
          voiceId: String(v.uuid),
          providerId: 'resemble_ai',
          keyId,
          name: String(v.name || v.uuid),
          category: isClone ? 'cloned' : 'premade',
          isCustomClone: isClone,
          isDeletable: isClone,
          description: `Resemble Voice (${v.status || 'ready'})`,
          languageCode: String(v.default_language || 'en').toLowerCase(),
          languageLabel: String(v.default_language || 'Multilingual'),
          hasPreviewAudio: false,
          supportedModelIds: ['resemble-v2']
        };
      });
    return { voices };
  },

  async synthesizeSpeech(
    creds: DecryptedProviderCredentials,
    params: ExternalTtsSynthesisParams
  ): Promise<ProviderSynthesisOutput> {
    const apiKey = requireApiKey(creds);
    const body: Record<string, any> = {
      voice_uuid: params.voiceId,
      data: params.text,
      output_format: 'wav',
      sample_rate: 44100
    };
    if (creds.projectId && creds.projectId.trim()) {
      body.project_uuid = creds.projectId.trim();
    }

    const res = await providerFetch(
      'resemble_ai',
      'https://f.cluster.resemble.ai/synthesize',
      RESEMBLE_HOSTS,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json'
        },
        body: JSON.stringify(body),
        timeoutMs: 90_000
      }
    );
    if (!res.ok) {
      throw await extractProviderHttpError('resemble_ai', res, 'Resemble synthesis');
    }

    const json = (await res.json()) as { audio_content?: string };
    if (!json?.audio_content) {
      throw new ExternalProviderApiError(
        'resemble_ai',
        502,
        'EMPTY_AUDIO_RESPONSE',
        'Resemble AI synthesis did not return audio_content.'
      );
    }

    return {
      audioBuffer: Buffer.from(json.audio_content, 'base64'),
      sourceExt: 'wav',
      mimeType: 'audio/wav',
      remoteModelUsed: 'resemble-v2'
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
    formData.append('name', input.name.trim().slice(0, 80));
    formData.append('consent', 'I confirm I have permission from the speaker to clone this voice.');
    formData.append(
      'dataset_audio',
      new Blob([buf], { type: input.mimeType || 'audio/wav' }),
      path.basename(input.referenceFileName || 'voice.wav')
    );

    const res = await providerFetch(
      'resemble_ai',
      'https://app.resemble.ai/api/v2/voices',
      RESEMBLE_HOSTS,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          Accept: 'application/json'
        },
        body: formData,
        timeoutMs: 90_000
      }
    );
    if (!res.ok) {
      throw await extractProviderHttpError('resemble_ai', res, 'Resemble rapid voice clone');
    }
    const json = (await res.json()) as { item?: any };
    const voiceId = String(json?.item?.uuid || '').trim();
    if (!voiceId) {
      throw new ExternalProviderApiError(
        'resemble_ai',
        502,
        'CLONE_NO_VOICE_ID',
        'Resemble AI did not return a voice UUID.'
      );
    }
    return {
      voiceId,
      providerId: 'resemble_ai',
      keyId,
      name: String(json?.item?.name || input.name),
      category: 'cloned',
      isCustomClone: true,
      isDeletable: true,
      description: input.description || 'Resemble Rapid Cloned Voice',
      languageCode: input.languageCode || 'multilingual',
      languageLabel: input.languageCode || 'Multilingual',
      hasPreviewAudio: false,
      supportedModelIds: ['resemble-v2']
    };
  },

  async deleteClonedVoice(creds: DecryptedProviderCredentials, voiceId: string): Promise<void> {
    const apiKey = requireApiKey(creds);
    const res = await providerFetch(
      'resemble_ai',
      `https://app.resemble.ai/api/v2/voices/${encodeURIComponent(voiceId)}`,
      RESEMBLE_HOSTS,
      {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
        timeoutMs: 20_000
      }
    );
    if (!res.ok) {
      throw await extractProviderHttpError('resemble_ai', res, 'Resemble voice deletion');
    }
  }
};
