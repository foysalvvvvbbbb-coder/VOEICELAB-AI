import type { ProductionRenderTarget } from './productionStudio.ts';

export type RenderQualityProfile = 'preview-fast' | 'final-standard' | 'final-high';

export type RenderJobPriority = 'high' | 'normal' | 'low';

export type RenderJobStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'interrupted-recoverable';

export type RenderOutputFormat = 'mp4' | 'webm' | 'mov';

export interface RenderFrameQualitySample {
  label: string;
  sceneId: string | null;
  timeSec: number;
  yAvg: number;
  yMin: number;
  yMax: number;
  lumaSpread: number;
  satAvg: number;
  blankOrDark: boolean;
}

export interface RenderQualityValidationReport {
  passed: boolean;
  checkedAt: string;
  videoCodec: string | null;
  audioCodec: string | null;
  width: number;
  height: number;
  durationSec: number;
  expectedDurationSec: number;
  durationDeltaSec: number;
  scenesExpected: number;
  scenesRendered: number;
  interSceneAvgDiff: number | null;
  audioMeanVolumeDb: number | null;
  audioMaxVolumeDb: number | null;
  audioPresent: boolean;
  audioSpeechIntegrityPassed?: boolean;
  syntheticAudioRepetitionDetected?: boolean;
  audioIntegritySummary?: string;
  bengaliTextPresent: boolean;
  bengaliFontVerified: boolean;
  bengaliGlyphWarnings: string[];
  missingAssets: Array<{ sceneId: string; layerId: string; assetId: string; reason: string }>;
  frameSamples: RenderFrameQualitySample[];
  failures: string[];
  warnings: string[];
}

export interface RenderJobPublicRecord {
  jobId: string;
  projectId: string;
  projectName: string;
  targetExecutor: ProductionRenderTarget;
  qualityProfile: RenderQualityProfile;
  priority: RenderJobPriority;
  format: RenderOutputFormat;
  width: number;
  height: number;
  fps: number;
  durationMs: number;
  status: RenderJobStatus;
  progressPct: number;
  currentStage: string;
  elapsedSec: number;
  estimatedRemainingSec: number | null;
  attemptCount: number;
  maxAttempts: number;
  renderSignatureHash: string;
  cacheHit: boolean;
  outputFileName: string | null;
  outputMimeType: string | null;
  outputSizeBytes: number;
  downloadUrl: string | null;
  checkpointFrame: number;
  totalFrames: number;
  workerId: string | null;
  workerKind: WorkerKind | null;
  error: string | null;
  qualityReport?: RenderQualityValidationReport | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  updatedAt: string;
}

export interface RenderSystemTelemetry {
  ffmpegAvailable: boolean;
  ffmpegVersion: string | null;
  ffprobeAvailable: boolean;
  queuedCount: number;
  runningCount: number;
  completedCount: number;
  recoverableCount: number;
  cacheEntriesCount: number;
  cacheTotalBytes: number;
  tempDirsCleanedTotal: number;
  cpuLoad1m: number;
  processRssMb: number;
  systemFreeMemMb: number;
  systemTotalMemMb: number;
  maxConcurrentCloudRenders: number;
  honestLimitsNotice: string;
}

export type WorkerKind = 'android' | 'computer' | 'cloud';

export type WorkerStatus = 'online' | 'busy' | 'offline';

export interface WorkerNodeCapabilities {
  maxResolution: string;
  ffmpegAvailable: boolean;
  webcodecsAvailable: boolean;
  maxConcurrentJobs: number;
}

export interface WorkerNodePublicSummary {
  workerId: string;
  name: string;
  kind: WorkerKind;
  deviceLabel: string;
  status: WorkerStatus;
  maskedTokenHint: string;
  enabled: boolean;
  capabilities: WorkerNodeCapabilities;
  activeJobId: string | null;
  jobsCompleted: number;
  jobsFailed: number;
  lastHeartbeatAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface WorkerRegistrationResult {
  worker: WorkerNodePublicSummary;
  /** Returned exactly once upon creation; never stored in plaintext or re-exposed */
  plainWorkerToken: string;
}

export interface WorkerJobLeasePayload {
  assignmentId: string;
  jobId: string;
  projectId: string;
  workerId: string;
  jobAccessToken: string;
  expiresAt: string;
  qualityProfile: RenderQualityProfile;
  format: RenderOutputFormat;
  width: number;
  height: number;
  fps: number;
}

export interface UsageQuotaConfig {
  tierLabel: 'Free Studio Tier' | 'Custom Owner Quota' | 'Admin Unlimited Tier (No Daily Limit)';
  paidApiBillingEnabled: boolean;
  dailyAiRequestLimit: number;
  dailyAiTokenWarningLimit: number;
  dailyAiTokenHardLimit: number;
  dailyRenderSecondsLimit: number;
  maxRegisteredWorkers: number;
  maxStorageBytes: number;
  honestResourceDisclosure: string;
}

export interface UserUsageControlSummary {
  actorKey: string;
  isOwner: boolean;
  dateKey: string;
  aiRequestsToday: number;
  aiRequestsTotal: number;
  aiPromptTokensTotal: number;
  aiCompletionTokensTotal: number;
  aiTotalTokensTotal: number;
  aiTokensToday: number;
  aiTokensSavedApproxTotal: number;
  estimatedAiCostUsd: number;
  aiWarningActive: boolean;
  aiWarningMessage: string | null;
  renderSecondsToday: number;
  renderSecondsTotal: number;
  renderJobsTotal: number;
  workerJobsCompletedTotal: number;
  activeWorkersCount: number;
  storageUsedBytes: number;
  storageBreakdown: {
    projectsAndAssetsBytes: number;
    renderedVideosBytes: number;
    renderCacheBytes: number;
  };
  quotas: UsageQuotaConfig;
}

export interface SystemReliabilityCheckItem {
  id: string;
  label: string;
  status: 'ok' | 'warn' | 'error';
  detail: string;
}

export interface ProjectVersionIntegrityReport {
  projectId: string;
  projectName: string;
  currentVersionNumber: number;
  versionsCount: number;
  scenesCount: number;
  assetsCount: number;
  sha256Digest: string;
  integrityStatus: 'valid' | 'corrupted-recovered' | 'warning';
  issues: string[];
  checkedAt: string;
}

export interface SystemReliabilityReport {
  checkedAt: string;
  overallStatus: 'healthy' | 'degraded';
  checks: SystemReliabilityCheckItem[];
  recoveredInterruptedJobsCount: number;
  projectIntegritySummaries: ProjectVersionIntegrityReport[];
}
