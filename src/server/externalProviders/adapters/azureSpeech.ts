import fs from 'fs';
import type {
  ExternalTtsSynthesisParams,
  ExternalVoiceItem
} from '../../../types/externalStudio.ts';
import {
  assertValidAzureRegion,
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

function getAzureCreds(creds: DecryptedProviderCredentials): { apiKey: string; region: string } {
  const apiKey = String(creds.apiKey || '').trim();
  const region = assertValidAzureRegion(creds.region || '', 'azure_speech');
  if (!apiKey) {
    throw new ExternalProviderApiError(
      'azure_speech',
      400,
      'MISSING_API_KEY',
      'Azure Speech Subscription Key is required.'
    );
  }
  return { apiKey, region };
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export const azureSpeechAdapter: ExternalProviderAdapter = {
  providerId: 'azure_speech',

  async testCredentials(creds: DecryptedProviderCredentials): Promise<ProviderTestResult> {
    const { apiKey, region } = getAzureCreds(creds);
    const host = `${region}.tts.speech.microsoft.com`;
    const res = await providerFetch(
      'azure_speech',
      `https://${host}/cognitiveservices/voices/list`,
      [host],
      {
        method: 'GET',
        headers: { 'Ocp-Apim-Subscription-Key': apiKey, Accept: 'application/json' },
        timeoutMs: 15_000
      }
    );
    if (!res.ok) {
      throw await extractProviderHttpError('azure_speech', res, 'Azure Speech verification');
    }
    const list = (await res.json()) as any[];
    return {
      ok: true,
      message: `Connected to Azure Speech (${region}, ${Array.isArray(list) ? list.length : 0} voices).`
    };
  },

  async listVoices(creds: DecryptedProviderCredentials, keyId: string) {
    const { apiKey, region } = getAzureCreds(creds);
    const host = `${region}.tts.speech.microsoft.com`;
    const res = await providerFetch(
      'azure_speech',
      `https://${host}/cognitiveservices/voices/list`,
      [host],
      {
        method: 'GET',
        headers: { 'Ocp-Apim-Subscription-Key': apiKey, Accept: 'application/json' },
        timeoutMs: 25_000
      }
    );
    if (!res.ok) {
      throw await extractProviderHttpError('azure_speech', res, 'Azure voices list');
    }
    const list = (await res.json()) as any[];
    const voices: ExternalVoiceItem[] = (Array.isArray(list) ? list : []).map((v) => {
      const shortName = String(v?.ShortName || '');
      const locale = String(v?.Locale || 'en-US');
      const styles = Array.isArray(v?.StyleList) ? v.StyleList.join(', ') : '';
      return {
        voiceId: shortName,
        providerId: 'azure_speech',
        keyId,
        name: `${v?.LocalName || v?.DisplayName || shortName} (${locale})`,
        category: 'premade',
        isCustomClone: false,
        isDeletable: false,
        description: styles ? `Azure Neural (${locale}) · Styles: ${styles}` : `Azure Neural (${locale})`,
        languageCode: locale.toLowerCase(),
        languageLabel: String(v?.LocaleName || locale),
        gender: String(v?.Gender || '').toLowerCase(),
        hasPreviewAudio: false,
        supportedModelIds: ['azure-neural-ssml'],
        labels: styles ? { styles } : undefined
      };
    });
    return { voices };
  },

  async synthesizeSpeech(
    creds: DecryptedProviderCredentials,
    params: ExternalTtsSynthesisParams
  ): Promise<ProviderSynthesisOutput> {
    const { apiKey, region } = getAzureCreds(creds);
    const host = `${region}.tts.speech.microsoft.com`;
    const voiceName = String(params.voiceId || 'bn-BD-NabanitaNeural').trim();
    const langMatch = voiceName.match(/^([a-z]{2,3}-[A-Z]{2})-/);
    const xmlLang = langMatch ? langMatch[1] : 'bn-BD';
    const ratePct =
      typeof params.speed === 'number' ? Math.round((params.speed - 1) * 100) : 0;
    const rateAttr = `${ratePct >= 0 ? '+' : ''}${ratePct}%`;
    const pitchSt = typeof params.pitch === 'number' ? Math.round(params.pitch) : 0;
    const pitchAttr = `${pitchSt >= 0 ? '+' : ''}${pitchSt}st`;

    const escapedText = escapeXml(params.text);
    const prosodyBlock = `<prosody rate="${rateAttr}" pitch="${pitchAttr}">${escapedText}</prosody>`;
    const innerVoice =
      params.voiceStyleTag && params.voiceStyleTag.trim()
        ? `<mstts:express-as style="${escapeXml(params.voiceStyleTag.trim())}">${prosodyBlock}</mstts:express-as>`
        : prosodyBlock;

    const ssml = `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xmlns:mstts="https://www.w3.org/2001/mstts" xml:lang="${xmlLang}"><voice name="${escapeXml(voiceName)}">${innerVoice}</voice></speak>`;

    const res = await providerFetch(
      'azure_speech',
      `https://${host}/cognitiveservices/v1`,
      [host],
      {
        method: 'POST',
        headers: {
          'Ocp-Apim-Subscription-Key': apiKey,
          'Content-Type': 'application/ssml+xml',
          'X-Microsoft-OutputFormat': 'audio-24khz-96kbitrate-mono-mp3',
          'User-Agent': 'VoiceLabExternalStudio'
        },
        body: ssml,
        timeoutMs: 60_000
      }
    );

    if (!res.ok) {
      throw await extractProviderHttpError('azure_speech', res, 'Azure Speech synthesis');
    }

    const buffer = Buffer.from(await res.arrayBuffer());
    return {
      audioBuffer: buffer,
      sourceExt: 'mp3',
      mimeType: 'audio/mpeg',
      remoteModelUsed: `azure/${voiceName}`
    };
  },

  async transcribeAudio(
    creds: DecryptedProviderCredentials,
    audioFilePath: string,
    languageCode?: string
  ): Promise<ProviderSttOutput> {
    const { apiKey, region } = getAzureCreds(creds);
    const host = `${region}.stt.speech.microsoft.com`;
    const lang =
      languageCode && languageCode !== 'auto'
        ? languageCode.includes('-')
          ? languageCode
          : languageCode === 'bn'
          ? 'bn-BD'
          : languageCode === 'hi'
          ? 'hi-IN'
          : 'en-US'
        : 'bn-BD';

    const fileBuf = await fs.promises.readFile(audioFilePath);
    const res = await providerFetch(
      'azure_speech',
      `https://${host}/speech/recognition/conversation/cognitiveservices/v1?language=${encodeURIComponent(
        lang
      )}&format=detailed`,
      [host],
      {
        method: 'POST',
        headers: {
          'Ocp-Apim-Subscription-Key': apiKey,
          'Content-Type': 'audio/wav; codecs=audio/pcm; samplerate=16000',
          Accept: 'application/json'
        },
        body: fileBuf,
        timeoutMs: 60_000
      }
    );

    if (!res.ok) {
      throw await extractProviderHttpError('azure_speech', res, 'Azure Speech STT');
    }

    const json = (await res.json()) as any;
    const text = String(json?.DisplayText || json?.NBest?.[0]?.Display || '').trim();
    const offsetMs = typeof json?.Offset === 'number' ? Math.round(json.Offset / 10_000) : 0;
    const durMs = typeof json?.Duration === 'number' ? Math.round(json.Duration / 10_000) : 2000;

    return {
      transcript: text,
      languageCode: lang,
      words: [],
      segments: text ? [{ startMs: offsetMs, endMs: offsetMs + durMs, text }] : [],
      modelUsed: `azure-stt/${lang}`
    };
  }
};
