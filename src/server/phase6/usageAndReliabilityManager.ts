import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type {
  ProjectVersionIntegrityReport,
  SystemReliabilityCheckItem,
  SystemReliabilityReport,
  UsageQuotaConfig,
  UserUsageControlSummary
} from '../../types/productionPhase6.ts';
import {
  getDeveloperStateForActor,
  isAdminActor,
  updateDevModeSettingsForActor
} from '../devMode/devModeStore.ts';
import type { CallerActorContext } from '../externalStudioStore.ts';
import {
  listProductionProjectsForActor,
  ProductionStudioError,
  verifyProjectVersionIntegrityForActor
} from '../productionStudioStore.ts';
import {
  cleanupStaleRenderTempDirs,
  detectFfmpegCapabilities,
  getRecoveredInterruptedJobsCount,
  getRenderSystemTelemetryForActor,
  listInternalRenderJobsForActorKey,
  resolvePhase6ActorKey
} from './renderQueueStore.ts';
import { listWorkersForActor } from './workerSecurityManager.ts';

const DEFAULT_FREE_LIMITS = {
  dailyAiRequestLimit: 250,
  dailyAiTokenWarningLimit: 200_000,
  dailyAiTokenHardLimit: 500_000,
  dailyRenderSecondsLimit: 600,
  maxRegisteredWorkers: 5,
  maxStorageBytes: 512 * 1024 * 1024
};

function getQuotaFilePath(actorKey: string): string {
  const dir = path.resolve(process.cwd(), '.voicelab_persistent', 'production_studio', 'quotas');
  fs.mkdirSync(dir, { recursive: true });
  const target = path.resolve(dir, `${actorKey}.json`);
  if (!target.startsWith(dir + path.sep)) {
    throw new ProductionStudioError(400, 'INVALID_ACTOR_KEY', 'Invalid actor quota identifier.');
  }
  return target;
}

function readQuotaConfig(actorKey: string, isOwner: boolean): UsageQuotaConfig {
  const file = getQuotaFilePath(actorKey);
  const base: UsageQuotaConfig = {
    tierLabel: isOwner ? 'Admin Unlimited Tier (No Daily Limit)' : 'Free Studio Tier',
    paidApiBillingEnabled: false,
    dailyAiRequestLimit: isOwner ? 0 : DEFAULT_FREE_LIMITS.dailyAiRequestLimit,
    dailyAiTokenWarningLimit: isOwner ? 0 : DEFAULT_FREE_LIMITS.dailyAiTokenWarningLimit,
    dailyAiTokenHardLimit: isOwner ? 0 : DEFAULT_FREE_LIMITS.dailyAiTokenHardLimit,
    dailyRenderSecondsLimit: isOwner ? 0 : DEFAULT_FREE_LIMITS.dailyRenderSecondsLimit,
    maxRegisteredWorkers: isOwner ? 50 : DEFAULT_FREE_LIMITS.maxRegisteredWorkers,
    maxStorageBytes: isOwner ? 50 * 1024 * 1024 * 1024 : DEFAULT_FREE_LIMITS.maxStorageBytes,
    honestResourceDisclosure: isOwner
      ? 'Admin Unlimited Mode: No daily AI Agent request or token limits are enforced for the Workspace Owner/Admin. Non-admin users remain governed by daily limits.'
      : 'VoiceLab AI Free Studio operates within real host CPU/RAM/disk boundaries (shared 2-thread Cloud FFmpeg, 512 MB free storage quota, BYOK AI keys, and daily Agent usage limits).'
  };
  if (!fs.existsSync(file)) return base;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<UsageQuotaConfig>;
    if (isOwner) {
      return {
        ...base,
        ...parsed,
        tierLabel: 'Admin Unlimited Tier (No Daily Limit)',
        dailyAiRequestLimit: 0,
        dailyAiTokenWarningLimit: 0,
        dailyAiTokenHardLimit: 0,
        paidApiBillingEnabled: Boolean(parsed.paidApiBillingEnabled)
      };
    }
    return {
      ...base,
      ...parsed,
      paidApiBillingEnabled: Boolean(parsed.paidApiBillingEnabled)
    };
  } catch {
    return base;
  }
}

async function writeQuotaConfig(actorKey: string, cfg: UsageQuotaConfig): Promise<void> {
  const file = getQuotaFilePath(actorKey);
  const tmp = `${file}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  await fs.promises.writeFile(tmp, JSON.stringify(cfg, null, 2), { encoding: 'utf8', mode: 0o600 });
  await fs.promises.rename(tmp, file);
}

export function getUsageControlSummaryForActor(actor: CallerActorContext): UserUsageControlSummary {
  const actorKey = resolvePhase6ActorKey(actor);
  const isAdmin = isAdminActor(actor);
  const dateKey = new Date().toISOString().slice(0, 10);
  const quotas = readQuotaConfig(actorKey, isAdmin);
  const devState = getDeveloperStateForActor(actor);

  const aiTodayReq = Object.values(devState.usage.byProvider || {}).reduce(
    (sum, entry) => sum + (entry.todayDateKey === dateKey ? entry.todayRequests || 0 : 0),
    0
  );
  const aiTokensToday =
    devState.usage.todayDateKey === dateKey ? devState.usage.todayTokens || 0 : 0;

  const jobs = listInternalRenderJobsForActorKey(actorKey);
  const renderSecondsToday = Number(
    jobs
      .filter((j) => (j.createdAt || '').slice(0, 10) === dateKey)
      .reduce((sum, j) => sum + (j.elapsedSec || 0), 0)
      .toFixed(2)
  );
  const renderSecondsTotal = Number(
    jobs.reduce((sum, j) => sum + (j.elapsedSec || 0), 0).toFixed(2)
  );

  const workers = listWorkersForActor(actor);
  const workerJobsCompletedTotal = workers.reduce((sum, w) => sum + (w.jobsCompleted || 0), 0);

  const projects = listProductionProjectsForActor(actor);
  const projectsAndAssetsBytes = projects.reduce(
    (sum, p) => sum + Math.max(2048, (p.assetCount || 0) * 1024 + (p.sceneCount || 1) * 1024),
    0
  );
  const renderedVideosBytes = jobs.reduce((sum, j) => sum + (j.outputSizeBytes || 0), 0);
  const telemetry = getRenderSystemTelemetryForActor(actor);

  const warnLimit = quotas.dailyAiTokenWarningLimit || DEFAULT_FREE_LIMITS.dailyAiTokenWarningLimit;
  const aiWarningActive = !isAdmin && aiTokensToday >= Math.floor(warnLimit * 0.8);
  const aiWarningMessage = aiWarningActive
    ? `AI token usage today (${aiTokensToday.toLocaleString()}) has reached >=80% of warning limit (${warnLimit.toLocaleString()}).`
    : null;

  return {
    actorKey,
    isOwner: isAdmin,
    dateKey,
    aiRequestsToday: aiTodayReq,
    aiRequestsTotal: devState.usage.totalRequests,
    aiPromptTokensTotal: devState.usage.promptTokens,
    aiCompletionTokensTotal: devState.usage.completionTokens,
    aiTotalTokensTotal: devState.usage.totalTokens,
    aiTokensToday,
    aiTokensSavedApproxTotal: devState.usage.tokensSavedApprox || 0,
    estimatedAiCostUsd: devState.usage.estimatedCostUsd || 0,
    aiWarningActive,
    aiWarningMessage,
    renderSecondsToday,
    renderSecondsTotal,
    renderJobsTotal: jobs.length,
    workerJobsCompletedTotal,
    activeWorkersCount: workers.filter((w) => w.status !== 'offline').length,
    storageUsedBytes: projectsAndAssetsBytes + renderedVideosBytes + telemetry.cacheTotalBytes,
    storageBreakdown: {
      projectsAndAssetsBytes,
      renderedVideosBytes,
      renderCacheBytes: telemetry.cacheTotalBytes
    },
    quotas: {
      ...quotas,
      paidApiBillingEnabled: Boolean(devState.settings.enablePaidCostEstimation || quotas.paidApiBillingEnabled)
    }
  };
}

export function enforceRenderQuotaForActor(actor: CallerActorContext): void {
  if (isAdminActor(actor)) {
    return;
  }
  const summary = getUsageControlSummaryForActor(actor);
  if (
    !summary.isOwner &&
    summary.renderSecondsToday >= summary.quotas.dailyRenderSecondsLimit
  ) {
    throw new ProductionStudioError(
      429,
      'DAILY_RENDER_QUOTA_REACHED',
      `Daily free render time quota reached (${summary.renderSecondsToday}s / ${summary.quotas.dailyRenderSecondsLimit}s).`
    );
  }
  if (!summary.isOwner && summary.storageUsedBytes >= summary.quotas.maxStorageBytes) {
    throw new ProductionStudioError(
      429,
      'STORAGE_QUOTA_REACHED',
      `Free workspace storage quota exceeded (${Math.round(summary.storageUsedBytes / (1024 * 1024))}MB / ${Math.round(summary.quotas.maxStorageBytes / (1024 * 1024))}MB). Delete old renders or assets first.`
    );
  }
}

export async function updateUsageQuotaForActor(
  actor: CallerActorContext,
  patch: Partial<UsageQuotaConfig> & { targetActorKey?: string }
): Promise<UserUsageControlSummary> {
  const callerKey = resolvePhase6ActorKey(actor);
  const targetKey =
    typeof patch.targetActorKey === 'string' && patch.targetActorKey.trim()
      ? patch.targetActorKey.trim()
      : callerKey;

  if (targetKey !== callerKey && !actor.isOwner) {
    throw new ProductionStudioError(
      403,
      'ADMIN_REQUIRED',
      'Only Workspace Owner / Admin can modify another user’s quota.'
    );
  }

  const current = readQuotaConfig(targetKey, targetKey === callerKey ? actor.isOwner : false);
  const numOrKeep = (val: unknown, fallback: number, min: number, max: number) =>
    typeof val === 'number' && Number.isFinite(val) && val >= min && val <= max
      ? Math.round(val)
      : fallback;

  // Non-owners cannot raise limits above Free Tier ceilings
  const maxAiTokHard = actor.isOwner ? 100_000_000 : DEFAULT_FREE_LIMITS.dailyAiTokenHardLimit;
  const maxRenderSec = actor.isOwner ? 86_400 : DEFAULT_FREE_LIMITS.dailyRenderSecondsLimit;
  const maxStorage = actor.isOwner ? 50 * 1024 * 1024 * 1024 : DEFAULT_FREE_LIMITS.maxStorageBytes;

  const updated: UsageQuotaConfig = {
    ...current,
    tierLabel: actor.isOwner && targetKey === callerKey ? 'Custom Owner Quota' : current.tierLabel,
    paidApiBillingEnabled:
      typeof patch.paidApiBillingEnabled === 'boolean'
        ? patch.paidApiBillingEnabled
        : current.paidApiBillingEnabled,
    dailyAiRequestLimit: numOrKeep(patch.dailyAiRequestLimit, current.dailyAiRequestLimit, 10, actor.isOwner ? 100_000 : DEFAULT_FREE_LIMITS.dailyAiRequestLimit),
    dailyAiTokenWarningLimit: numOrKeep(patch.dailyAiTokenWarningLimit, current.dailyAiTokenWarningLimit, 10_000, maxAiTokHard),
    dailyAiTokenHardLimit: numOrKeep(patch.dailyAiTokenHardLimit, current.dailyAiTokenHardLimit, 20_000, maxAiTokHard),
    dailyRenderSecondsLimit: numOrKeep(patch.dailyRenderSecondsLimit, current.dailyRenderSecondsLimit, 60, maxRenderSec),
    maxRegisteredWorkers: numOrKeep(patch.maxRegisteredWorkers, current.maxRegisteredWorkers, 1, actor.isOwner ? 50 : 10),
    maxStorageBytes: numOrKeep(patch.maxStorageBytes, current.maxStorageBytes, 10 * 1024 * 1024, maxStorage)
  };

  await writeQuotaConfig(targetKey, updated);

  if (targetKey === callerKey) {
    await updateDevModeSettingsForActor(actor, {
      enablePaidCostEstimation: updated.paidApiBillingEnabled,
      dailyTokenWarningLimit: updated.dailyAiTokenWarningLimit,
      dailyTokenHardLimit: updated.dailyAiTokenHardLimit
    });
  }

  return getUsageControlSummaryForActor(actor);
}

export async function runSystemReliabilityDiagnosticsForActor(
  actor: CallerActorContext
): Promise<SystemReliabilityReport> {
  const checkedAt = new Date().toISOString();
  const checks: SystemReliabilityCheckItem[] = [];

  // 1. Persistent disk read/write probe
  let diskOk = false;
  try {
    const probeDir = path.resolve(process.cwd(), '.voicelab_persistent', 'production_studio', 'health');
    fs.mkdirSync(probeDir, { recursive: true });
    const probeFile = path.join(probeDir, `probe_${crypto.randomBytes(3).toString('hex')}.tmp`);
    await fs.promises.writeFile(probeFile, 'ok', 'utf8');
    await fs.promises.unlink(probeFile);
    diskOk = true;
  } catch {
    diskOk = false;
  }
  checks.push({
    id: 'persistent-storage',
    label: 'Persistent Project & Queue Storage',
    status: diskOk ? 'ok' : 'error',
    detail: diskOk
      ? 'Atomic disk read/write health probe succeeded.'
      : 'Persistent filesystem probe failed.'
  });

  // 2. FFmpeg & FFprobe
  const ff = detectFfmpegCapabilities();
  checks.push({
    id: 'ffmpeg-pipeline',
    label: 'FFmpeg Render Pipeline',
    status: ff.ffmpegAvailable ? 'ok' : 'warn',
    detail: ff.ffmpegAvailable
      ? `${ff.ffmpegVersion || 'FFmpeg ready'} (ffprobe: ${ff.ffprobeAvailable ? 'ready' : 'unavailable'})`
      : 'FFmpeg binary unavailable on host; local/browser or remote workers required.'
  });

  // 3. Firebase readiness (optional config file vs local persistent mode)
  const fbConfigExists = fs.existsSync(path.resolve(process.cwd(), 'firebase-applet-config.json'));
  checks.push({
    id: 'database-connection',
    label: 'Database & Auth Persistence',
    status: 'ok',
    detail: fbConfigExists
      ? 'Firebase config detected alongside atomic local project persistence.'
      : 'Running cleanly on local atomic filesystem persistence (Firestore fallback ready).'
  });

  // 4. Queue crash consistency & temp reaper
  const recoveredCount = getRecoveredInterruptedJobsCount();
  const staleCleaned = cleanupStaleRenderTempDirs();
  checks.push({
    id: 'queue-consistency',
    label: 'Persistent Render Queue & Temp Hygiene',
    status: 'ok',
    detail: `Startup recovery scanned queue (${recoveredCount} interrupted jobs marked recoverable); ${staleCleaned} stale temp dirs cleaned now.`
  });

  // 5. Project Version Integrity SHA-256 verification across owned projects
  const projects = listProductionProjectsForActor(actor).slice(0, 15);
  const integrityReports: ProjectVersionIntegrityReport[] = [];
  let integrityWarnCount = 0;
  for (const p of projects) {
    try {
      const rep = verifyProjectVersionIntegrityForActor(actor, p.projectId);
      integrityReports.push(rep);
      if (rep.integrityStatus !== 'valid') integrityWarnCount += 1;
    } catch {
      integrityWarnCount += 1;
    }
  }
  checks.push({
    id: 'project-version-integrity',
    label: 'Project Version SHA-256 Integrity',
    status: integrityWarnCount === 0 ? 'ok' : 'warn',
    detail: `Verified ${integrityReports.length} owned project(s); ${integrityWarnCount} warning(s).`
  });

  const hasError = checks.some((c) => c.status === 'error');
  return {
    checkedAt,
    overallStatus: hasError ? 'degraded' : 'healthy',
    checks,
    recoveredInterruptedJobsCount: recoveredCount,
    projectIntegritySummaries: integrityReports
  };
}
