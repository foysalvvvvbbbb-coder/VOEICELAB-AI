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

export type ExternalKeySelectionStrategy = 'priority' | 'round_robin' | 'least_used';

export type ExternalKeyHealthState =
  | 'healthy'
  | 'quota_exhausted'
  | 'rate_limited'
  | 'invalid'
  | 'restricted'
  | 'disabled'
  | 'revoked';

export type ExternalProviderFailureCategory =
  | 'quota_exceeded'
  | 'rate_limit'
  | 'invalid_credential'
  | 'account_restricted'
  | 'bad_request_content'
  | 'network_or_timeout'
  | 'server_error';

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
  supportsRemoteQuota: boolean;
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

export interface ExternalKeyCustomLimits {
  dailyCharLimit: number; // 0 = unlimited
  monthlyCharLimit: number; // 0 = unlimited
  dailyRequestLimit: number; // 0 = unlimited
}

export interface ExternalKeyErrorEntry {
  timestamp: string;
  code: string;
  category: ExternalProviderFailureCategory | 'internal';
  message: string;
  operation: string;
  httpStatus?: number;
  failoverTriggered: boolean;
}

export interface ExternalProviderPoolConfig {
  providerId: ExternalProviderId;
  strategy: ExternalKeySelectionStrategy;
  autoFailoverEnabled: boolean;
  updatedAt: string;
}

export interface ExternalPoolFailoverAttempt {
  keyId: string;
  keyLabel: string;
  scope: ExternalCredentialScope;
  priority: number;
  outcome: 'success' | 'failover_skipped' | 'aborted_uncertain' | 'aborted_input_error';
  failureCategory?: ExternalProviderFailureCategory;
  errorMessage?: string;
}

export interface ExternalPoolExecutionMeta {
  selectedKeyId: string;
  selectedKeyLabel: string;
  selectedKeyScope: ExternalCredentialScope;
  strategyUsed: ExternalKeySelectionStrategy;
  failoverCount: number;
  attempts: ExternalPoolFailoverAttempt[];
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
  priority: number;
  isActive: boolean;
  isRevoked: boolean;
  healthState: ExternalKeyHealthState;
  cooldownUntilMs: number | null;
  permissions: ExternalKeyPermissions;
  sharedLimits: ExternalSharedKeyLimits;
  customLimits: ExternalKeyCustomLimits;
  lastTestedAt: string | null;
  lastTestOk: boolean | null;
  lastTestMessage: string | null;
  providerSupportsRemoteQuota: boolean;
  remotePlanSummary: string | null;
  remoteQuotaRemaining: number | null;
  remoteQuotaLimit: number | null;
  remoteQuotaResetAt: string | null;
  lastUsedAt: string | null;
  lastErrorAt: string | null;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  errorHistory: ExternalKeyErrorEntry[];
  createdAt: string;
  updatedAt: string;
  // Per-caller usage for this key
  callerUsageTodayChars: number;
  callerUsageMonthChars: number;
  callerUsageTodayRequests: number;
  // Total per-key usage across all authorized callers (strictly isolated to this keyId)
  keyUsageTodayChars: number;
  keyUsageMonthChars: number;
  keyUsageTotalChars: number;
  keyUsageTodayRequests: number;
  keyUsageTotalRequests: number;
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
  clientRequestId?: string;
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
  keyLabel?: string;
  keyScope: ExternalCredentialScope;
  failoverCount?: number;
  poolStrategyUsed?: ExternalKeySelectionStrategy;
  clientRequestId?: string;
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
  keyLabel?: string;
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
