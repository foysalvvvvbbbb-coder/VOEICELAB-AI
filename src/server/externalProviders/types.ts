import type {
  ExternalProviderFailureCategory,
  ExternalProviderId,
  ExternalProviderModelDescriptor,
  ExternalTtsSynthesisParams,
  ExternalVoiceItem
} from '../../types/externalStudio.ts';
import type { SrtWordTimestamp } from '../../types/voicelab.ts';

export interface DecryptedProviderCredentials {
  apiKey?: string;
  userId?: string;
  region?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  projectId?: string;
}

export interface ProviderTestResult {
  ok: boolean;
  message: string;
  remotePlanSummary?: string | null;
  remoteQuotaRemaining?: number | null;
  remoteQuotaLimit?: number | null;
  remoteQuotaResetAt?: string | null;
  failureCategory?: ExternalProviderFailureCategory;
}

export interface ProviderSynthesisOutput {
  audioBuffer: Buffer;
  sourceExt: 'mp3' | 'wav' | 'pcm';
  mimeType: string;
  remoteModelUsed: string;
}

export interface ProviderCloneInput {
  name: string;
  description: string;
  languageCode?: string;
  referenceFilePath: string;
  referenceFileName: string;
  mimeType: string;
}

export interface ProviderSttOutput {
  transcript: string;
  languageCode: string;
  words: SrtWordTimestamp[];
  segments?: Array<{
    startMs: number;
    endMs: number;
    text: string;
  }>;
  modelUsed: string;
}

export interface ExternalProviderAdapter {
  providerId: ExternalProviderId;
  testCredentials(creds: DecryptedProviderCredentials): Promise<ProviderTestResult>;
  listVoices(
    creds: DecryptedProviderCredentials,
    keyId: string
  ): Promise<{
    voices: ExternalVoiceItem[];
    models?: ExternalProviderModelDescriptor[];
  }>;
  fetchPreviewAudio?(
    creds: DecryptedProviderCredentials,
    voiceId: string,
    previewUrl?: string
  ): Promise<{ buffer: Buffer; mimeType: string } | null>;
  synthesizeSpeech(
    creds: DecryptedProviderCredentials,
    params: ExternalTtsSynthesisParams
  ): Promise<ProviderSynthesisOutput>;
  cloneVoice?(
    creds: DecryptedProviderCredentials,
    keyId: string,
    input: ProviderCloneInput
  ): Promise<ExternalVoiceItem>;
  deleteClonedVoice?(
    creds: DecryptedProviderCredentials,
    voiceId: string
  ): Promise<void>;
  transcribeAudio?(
    creds: DecryptedProviderCredentials,
    audioFilePath: string,
    languageCode?: string
  ): Promise<ProviderSttOutput>;
}
