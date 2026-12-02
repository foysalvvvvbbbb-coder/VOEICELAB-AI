import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  Download,
  Edit3,
  Film,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Send,
  ShieldCheck,
  Sparkles,
  Square,
  Wand2
} from 'lucide-react';
import type {
  ProductionProject,
  ProductionProjectSummary,
  ProductionRunRecord,
  ProductionStageRecord,
  SelectiveAiRevisionResult
} from '../types/productionStudio.ts';
import type { RenderQualityValidationReport } from '../types/productionPhase6.ts';
import { ProductionPreviewPlayer } from './ProductionPreviewPlayer.tsx';

export interface ProductionLiveWorkspaceProps {
  project: ProductionProject;
  projectsList: ProductionProjectSummary[];
  assetDataMap?: Record<string, string>;
  onProjectUpdated: (next: ProductionProject) => void;
  onSelectProjectById: (projectId: string) => Promise<void>;
  onOpenVisualEditor: () => void;
  onNotify: (msg: string, isError?: boolean) => void;
}

export function abbreviateProjectId(projectId: string): string {
  if (!projectId) return '';
  if (projectId.length <= 16) return projectId;
  return `${projectId.slice(0, 10)}…${projectId.slice(-5)}`;
}

export const ProductionLiveWorkspace: React.FC<ProductionLiveWorkspaceProps> = ({
  project,
  projectsList,
  assetDataMap = {},
  onProjectUpdated,
  onSelectProjectById,
  onOpenVisualEditor,
  onNotify
}) => {
  const [projectIdInput, setProjectIdInput] = useState(project.projectId);
  const [copiedId, setCopiedId] = useState(false);
  const [promptInput, setPromptInput] = useState(
    project.aiMetadata?.promptSummary ||
      'বাংলা কোড-টু-ভিডিও স্টুডিও দিয়ে একটি প্রফেশনাল ৩-সিনের এক্সপ্লেইনার ভিডিও তৈরি করো।'
  );
  const [activeRun, setActiveRun] = useState<ProductionRunRecord | null>(null);
  const [pastRuns, setPastRuns] = useState<ProductionRunRecord[]>([]);
  const [isStartingRun, setIsStartingRun] = useState(false);
  const [isControllingRun, setIsControllingRun] = useState(false);
  const [latestQualityReport, setLatestQualityReport] =
    useState<RenderQualityValidationReport | null>(null);

  // Selective AI Revision state
  const [revisionInstruction, setRevisionInstruction] = useState('');
  const [selectedTargetSceneIds, setSelectedTargetSceneIds] = useState<string[]>([]);
  const [selectedPreserveSceneIds, setSelectedPreserveSceneIds] = useState<string[]>([]);
  const [reRenderAfterRevision, setReRenderAfterRevision] = useState(false);
  const [isApplyingRevision, setIsApplyingRevision] = useState(false);
  const [lastRevisionResult, setLastRevisionResult] = useState<SelectiveAiRevisionResult | null>(
    null
  );

  useEffect(() => {
    setProjectIdInput(project.projectId);
  }, [project.projectId]);

  const handleCopyFullProjectId = async (idToCopy: string) => {
    try {
      await navigator.clipboard.writeText(idToCopy);
      setCopiedId(true);
      setTimeout(() => setCopiedId(false), 1800);
    } catch {
      onNotify('ক্লিপবোর্ডে কপি করা সম্ভব হয়নি।', true);
    }
  };

  const fetchRunsForProject = useCallback(async () => {
    try {
      const res = await fetch(
        `/api/production-studio/projects/${encodeURIComponent(project.projectId)}/production-runs`,
        { credentials: 'include' }
      );
      const data = await res.json();
      if (res.ok && Array.isArray(data.runs)) {
        setPastRuns(data.runs);
        if (data.runs.length > 0) {
          setActiveRun((prev) => {
            if (!prev || prev.projectId !== project.projectId) {
              return data.runs[0];
            }
            const match = data.runs.find((r: ProductionRunRecord) => r.runId === prev.runId);
            return match || data.runs[0];
          });
        } else {
          setActiveRun(null);
        }
      }
    } catch {
      // ignore background poll errors
    }
  }, [project.projectId]);

  useEffect(() => {
    fetchRunsForProject();
  }, [fetchRunsForProject]);

  // Poll active run while status === 'running'
  useEffect(() => {
    if (!activeRun || activeRun.status !== 'running') return;
    const timer = setInterval(async () => {
      try {
        const res = await fetch(
          `/api/production-studio/production-runs/${encodeURIComponent(activeRun.runId)}`,
          { credentials: 'include' }
        );
        const data = await res.json();
        if (res.ok && data.run) {
          setActiveRun(data.run);
          if (data.project) {
            onProjectUpdated(data.project);
          }
        }
      } catch {
        // ignore transient poll error
      }
    }, 850);
    return () => clearInterval(timer);
  }, [activeRun, onProjectUpdated]);

  const handleBindProjectById = async () => {
    const cleanId = projectIdInput.trim();
    if (!cleanId) {
      onNotify('অনুগ্রহ করে একটি বৈধ Project ID দিন।', true);
      return;
    }
    await onSelectProjectById(cleanId);
  };

  const handleStartProductionPipeline = async () => {
    if (!promptInput.trim()) {
      onNotify('ভিডিও তৈরির জন্য একটি নির্দেশনা (Prompt) লিখুন।', true);
      return;
    }
    setIsStartingRun(true);
    try {
      const res = await fetch(
        `/api/production-studio/projects/${encodeURIComponent(project.projectId)}/production-runs`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({
            prompt: promptInput.trim(),
            targetSceneIds:
              selectedTargetSceneIds.length > 0 ? selectedTargetSceneIds : undefined,
            preserveSceneIds:
              selectedPreserveSceneIds.length > 0 ? selectedPreserveSceneIds : undefined
          })
        }
      );
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Production pipeline শুরু করা যায়নি।');
      }
      if (data.run) setActiveRun(data.run);
      if (data.project) onProjectUpdated(data.project);
      onNotify('১২-ধাপের লাইভ এআই ভিডিও প্রোডাকশন শুরু হয়েছে!');
    } catch (err: any) {
      onNotify(err.message || 'Production pipeline শুরু করতে ব্যর্থ।', true);
    } finally {
      setIsStartingRun(false);
    }
  };

  const handleControlRun = async (action: 'pause' | 'resume' | 'cancel' | 'retry') => {
    if (!activeRun) return;
    setIsControllingRun(true);
    try {
      const res = await fetch(
        `/api/production-studio/production-runs/${encodeURIComponent(activeRun.runId)}/${action}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({})
        }
      );
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || `Action "${action}" failed.`);
      }
      if (data.run) setActiveRun(data.run);
      if (data.project) onProjectUpdated(data.project);
      onNotify(
        action === 'pause'
          ? 'প্রোডাকশন বিরতি (Paused) দেওয়া হয়েছে।'
          : action === 'resume'
          ? 'প্রোডাকশন পুনরায় শুরু (Resumed) হয়েছে।'
          : action === 'retry'
          ? 'ব্যর্থ ধাপটি পুনরায় চালানো হচ্ছে...'
          : 'প্রোডাকশন বাতিল করা হয়েছে।'
      );
    } catch (err: any) {
      onNotify(err.message || 'প্রোডাকশন কন্ট্রোল ব্যর্থ হয়েছে।', true);
    } finally {
      setIsControllingRun(false);
    }
  };

  const handleApplySelectiveRevision = async () => {
    if (!revisionInstruction.trim()) {
      onNotify('কোন অংশ পরিবর্তন করতে চান তার নির্দেশনা লিখুন।', true);
      return;
    }
    setIsApplyingRevision(true);
    try {
      // If a run is currently active/paused, send via run instruct endpoint; otherwise call project ai-revise
      if (activeRun && (activeRun.status === 'running' || activeRun.status === 'paused')) {
        const res = await fetch(
          `/api/production-studio/production-runs/${encodeURIComponent(activeRun.runId)}/instruct`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'include',
            body: JSON.stringify({
              instruction: revisionInstruction.trim(),
              targetSceneIds:
                selectedTargetSceneIds.length > 0 ? selectedTargetSceneIds : undefined,
              preserveSceneIds:
                selectedPreserveSceneIds.length > 0 ? selectedPreserveSceneIds : undefined
            })
          }
        );
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Instruction apply failed.');
        if (data.run) setActiveRun(data.run);
        if (data.project) onProjectUpdated(data.project);
        if (data.revisionResult) setLastRevisionResult(data.revisionResult);
      } else {
        const res = await fetch(
          `/api/production-studio/projects/${encodeURIComponent(project.projectId)}/ai-revise`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'include',
            body: JSON.stringify({
              instruction: revisionInstruction.trim(),
              targetSceneIds:
                selectedTargetSceneIds.length > 0 ? selectedTargetSceneIds : undefined,
              preserveSceneIds:
                selectedPreserveSceneIds.length > 0 ? selectedPreserveSceneIds : undefined,
              reRenderVideo: reRenderAfterRevision
            })
          }
        );
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Selective AI revision failed.');
        if (data.project) onProjectUpdated(data.project);
        setLastRevisionResult(data);
      }
      setRevisionInstruction('');
      onNotify('Selective AI Revision সফলভাবে প্রয়োগ করা হয়েছে (অন্যান্য সিন অপরিবর্তিত রয়েছে)।');
    } catch (err: any) {
      onNotify(err.message || 'AI Revision প্রয়োগ করা যায়নি।', true);
    } finally {
      setIsApplyingRevision(false);
    }
  };

  const toggleScenePreserve = (sceneId: string) => {
    setSelectedPreserveSceneIds((prev) =>
      prev.includes(sceneId) ? prev.filter((id) => id !== sceneId) : [...prev, sceneId]
    );
    setSelectedTargetSceneIds((prev) => prev.filter((id) => id !== sceneId));
  };

  const toggleSceneTarget = (sceneId: string) => {
    setSelectedTargetSceneIds((prev) =>
      prev.includes(sceneId) ? prev.filter((id) => id !== sceneId) : [...prev, sceneId]
    );
    setSelectedPreserveSceneIds((prev) => prev.filter((id) => id !== sceneId));
  };

  const renderStageStatusBadge = (status: ProductionStageRecord['status']) => {
    switch (status) {
      case 'completed':
        return (
          <span className="inline-flex items-center gap-1 rounded bg-emerald-500/20 px-2 py-0.5 text-[10px] font-semibold text-emerald-300 border border-emerald-500/30">
            <CheckCircle2 className="w-3 h-3" /> সম্পন্ন
          </span>
        );
      case 'running':
        return (
          <span className="inline-flex items-center gap-1 rounded bg-sky-500/20 px-2 py-0.5 text-[10px] font-semibold text-sky-300 border border-sky-500/40 animate-pulse">
            <Loader2 className="w-3 h-3 animate-spin" /> চলমান
          </span>
        );
      case 'failed':
        return (
          <span className="inline-flex items-center gap-1 rounded bg-rose-500/20 px-2 py-0.5 text-[10px] font-semibold text-rose-300 border border-rose-500/40">
            <AlertTriangle className="w-3 h-3" /> ব্যর্থ
          </span>
        );
      case 'paused':
        return (
          <span className="inline-flex items-center gap-1 rounded bg-amber-500/20 px-2 py-0.5 text-[10px] font-semibold text-amber-300 border border-amber-500/40">
            <Pause className="w-3 h-3" /> বিরতি
          </span>
        );
      default:
        return (
          <span className="inline-flex items-center gap-1 rounded bg-white/5 px-2 py-0.5 text-[10px] text-[#A2B5AA] border border-white/10">
            <Clock className="w-3 h-3" /> অপেক্ষমাণ
          </span>
        );
    }
  };

  const latestExportedVideo =
    (project.exportedVideos && project.exportedVideos[0]) ||
    (activeRun?.exportedVideoUrl
      ? {
          exportId: 'exp_latest',
          jobId: activeRun.renderJobId || 'job',
          format: project.renderConfig.format,
          width: project.renderConfig.width,
          height: project.renderConfig.height,
          fps: project.renderConfig.fps,
          durationMs: project.timeline.totalDurationMs,
          sizeBytes: 0,
          downloadUrl: activeRun.exportedVideoUrl,
          versionNumber: project.currentVersionNumber,
          createdAt: activeRun.updatedAt
        }
      : null);

  const trackedJobId = latestExportedVideo?.jobId || activeRun?.renderJobId || null;
  useEffect(() => {
    if (!trackedJobId || trackedJobId === 'job') {
      setLatestQualityReport(null);
      return;
    }
    let cancelled = false;
    fetch(`/api/production-studio/v6/renders/${encodeURIComponent(trackedJobId)}`, {
      credentials: 'include'
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!cancelled && data?.job?.qualityReport) {
          setLatestQualityReport(data.job.qualityReport);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [trackedJobId, activeRun?.status]);

  return (
    <div className="space-y-6">
      {/* MODULE 1 & 2 HEADER: Permanent Project ID Binding & 1-Tap Copy Bar */}
      <div className="rounded-xl border border-emerald-500/25 bg-[#12231D] p-5">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <div className="flex flex-wrap items-center gap-2.5">
              <span className="inline-flex items-center gap-1.5 rounded-md bg-emerald-500/15 px-2.5 py-1 text-xs font-semibold text-[#42D9A0] border border-emerald-500/30">
                <ShieldCheck className="w-3.5 h-3.5" />
                Permanent Project ID Bound
              </span>
              <h2 className="text-lg font-bold text-[#F4F8F5]">{project.name}</h2>
              <span className="text-xs text-[#A2B5AA]">v{project.currentVersionNumber}</span>
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-[#A2B5AA]">
              <span>সংক্ষিপ্ত আইডি:</span>
              <code className="rounded bg-[#0B1512] px-2 py-0.5 font-mono text-emerald-300 border border-white/10">
                {abbreviateProjectId(project.projectId)}
              </code>
              <span>পূর্ণ Project ID:</span>
              <code className="rounded bg-[#0B1512] px-2.5 py-0.5 font-mono text-[#F4F8F5] border border-emerald-500/30 select-all">
                {project.projectId}
              </code>
              <button
                type="button"
                onClick={() => handleCopyFullProjectId(project.projectId)}
                className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/30 px-2.5 py-1 text-xs font-semibold text-emerald-300 border border-emerald-500/30 transition"
                title="পূর্ণ Project ID কপি করুন"
              >
                {copiedId ? (
                  <>
                    <Check className="w-3.5 h-3.5 text-emerald-300" />
                    Copied!
                  </>
                ) : (
                  <>
                    <Copy className="w-3.5 h-3.5" />
                    Copy Project ID
                  </>
                )}
              </button>
            </div>
          </div>

          {/* Direct Project ID Switcher / Validator */}
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="text"
              value={projectIdInput}
              onChange={(e) => setProjectIdInput(e.target.value)}
              placeholder="Project ID দিয়ে লোড করুন (ps_...)"
              className="w-56 rounded-lg border border-white/15 bg-[#0B1512] px-3 py-1.5 font-mono text-xs text-[#F4F8F5] focus:border-[#42D9A0] focus:outline-none"
            />
            <button
              type="button"
              onClick={handleBindProjectById}
              className="rounded-lg bg-white/10 hover:bg-white/15 px-3 py-1.5 text-xs font-semibold text-[#F4F8F5] transition"
            >
              Load by ID
            </button>
            <button
              type="button"
              onClick={onOpenVisualEditor}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[#42D9A0] hover:bg-[#35c48e] px-3.5 py-1.5 text-xs font-semibold text-[#0B1512] transition"
            >
              <Edit3 className="w-3.5 h-3.5" />
              Visual Editor-এ খুলুন
            </button>
          </div>
        </div>
      </div>

      {/* Prompt & Autonomous 12-Stage Production Launcher */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Left 7 Cols: Production Command, 12-Stage Pipeline & Selective AI Revision */}
        <div className="lg:col-span-7 space-y-6">
          {/* Launch New Production Run Card */}
          <div className="rounded-xl border border-white/10 bg-[#12231D] p-5 space-y-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Sparkles className="w-4 h-4 text-[#42D9A0]" />
                <h3 className="text-sm font-bold text-[#F4F8F5]">
                  Autonomous AI Video Production (Project ID: {abbreviateProjectId(project.projectId)})
                </h3>
              </div>
              {projectsList.length > 1 && (
                <select
                  value={project.projectId}
                  onChange={(e) => onSelectProjectById(e.target.value)}
                  className="rounded-lg border border-white/15 bg-[#0B1512] px-2.5 py-1 text-xs text-[#F4F8F5]"
                >
                  {projectsList.map((p) => (
                    <option key={p.projectId} value={p.projectId}>
                      {p.name} ({abbreviateProjectId(p.projectId)})
                    </option>
                  ))}
                </select>
              )}
            </div>

            <textarea
              rows={3}
              value={promptInput}
              onChange={(e) => setPromptInput(e.target.value)}
              placeholder="ভিডিও তৈরির সম্পূর্ণ নির্দেশনা বাংলায় বা ইংরেজিতে লিখুন..."
              className="w-full rounded-lg border border-white/15 bg-[#0B1512] p-3 text-sm text-[#F4F8F5] focus:border-[#42D9A0] focus:outline-none"
            />

            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="text-xs text-[#A2B5AA]">
                সমস্ত স্ক্রিপ্ট, সিন, ভয়েস, সাবটাইটেল, টাইমলাইন এবং রেন্ডার ফাইল{' '}
                <code className="text-emerald-300 font-mono">{project.projectId}</code>-এর অধীনে সংরক্ষিত হবে।
              </div>
              <button
                type="button"
                disabled={isStartingRun || activeRun?.status === 'running'}
                onClick={handleStartProductionPipeline}
                className="inline-flex items-center gap-2 rounded-lg bg-[#42D9A0] hover:bg-[#35c48e] disabled:opacity-50 px-4 py-2 text-xs font-bold text-[#0B1512] transition"
              >
                {isStartingRun || activeRun?.status === 'running' ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    Production চলমান...
                  </>
                ) : (
                  <>
                    <Play className="w-4 h-4" />
                    Start 12-Stage AI Production
                  </>
                )}
              </button>
            </div>
          </div>

          {/* MODULE 2: Live Production Dashboard & 12-Stage Pipeline */}
          <div className="rounded-xl border border-white/10 bg-[#12231D] p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="text-sm font-bold text-[#F4F8F5]">
                  Live Production Pipeline & Stage Monitor
                </h3>
                <p className="text-xs text-[#A2B5AA] mt-0.5">
                  {activeRun
                    ? activeRun.currentTaskSummary
                    : 'এখনো কোনো লাইভ প্রোডাকশন রান শুরু হয়নি। উপরের বাটনে ক্লিক করে শুরু করুন।'}
                </p>
              </div>

              {/* Production Controls: Pause, Resume, Cancel, Retry */}
              {activeRun && (
                <div className="flex flex-wrap items-center gap-2">
                  {activeRun.status === 'running' && (
                    <button
                      type="button"
                      disabled={isControllingRun}
                      onClick={() => handleControlRun('pause')}
                      className="inline-flex items-center gap-1 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 px-3 py-1.5 text-xs font-semibold text-amber-300 border border-amber-500/30"
                    >
                      <Pause className="w-3.5 h-3.5" /> Pause
                    </button>
                  )}
                  {activeRun.status === 'paused' && (
                    <button
                      type="button"
                      disabled={isControllingRun}
                      onClick={() => handleControlRun('resume')}
                      className="inline-flex items-center gap-1 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/30 px-3 py-1.5 text-xs font-semibold text-emerald-300 border border-emerald-500/30"
                    >
                      <Play className="w-3.5 h-3.5" /> Resume
                    </button>
                  )}
                  {activeRun.status === 'failed' && (
                    <button
                      type="button"
                      disabled={isControllingRun}
                      onClick={() => handleControlRun('retry')}
                      className="inline-flex items-center gap-1 rounded-lg bg-sky-500/20 hover:bg-sky-500/30 px-3 py-1.5 text-xs font-semibold text-sky-300 border border-sky-500/30"
                    >
                      <RotateCcw className="w-3.5 h-3.5" /> Retry Failed Stage
                    </button>
                  )}
                  {(activeRun.status === 'running' || activeRun.status === 'paused') && (
                    <button
                      type="button"
                      disabled={isControllingRun}
                      onClick={() => handleControlRun('cancel')}
                      className="inline-flex items-center gap-1 rounded-lg bg-rose-500/20 hover:bg-rose-500/30 px-3 py-1.5 text-xs font-semibold text-rose-300 border border-rose-500/30"
                    >
                      <Square className="w-3.5 h-3.5" /> Cancel
                    </button>
                  )}
                </div>
              )}
            </div>

            {/* Overall Progress Bar */}
            {activeRun && (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-semibold text-[#F4F8F5]">
                    সামগ্রিক অগ্রগতি (Overall Progress): {activeRun.overallProgressPercent}%
                  </span>
                  <span className="text-[#A2B5AA]">
                    সম্পন্ন: {activeRun.completedStages.length}/12 · বাকি:{' '}
                    {activeRun.pendingStages.length}
                  </span>
                </div>
                <div className="h-2.5 w-full overflow-hidden rounded-full bg-[#0B1512] border border-white/10">
                  <div
                    className="h-full bg-[#42D9A0] transition-all duration-300"
                    style={{ width: `${activeRun.overallProgressPercent}%` }}
                  />
                </div>
              </div>
            )}

            {/* Error & Problem Banner */}
            {activeRun?.errorMessage && (
              <div className="rounded-lg border border-rose-500/40 bg-rose-950/30 p-3.5 text-xs space-y-1.5">
                <div className="flex items-center justify-between">
                  <span className="font-bold text-rose-300 flex items-center gap-1.5">
                    <AlertTriangle className="w-4 h-4" />
                    ধাপে সমস্যা শনাক্ত হয়েছে ({activeRun.errorStageId})
                  </span>
                  <button
                    type="button"
                    onClick={() => handleControlRun('retry')}
                    className="rounded bg-rose-500/30 hover:bg-rose-500/40 px-2.5 py-1 text-[11px] font-semibold text-rose-200"
                  >
                    Retry Stage
                  </button>
                </div>
                <p className="text-rose-200/90">কারণ: {activeRun.errorMessage}</p>
                {activeRun.remediationHint && (
                  <p className="text-[#A2B5AA]">সমাধান: {activeRun.remediationHint}</p>
                )}
              </div>
            )}

            {/* 12 Stage Cards */}
            {activeRun ? (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                {activeRun.stages.map((st) => (
                  <div
                    key={st.stageId}
                    className={`rounded-lg border p-3 transition ${
                      st.status === 'running'
                        ? 'border-sky-400/50 bg-sky-950/20'
                        : st.status === 'completed'
                        ? 'border-emerald-500/25 bg-[#0B1512]/80'
                        : st.status === 'failed'
                        ? 'border-rose-500/50 bg-rose-950/25'
                        : 'border-white/10 bg-[#0B1512]/40'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-bold text-[#F4F8F5]">{st.titleBn}</span>
                      {renderStageStatusBadge(st.status)}
                    </div>
                    <p className="mt-1 text-[11px] text-[#A2B5AA] line-clamp-2">{st.summary}</p>
                    {(st.selectedTool || st.providerModel || st.generatedAssetName || st.integrityPassed !== undefined) && (
                      <div className="mt-2 pt-2 border-t border-white/5 flex flex-wrap items-center gap-1.5 text-[10px]">
                        {st.selectedTool && (
                          <span className="font-mono px-1.5 py-0.5 rounded bg-[#12231D] text-[#42D9A0] border border-[#19352A]">
                            {st.selectedTool}
                          </span>
                        )}
                        {st.providerModel && (
                          <span className="px-1.5 py-0.5 rounded bg-white/5 text-[#CBE0D5] truncate max-w-[200px]">
                            {st.providerModel}
                          </span>
                        )}
                        {st.generatedAssetName && (
                          <span className="px-1.5 py-0.5 rounded bg-emerald-500/10 text-emerald-200 truncate max-w-[180px]">
                            Asset: {st.generatedAssetName}
                          </span>
                        )}
                        {typeof st.retryCount === 'number' && st.retryCount > 0 && (
                          <span className="px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-300">
                            Retries: {st.retryCount}
                          </span>
                        )}
                        {st.integrityPassed === true && (
                          <span className="px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300 font-semibold">
                            QA Verified
                          </span>
                        )}
                        {st.integrityPassed === false && (
                          <span className="px-1.5 py-0.5 rounded bg-rose-500/20 text-rose-300 font-semibold">
                            QA Failed
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            ) : (
              <div className="rounded-lg border border-white/10 bg-[#0B1512]/50 p-4 text-xs text-[#A2B5AA]">
                প্রোডাকশন শুরু হলে এখানে ১২টি ধাপ (১. প্রজেক্ট ইনিশিয়ালাইজেশন থেকে ১২. ফাইনাল এক্সপোর্ট পর্যন্ত) রিয়েল-টাইমে দেখা যাবে।
              </div>
            )}
          </div>

          {/* MODULE 3: Selective AI Revision & Scene Preservation Controls */}
          <div className="rounded-xl border border-emerald-500/25 bg-[#12231D] p-5 space-y-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Wand2 className="w-4 h-4 text-[#42D9A0]" />
                <h3 className="text-sm font-bold text-[#F4F8F5]">
                  Selective AI Revision & Scene Preservation (আংশিক পরিবর্তন ও সংরক্ষণ)
                </h3>
              </div>
              <span className="text-[11px] text-[#A2B5AA]">
                অপরিবর্তিত সিন ১০০% অক্ষত থাকবে
              </span>
            </div>

            {/* Scene Selector Pills for Target vs Preserve */}
            <div className="space-y-2">
              <div className="text-xs text-[#A2B5AA]">
                চাইলে নির্দিষ্ট সিন চিহ্নিত করুন (অথবা বাংলায় লিখুন যেমন: &ldquo;প্রথম Scene পরিবর্তন করো, দ্বিতীয় Scene অপরিবর্তিত রাখো&rdquo;):
              </div>
              <div className="flex flex-wrap gap-2">
                {project.scenes.map((sc, idx) => {
                  const isTarget = selectedTargetSceneIds.includes(sc.sceneId);
                  const isPreserved = selectedPreserveSceneIds.includes(sc.sceneId);
                  return (
                    <div
                      key={sc.sceneId}
                      className="flex items-center gap-1 rounded-lg border border-white/10 bg-[#0B1512] px-2.5 py-1.5 text-xs"
                    >
                      <span className="font-semibold text-[#F4F8F5]">
                        #{idx + 1} {sc.title}
                      </span>
                      <button
                        type="button"
                        onClick={() => toggleSceneTarget(sc.sceneId)}
                        className={`ml-1.5 rounded px-1.5 py-0.5 text-[10px] font-semibold transition ${
                          isTarget
                            ? 'bg-sky-500 text-[#0B1512]'
                            : 'bg-white/5 text-[#A2B5AA] hover:bg-white/10'
                        }`}
                      >
                        Modify
                      </button>
                      <button
                        type="button"
                        onClick={() => toggleScenePreserve(sc.sceneId)}
                        className={`rounded px-1.5 py-0.5 text-[10px] font-semibold transition ${
                          isPreserved
                            ? 'bg-emerald-500 text-[#0B1512]'
                            : 'bg-white/5 text-[#A2B5AA] hover:bg-white/10'
                        }`}
                      >
                        Keep Unchanged
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="flex flex-col sm:flex-row gap-2">
              <input
                type="text"
                value={revisionInstruction}
                onChange={(e) => setRevisionInstruction(e.target.value)}
                placeholder="যেমন: প্রথম Scene পরিবর্তন করো, দ্বিতীয় Scene অপরিবর্তিত রাখো / Scene 1 এর Duration 6 সেকেন্ড করো..."
                className="flex-1 rounded-lg border border-white/15 bg-[#0B1512] px-3.5 py-2 text-xs text-[#F4F8F5] focus:border-[#42D9A0] focus:outline-none"
              />
              <button
                type="button"
                disabled={isApplyingRevision}
                onClick={handleApplySelectiveRevision}
                className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-[#42D9A0] hover:bg-[#35c48e] disabled:opacity-50 px-4 py-2 text-xs font-bold text-[#0B1512] transition"
              >
                {isApplyingRevision ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Send className="w-3.5 h-3.5" />
                )}
                Apply Selective Revision
              </button>
            </div>

            <div className="flex items-center justify-between text-xs text-[#A2B5AA]">
              <label className="inline-flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={reRenderAfterRevision}
                  onChange={(e) => setReRenderAfterRevision(e.target.checked)}
                  className="rounded border-white/20 bg-[#0B1512]"
                />
                রিভিশনের পর স্বয়ংক্রিয়ভাবে নতুন MP4 রেন্ডার করো
              </label>
              <span>টাইমলাইন ও ভার্সন হিস্ট্রি স্বয়ংক্রিয়ভাবে আপডেট হবে</span>
            </div>

            {lastRevisionResult && (
              <div className="rounded-lg border border-emerald-500/30 bg-[#0B1512] p-3 text-xs space-y-1">
                <div className="font-semibold text-emerald-300">
                  সর্বশেষ রিভিশন রিপোর্ট (v{lastRevisionResult.versionNumber}):
                </div>
                <div className="text-[#F4F8F5]">{lastRevisionResult.summary}</div>
                <div className="text-[#A2B5AA]">
                  পরিবর্তিত সিন: {lastRevisionResult.modifiedSceneIds.join(', ') || 'None'} ·
                  অপরিবর্তিত সিন: {lastRevisionResult.preservedSceneIds.join(', ') || 'None'}
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Right 5 Cols: Real-Time Video Preview, Exported MP4 & Scene/Script Inspector */}
        <div className="lg:col-span-5 space-y-6">
          {/* Live Interactive Preview Player */}
          <div className="rounded-xl border border-white/10 bg-[#12231D] p-4 space-y-3">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Film className="w-4 h-4 text-[#42D9A0]" />
                <h3 className="text-sm font-bold text-[#F4F8F5]">
                  Live Production Preview (সময়কাল: {(project.timeline.totalDurationMs / 1000).toFixed(1)}s)
                </h3>
              </div>
              <button
                type="button"
                onClick={fetchRunsForProject}
                className="inline-flex items-center gap-1 rounded bg-white/5 hover:bg-white/10 px-2 py-1 text-[11px] text-[#A2B5AA]"
              >
                <RefreshCw className="w-3 h-3" /> Sync
              </button>
            </div>

            <ProductionPreviewPlayer
              project={
                project.scenes.length > 0 &&
                project.sourceCode.entryMode === 'react' &&
                (project.sourceCode.reactCode.includes('বাংলা কোড-টু-ভিডিও স্টুডিও') ||
                  project.sourceCode.reactCode.includes('Editable Scene ·'))
                  ? {
                      ...project,
                      sourceCode: { ...project.sourceCode, entryMode: 'scene-json' }
                    }
                  : project
              }
              assetDataMap={assetDataMap}
              onUpdateProjectDraft={(patch) =>
                onProjectUpdated({
                  ...project,
                  ...(patch.entryMode
                    ? { sourceCode: { ...project.sourceCode, entryMode: patch.entryMode } }
                    : {}),
                  ...(patch.scenes ? { scenes: patch.scenes } : {}),
                  ...(patch.timeline ? { timeline: patch.timeline } : {}),
                  ...(patch.subtitles ? { subtitles: patch.subtitles } : {}),
                  ...(patch.renderConfig
                    ? { renderConfig: { ...project.renderConfig, ...patch.renderConfig } }
                    : {})
                })
              }
            />
          </div>

          {/* Rendered MP4 Final Video Output Player */}
          {latestExportedVideo && (
            <div className="rounded-xl border border-emerald-500/30 bg-[#12231D] p-4 space-y-3">
              <div className="flex items-center justify-between">
                <div>
                  <h4 className="text-xs font-bold text-emerald-300">
                    Rendered Final Video Output ({latestExportedVideo.width}×
                    {latestExportedVideo.height} · {latestExportedVideo.format.toUpperCase()})
                  </h4>
                  <p className="text-[11px] text-[#A2B5AA]">
                    Job ID: {latestExportedVideo.jobId} · Version v{latestExportedVideo.versionNumber}
                  </p>
                </div>
                <a
                  href={`${latestExportedVideo.downloadUrl}${latestExportedVideo.downloadUrl.includes('?') ? '&' : '?'}download=1`}
                  download
                  className="inline-flex items-center gap-1.5 rounded-lg bg-[#42D9A0] px-3 py-1.5 text-xs font-bold text-[#0B1512]"
                >
                  <Download className="w-3.5 h-3.5" />
                  Download MP4
                </a>
              </div>
              <video
                key={latestExportedVideo.downloadUrl}
                src={latestExportedVideo.downloadUrl}
                controls
                playsInline
                preload="auto"
                className="w-full rounded-lg border border-white/10 bg-black max-h-60"
              />
              {latestQualityReport && (
                <div
                  className={`rounded-lg border p-2.5 text-[11px] space-y-1 ${
                    latestQualityReport.passed
                      ? 'border-emerald-500/30 bg-emerald-950/25 text-emerald-200'
                      : 'border-rose-500/40 bg-rose-950/30 text-rose-200'
                  }`}
                >
                  <div className="font-semibold flex items-center justify-between">
                    <span>
                      Quality Gate: {latestQualityReport.passed ? 'PASSED' : 'FAILED'}
                    </span>
                    <span className="font-mono text-[10px]">
                      {latestQualityReport.videoCodec || 'n/a'}/{latestQualityReport.audioCodec || 'n/a'} ·{' '}
                      {latestQualityReport.durationSec}s
                    </span>
                  </div>
                  <div className="text-[#A2B5AA]">
                    Scenes: {latestQualityReport.scenesRendered}/{latestQualityReport.scenesExpected}
                    {latestQualityReport.interSceneAvgDiff !== null
                      ? ` · Scene Diff MAD ${latestQualityReport.interSceneAvgDiff}`
                      : ''}
                    {latestQualityReport.bengaliTextPresent
                      ? ` · Bengali Font ${latestQualityReport.bengaliFontVerified ? 'Verified' : 'Missing'}`
                      : ''}
                    {latestQualityReport.audioMeanVolumeDb !== null
                      ? ` · Audio ${latestQualityReport.audioMeanVolumeDb} dB`
                      : ''}
                  </div>
                  {latestQualityReport.failures.length > 0 && (
                    <div className="text-rose-300">
                      Failures: {latestQualityReport.failures.join(' | ')}
                    </div>
                  )}
                  {latestQualityReport.warnings.length > 0 && (
                    <div className="text-amber-300">
                      Warnings: {latestQualityReport.warnings.join(' | ')}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Live Script & Scene Breakdown */}
          <div className="rounded-xl border border-white/10 bg-[#12231D] p-4 space-y-3">
            <div className="flex items-center justify-between">
              <h4 className="text-xs font-bold text-[#F4F8F5]">
                Project Scenes & Synchronized Script ({project.scenes.length} Scenes)
              </h4>
              <button
                type="button"
                onClick={onOpenVisualEditor}
                className="text-xs font-semibold text-[#42D9A0] hover:underline"
              >
                Visual Editor-এ কাস্টমাইজ করুন →
              </button>
            </div>
            <div className="space-y-2 max-h-72 overflow-y-auto pr-1">
              {project.scenes.map((sc, idx) => {
                const seg = (project.script || []).find((s) => s.sceneId === sc.sceneId);
                const headline = sc.layers.find((l) => l.type === 'text')?.props?.text;
                return (
                  <div
                    key={sc.sceneId}
                    className="rounded-lg border border-white/10 bg-[#0B1512] p-3 text-xs space-y-1"
                  >
                    <div className="flex items-center justify-between">
                      <span className="font-bold text-[#F4F8F5]">
                        Scene {idx + 1}: {sc.title}
                      </span>
                      <span className="font-mono text-[11px] text-emerald-300">
                        {sc.sceneId} · {(sc.durationMs / 1000).toFixed(1)}s
                      </span>
                    </div>
                    {headline && (
                      <div className="text-[#F4F8F5]/90">
                        Headline: <span className="text-emerald-200">{String(headline)}</span>
                      </div>
                    )}
                    {seg?.narrationText && (
                      <div className="text-[#A2B5AA] text-[11px]">
                        Narration: {seg.narrationText}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
