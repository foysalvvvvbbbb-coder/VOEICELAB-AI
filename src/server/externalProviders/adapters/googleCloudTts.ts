import crypto from 'crypto';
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

const GOOGLE_TTS_HOSTS = ['texttospeech.googleapis.com', 'oauth2.googleapis.com'];

interface GoogleAuthMaterial {
  mode: 'apiKey' | 'oauth';
  apiKey?: string;
  bearerToken?: string;
}

async function resolveGoogleAuth(creds: DecryptedProviderCredentials): Promise<GoogleAuthMaterial> {
  const raw = String(creds.apiKey || '').trim();
  if (!raw) {
    throw new ExternalProviderApiError(
      'google_cloud_tts',
      400,
      'MISSING_API_KEY',
      'Google Cloud API Key or Service Account JSON is required.'
    );
  }

  if (raw.startsWith('{')) {
    let sa: any;
    try {
      sa = JSON.parse(raw);
    } catch {
      throw new ExternalProviderApiError(
        'google_cloud_tts',
        400,
        'INVALID_SERVICE_ACCOUNT_JSON',
        'Invalid Google Service Account JSON payload.'
      );
    }
    if (!sa?.client_email || !sa?.private_key) {
      throw new ExternalProviderApiError(
        'google_cloud_tts',
        400,
        'INVALID_SERVICE_ACCOUNT_JSON',
        'Service Account JSON must include client_email and private_key.'
      );
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
    const claim = Buffer.from(
      JSON.stringify({
        iss: sa.client_email,
        scope: 'https://www.googleapis.com/auth/cloud-platform',
        aud: 'https://oauth2.googleapis.com/token',
        iat: nowSec,
        exp: nowSec + 3600
      })
    ).toString('base64url');
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(`${header}.${claim}`);
    const sig = signer.sign(sa.private_key).toString('base64url');
    const assertion = `${header}.${claim}.${sig}`;

    const tokenRes = await providerFetch(
      'google_cloud_tts',
      'https://oauth2.googleapis.com/token',
      GOOGLE_TTS_HOSTS,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
          assertion
        }).toString(),
        timeoutMs: 15_000
      }
    );
    if (!tokenRes.ok) {
      throw await extractProviderHttpError('google_cloud_tts', tokenRes, 'Google OAuth exchange');
    }
    const tokenJson = (await tokenRes.json()) as { access_token?: string };
    if (!tokenJson?.access_token) {
      throw new ExternalProviderApiError(
        'google_cloud_tts',
        401,
        'OAUTH_EXCHANGE_FAILED',
        'Failed to obtain Google Cloud OAuth access token.'
      );
    }
    return { mode: 'oauth', bearerToken: tokenJson.access_token };
  }

  return { mode: 'apiKey', apiKey: raw };
}

function buildGoogleHeaders(auth: GoogleAuthMaterial): Record<string, string> {
  if (auth.mode === 'oauth' && auth.bearerToken) {
    return {
      Authorization: `Bearer ${auth.bearerToken}`,
      'Content-Type': 'application/json',
      Accept: 'application/json'
    };
  }
  return {
    'X-Goog-Api-Key': auth.apiKey || '',
    'Content-Type': 'application/json',
    Accept: 'application/json'
  };
}

export const googleCloudTtsAdapter: ExternalProviderAdapter = {
  providerId: 'google_cloud_tts',

  async testCredentials(creds: DecryptedProviderCredentials): Promise<ProviderTestResult> {
    const auth = await resolveGoogleAuth(creds);
    const res = await providerFetch(
      'google_cloud_tts',
      'https://texttospeech.googleapis.com/v1/voices',
      GOOGLE_TTS_HOSTS,
      {
        method: 'GET',
        headers: buildGoogleHeaders(auth),
        timeoutMs: 15_000
      }
    );
    if (!res.ok) {
      throw await extractProviderHttpError('google_cloud_tts', res, 'Google Cloud TTS verification');
    }
    const json = (await res.json()) as { voices?: any[] };
    const count = Array.isArray(json?.voices) ? json.voices.length : 0;
    return {
      ok: true,
      message: `Connected to Google Cloud Text-to-Speech (${count} voices available).`
    };
  },

  async listVoices(creds: DecryptedProviderCredentials, keyId: string) {
    const auth = await resolveGoogleAuth(creds);
    const res = await providerFetch(
      'google_cloud_tts',
      'https://texttospeech.googleapis.com/v1/voices',
      GOOGLE_TTS_HOSTS,
      {
        method: 'GET',
        headers: buildGoogleHeaders(auth),
        timeoutMs: 25_000
      }
    );
    if (!res.ok) {
      throw await extractProviderHttpError('google_cloud_tts', res, 'Google Cloud voices fetch');
    }
    const json = (await res.json()) as { voices?: any[] };
    const voices: ExternalVoiceItem[] = (Array.isArray(json?.voices) ? json.voices : []).map((v) => {
      const name = String(v?.name || '');
      const langCodes: string[] = Array.isArray(v?.languageCodes) ? v.languageCodes : ['en-US'];
      const primaryLang = langCodes[0] || 'en-US';
      const isChirp = name.includes('Chirp') || name.includes('Journey') || name.includes('Studio');
      return {
        voiceId: `${primaryLang}::${name}`,
        providerId: 'google_cloud_tts',
        keyId,
        name: `${name} (${primaryLang})`,
        category: 'standard',
        isCustomClone: false,
        isDeletable: false,
        description: `Google Cloud ${String(v?.ssmlGender || 'NEUTRAL').toLowerCase()} voice (${primaryLang})`,
        languageCode: primaryLang.toLowerCase(),
        languageLabel: primaryLang,
        gender: String(v?.ssmlGender || '').toLowerCase(),
        hasPreviewAudio: false,
        supportedModelIds: isChirp ? ['chirp3-hd', 'wavenet-neural2'] : ['wavenet-neural2']
      };
    });
    return { voices };
  },

  async synthesizeSpeech(
    creds: DecryptedProviderCredentials,
    params: ExternalTtsSynthesisParams
  ): Promise<ProviderSynthesisOutput> {
    const auth = await resolveGoogleAuth(creds);
    const rawVoice = String(params.voiceId || 'bn-IN::bn-IN-Wavenet-A').trim();
    const [langPart, namePart] = rawVoice.includes('::')
      ? rawVoice.split('::')
      : [params.languageCode || 'bn-IN', rawVoice];

    const body = {
      input: { text: params.text },
      voice: {
        languageCode: langPart || 'bn-IN',
        name: namePart
      },
      audioConfig: {
        audioEncoding: 'MP3',
        speakingRate: typeof params.speed === 'number' ? Math.max(0.25, Math.min(4.0, params.speed)) : 1.0,
        pitch: typeof params.pitch === 'number' ? Math.max(-20, Math.min(20, params.pitch)) : 0
      }
    };

    const res = await providerFetch(
      'google_cloud_tts',
      'https://texttospeech.googleapis.com/v1/text:synthesize',
      GOOGLE_TTS_HOSTS,
      {
        method: 'POST',
        headers: buildGoogleHeaders(auth),
        body: JSON.stringify(body),
        timeoutMs: 60_000
      }
    );
    if (!res.ok) {
      throw await extractProviderHttpError('google_cloud_tts', res, 'Google Cloud TTS synthesis');
    }
    const json = (await res.json()) as { audioContent?: string };
    if (!json?.audioContent) {
      throw new ExternalProviderApiError(
        'google_cloud_tts',
        502,
        'EMPTY_AUDIO_RESPONSE',
        'Google Cloud TTS returned empty audioContent.'
      );
    }

    return {
      audioBuffer: Buffer.from(json.audioContent, 'base64'),
      sourceExt: 'mp3',
      mimeType: 'audio/mpeg',
      remoteModelUsed: namePart || params.modelId
    };
  }
};
