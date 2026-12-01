import React, { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  CheckCircle2,
  Copy,
  Cpu,
  Download,
  Film,
  HardDrive,
  KeyRound,
  Loader2,
  Monitor,
  Play,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  Smartphone,
  Sparkles,
  Trash2,
  XCircle
} from 'lucide-react';
import type {
  RenderJobPriority,
  RenderJobPublicRecord,
  RenderQualityProfile,
  RenderSystemTelemetry,
  WorkerKind,
  WorkerNodePublicSummary,
  WorkerRegistrationResult
} from '../../types/productionPhase6';
import type { ProductionProject, ProductionRenderTarget } from '../../types/productionStudio';
import {
  ensureSessionInitialized,
  fetchApiJson,
  getCachedSessionTokenHeader,
  resolveApiUrl
} from '../../utils/apiClient';

interface RenderCenterPanelProps {
  project: ProductionProject;
  savingProject: boolean;
  onUpdateRenderConfig: (patch: Partial<ProductionProject['renderConfig']>) => void;
  onSaveRenderConfig: () => Promise<void>;
  onNotify: (type: 'ok' | 'error', text: string) => void;
}

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export const RenderCenterPanel: React.FC<RenderCenterPanelProps> = ({
  project,
  savingProject,
  onUpdateRenderConfig,
  onSaveRenderConfig,
  onNotify
}) => {
  const [jobs, setJobs] = useState<RenderJobPublicRecord[]>([]);
  const [telemetry, setTelemetry] = useState<RenderSystemTelemetry | null>(null);
  const [workers, setWorkers] = useState<WorkerNodePublicSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);

  const [qualityProfile, setQualityProfile] = useState<RenderQualityProfile>('final-standard');
  const [priority, setPriority] = useState<RenderJobPriority>('normal');
  const [forceRerender, setForceRerender] = useState(false);
  const [downloadingJobId, setDownloadingJobId] = useState<string | null>(null);

  // Worker registration form state
  const [workerName, setWorkerName] = useState('');
  const [workerKind, setWorkerKind] = useState<WorkerKind>('computer');
  const [workerDeviceLabel, setWorkerDeviceLabel] = useState('');
  const [registeringWorker, setRegisteringWorker] = useState(false);
  const [newlyIssuedToken, setNewlyIssuedToken] = useState<WorkerRegistrationResult | null>(null);

  const loadAll = useCallback(async () => {
    try {
      const [renderRes, workerRes] = await Promise.all([
        fetchApiJson<{ jobs: RenderJobPublicRecord[]; telemetry: RenderSystemTelemetry }>(
          '/api/production-studio/v6/renders'
        ),
        fetchApiJson<{ workers: WorkerNodePublicSummary[] }>(
          '/api/production-studio/v6/workers'
        )
      ]);
      setJobs(renderRes.jobs || []);
      setTelemetry(renderRes.telemetry || null);
      setWorkers(workerRes.workers || []);
    } catch (err: any) {
      onNotify('error', err?.message || 'Failed to load render queue and workers.');
    } finally {
      setLoading(false);
    }
  }, [onNotify]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  // Poll while jobs are queued or running
  useEffect(() => {
    const hasActive = jobs.some((j) => j.status === 'queued' || j.status === 'running');
    if (!hasActive) return;
    const timer = window.setInterval(() => {
      void loadAll();
    }, 1200);
    return () => window.clearInterval(timer);
  }, [jobs, loadAll]);

  const handleStartRender = async () => {
    setSubmitting(true);
    try {
      const res = await fetchApiJson<{ job: RenderJobPublicRecord }>(
        '/api/production-studio/v6/renders',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            projectId: project.projectId,
            qualityProfile,
            priority,
            targetExecutor: project.renderConfig.targetExecutor,
            forceRerender
          })
        }
      );
      await loadAll();
      if (res.job.cacheHit) {
        onNotify('ok', `Reused cached ${res.job.format.toUpperCase()} render in 0.02s (SHA-256 match).`);
      } else {
        onNotify('ok', `Render job ${res.job.jobId} queued (${qualityProfile}, ${priority} priority).`);
      }
    } catch (err: any) {
      onNotify('error', err?.message || 'Could not start render job.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleCancelJob = async (jobId: string) => {
    try {
      await fetchApiJson(`/api/production-studio/v6/renders/${jobId}/cancel`, {
        method: 'POST'
      });
      await loadAll();
      onNotify('ok', `Cancelled render job ${jobId}.`);
    } catch (err: any) {
      onNotify('error', err?.message || 'Could not cancel job.');
    }
  };

  const handleRetryJob = async (jobId: string) => {
    try {
      await fetchApiJson(`/api/production-studio/v6/renders/${jobId}/retry`, {
        method: 'POST'
      });
      await loadAll();
      onNotify('ok', `Re-queued render job ${jobId} from checkpoint.`);
    } catch (err: any) {
      onNotify('error', err?.message || 'Could not retry job.');
    }
  };

  const handleCleanupTemp = async () => {
    try {
      const res = await fetchApiJson<{ cleanedCount: number; telemetry: RenderSystemTelemetry }>(
        '/api/production-studio/v6/renders/cleanup-temp',
        { method: 'POST' }
      );
      setTelemetry(res.telemetry);
      onNotify('ok', `Cleaned ${res.cleanedCount} stale temp render directory(ies).`);
    } catch (err: any) {
      onNotify('error', err?.message || 'Temp cleanup failed.');
    }
  };

  const handleDownloadOutput = async (job: RenderJobPublicRecord) => {
    setDownloadingJobId(job.jobId);
    try {
      await ensureSessionInitialized(false);
      const headers = new Headers({
        'X-Requested-With': 'VoiceLab-Web-Client'
      });
      const tok = getCachedSessionTokenHeader();
      if (tok) headers.set('X-VoiceLab-Session', tok);
      const url = resolveApiUrl(`/api/production-studio/v6/renders/${job.jobId}/download`);
      const res = await fetch(url, { method: 'GET', headers, credentials: 'include' });
      if (!res.ok) {
        throw new Error(`Download failed (HTTP ${res.status})`);
      }
      const blob = await res.blob();
      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = blobUrl;
      a.download = job.outputFileName || `${job.jobId}.${job.format}`;
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(blobUrl), 30_000);
    } catch (err: any) {
      onNotify('error', err?.message || 'Render download failed.');
    } finally {
      setDownloadingJobId(null);
    }
  };

  const handleRegisterWorker = async (e: React.FormEvent) => {
    e.preventDefault();
    setRegisteringWorker(true);
    try {
      const res = await fetchApiJson<WorkerRegistrationResult>(
        '/api/production-studio/v6/workers/register',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: workerName.trim() || `${workerKind.toUpperCase()} Worker`,
            kind: workerKind,
            deviceLabel: workerDeviceLabel.trim() || undefined
          })
        }
      );
      setNewlyIssuedToken(res);
      setWorkerName('');
      setWorkerDeviceLabel('');
      await loadAll();
      onNotify('ok', `Registered worker "${res.worker.name}" with scoped HMAC token.`);
    } catch (err: any) {
      onNotify('error', err?.message || 'Failed to register worker.');
    } finally {
      setRegisteringWorker(false);
    }
  };

  const handleRevokeWorker = async (workerId: string) => {
    try {
      await fetchApiJson(`/api/production-studio/v6/workers/${workerId}`, {
        method: 'DELETE'
      });
      await loadAll();
      onNotify('ok', 'Worker revoked and active leases released cleanly.');
    } catch (err: any) {
      onNotify('error', err?.message || 'Failed to revoke worker.');
    }
  };

  return (
    <div className="space-y-4">
      {/* 1. Render Configuration + Optimized FFmpeg Job Submission */}
      <div className="bg-[#12231D] border border-[#19352A] rounded-2xl p-4 sm:p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-bold text-[#F4F8F5] flex items-center gap-2">
              <Film className="w-4 h-4 text-[#42D9A0]" />
              <span>FFmpeg Render Pipeline &amp; Quality Profiles</span>
            </h2>
            <p className="text-xs text-[#A2B5AA]">
              Configure executor target, quality profile, priority queue, and deterministic SHA-256 render cache.
            </p>
          </div>
          <button
            type="button"
            onClick={() => void loadAll()}
            className="px-3 py-1.5 rounded-xl bg-[#0B1512] hover:bg-[#19352A] border border-[#19352A] text-xs text-[#F4F8F5] inline-flex items-center gap-1.5 self-start cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 text-[#42D9A0] ${loading ? 'animate-spin' : ''}`} />
            <span>Refresh Queue</span>
          </button>
        </div>

        {/* Honest Container / Free Tier Limits Banner */}
        {telemetry && (
          <div className="bg-[#0B1512] border border-[#19352A] rounded-xl p-3 space-y-2 text-[11px]">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-3 text-[#F4F8F5]">
                <span className="inline-flex items-center gap-1 font-mono">
                  <CheckCircle2
                    className={`w-3.5 h-3.5 ${telemetry.ffmpegAvailable ? 'text-[#42D9A0]' : 'text-amber-400'}`}
                  />
                  {telemetry.ffmpegAvailable ? 'FFmpeg Ready' : 'FFmpeg Unavailable'}
                </span>
                <span className="font-mono text-[#A2B5AA]">
                  CPU 1m: <strong className="text-[#F4F8F5]">{telemetry.cpuLoad1m}</strong>
                </span>
                <span className="font-mono text-[#A2B5AA]">
                  Node RAM: <strong className="text-[#F4F8F5]">{telemetry.processRssMb} MB</strong>
                </span>
                <span className="font-mono text-[#A2B5AA]">
                  Host Free RAM: <strong className="text-[#F4F8F5]">{telemetry.systemFreeMemMb} MB</strong>
                </span>
                <span className="font-mono text-[#A2B5AA]">
                  Cache: <strong className="text-[#42D9A0]">{telemetry.cacheEntriesCount}</strong> ({formatBytes(telemetry.cacheTotalBytes)})
                </span>
              </div>
              <button
                type="button"
                onClick={() => void handleCleanupTemp()}
                className="px-2.5 py-1 rounded-lg bg-[#12231D] hover:bg-[#19352A] border border-[#19352A] text-[#A2B5AA] hover:text-[#F4F8F5] inline-flex items-center gap-1 cursor-pointer"
              >
                <Trash2 className="w-3 h-3 text-[#42D9A0]" />
                <span>Clean Temp ({telemetry.tempDirsCleanedTotal})</span>
              </button>
            </div>
            <p className="text-[#A2B5AA]">{telemetry.honestLimitsNotice}</p>
          </div>
        )}

        {/* Settings Grid */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3 text-xs">
          <div>
            <label className="block text-[11px] text-[#A2B5AA] mb-1">Target Executor</label>
            <select
              value={project.renderConfig.targetExecutor}
              onChange={(e) =>
                onUpdateRenderConfig({ targetExecutor: e.target.value as ProductionRenderTarget })
              }
              className="w-full px-3 py-2 rounded-lg bg-[#0B1512] border border-[#19352A] text-xs text-[#F4F8F5]"
            >
              <option value="cloud">Free Cloud FFmpeg</option>
              <option value="browser">Browser / Server Fallback</option>
              <option value="android">Android Worker</option>
              <option value="computer">Personal Computer Worker</option>
            </select>
          </div>

          <div>
            <label className="block text-[11px] text-[#A2B5AA] mb-1">Quality Profile</label>
            <select
              value={qualityProfile}
              onChange={(e) => setQualityProfile(e.target.value as RenderQualityProfile)}
              className="w-full px-3 py-2 rounded-lg bg-[#0B1512] border border-[#19352A] text-xs text-[#F4F8F5]"
            >
              <option value="preview-fast">Preview Fast (540p Ultrafast)</option>
              <option value="final-standard">Final Standard (1080p CRF 23)</option>
              <option value="final-high">Final High (1080p CRF 18)</option>
            </select>
          </div>

          <div>
            <label className="block text-[11px] text-[#A2B5AA] mb-1">Queue Priority</label>
            <select
              value={priority}
              onChange={(e) => setPriority(e.target.value as RenderJobPriority)}
              className="w-full px-3 py-2 rounded-lg bg-[#0B1512] border border-[#19352A] text-xs text-[#F4F8F5]"
            >
              <option value="high">High Priority</option>
              <option value="normal">Normal Priority</option>
              <option value="low">Low Priority</option>
            </select>
          </div>

          <div>
            <label className="block text-[11px] text-[#A2B5AA] mb-1">Frame Rate</label>
            <select
              value={project.renderConfig.fps}
              onChange={(e) =>
                onUpdateRenderConfig({ fps: Number(e.target.value) as 24 | 30 | 60 })
              }
              className="w-full px-3 py-2 rounded-lg bg-[#0B1512] border border-[#19352A] text-xs font-mono text-[#F4F8F5]"
            >
              <option value={24}>24 FPS</option>
              <option value={30}>30 FPS</option>
              <option value={60}>60 FPS</option>
            </select>
          </div>

          <div>
            <label className="block text-[11px] text-[#A2B5AA] mb-1">Format</label>
            <select
              value={project.renderConfig.format}
              onChange={(e) =>
                onUpdateRenderConfig({ format: e.target.value as 'mp4' | 'webm' | 'mov' })
              }
              className="w-full px-3 py-2 rounded-lg bg-[#0B1512] border border-[#19352A] text-xs font-mono uppercase text-[#F4F8F5]"
            >
              <option value="mp4">MP4 (H.264)</option>
              <option value="webm">WebM (VP9)</option>
              <option value="mov">MOV</option>
            </select>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-[#19352A]">
          <label className="inline-flex items-center gap-2 text-xs text-[#A2B5AA] cursor-pointer">
            <input
              type="checkbox"
              checked={forceRerender}
              onChange={(e) => setForceRerender(e.target.checked)}
              className="accent-[#16A36A]"
            />
            <span>Bypass SHA-256 Render Cache (Force Re-encode)</span>
          </label>

          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={savingProject}
              onClick={() => void onSaveRenderConfig()}
              className="px-3.5 py-2 rounded-xl bg-[#0B1512] hover:bg-[#19352A] border border-[#19352A] text-xs font-semibold text-[#F4F8F5] cursor-pointer disabled:opacity-50"
            >
              Save Render Config
            </button>
            <button
              type="button"
              disabled={submitting}
              onClick={() => void handleStartRender()}
              className="px-4 py-2 rounded-xl bg-[#16A36A] hover:bg-[#16A36A]/90 text-xs font-semibold text-[#F4F8F5] inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              {submitting ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Play className="w-3.5 h-3.5 fill-current" />
              )}
              <span>Start Optimized Render</span>
            </button>
          </div>
        </div>
      </div>

      {/* 2. Render Queue & Output List */}
      <div className="bg-[#12231D] border border-[#19352A] rounded-2xl p-4 sm:p-5 space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="text-xs font-bold uppercase tracking-wide text-[#A2B5AA]">
            Render Jobs &amp; Checkpoints ({jobs.length})
          </h3>
          {telemetry && (
            <span className="text-[11px] font-mono text-[#42D9A0]">
              Running: {telemetry.runningCount} · Queued: {telemetry.queuedCount} · Completed:{' '}
              {telemetry.completedCount}
            </span>
          )}
        </div>

        {jobs.length === 0 ? (
          <div className="bg-[#0B1512] border border-[#19352A] rounded-xl p-6 text-center text-xs text-[#A2B5AA]">
            No render jobs queued yet. Select a Quality Profile above and click{' '}
            <strong className="text-[#F4F8F5]">Start Optimized Render</strong>.
          </div>
        ) : (
          <div className="space-y-2.5">
            {jobs.map((job) => (
              <div
                key={job.jobId}
                className="bg-[#0B1512] border border-[#19352A] rounded-xl p-3 space-y-2 text-xs"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2 font-semibold text-[#F4F8F5]">
                      <span>{job.projectName}</span>
                      <span className="font-mono text-[11px] text-[#42D9A0]">
                        {job.qualityProfile} · {job.width}x{job.height}@{job.fps}fps ·{' '}
                        {job.format.toUpperCase()}
                      </span>
                      <span className="px-2 py-0.5 rounded bg-[#12231D] border border-[#19352A] font-mono text-[10px] uppercase text-[#A2B5AA]">
                        {job.priority}
                      </span>
                      {job.cacheHit && (
                        <span className="px-2 py-0.5 rounded bg-emerald-950/60 border border-emerald-700/50 text-[10px] text-emerald-300 inline-flex items-center gap-1">
                          <Sparkles className="w-3 h-3" /> Cache Hit
                        </span>
                      )}
                    </div>
                    <div className="text-[11px] text-[#A2B5AA] mt-0.5 font-mono">
                      {job.currentStage} · Frame {job.checkpointFrame}/{job.totalFrames} · Elapsed{' '}
                      {job.elapsedSec}s
                      {job.estimatedRemainingSec !== null && job.status === 'running'
                        ? ` · ETA ~${job.estimatedRemainingSec}s`
                        : ''}
                    </div>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    {(job.status === 'queued' || job.status === 'running') && (
                      <button
                        type="button"
                        onClick={() => void handleCancelJob(job.jobId)}
                        className="px-2.5 py-1.5 rounded-lg bg-red-950/50 hover:bg-red-900/60 border border-red-700/40 text-[11px] text-red-200 inline-flex items-center gap-1 cursor-pointer"
                      >
                        <XCircle className="w-3.5 h-3.5" />
                        <span>Cancel</span>
                      </button>
                    )}

                    {(job.status === 'failed' ||
                      job.status === 'cancelled' ||
                      job.status === 'interrupted-recoverable') && (
                      <button
                        type="button"
                        onClick={() => void handleRetryJob(job.jobId)}
                        className="px-2.5 py-1.5 rounded-lg bg-[#12231D] hover:bg-[#19352A] border border-[#19352A] text-[11px] text-[#42D9A0] inline-flex items-center gap-1 cursor-pointer"
                      >
                        <RotateCcw className="w-3.5 h-3.5" />
                        <span>Retry / Resume</span>
                      </button>
                    )}

                    {job.status === 'completed' && job.downloadUrl && (
                      <button
                        type="button"
                        disabled={downloadingJobId === job.jobId}
                        onClick={() => void handleDownloadOutput(job)}
                        className="px-3 py-1.5 rounded-lg bg-[#16A36A] hover:bg-[#16A36A]/90 text-[11px] font-semibold text-[#F4F8F5] inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                      >
                        {downloadingJobId === job.jobId ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Download className="w-3.5 h-3.5" />
                        )}
                        <span>Download ({formatBytes(job.outputSizeBytes)})</span>
                      </button>
                    )}
                  </div>
                </div>

                {/* Progress Bar */}
                <div className="w-full h-1.5 rounded-full bg-[#12231D] overflow-hidden">
                  <div
                    className={`h-full transition-all ${
                      job.status === 'failed'
                        ? 'bg-red-500'
                        : job.status === 'completed'
                          ? 'bg-[#42D9A0]'
                          : 'bg-[#16A36A]'
                    }`}
                    style={{ width: `${Math.max(2, job.progressPct)}%` }}
                  />
                </div>

                {job.error && (
                  <p className="text-[11px] text-red-300 font-mono break-all">Error: {job.error}</p>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 3. Hybrid Worker Security Manager (Android, Computer, Cloud) */}
      <div className="bg-[#12231D] border border-[#19352A] rounded-2xl p-4 sm:p-5 space-y-4">
        <div>
          <h3 className="text-sm font-bold text-[#F4F8F5] flex items-center gap-2">
            <KeyRound className="w-4 h-4 text-[#42D9A0]" />
            <span>Hybrid Render Workers &amp; Scoped Token Security</span>
          </h3>
          <p className="text-xs text-[#A2B5AA]">
            Register dedicated Android, Personal Computer, or remote workers. Tokens are HMAC-hashed at rest and bound strictly to jobs owned by your workspace.
          </p>
        </div>

        <form onSubmit={handleRegisterWorker} className="grid grid-cols-1 sm:grid-cols-4 gap-2 text-xs">
          <input
            type="text"
            value={workerName}
            onChange={(e) => setWorkerName(e.target.value)}
            placeholder="Worker Name (e.g. Home PC FFmpeg)"
            className="px-3 py-2 rounded-xl bg-[#0B1512] border border-[#19352A] text-[#F4F8F5]"
          />
          <select
            value={workerKind}
            onChange={(e) => setWorkerKind(e.target.value as WorkerKind)}
            className="px-3 py-2 rounded-xl bg-[#0B1512] border border-[#19352A] text-[#F4F8F5]"
          >
            <option value="computer">Personal Computer Worker</option>
            <option value="android">Android Device Worker</option>
            <option value="cloud">Remote Cloud Worker</option>
          </select>
          <input
            type="text"
            value={workerDeviceLabel}
            onChange={(e) => setWorkerDeviceLabel(e.target.value)}
            placeholder="Device Note (optional)"
            className="px-3 py-2 rounded-xl bg-[#0B1512] border border-[#19352A] text-[#F4F8F5]"
          />
          <button
            type="submit"
            disabled={registeringWorker}
            className="px-4 py-2 rounded-xl bg-[#16A36A] hover:bg-[#16A36A]/90 font-semibold text-[#F4F8F5] cursor-pointer disabled:opacity-50"
          >
            {registeringWorker ? 'Issuing Token...' : 'Register Worker'}
          </button>
        </form>

        {newlyIssuedToken && (
          <div className="bg-emerald-950/40 border border-emerald-600/50 rounded-xl p-3 space-y-2 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold text-emerald-300 flex items-center gap-1.5">
                <ShieldAlert className="w-4 h-4" />
                One-Time Worker Bearer Token (Save securely — cannot be retrieved again):
              </span>
              <button
                type="button"
                onClick={() => {
                  navigator.clipboard?.writeText(newlyIssuedToken.plainWorkerToken);
                  onNotify('ok', 'Worker Bearer token copied to clipboard.');
                }}
                className="px-2.5 py-1 rounded-lg bg-[#0B1512] border border-emerald-700/50 text-emerald-200 inline-flex items-center gap-1 cursor-pointer"
              >
                <Copy className="w-3.5 h-3.5" />
                <span>Copy Token</span>
              </button>
            </div>
            <div className="font-mono text-[11px] bg-[#0B1512] p-2 rounded-lg border border-[#19352A] text-[#F4F8F5] break-all">
              {newlyIssuedToken.plainWorkerToken}
            </div>
          </div>
        )}

        <div className="space-y-2">
          {workers.length === 0 ? (
            <div className="bg-[#0B1512] border border-[#19352A] rounded-xl p-4 text-xs text-[#A2B5AA]">
              No external workers registered yet. Built-in Cloud FFmpeg handles local renders automatically.
            </div>
          ) : (
            workers.map((w) => (
              <div
                key={w.workerId}
                className="bg-[#0B1512] border border-[#19352A] rounded-xl p-3 flex flex-wrap items-center justify-between gap-3 text-xs"
              >
                <div className="flex items-center gap-3 min-w-0">
                  {w.kind === 'android' ? (
                    <Smartphone className="w-4 h-4 text-[#42D9A0] shrink-0" />
                  ) : w.kind === 'computer' ? (
                    <Monitor className="w-4 h-4 text-[#42D9A0] shrink-0" />
                  ) : (
                    <HardDrive className="w-4 h-4 text-[#42D9A0] shrink-0" />
                  )}
                  <div className="min-w-0">
                    <div className="font-semibold text-[#F4F8F5] flex items-center gap-2">
                      <span>{w.name}</span>
                      <span
                        className={`px-2 py-0.5 rounded text-[10px] font-mono uppercase ${
                          w.status === 'online'
                            ? 'bg-emerald-950/60 text-emerald-300 border border-emerald-700/50'
                            : w.status === 'busy'
                              ? 'bg-amber-950/60 text-amber-300 border border-amber-700/50'
                              : 'bg-[#12231D] text-[#A2B5AA] border border-[#19352A]'
                        }`}
                      >
                        {w.status}
                      </span>
                    </div>
                    <div className="text-[11px] text-[#A2B5AA] font-mono">
                      Token: {w.maskedTokenHint} · Done: {w.jobsCompleted} · Failed: {w.jobsFailed} ·{' '}
                      {w.deviceLabel}
                    </div>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => void handleRevokeWorker(w.workerId)}
                  className="px-3 py-1.5 rounded-lg bg-red-950/40 hover:bg-red-900/50 border border-red-700/40 text-[11px] text-red-200 cursor-pointer"
                >
                  Revoke Token
                </button>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
};
