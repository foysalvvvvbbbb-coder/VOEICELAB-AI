import type { SrtSegment } from './voicelab';

export type ExternalProviderId =
  | 'elevenlabs'
  | 'openai'
  | 'google_cloud_tts'
  | 'azure_speech'
  | 'amazon_polly'
  | 'cartesia'
  | 'playht'
  | 'murf_ai'
  | 'resemble_ai'
  | 'fish_audio';

export type ExternalCredentialScope = 'personal' | 'shared' | 'admin';

export interface ExternalProviderCredentialField {
  key: 'apiKey' | 'userId' | 'region' | 'accessKeyId' | 'secretAccessKey' | 'projectId';
  label: string;
  placeholder: string;
  secret: boolean;
  required: boolean;
  helperText?: string;
}

export interface ExternalModelParameterSupport {
  stability: boolean;
  similarityBoost: boolean;
  style: boolean;
  useSpeakerBoost: boolean;
  speed: boolean;
  speedMin?: number;
  speedMax?: number;
  pitch: boolean;
  pitchMin?: number;
  pitchMax?: number;
  instructions: boolean;
  voiceStyleTag: boolean;
  emotion: boolean;
}

export interface ExternalProviderModelDescriptor {
  modelId: string;
  name: string;
  description: string;
  supportsBengali: boolean;
  languagesLabel: string;
  maxCharsPerRequest: number;
  parameters: ExternalModelParameterSupport;
}

export interface ExternalProviderDescriptor {
  id: ExternalProviderId;
  name: string;
  shortName: string;
  tagline: string;
  websiteDomain: string;
  supportsVoiceLibrary: boolean;
  supportsVoiceCloning: boolean;
  supportsCloneDeletion: boolean;
  supportsNativeStt: boolean;
  nativeSttLabel: string;
  bengaliSupportLevel: 'native' | 'multilingual' | 'experimental';
  bengaliSupportNote: string;
  cloningSupportNote: string;
  credentialFields: ExternalProviderCredentialField[];
  defaultModels: ExternalProviderModelDescriptor[];
}

export interface ExternalKeyPermissions {
  allowTts: boolean;
  allowVoiceList: boolean;
  allowVoiceCloning: boolean;
  allowNativeStt: boolean;
}

export interface ExternalSharedKeyLimits {
  perUserDailyCharLimit: number; // 0 = unlimited
  perUserMonthlyCharLimit: number; // 0 = unlimited
  perUserDailyRequestLimit: number; // 0 = unlimited
  allowedUserEmails: string[]; // empty = all signed-in verified users
}

export interface ExternalApiKeySummary {
  keyId: string;
  providerId: ExternalProviderId;
  scope: ExternalCredentialScope;
  label: string;
  maskedHint: string;
  hasSecondaryFields: boolean;
  ownerUid: string | null;
  ownerEmail: string | null;
  isCallerOwned: boolean;
  isActive: boolean;
  isRevoked: boolean;
  permissions: ExternalKeyPermissions;
  sharedLimits: ExternalSharedKeyLimits;
  lastTestedAt: string | null;
  lastTestOk: boolean | null;
  lastTestMessage: string | null;
  remotePlanSummary: string | null;
  remoteQuotaRemaining: number | null;
  remoteQuotaLimit: number | null;
  createdAt: string;
  updatedAt: string;
  callerUsageTodayChars: number;
  callerUsageMonthChars: number;
  callerUsageTodayRequests: number;
}

export interface ExternalVoiceItem {
  voiceId: string;
  providerId: ExternalProviderId;
  keyId: string;
  name: string;
  category: 'premade' | 'cloned' | 'generated' | 'professional' | 'custom' | 'standard';
  isCustomClone: boolean;
  isDeletable: boolean;
  description: string;
  languageCode: string;
  languageLabel: string;
  gender?: string;
  accent?: string;
  previewUrl?: string;
  hasPreviewAudio: boolean;
  supportedModelIds: string[];
  labels?: Record<string, string>;
}

export interface ExternalTtsSynthesisParams {
  keyId?: string;
  voiceId: string;
  voiceName?: string;
  modelId: string;
  text: string;
  languageCode?: string;
  stability?: number;
  similarityBoost?: number;
  style?: number;
  useSpeakerBoost?: boolean;
  speed?: number;
  pitch?: number;
  instructions?: string;
  voiceStyleTag?: string;
  emotion?: string;
  outputFormat?: 'mp3' | 'wav';
}

export interface ExternalTtsGenerationRecord {
  generationId: string;
  providerId: ExternalProviderId;
  providerName: string;
  keyId: string;
  keyScope: ExternalCredentialScope;
  ownerUid: string | null;
  voiceId: string;
  voiceName: string;
  modelId: string;
  languageCode: string;
  text: string;
  textPreview: string;
  charCount: number;
  durationSeconds: number;
  sampleRateHz: number;
  wavUrl: string;
  mp3Url: string;
  parametersUsed: Record<string, string | number | boolean>;
  srtSegments?: SrtSegment[];
  srtContent?: string;
  srtEngineUsed?: string;
  createdAt: string;
  createdAtMs: number;
}

export interface ExternalSrtGenerationResult {
  generationId?: string;
  providerId: ExternalProviderId;
  engineUsed: 'provider-native-stt' | 'voicelab-asr-fallback';
  engineLabel: string;
  languageDetected: string;
  durationSeconds: number;
  segments: SrtSegment[];
  rawSrtContent: string;
  processingTimeMs: number;
}

export interface ExternalUsageLedgerEntry {
  usageId: string;
  actorUid: string | null;
  actorEmail: string | null;
  providerId: ExternalProviderId;
  keyId: string;
  keyScope: ExternalCredentialScope;
  operation: 'tts' | 'voice_list' | 'voice_clone' | 'voice_delete' | 'stt' | 'key_test';
  charsUsed: number;
  audioSeconds: number;
  requestsCount: number;
  modelId?: string;
  createdAt: string;
  createdAtMs: number;
}

export interface ExternalUsageSummaryPayload {
  caller: {
    uid: string | null;
    email: string | null;
    isOwner: boolean;
  };
  totals: {
    requestsCount: number;
    charsUsed: number;
    audioSeconds: number;
    clonesCreated: number;
    srtJobsRun: number;
  };
  byProvider: Array<{
    providerId: ExternalProviderId;
    providerName: string;
    requestsCount: number;
    charsUsed: number;
    audioSeconds: number;
  }>;
  sharedKeyQuotas: Array<{
    keyId: string;
    providerId: ExternalProviderId;
    label: string;
    usedTodayChars: number;
    dailyCharLimit: number;
    usedMonthChars: number;
    monthlyCharLimit: number;
    usedTodayRequests: number;
    dailyRequestLimit: number;
  }>;
  recentLogs: ExternalUsageLedgerEntry[];
}
