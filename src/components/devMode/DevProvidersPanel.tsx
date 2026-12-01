import React, { useMemo, useState } from 'react';
import {
  Check,
  CheckCircle2,
  Cpu,
  KeyRound,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  Sparkles,
  Trash2,
  X,
  XCircle
} from 'lucide-react';
import type {
  DevApiProtocol,
  DevAuthMethod,
  DevProviderCreateInput,
  DevProviderKind,
  DevProviderPublicSummary,
  DevTaskRoutingConfig,
  DevTaskType
} from '../../types/productionDevMode';
import { fetchApiJson } from '../../utils/apiClient';

interface DevProvidersPanelProps {
  isOwner?: boolean;
  providers: DevProviderPublicSummary[];
  taskRouting: DevTaskRoutingConfig;
  onRefreshState: () => Promise<void>;
  onNotify: (type: 'ok' | 'error', text: string) => void;
}

const PROVIDER_PRESETS: Array<{
  kind: DevProviderKind;
  label: string;
  defaultName: string;
  baseUrl: string;
  protocol: DevApiProtocol;
  authMethod: DevAuthMethod;
  helperText: string;
}> = [
  {
    kind: 'llmsrelay',
    label: 'LLMsRelay',
    defaultName: 'LLMsRelay',
    baseUrl: 'https://api.llmsrelay.com',
    protocol: 'openai-chat',
    authMethod: 'bearer',
    helperText:
      'Supports /v1/models discovery, /v1/chat/completions (Bearer), or /v1/messages (x-api-key + Anthropic protocol).'
  },
  {
    kind: 'openai-compatible',
    label: 'OpenAI-Compatible',
    defaultName: 'OpenAI-Compatible Gateway',
    baseUrl: 'https://api.openai.com',
    protocol: 'openai-chat',
    authMethod: 'bearer',
    helperText: 'Standard OpenAI REST API (/v1/models and /v1/chat/completions).'
  },
  {
    kind: 'anthropic-compatible',
    label: 'Anthropic-Compatible',
    defaultName: 'Anthropic Claude',
    baseUrl: 'https://api.anthropic.com',
    protocol: 'anthropic-messages',
    authMethod: 'x-api-key',
    helperText: 'Uses x-api-key + anthropic-version: 2023-06-01 (/v1/messages).'
  },
  {
    kind: 'google-gemini',
    label: 'Google Gemini API',
    defaultName: 'Google Gemini',
    baseUrl: 'https://generativelanguage.googleapis.com',
    protocol: 'gemini-generate',
    authMethod: 'x-goog-api-key',
    helperText: 'Uses x-goog-api-key (/v1beta/models).'
  },
  {
    kind: 'custom',
    label: 'Custom Gateway',
    defaultName: 'Custom AI Provider',
    baseUrl: 'https://',
    protocol: 'auto',
    authMethod: 'bearer',
    helperText: 'Any custom compatible HTTPS endpoint or localhost:port LLM gateway.'
  }
];

const TASK_LABELS: Array<{ id: DevTaskType; label: string; hint: string }> = [
  { id: 'planning', label: 'Planning & Architecture', hint: 'Break down scenes & video structure' },
  { id: 'code-generation', label: 'Code Generation', hint: 'Write React/TSX, HTML/CSS/JS, SVG' },
  { id: 'scene-creation', label: 'Scene & Layer Editing', hint: 'Create scenes, layers, animations' },
  { id: 'error-analysis', label: 'Error & Bug Analysis', hint: 'Diagnose validation/render errors' }
];

export const DevProvidersPanel: React.FC<DevProvidersPanelProps> = ({
  isOwner = false,
  providers,
  taskRouting,
  onRefreshState,
  onNotify
}) => {
  const [showForm, setShowForm] = useState(false);
  const [editingProviderId, setEditingProviderId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [selectedProviderId, setSelectedProviderId] = useState<string | null>(
    providers[0]?.providerId || null
  );
  const [modelSearch, setModelSearch] = useState('');
  const [manualModelDraft, setManualModelDraft] = useState('');
  const [addingManualModel, setAddingManualModel] = useState(false);

  // Provider form fields
  const [kind, setKind] = useState<DevProviderKind>('llmsrelay');
  const [name, setName] = useState('LLMsRelay');
  const [baseUrl, setBaseUrl] = useState('https://api.llmsrelay.com');
  const [apiKey, setApiKey] = useState('');
  const [protocol, setProtocol] = useState<DevApiProtocol>('openai-chat');
  const [authMethod, setAuthMethod] = useState<DevAuthMethod>('bearer');
  const [customAuthHeaderName, setCustomAuthHeaderName] = useState('');
  const [organizationId, setOrganizationId] = useState('');
  const [projectId, setProjectId] = useState('');
  const [dailyLimitDraft, setDailyLimitDraft] = useState(isOwner ? '' : '150');
  const [customHeaderPairs, setCustomHeaderPairs] = useState<Array<{ key: string; value: string }>>([]);

  const inspectedProvider = useMemo(() => {
    return (
      providers.find((p) => p.providerId === selectedProviderId) ||
      providers[0] ||
      null
    );
  }, [providers, selectedProviderId]);

  const applyPreset = (presetKind: DevProviderKind) => {
    const preset = PROVIDER_PRESETS.find((p) => p.kind === presetKind) || PROVIDER_PRESETS[0];
    setKind(preset.kind);
    if (!editingProviderId) {
      setName(preset.defaultName);
      setBaseUrl(preset.baseUrl);
    }
    setProtocol(preset.protocol);
    setAuthMethod(preset.authMethod);
  };

  const openNewProviderForm = (presetKind: DevProviderKind = 'llmsrelay') => {
    setEditingProviderId(null);
    const preset = PROVIDER_PRESETS.find((p) => p.kind === presetKind) || PROVIDER_PRESETS[0];
    setKind(preset.kind);
    setName(preset.defaultName);
    setBaseUrl(preset.baseUrl);
    setApiKey('');
    setProtocol(preset.protocol);
    setAuthMethod(preset.authMethod);
    setCustomAuthHeaderName('');
    setOrganizationId('');
    setProjectId('');
    setDailyLimitDraft(isOwner ? '' : '150');
    setCustomHeaderPairs([]);
    setShowForm(true);
  };

  const openEditProviderForm = (prov: DevProviderPublicSummary) => {
    setEditingProviderId(prov.providerId);
    setKind(prov.kind);
    setName(prov.name);
    setBaseUrl(prov.baseUrl);
    setApiKey('');
    setProtocol(prov.protocol);
    setAuthMethod(prov.authMethod);
    setCustomAuthHeaderName(prov.customAuthHeaderName || '');
    setOrganizationId(prov.organizationId || '');
    setProjectId(prov.projectId || '');
    setDailyLimitDraft(isOwner ? '' : prov.dailyRequestLimit ? String(prov.dailyRequestLimit) : '150');
    setCustomHeaderPairs(
      prov.customHeadersKeys.map((k) => ({ key: k, value: '' }))
    );
    setShowForm(true);
  };

  const handleSaveProvider = async (e: React.FormEvent) => {
    e.preventDefault();
    const customHeaders: Record<string, string> = {};
    for (const pair of customHeaderPairs) {
      if (pair.key.trim() && pair.value.trim()) {
        customHeaders[pair.key.trim()] = pair.value.trim();
      }
    }

    const parsedLimit = Number(dailyLimitDraft);
    const dailyRequestLimit =
      Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.round(parsedLimit) : undefined;

    setSaving(true);
    try {
      if (editingProviderId) {
        const res = await fetchApiJson<{ provider: DevProviderPublicSummary }>(
          `/api/production-studio/dev/providers/${encodeURIComponent(editingProviderId)}`,
          {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              name,
              kind,
              protocol,
              authMethod,
              customAuthHeaderName: customAuthHeaderName.trim() || undefined,
              baseUrl,
              ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
              organizationId,
              projectId,
              ...(Object.keys(customHeaders).length > 0 ? { customHeaders } : {}),
              dailyRequestLimit: dailyRequestLimit ?? null
            })
          }
        );
        setSelectedProviderId(res.provider.providerId);
        onNotify('ok', `Updated provider "${res.provider.name}".`);
      } else {
        const payload: DevProviderCreateInput = {
          name,
          kind,
          protocol,
          authMethod,
          customAuthHeaderName: customAuthHeaderName.trim() || undefined,
          baseUrl,
          apiKey: apiKey.trim(),
          organizationId: organizationId.trim() || undefined,
          projectId: projectId.trim() || undefined,
          ...(Object.keys(customHeaders).length > 0 ? { customHeaders } : {}),
          dailyRequestLimit
        };
        const res = await fetchApiJson<{ provider: DevProviderPublicSummary }>(
          '/api/production-studio/dev/providers',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
          }
        );
        setSelectedProviderId(res.provider.providerId);
        onNotify('ok', `Saved encrypted provider "${res.provider.name}". Testing & discovering models is ready.`);
      }
      setShowForm(false);
      setApiKey('');
      await onRefreshState();
    } catch (err: any) {
      onNotify('error', err?.message || 'Failed to save provider configuration.');
    } finally {
      setSaving(false);
    }
  };

  const handleTestAndDiscover = async (providerId: string) => {
    setTestingId(providerId);
    try {
      const res = await fetchApiJson<{
        provider: DevProviderPublicSummary;
        testResult: { ok: boolean; message: string };
      }>(`/api/production-studio/dev/providers/${encodeURIComponent(providerId)}/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}'
      });
      await onRefreshState();
      onNotify(res.testResult.ok ? 'ok' : 'error', res.testResult.message);
    } catch (err: any) {
      onNotify('error', err?.message || 'Connection test failed.');
    } finally {
      setTestingId(null);
    }
  };

  const handleToggleEnabled = async (prov: DevProviderPublicSummary) => {
    try {
      await fetchApiJson(
        `/api/production-studio/dev/providers/${encodeURIComponent(prov.providerId)}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: !prov.enabled })
        }
      );
      await onRefreshState();
    } catch (err: any) {
      onNotify('error', err?.message || 'Could not toggle provider.');
    }
  };

  const handleSetDefaultProvider = async (providerId: string) => {
    try {
      await fetchApiJson(
        `/api/production-studio/dev/providers/${encodeURIComponent(providerId)}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ isDefault: true })
        }
      );
      await onRefreshState();
      onNotify('ok', 'Default AI provider updated.');
    } catch (err: any) {
      onNotify('error', err?.message || 'Could not update default provider.');
    }
  };

  const handleDeleteProvider = async (prov: DevProviderPublicSummary) => {
    try {
      await fetchApiJson(
        `/api/production-studio/dev/providers/${encodeURIComponent(prov.providerId)}`,
        { method: 'DELETE' }
      );
      await onRefreshState();
      onNotify('ok', `Removed provider "${prov.name}".`);
    } catch (err: any) {
      onNotify('error', err?.message || 'Failed to delete provider.');
    }
  };

  const handleSetDefaultModel = async (providerId: string, modelId: string) => {
    try {
      await fetchApiJson(
        `/api/production-studio/dev/providers/${encodeURIComponent(providerId)}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ defaultModelId: modelId })
        }
      );
      await onRefreshState();
      onNotify('ok', `Default model set to ${modelId}.`);
    } catch (err: any) {
      onNotify('error', err?.message || 'Could not update default model.');
    }
  };

  const handleAddManualModel = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!inspectedProvider || !manualModelDraft.trim()) return;
    setAddingManualModel(true);
    try {
      await fetchApiJson(
        `/api/production-studio/dev/providers/${encodeURIComponent(inspectedProvider.providerId)}/models/manual`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: manualModelDraft.trim(),
            setAsDefault: true
          })
        }
      );
      setManualModelDraft('');
      await onRefreshState();
      onNotify('ok', 'Manual model ID added and selected.');
    } catch (err: any) {
      onNotify('error', err?.message || 'Could not add manual model.');
    } finally {
      setAddingManualModel(false);
    }
  };

  const handleRemoveManualModel = async (providerId: string, modelId: string) => {
    try {
      await fetchApiJson(
        `/api/production-studio/dev/providers/${encodeURIComponent(providerId)}/models/manual/${encodeURIComponent(modelId)}`,
        { method: 'DELETE' }
      );
      await onRefreshState();
    } catch (err: any) {
      onNotify('error', err?.message || 'Failed to remove manual model.');
    }
  };

  const handleUpdateTaskRouting = async (patch: Partial<DevTaskRoutingConfig>) => {
    try {
      await fetchApiJson('/api/production-studio/dev/task-routing', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch)
      });
      await onRefreshState();
    } catch (err: any) {
      onNotify('error', err?.message || 'Failed to update task routing.');
    }
  };

  const filteredModels = useMemo(() => {
    if (!inspectedProvider) return [];
    const merged = [
      ...inspectedProvider.manualModels,
      ...inspectedProvider.discoveredModels.filter(
        (d) => !inspectedProvider.manualModels.some((m) => m.id === d.id)
      )
    ];
    const q = modelSearch.trim().toLowerCase();
    if (!q) return merged;
    return merged.filter(
      (m) =>
        m.id.toLowerCase().includes(q) ||
        m.displayName.toLowerCase().includes(q) ||
        (m.ownedBy || '').toLowerCase().includes(q)
    );
  }, [inspectedProvider, modelSearch]);

  return (
    <div className="space-y-4">
      {/* Header & Quick Add Actions */}
      <div className="bg-[#12231D] border border-[#19352A] rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-bold text-[#F4F8F5] flex items-center gap-2">
            <KeyRound className="w-4 h-4 text-[#42D9A0]" />
            <span>Universal AI Providers &amp; Encrypted Key Vault</span>
          </h3>
          <p className="text-xs text-[#A2B5AA] mt-0.5">
            Connect LLMsRelay or any OpenAI, Anthropic, or Gemini-compatible endpoint. API keys are encrypted on the backend (AES-256-GCM) and never sent to browser storage.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => openNewProviderForm('llmsrelay')}
            className="px-3 py-2 rounded-xl bg-[#16A36A] hover:bg-[#16A36A]/90 text-xs font-semibold text-[#F4F8F5] inline-flex items-center gap-1.5 cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Add LLMsRelay</span>
          </button>
          <button
            type="button"
            onClick={() => openNewProviderForm('custom')}
            className="px-3 py-2 rounded-xl bg-[#0B1512] hover:bg-[#19352A] border border-[#19352A] text-xs font-medium text-[#F4F8F5] inline-flex items-center gap-1.5 cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5 text-[#42D9A0]" />
            <span>Other Provider</span>
          </button>
        </div>
      </div>

      {/* Add / Edit Provider Modal Card */}
      {showForm && (
        <form
          onSubmit={handleSaveProvider}
          className="bg-[#12231D] border border-[#42D9A0]/40 rounded-2xl p-4 sm:p-5 space-y-4"
        >
          <div className="flex items-center justify-between gap-2">
            <h4 className="text-xs font-bold uppercase tracking-wider text-[#42D9A0]">
              {editingProviderId ? 'Edit Provider Configuration' : 'Connect AI Provider'}
            </h4>
            <button
              type="button"
              onClick={() => setShowForm(false)}
              className="p-1.5 rounded-lg bg-[#0B1512] text-[#A2B5AA] hover:text-[#F4F8F5] cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          {/* Preset switcher */}
          <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
            {PROVIDER_PRESETS.map((preset) => (
              <button
                key={preset.kind}
                type="button"
                onClick={() => applyPreset(preset.kind)}
                className={`px-2.5 py-2 rounded-xl border text-left text-xs transition cursor-pointer ${
                  kind === preset.kind
                    ? 'bg-[#19352A] border-[#42D9A0] text-[#F4F8F5] font-semibold'
                    : 'bg-[#0B1512] border-[#19352A] text-[#A2B5AA] hover:text-[#F4F8F5]'
                }`}
              >
                {preset.label}
              </button>
            ))}
          </div>

          <p className="text-[11px] text-[#A2B5AA] bg-[#0B1512] border border-[#19352A] rounded-xl px-3 py-2">
            {PROVIDER_PRESETS.find((p) => p.kind === kind)?.helperText}
          </p>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
            <div>
              <label className="block text-[11px] text-[#A2B5AA] mb-1">Provider Label *</label>
              <input
                type="text"
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. LLMsRelay Primary"
                className="w-full px-3 py-2 rounded-xl bg-[#0B1512] border border-[#19352A] text-[#F4F8F5]"
              />
            </div>

            <div>
              <label className="block text-[11px] text-[#A2B5AA] mb-1">API Base URL *</label>
              <input
                type="url"
                required
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
                placeholder="https://api.llmsrelay.com"
                className="w-full px-3 py-2 rounded-xl bg-[#0B1512] border border-[#19352A] font-mono text-[#F4F8F5]"
              />
            </div>

            <div>
              <label className="block text-[11px] text-[#A2B5AA] mb-1">
                {editingProviderId ? 'Replace API Key (leave empty to keep current)' : 'API Key *'}
              </label>
              <input
                type="password"
                required={!editingProviderId}
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                autoComplete="off"
                placeholder={editingProviderId ? '•••••••••••• (unchanged)' : 'Enter provider API key'}
                className="w-full px-3 py-2 rounded-xl bg-[#0B1512] border border-[#19352A] font-mono text-[#F4F8F5]"
              />
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-[11px] text-[#A2B5AA] mb-1">API Protocol</label>
                <select
                  value={protocol}
                  onChange={(e) => setProtocol(e.target.value as DevApiProtocol)}
                  className="w-full px-2.5 py-2 rounded-xl bg-[#0B1512] border border-[#19352A] text-[#F4F8F5]"
                >
                  <option value="openai-chat">OpenAI Chat (/v1/chat/completions)</option>
                  <option value="anthropic-messages">Anthropic Messages (/v1/messages)</option>
                  <option value="gemini-generate">Google Gemini (/v1beta)</option>
                  <option value="auto">Auto Detect</option>
                </select>
              </div>
              <div>
                <label className="block text-[11px] text-[#A2B5AA] mb-1">Auth Method</label>
                <select
                  value={authMethod}
                  onChange={(e) => setAuthMethod(e.target.value as DevAuthMethod)}
                  className="w-full px-2.5 py-2 rounded-xl bg-[#0B1512] border border-[#19352A] text-[#F4F8F5]"
                >
                  <option value="bearer">Authorization: Bearer</option>
                  <option value="x-api-key">x-api-key (Anthropic)</option>
                  <option value="x-goog-api-key">x-goog-api-key (Gemini)</option>
                  <option value="custom-header">Custom Header</option>
                </select>
              </div>
            </div>

            {authMethod === 'custom-header' && (
              <div>
                <label className="block text-[11px] text-[#A2B5AA] mb-1">
                  Custom Auth Header Name
                </label>
                <input
                  type="text"
                  value={customAuthHeaderName}
                  onChange={(e) => setCustomAuthHeaderName(e.target.value)}
                  placeholder="X-Custom-Auth"
                  className="w-full px-3 py-2 rounded-xl bg-[#0B1512] border border-[#19352A] font-mono text-[#F4F8F5]"
                />
              </div>
            )}

            <div>
              <label className="block text-[11px] text-[#A2B5AA] mb-1">
                Organization / Project ID (Optional)
              </label>
              <div className="grid grid-cols-2 gap-2">
                <input
                  type="text"
                  value={organizationId}
                  onChange={(e) => setOrganizationId(e.target.value)}
                  placeholder="Org ID"
                  className="w-full px-2.5 py-2 rounded-xl bg-[#0B1512] border border-[#19352A] font-mono text-[#F4F8F5]"
                />
                <input
                  type="text"
                  value={projectId}
                  onChange={(e) => setProjectId(e.target.value)}
                  placeholder="Project ID"
                  className="w-full px-2.5 py-2 rounded-xl bg-[#0B1512] border border-[#19352A] font-mono text-[#F4F8F5]"
                />
              </div>
            </div>

            <div>
              <label className="block text-[11px] text-[#A2B5AA] mb-1">
                {isOwner
                  ? 'Daily Request Cap (Admin: Unlimited — কোনো ডেইলি লিমিট নেই)'
                  : 'Daily Request Cap (User Daily Limit)'}
              </label>
              {isOwner ? (
                <div className="w-full px-3 py-2 rounded-xl bg-[#0B1512] border border-[#42D9A0]/40 font-mono text-xs text-[#42D9A0] flex items-center justify-between">
                  <span>Unlimited (Admin)</span>
                  <span className="text-[10px] text-[#A2B5AA]">No Daily Limit</span>
                </div>
              ) : (
                <input
                  type="number"
                  min={1}
                  max={250}
                  value={dailyLimitDraft}
                  onChange={(e) => setDailyLimitDraft(e.target.value)}
                  placeholder="150"
                  className="w-full px-3 py-2 rounded-xl bg-[#0B1512] border border-[#19352A] font-mono text-[#F4F8F5]"
                />
              )}
            </div>
          </div>

          {/* Custom Headers */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-semibold text-[#A2B5AA]">
                Optional Custom HTTP Headers (stored encrypted)
              </span>
              <button
                type="button"
                onClick={() =>
                  setCustomHeaderPairs((prev) => [...prev, { key: '', value: '' }])
                }
                className="text-[11px] text-[#42D9A0] hover:underline cursor-pointer"
              >
                + Add Header
              </button>
            </div>
            {customHeaderPairs.map((pair, idx) => (
              <div key={idx} className="grid grid-cols-12 gap-2 text-xs">
                <input
                  type="text"
                  value={pair.key}
                  onChange={(e) => {
                    const next = [...customHeaderPairs];
                    next[idx] = { ...pair, key: e.target.value };
                    setCustomHeaderPairs(next);
                  }}
                  placeholder="Header-Name"
                  className="col-span-5 px-2.5 py-1.5 rounded-lg bg-[#0B1512] border border-[#19352A] font-mono text-[#F4F8F5]"
                />
                <input
                  type="password"
                  value={pair.value}
                  onChange={(e) => {
                    const next = [...customHeaderPairs];
                    next[idx] = { ...pair, value: e.target.value };
                    setCustomHeaderPairs(next);
                  }}
                  placeholder={editingProviderId ? 'Leave blank to keep' : 'Value'}
                  className="col-span-6 px-2.5 py-1.5 rounded-lg bg-[#0B1512] border border-[#19352A] font-mono text-[#F4F8F5]"
                />
                <button
                  type="button"
                  onClick={() =>
                    setCustomHeaderPairs((prev) => prev.filter((_, i) => i !== idx))
                  }
                  className="col-span-1 flex items-center justify-center rounded-lg bg-[#0B1512] text-[#A2B5AA] hover:text-red-400 cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            ))}
          </div>

          <div className="flex justify-end gap-2 pt-2 border-t border-[#19352A]">
            <button
              type="button"
              onClick={() => setShowForm(false)}
              className="px-3.5 py-2 rounded-xl bg-[#0B1512] border border-[#19352A] text-xs text-[#A2B5AA] hover:text-[#F4F8F5] cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving}
              className="px-4 py-2 rounded-xl bg-[#16A36A] hover:bg-[#16A36A]/90 text-xs font-semibold text-[#F4F8F5] inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              {saving && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              <span>{editingProviderId ? 'Save Changes' : 'Save Encrypted Provider'}</span>
            </button>
          </div>
        </form>
      )}

      {/* Providers List + Active Model Discovery Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        {/* Configured Providers List */}
        <div className="lg:col-span-5 space-y-2.5">
          {providers.length === 0 ? (
            <div className="bg-[#12231D] border border-dashed border-[#19352A] rounded-2xl p-6 text-center space-y-2">
              <Sparkles className="w-6 h-6 text-[#42D9A0] mx-auto" />
              <div className="text-xs font-bold text-[#F4F8F5]">No AI Providers Configured</div>
              <p className="text-[11px] text-[#A2B5AA]">
                Click &ldquo;Add LLMsRelay&rdquo; or &ldquo;Other Provider&rdquo; to save your API configuration securely on the server and discover authorized models.
              </p>
            </div>
          ) : (
            providers.map((prov) => {
              const isSelected = inspectedProvider?.providerId === prov.providerId;
              return (
                <div
                  key={prov.providerId}
                  onClick={() => setSelectedProviderId(prov.providerId)}
                  className={`rounded-2xl border p-3.5 space-y-2.5 transition cursor-pointer ${
                    isSelected
                      ? 'bg-[#19352A]/60 border-[#42D9A0]'
                      : 'bg-[#12231D] border-[#19352A] hover:border-[#42D9A0]/40'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-xs font-bold text-[#F4F8F5] truncate">
                          {prov.name}
                        </span>
                        {prov.isDefault && (
                          <span className="text-[10px] font-semibold uppercase tracking-wide px-1.5 py-0.5 rounded bg-[#16A36A]/25 text-[#42D9A0] border border-[#16A36A]/40">
                            Default
                          </span>
                        )}
                        {!prov.enabled && (
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-300 border border-amber-500/30">
                            Disabled
                          </span>
                        )}
                      </div>
                      <div className="text-[11px] font-mono text-[#A2B5AA] truncate mt-0.5">
                        {prov.baseUrl}
                      </div>
                      <div className="text-[10px] font-mono text-[#A2B5AA] mt-0.5">
                        Key: {prov.maskedKeyHint} · {prov.protocol} ·{' '}
                        <span className={isOwner ? 'text-[#42D9A0] font-semibold' : 'text-[#A2B5AA]'}>
                          {isOwner
                            ? 'Daily Limit: Unlimited (Admin)'
                            : `Daily Limit: ${prov.dailyRequestLimit || 150} req/day`}
                        </span>
                      </div>
                    </div>

                    <div className="flex items-center gap-1 shrink-0">
                      {prov.connectionStatus === 'connected' ? (
                        <CheckCircle2 className="w-4 h-4 text-[#42D9A0]" />
                      ) : prov.connectionStatus === 'untested' ? (
                        <Cpu className="w-4 h-4 text-[#A2B5AA]" />
                      ) : (
                        <XCircle className="w-4 h-4 text-red-400" />
                      )}
                    </div>
                  </div>

                  {prov.lastError && (
                    <div className="text-[11px] text-red-300 bg-red-950/30 border border-red-900/40 rounded-lg px-2.5 py-1.5 break-words">
                      {prov.lastError}
                    </div>
                  )}

                  <div
                    className="flex flex-wrap items-center gap-1.5 pt-1 border-t border-[#19352A]"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <button
                      type="button"
                      disabled={testingId === prov.providerId}
                      onClick={() => void handleTestAndDiscover(prov.providerId)}
                      className="px-2.5 py-1 rounded-lg bg-[#16A36A] hover:bg-[#16A36A]/90 text-[11px] font-semibold text-[#F4F8F5] inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                    >
                      {testingId === prov.providerId ? (
                        <Loader2 className="w-3 h-3 animate-spin" />
                      ) : (
                        <RefreshCw className="w-3 h-3" />
                      )}
                      <span>Test &amp; Discover</span>
                    </button>

                    {!prov.isDefault && (
                      <button
                        type="button"
                        onClick={() => void handleSetDefaultProvider(prov.providerId)}
                        className="px-2 py-1 rounded-lg bg-[#0B1512] hover:bg-[#19352A] border border-[#19352A] text-[11px] text-[#A2B5AA] hover:text-[#F4F8F5] cursor-pointer"
                      >
                        Set Default
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() => void handleToggleEnabled(prov)}
                      className="px-2 py-1 rounded-lg bg-[#0B1512] hover:bg-[#19352A] border border-[#19352A] text-[11px] text-[#A2B5AA] hover:text-[#F4F8F5] cursor-pointer"
                    >
                      {prov.enabled ? 'Disable' : 'Enable'}
                    </button>

                    <button
                      type="button"
                      onClick={() => openEditProviderForm(prov)}
                      className="p-1.5 rounded-lg bg-[#0B1512] hover:bg-[#19352A] border border-[#19352A] text-[#A2B5AA] hover:text-[#F4F8F5] cursor-pointer"
                      title="Edit Provider"
                    >
                      <Pencil className="w-3 h-3" />
                    </button>

                    <button
                      type="button"
                      onClick={() => void handleDeleteProvider(prov)}
                      className="p-1.5 rounded-lg bg-[#0B1512] hover:bg-red-950/60 border border-[#19352A] text-[#A2B5AA] hover:text-red-300 cursor-pointer"
                      title="Delete Provider"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>

        {/* Discovered & Manual Authorized Models Inspector */}
        <div className="lg:col-span-7 bg-[#12231D] border border-[#19352A] rounded-2xl p-4 space-y-3">
          {!inspectedProvider ? (
            <div className="py-10 text-center text-xs text-[#A2B5AA]">
              Select or add a provider on the left to inspect discovered models and enter manual Model IDs.
            </div>
          ) : (
            <>
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <div>
                  <h4 className="text-xs font-bold text-[#F4F8F5]">
                    Authorized Models — {inspectedProvider.name}
                  </h4>
                  <p className="text-[11px] text-[#A2B5AA]">
                    Only discovered models returned by the account API or explicit manual Model IDs can be executed.
                  </p>
                </div>
                <span className="text-[11px] font-mono tabular-nums text-[#42D9A0] shrink-0">
                  {inspectedProvider.discoveredModels.length} discovered ·{' '}
                  {inspectedProvider.manualModels.length} manual
                </span>
              </div>

              <div className="flex flex-col sm:flex-row gap-2">
                <div className="relative flex-1">
                  <Search className="w-3.5 h-3.5 text-[#A2B5AA] absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={modelSearch}
                    onChange={(e) => setModelSearch(e.target.value)}
                    placeholder="Filter discovered or manual models..."
                    className="w-full pl-8 pr-3 py-1.5 rounded-xl bg-[#0B1512] border border-[#19352A] text-xs text-[#F4F8F5]"
                  />
                </div>
                <form onSubmit={handleAddManualModel} className="flex gap-1.5">
                  <input
                    type="text"
                    value={manualModelDraft}
                    onChange={(e) => setManualModelDraft(e.target.value)}
                    placeholder="Manual Model ID..."
                    className="px-3 py-1.5 rounded-xl bg-[#0B1512] border border-[#19352A] text-xs font-mono text-[#F4F8F5]"
                  />
                  <button
                    type="submit"
                    disabled={addingManualModel || !manualModelDraft.trim()}
                    className="px-3 py-1.5 rounded-xl bg-[#0B1512] hover:bg-[#19352A] border border-[#19352A] text-xs font-semibold text-[#42D9A0] cursor-pointer disabled:opacity-40"
                  >
                    Add ID
                  </button>
                </form>
              </div>

              <div className="max-h-72 overflow-y-auto divide-y divide-[#19352A] border border-[#19352A] rounded-xl bg-[#0B1512]">
                {filteredModels.length === 0 ? (
                  <div className="p-4 text-center text-xs text-[#A2B5AA]">
                    No models cached yet. Click &ldquo;Test &amp; Discover&rdquo; or add a manual Model ID above.
                  </div>
                ) : (
                  filteredModels.map((m) => {
                    const isActiveDefault = inspectedProvider.defaultModelId === m.id;
                    return (
                      <div
                        key={m.id}
                        className="px-3 py-2 flex items-center justify-between gap-2 text-xs hover:bg-[#12231D]/70"
                      >
                        <div className="min-w-0">
                          <div className="font-mono text-[#F4F8F5] truncate flex items-center gap-2">
                            <span className="truncate">{m.id}</span>
                            <span className="text-[10px] px-1.5 py-0.5 rounded bg-[#19352A] text-[#A2B5AA] font-sans">
                              {m.source}
                            </span>
                          </div>
                          {(m.ownedBy || m.contextWindow) && (
                            <div className="text-[10px] text-[#A2B5AA] font-mono mt-0.5">
                              {m.ownedBy ? `${m.ownedBy}` : ''}
                              {m.contextWindow ? ` · ${m.contextWindow.toLocaleString()} ctx` : ''}
                            </div>
                          )}
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          <button
                            type="button"
                            onClick={() =>
                              void handleSetDefaultModel(inspectedProvider.providerId, m.id)
                            }
                            className={`px-2.5 py-1 rounded-lg text-[11px] font-medium cursor-pointer inline-flex items-center gap-1 ${
                              isActiveDefault
                                ? 'bg-[#16A36A] text-[#F4F8F5]'
                                : 'bg-[#12231D] border border-[#19352A] text-[#A2B5AA] hover:text-[#F4F8F5]'
                            }`}
                          >
                            {isActiveDefault && <Check className="w-3 h-3" />}
                            <span>{isActiveDefault ? 'Active' : 'Use Model'}</span>
                          </button>
                          {m.source === 'manual' && (
                            <button
                              type="button"
                              onClick={() =>
                                void handleRemoveManualModel(inspectedProvider.providerId, m.id)
                              }
                              className="p-1 text-[#A2B5AA] hover:text-red-300 cursor-pointer"
                              title="Remove manual model"
                            >
                              <Trash2 className="w-3 h-3" />
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            </>
          )}
        </div>
      </div>

      {/* Task-Based Model Routing (Optional & Disabled by Default) */}
      <div className="bg-[#12231D] border border-[#19352A] rounded-2xl p-4 space-y-3">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <h4 className="text-xs font-bold text-[#F4F8F5] flex items-center gap-2">
              <ShieldCheck className="w-4 h-4 text-[#42D9A0]" />
              <span>Task-Based Model Routing</span>
            </h4>
            <p className="text-[11px] text-[#A2B5AA]">
              Auto-routing is disabled by default so you keep manual control. Enable only if you want specific task modes routed automatically.
            </p>
          </div>
          <label className="inline-flex items-center gap-2 text-xs text-[#F4F8F5] cursor-pointer shrink-0">
            <input
              type="checkbox"
              checked={taskRouting.autoRoutingEnabled}
              onChange={(e) =>
                void handleUpdateTaskRouting({ autoRoutingEnabled: e.target.checked })
              }
              className="accent-[#16A36A]"
            />
            <span>Enable Auto-Routing</span>
          </label>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5 text-xs">
          {TASK_LABELS.map((task) => {
            const currentRoute = taskRouting.routes[task.id] || {
              providerId: null,
              modelId: null
            };
            const routeProvider = providers.find(
              (p) => p.providerId === currentRoute.providerId
            );
            const routeModels = routeProvider
              ? [
                  ...routeProvider.manualModels,
                  ...routeProvider.discoveredModels.filter(
                    (d) => !routeProvider.manualModels.some((m) => m.id === d.id)
                  )
                ]
              : [];

            return (
              <div
                key={task.id}
                className="bg-[#0B1512] border border-[#19352A] rounded-xl p-3 space-y-2"
              >
                <div>
                  <div className="font-semibold text-[#F4F8F5]">{task.label}</div>
                  <div className="text-[10px] text-[#A2B5AA]">{task.hint}</div>
                </div>
                <select
                  value={currentRoute.providerId || ''}
                  onChange={(e) =>
                    void handleUpdateTaskRouting({
                      routes: {
                        ...taskRouting.routes,
                        [task.id]: {
                          providerId: e.target.value || null,
                          modelId: null
                        }
                      }
                    })
                  }
                  className="w-full px-2 py-1.5 rounded-lg bg-[#12231D] border border-[#19352A] text-[11px] text-[#F4F8F5]"
                >
                  <option value="">Manual Workspace Selection</option>
                  {providers
                    .filter((p) => p.enabled)
                    .map((p) => (
                      <option key={p.providerId} value={p.providerId}>
                        {p.name}
                      </option>
                    ))}
                </select>
                {routeProvider && (
                  <select
                    value={currentRoute.modelId || ''}
                    onChange={(e) =>
                      void handleUpdateTaskRouting({
                        routes: {
                          ...taskRouting.routes,
                          [task.id]: {
                            providerId: currentRoute.providerId,
                            modelId: e.target.value || null
                          }
                        }
                      })
                    }
                    className="w-full px-2 py-1.5 rounded-lg bg-[#12231D] border border-[#19352A] font-mono text-[11px] text-[#F4F8F5]"
                  >
                    <option value="">Provider Default ({routeProvider.defaultModelId || 'none'})</option>
                    {routeModels.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.id}
                      </option>
                    ))}
                  </select>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
};
