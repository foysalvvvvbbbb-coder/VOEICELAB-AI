import React, { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Database,
  DollarSign,
  HardDrive,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Zap
} from 'lucide-react';
import type { DevUsageStats } from '../../types/productionDevMode';
import type {
  SystemReliabilityReport,
  UserUsageControlSummary
} from '../../types/productionPhase6';
import { fetchApiJson } from '../../utils/apiClient';

interface UsageReliabilityPanelProps {
  devUsage?: DevUsageStats;
  onNotify: (type: 'ok' | 'error', text: string) => void;
  onRefreshDevState?: () => Promise<void>;
}

function formatMb(bytes: number): string {
  return `${(Math.max(0, bytes) / (1024 * 1024)).toFixed(2)} MB`;
}

export const UsageReliabilityPanel: React.FC<UsageReliabilityPanelProps> = ({
  devUsage,
  onNotify,
  onRefreshDevState
}) => {
  const [usageSummary, setUsageSummary] = useState<UserUsageControlSummary | null>(null);
  const [reliability, setReliability] = useState<SystemReliabilityReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [savingLimits, setSavingLimits] = useState(false);

  const [paidBillingOptIn, setPaidBillingOptIn] = useState(false);
  const [tokenWarnLimit, setTokenWarnLimit] = useState(200_000);
  const [tokenHardLimit, setTokenHardLimit] = useState(500_000);

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const [uRes, rRes] = await Promise.all([
        fetchApiJson<{ usage: UserUsageControlSummary }>('/api/production-studio/v6/usage'),
        fetchApiJson<{ report: SystemReliabilityReport }>(
          '/api/production-studio/v6/reliability'
        )
      ]);
      setUsageSummary(uRes.usage);
      setReliability(rRes.report);
      setPaidBillingOptIn(Boolean(uRes.usage.quotas.paidApiBillingEnabled));
      setTokenWarnLimit(uRes.usage.quotas.dailyAiTokenWarningLimit);
      setTokenHardLimit(uRes.usage.quotas.dailyAiTokenHardLimit);
    } catch (err: any) {
      onNotify('error', err?.message || 'Failed to load usage quotas and reliability report.');
    } finally {
      setLoading(false);
    }
  }, [onNotify]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const handleSaveUsageControls = async () => {
    setSavingLimits(true);
    try {
      const res = await fetchApiJson<{ usage: UserUsageControlSummary }>(
        '/api/production-studio/v6/usage/limits',
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            paidApiBillingEnabled: paidBillingOptIn,
            dailyAiTokenWarningLimit: Number(tokenWarnLimit),
            dailyAiTokenHardLimit: Number(tokenHardLimit)
          })
        }
      );
      setUsageSummary(res.usage);
      if (onRefreshDevState) await onRefreshDevState();
      onNotify('ok', 'Usage control settings & warning limits saved.');
    } catch (err: any) {
      onNotify('error', err?.message || 'Could not update usage limits.');
    } finally {
      setSavingLimits(false);
    }
  };

  return (
    <div className="space-y-4">
      {/* 1. Unified Usage & Quota Control Dashboard */}
      <div className="bg-[#12231D] border border-[#19352A] rounded-2xl p-4 sm:p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-bold text-[#F4F8F5] flex items-center gap-2">
              <Zap className="w-4 h-4 text-[#42D9A0]" />
              <span>AI Token Optimization &amp; Usage Control Dashboard</span>
            </h3>
            <p className="text-xs text-[#A2B5AA]">
              Tracks incremental delta token savings, FFmpeg render time, worker runs, storage usage, and explicit opt-in billing controls.
            </p>
          </div>
          <button
            type="button"
            onClick={() => void loadAll()}
            className="px-3 py-1.5 rounded-xl bg-[#0B1512] hover:bg-[#19352A] border border-[#19352A] text-xs text-[#F4F8F5] inline-flex items-center gap-1.5 cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 text-[#42D9A0] ${loading ? 'animate-spin' : ''}`} />
            <span>Run Health &amp; Usage Check</span>
          </button>
        </div>

        {usageSummary?.aiWarningActive && usageSummary.aiWarningMessage && (
          <div className="bg-amber-950/40 border border-amber-600/50 rounded-xl p-3 text-xs text-amber-200 flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
            <span>{usageSummary.aiWarningMessage}</span>
          </div>
        )}

        {usageSummary && (
          <>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 text-xs">
              <div className="bg-[#0B1512] border border-[#19352A] rounded-xl p-3">
                <div className="text-[#A2B5AA] text-[11px]">AI Tokens Used (Today)</div>
                <div className="font-mono font-bold text-[#F4F8F5] mt-1">
                  {usageSummary.aiTokensToday.toLocaleString()}
                </div>
                <div className="text-[10px] text-[#42D9A0] font-mono">
                  {usageSummary.isOwner || usageSummary.quotas.dailyAiTokenHardLimit === 0
                    ? 'Limit: Unlimited (Admin)'
                    : `Limit: ${usageSummary.quotas.dailyAiTokenHardLimit.toLocaleString()}`}
                </div>
              </div>

              <div className="bg-[#0B1512] border border-[#19352A] rounded-xl p-3">
                <div className="text-[#A2B5AA] text-[11px] flex items-center gap-1">
                  <Sparkles className="w-3 h-3 text-[#42D9A0]" />
                  <span>Delta Tokens Saved</span>
                </div>
                <div className="font-mono font-bold text-[#42D9A0] mt-1">
                  {usageSummary.aiTokensSavedApproxTotal.toLocaleString()}
                </div>
                <div className="text-[10px] text-[#A2B5AA] font-mono">
                  {usageSummary.aiRequestsTotal} total reqs
                </div>
              </div>

              <div className="bg-[#0B1512] border border-[#19352A] rounded-xl p-3">
                <div className="text-[#A2B5AA] text-[11px]">Render &amp; Worker Usage</div>
                <div className="font-mono font-bold text-[#F4F8F5] mt-1">
                  {usageSummary.isOwner || usageSummary.quotas.dailyRenderSecondsLimit === 0
                    ? `${usageSummary.renderSecondsToday}s / Unlimited`
                    : `${usageSummary.renderSecondsToday}s / ${usageSummary.quotas.dailyRenderSecondsLimit}s`}
                </div>
                <div className="text-[10px] text-[#A2B5AA] font-mono">
                  Workers Online: {usageSummary.activeWorkersCount} · Jobs: {usageSummary.renderJobsTotal}
                </div>
              </div>

              <div className="bg-[#0B1512] border border-[#19352A] rounded-xl p-3">
                <div className="text-[#A2B5AA] text-[11px] flex items-center gap-1">
                  <HardDrive className="w-3 h-3 text-[#42D9A0]" />
                  <span>Workspace Storage</span>
                </div>
                <div className="font-mono font-bold text-[#F4F8F5] mt-1">
                  {formatMb(usageSummary.storageUsedBytes)}
                </div>
                <div className="text-[10px] text-[#A2B5AA] font-mono">
                  Quota: {formatMb(usageSummary.quotas.maxStorageBytes)}
                </div>
              </div>
            </div>

            {/* Quota & Explicit Paid API Opt-In Guard */}
            <div className="bg-[#0B1512] border border-[#19352A] rounded-xl p-3.5 space-y-3 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold text-[#F4F8F5] flex items-center gap-1.5">
                  <DollarSign className="w-3.5 h-3.5 text-[#42D9A0]" />
                  <span>
                    Quota Profile: {usageSummary.quotas.tierLabel} · Estimated Cost: $
                    {usageSummary.estimatedAiCostUsd.toFixed(4)}
                  </span>
                </span>
                <label className="inline-flex items-center gap-2 text-xs text-[#F4F8F5] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={paidBillingOptIn}
                    onChange={(e) => setPaidBillingOptIn(e.target.checked)}
                    className="accent-[#16A36A]"
                  />
                  <span>Enable Paid API Cost Tracking (Off by default)</span>
                </label>
              </div>

              {usageSummary.isOwner ? (
                <div className="rounded-xl border border-[#42D9A0]/40 bg-[#12231D] px-3.5 py-2.5 text-xs text-[#42D9A0] flex items-center justify-between gap-2">
                  <span>
                    <strong>Admin Unlimited Mode:</strong> অ্যাডমিনের জন্য এজেন্ট ব্যবহারে কোনো ডেইলি রিকোয়েস্ট বা টোকেন লিমিট নেই (Unlimited)। সাধারণ ইউজারদের জন্য ডেইলি লিমিট সক্রিয় রয়েছে।
                  </span>
                  <button
                    type="button"
                    disabled={savingLimits}
                    onClick={() => void handleSaveUsageControls()}
                    className="px-3 py-1.5 rounded-lg bg-[#16A36A] hover:bg-[#16A36A]/90 font-semibold text-[#F4F8F5] cursor-pointer disabled:opacity-50 shrink-0"
                  >
                    {savingLimits ? 'Saving...' : 'Save Preference'}
                  </button>
                </div>
              ) : (
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 items-end">
                  <div>
                    <label className="block text-[11px] text-[#A2B5AA] mb-1">
                      Daily Token Pre-Warning (80% alert)
                    </label>
                    <input
                      type="number"
                      min={10000}
                      step={10000}
                      value={tokenWarnLimit}
                      onChange={(e) => setTokenWarnLimit(Number(e.target.value))}
                      className="w-full px-3 py-1.5 rounded-lg bg-[#12231D] border border-[#19352A] font-mono text-[#F4F8F5]"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-[#A2B5AA] mb-1">
                      Daily Token Hard Limit
                    </label>
                    <input
                      type="number"
                      min={20000}
                      step={25000}
                      value={tokenHardLimit}
                      onChange={(e) => setTokenHardLimit(Number(e.target.value))}
                      className="w-full px-3 py-1.5 rounded-lg bg-[#12231D] border border-[#19352A] font-mono text-[#F4F8F5]"
                    />
                  </div>
                  <button
                    type="button"
                    disabled={savingLimits}
                    onClick={() => void handleSaveUsageControls()}
                    className="px-4 py-2 rounded-xl bg-[#16A36A] hover:bg-[#16A36A]/90 font-semibold text-[#F4F8F5] cursor-pointer disabled:opacity-50"
                  >
                    {savingLimits ? 'Saving...' : 'Save Quota Controls'}
                  </button>
                </div>
              )}

              <p className="text-[11px] text-[#A2B5AA]">
                {usageSummary.quotas.honestResourceDisclosure}
              </p>
            </div>
          </>
        )}

        {/* Recent AI Request & Delta Compression History */}
        {devUsage?.requestHistory && devUsage.requestHistory.length > 0 && (
          <div className="space-y-1.5">
            <div className="text-[11px] font-bold uppercase tracking-wide text-[#A2B5AA]">
              Recent AI Requests &amp; Context Compression ({devUsage.requestHistory.length})
            </div>
            <div className="max-h-44 overflow-auto divide-y divide-[#19352A] bg-[#0B1512] border border-[#19352A] rounded-xl px-3">
              {devUsage.requestHistory.slice(0, 12).map((req) => (
                <div
                  key={req.requestId}
                  className="py-2 flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono"
                >
                  <span className="text-[#F4F8F5]">
                    {req.providerName} · {req.modelId}
                  </span>
                  <span className="text-[#42D9A0]">
                    mode={req.deltaMode} · saved ~{req.tokensSavedApprox} tok
                  </span>
                  <span className="text-[#A2B5AA]">
                    used={req.totalTokens} tok · ${req.estimatedCostUsd.toFixed(5)}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* 2. System Reliability, Crash Recovery & SHA-256 Project Version Integrity */}
      {reliability && (
        <div className="bg-[#12231D] border border-[#19352A] rounded-2xl p-4 sm:p-5 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-sm font-bold text-[#F4F8F5] flex items-center gap-2">
              <ShieldCheck className="w-4 h-4 text-[#42D9A0]" />
              <span>System Reliability &amp; Integrity Diagnostics</span>
            </h3>
            <span
              className={`px-2.5 py-0.5 rounded-lg text-[11px] font-mono uppercase ${
                reliability.overallStatus === 'healthy'
                  ? 'bg-emerald-950/60 text-emerald-300 border border-emerald-700/50'
                  : 'bg-red-950/60 text-red-300 border border-red-700/50'
              }`}
            >
              {reliability.overallStatus}
            </span>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5 text-xs">
            {reliability.checks.map((chk) => (
              <div
                key={chk.id}
                className="bg-[#0B1512] border border-[#19352A] rounded-xl p-3 flex items-start gap-2.5"
              >
                {chk.status === 'ok' ? (
                  <CheckCircle2 className="w-4 h-4 text-[#42D9A0] shrink-0 mt-0.5" />
                ) : (
                  <Activity className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                )}
                <div className="min-w-0">
                  <div className="font-semibold text-[#F4F8F5]">{chk.label}</div>
                  <div className="text-[11px] text-[#A2B5AA] mt-0.5">{chk.detail}</div>
                </div>
              </div>
            ))}
          </div>

          {reliability.projectIntegritySummaries.length > 0 && (
            <div className="space-y-1.5 pt-1">
              <div className="text-[11px] font-bold uppercase tracking-wide text-[#A2B5AA] flex items-center gap-1.5">
                <Database className="w-3.5 h-3.5 text-[#42D9A0]" />
                <span>Project Version Checksums ({reliability.projectIntegritySummaries.length})</span>
              </div>
              <div className="divide-y divide-[#19352A] bg-[#0B1512] border border-[#19352A] rounded-xl px-3">
                {reliability.projectIntegritySummaries.map((p) => (
                  <div
                    key={p.projectId}
                    className="py-2 flex flex-wrap items-center justify-between gap-2 text-[11px]"
                  >
                    <span className="font-semibold text-[#F4F8F5]">
                      {p.projectName} (v{p.currentVersionNumber})
                    </span>
                    <span className="font-mono text-[#A2B5AA]">
                      sha256:{p.sha256Digest.slice(0, 16)}… · {p.scenesCount} scenes · {p.assetsCount} assets
                    </span>
                    <span
                      className={
                        p.integrityStatus === 'valid' ? 'text-[#42D9A0] font-mono' : 'text-amber-300 font-mono'
                      }
                    >
                      {p.integrityStatus.toUpperCase()}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
