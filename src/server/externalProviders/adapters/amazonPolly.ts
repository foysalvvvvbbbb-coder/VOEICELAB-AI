import crypto from 'crypto';
import type {
  ExternalTtsSynthesisParams,
  ExternalVoiceItem
} from '../../../types/externalStudio.ts';
import {
  assertValidAwsRegion,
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

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest();
}

function sha256Hex(data: string): string {
  return crypto.createHash('sha256').update(data, 'utf8').digest('hex');
}

function signAwsRequest(params: {
  method: 'GET' | 'POST';
  region: string;
  service: string;
  host: string;
  canonicalUri: string;
  canonicalQuery: string;
  body: string;
  accessKeyId: string;
  secretAccessKey: string;
  contentType?: string;
}): Record<string, string> {
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = sha256Hex(params.body);

  const headersMap: Record<string, string> = {
    host: params.host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate
  };
  if (params.contentType) {
    headersMap['content-type'] = params.contentType;
  }

  const sortedKeys = Object.keys(headersMap).sort();
  const canonicalHeaders = sortedKeys.map((k) => `${k}:${headersMap[k]}\n`).join('');
  const signedHeaders = sortedKeys.join(';');

  const canonicalRequest = [
    params.method,
    params.canonicalUri,
    params.canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash
  ].join('\n');

  const credentialScope = `${dateStamp}/${params.region}/${params.service}/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest)
  ].join('\n');

  const kDate = hmacSha256(`AWS4${params.secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, params.region);
  const kService = hmacSha256(kRegion, params.service);
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = hmacSha256(kSigning, stringToSign).toString('hex');

  const authorization = `AWS4-HMAC-SHA256 Credential=${params.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const out: Record<string, string> = {
    Authorization: authorization,
    'X-Amz-Date': amzDate,
    'X-Amz-Content-Sha256': payloadHash
  };
  if (params.contentType) {
    out['Content-Type'] = params.contentType;
  }
  return out;
}

function getPollyCreds(creds: DecryptedProviderCredentials) {
  const accessKeyId = String(creds.accessKeyId || creds.apiKey || '').trim();
  const secretAccessKey = String(creds.secretAccessKey || '').trim();
  const region = assertValidAwsRegion(creds.region || 'us-east-1', 'amazon_polly');
  if (!accessKeyId || !secretAccessKey) {
    throw new ExternalProviderApiError(
      'amazon_polly',
      400,
      'MISSING_AWS_CREDENTIALS',
      'AWS Access Key ID, Secret Access Key, and Region are required for Amazon Polly.'
    );
  }
  return { accessKeyId, secretAccessKey, region };
}

export const amazonPollyAdapter: ExternalProviderAdapter = {
  providerId: 'amazon_polly',

  async testCredentials(creds: DecryptedProviderCredentials): Promise<ProviderTestResult> {
    const { accessKeyId, secretAccessKey, region } = getPollyCreds(creds);
    const host = `polly.${region}.amazonaws.com`;
    const headers = signAwsRequest({
      method: 'GET',
      region,
      service: 'polly',
      host,
      canonicalUri: '/v1/voices',
      canonicalQuery: '',
      body: '',
      accessKeyId,
      secretAccessKey
    });

    const res = await providerFetch('amazon_polly', `https://${host}/v1/voices`, [host], {
      method: 'GET',
      headers,
      timeoutMs: 15_000
    });
    if (!res.ok) {
      throw await extractProviderHttpError('amazon_polly', res, 'Amazon Polly verification');
    }
    const json = (await res.json()) as { Voices?: any[] };
    return {
      ok: true,
      message: `Connected to Amazon Polly (${region}, ${Array.isArray(json?.Voices) ? json.Voices.length : 0} voices).`
    };
  },

  async listVoices(creds: DecryptedProviderCredentials, keyId: string) {
    const { accessKeyId, secretAccessKey, region } = getPollyCreds(creds);
    const host = `polly.${region}.amazonaws.com`;
    const headers = signAwsRequest({
      method: 'GET',
      region,
      service: 'polly',
      host,
      canonicalUri: '/v1/voices',
      canonicalQuery: '',
      body: '',
      accessKeyId,
      secretAccessKey
    });

    const res = await providerFetch('amazon_polly', `https://${host}/v1/voices`, [host], {
      method: 'GET',
      headers,
      timeoutMs: 25_000
    });
    if (!res.ok) {
      throw await extractProviderHttpError('amazon_polly', res, 'Amazon Polly DescribeVoices');
    }
    const json = (await res.json()) as { Voices?: any[] };
    const voices: ExternalVoiceItem[] = (Array.isArray(json?.Voices) ? json.Voices : []).map((v) => ({
      voiceId: String(v?.Id || ''),
      providerId: 'amazon_polly',
      keyId,
      name: `${v?.Name || v?.Id} (${v?.LanguageCode || ''})`,
      category: 'premade',
      isCustomClone: false,
      isDeletable: false,
      description: `Amazon Polly ${v?.LanguageName || v?.LanguageCode || ''}`,
      languageCode: String(v?.LanguageCode || 'en-US').toLowerCase(),
      languageLabel: String(v?.LanguageName || v?.LanguageCode || 'English'),
      gender: String(v?.Gender || '').toLowerCase(),
      hasPreviewAudio: false,
      supportedModelIds: Array.isArray(v?.SupportedEngines) ? v.SupportedEngines : ['neural', 'standard']
    }));
    return { voices };
  },

  async synthesizeSpeech(
    creds: DecryptedProviderCredentials,
    params: ExternalTtsSynthesisParams
  ): Promise<ProviderSynthesisOutput> {
    const { accessKeyId, secretAccessKey, region } = getPollyCreds(creds);
    const host = `polly.${region}.amazonaws.com`;
    const engine = params.modelId === 'standard' ? 'standard' : 'neural';
    const ratePct = typeof params.speed === 'number' ? Math.round(params.speed * 100) : 100;
    const escapedText = params.text
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
    const ssmlText =
      ratePct !== 100
        ? `<speak><prosody rate="${ratePct}%">${escapedText}</prosody></speak>`
        : params.text;

    const payload = JSON.stringify({
      Engine: engine,
      OutputFormat: 'mp3',
      Text: ssmlText,
      TextType: ratePct !== 100 ? 'ssml' : 'text',
      VoiceId: params.voiceId || 'Joanna'
    });

    const headers = signAwsRequest({
      method: 'POST',
      region,
      service: 'polly',
      host,
      canonicalUri: '/v1/speech',
      canonicalQuery: '',
      body: payload,
      accessKeyId,
      secretAccessKey,
      contentType: 'application/json'
    });

    const res = await providerFetch('amazon_polly', `https://${host}/v1/speech`, [host], {
      method: 'POST',
      headers,
      body: payload,
      timeoutMs: 60_000
    });
    if (!res.ok) {
      throw await extractProviderHttpError('amazon_polly', res, 'Amazon Polly synthesis');
    }

    const buffer = Buffer.from(await res.arrayBuffer());
    return {
      audioBuffer: buffer,
      sourceExt: 'mp3',
      mimeType: 'audio/mpeg',
      remoteModelUsed: `polly/${engine}`
    };
  }
};
