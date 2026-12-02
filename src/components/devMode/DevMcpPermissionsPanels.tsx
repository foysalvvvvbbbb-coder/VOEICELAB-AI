import React, { useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Loader2,
  Plug,
  Plus,
  RefreshCw,
  Shield,
  Terminal,
  Trash2,
  Wrench,
  X,
  XCircle
} from 'lucide-react';
import type {
  DevDiagnosticLogEntry,
  DevMcpServerCreateInput,
  DevMcpServerSummary,
  DevMcpTransport,
  DevModeSettings,
  DevPermissionLevel,
  DevToolExecutionRecord,
  DevToolName,
  DevToolPermissionRule,
  DevUsageStats
} from '../../types/productionDevMode';
import { fetchApiJson } from '../../utils/apiClient';

interface McpPanelProps {
  servers: DevMcpServerSummary[];
  onRefreshState: () => Promise<void>;
  onNotify: (type: 'ok' | 'error', text: string) => void;
}

export const DevMcpServersPanel: React.FC<McpPanelProps> = ({
  servers,
  onRefreshState,
  onNotify
}) => {
  const [showAdd, setShowAdd] = useState(false);
  const [name, setName] = useState('');
  const [url, setUrl] = useState('https://');
  const [transport, setTransport] = useState<DevMcpTransport>('streamable-http');
  const [authType, setAuthType] = useState<'none' | 'bearer' | 'custom-header'>('none');
  const [customHeader, setCustomHeader] = useState('');
  const [authToken, setAuthToken] = useState('');
  const [saving, setSaving] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);

  const handleAddServer = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const payload: DevMcpServerCreateInput = {
        name: name.trim(),
        url: url.trim(),
        transport,
        authType,
        customAuthHeaderName: customHeader.trim() || undefined,
        authToken: authToken.trim() || undefined
      };
      await fetchApiJson('/api/production-studio/dev/mcp-servers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      setName('');
      setUrl('https://');
      setAuthToken('');
      setShowAdd(false);
      await onRefreshState();
      onNotify('ok', `Added MCP server "${payload.name}". Run Test Connection to discover tools.`);
    } catch (err: any) {
      onNotify('error', err?.message || 'Could not add MCP server.');
    } finally {
      setSaving(false);
    }
  };

  const handleTestServer = async (srv: DevMcpServerSummary) => {
    setTestingId(srv.serverId);
    try {
      const res = await fetchApiJson<{ server: DevMcpServerSummary }>(
        `/api/production-studio/dev/mcp-servers/${encodeURIComponent(srv.serverId)}/test`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}'
        }
      );
      await onRefreshState();
      if (res.server.connectionStatus === 'connected') {
        onNotify(
          'ok',
          `Connected to MCP server "${res.server.name}" (${res.server.discoveredTools.length} tools discovered).`
        );
      } else {
        onNotify('error', res.server.lastError || 'MCP connection test failed.');
      }
    } catch (err: any) {
      onNotify('error', err?.message || 'MCP connection test failed.');
    } finally {
      setTestingId(null);
    }
  };

  const handleToggleEnabled = async (srv: DevMcpServerSummary) => {
    try {
      await fetchApiJson(
        `/api/production-studio/dev/mcp-servers/${encodeURIComponent(srv.serverId)}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: !srv.enabled })
        }
      );
      await onRefreshState();
    } catch (err: any) {
      onNotify('error', err?.message || 'Could not update MCP server.');
    }
  };

  const handleDeleteServer = async (srv: DevMcpServerSummary) => {
    try {
      await fetchApiJson(
        `/api/production-studio/dev/mcp-servers/${encodeURIComponent(srv.serverId)}`,
        { method: 'DELETE' }
      );
      await onRefreshState();
      onNotify('ok', `Removed MCP server "${srv.name}".`);
    } catch (err: any) {
      onNotify('error', err?.message || 'Could not remove MCP server.');
    }
  };

  const handleSetToolPerm = async (
    serverId: string,
    toolName: string,
    level: DevPermissionLevel
  ) => {
    try {
      await fetchApiJson(
        `/api/production-studio/dev/mcp-servers/${encodeURIComponent(serverId)}/tools/${encodeURIComponent(toolName)}/permission`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ level })
        }
      );
      await onRefreshState();
    } catch (err: any) {
      onNotify('error', err?.message || 'Could not update MCP tool permission.');
    }
  };

  return (
    <div className="space-y-4">
      <div className="bg-[#12231D] border border-[#19352A] rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-bold text-[#F4F8F5] flex items-center gap-2">
            <Plug className="w-4 h-4 text-[#42D9A0]" />
            <span>Model Context Protocol (MCP) Servers</span>
          </h3>
          <p className="text-xs text-[#A2B5AA] mt-0.5">
            Connect genuine JSON-RPC 2.0 MCP servers over HTTPS Streamable-HTTP or HTTP+SSE (or localhost:port dev bridges). OS stdio child-process spawning is disabled for backend isolation security.
          </p>
        </div>
        <button
          type="button"
          onClick={() => setShowAdd((v) => !v)}
          className="px-3.5 py-2 rounded-xl bg-[#16A36A] hover:bg-[#16A36A]/90 text-xs font-semibold text-[#F4F8F5] inline-flex items-center gap-1.5 cursor-pointer shrink-0"
        >
          <Plus className="w-3.5 h-3.5" />
          <span>Add MCP Server</span>
        </button>
      </div>

      {showAdd && (
        <form
          onSubmit={handleAddServer}
          className="bg-[#12231D] border border-[#42D9A0]/40 rounded-2xl p-4 space-y-3 text-xs"
        >
          <div className="flex items-center justify-between">
            <span className="font-bold uppercase tracking-wider text-[#42D9A0]">
              New MCP Endpoint
            </span>
            <button
              type="button"
              onClick={() => setShowAdd(false)}
              className="p-1 text-[#A2B5AA] hover:text-[#F4F8F5] cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-[11px] text-[#A2B5AA] mb-1">Server Name *</label>
              <input
                type="text"
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. Remotion Asset Helper MCP"
                className="w-full px-3 py-2 rounded-xl bg-[#0B1512] border border-[#19352A] text-[#F4F8F5]"
              />
            </div>
            <div>
              <label className="block text-[11px] text-[#A2B5AA] mb-1">MCP Endpoint URL *</label>
              <input
                type="url"
                required
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                placeholder="https://mcp.example.com/mcp"
                className="w-full px-3 py-2 rounded-xl bg-[#0B1512] border border-[#19352A] font-mono text-[#F4F8F5]"
              />
            </div>
            <div>
              <label className="block text-[11px] text-[#A2B5AA] mb-1">Transport</label>
              <select
                value={transport}
                onChange={(e) => setTransport(e.target.value as DevMcpTransport)}
                className="w-full px-3 py-2 rounded-xl bg-[#0B1512] border border-[#19352A] text-[#F4F8F5]"
              >
                <option value="streamable-http">Streamable HTTP (JSON-RPC 2.0)</option>
                <option value="http-sse">HTTP + SSE Frames (JSON-RPC 2.0)</option>
              </select>
            </div>
            <div>
              <label className="block text-[11px] text-[#A2B5AA] mb-1">Authentication</label>
              <select
                value={authType}
                onChange={(e) => setAuthType(e.target.value as any)}
                className="w-full px-3 py-2 rounded-xl bg-[#0B1512] border border-[#19352A] text-[#F4F8F5]"
              >
                <option value="none">No Auth Header</option>
                <option value="bearer">Bearer Token</option>
                <option value="custom-header">Custom Header</option>
              </select>
            </div>
            {authType === 'custom-header' && (
              <div>
                <label className="block text-[11px] text-[#A2B5AA] mb-1">
                  Custom Header Name
                </label>
                <input
                  type="text"
                  value={customHeader}
                  onChange={(e) => setCustomHeader(e.target.value)}
                  placeholder="X-MCP-Token"
                  className="w-full px-3 py-2 rounded-xl bg-[#0B1512] border border-[#19352A] font-mono text-[#F4F8F5]"
                />
              </div>
            )}
            {authType !== 'none' && (
              <div>
                <label className="block text-[11px] text-[#A2B5AA] mb-1">Auth Token</label>
                <input
                  type="password"
                  value={authToken}
                  onChange={(e) => setAuthToken(e.target.value)}
                  autoComplete="off"
                  placeholder="Stored encrypted in backend vault"
                  className="w-full px-3 py-2 rounded-xl bg-[#0B1512] border border-[#19352A] font-mono text-[#F4F8F5]"
                />
              </div>
            )}
          </div>
          <div className="flex justify-end gap-2">
            <button
              type="submit"
              disabled={saving}
              className="px-4 py-2 rounded-xl bg-[#16A36A] text-xs font-semibold text-[#F4F8F5] inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              {saving && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              <span>Save MCP Server</span>
            </button>
          </div>
        </form>
      )}

      {servers.length === 0 ? (
        <div className="bg-[#12231D] border border-dashed border-[#19352A] rounded-2xl p-6 text-center text-xs text-[#A2B5AA]">
          No external MCP servers configured yet. Built-in Production Studio AI tools always work without external MCP servers.
        </div>
      ) : (
        <div className="space-y-3">
          {servers.map((srv) => (
            <div
              key={srv.serverId}
              className="bg-[#12231D] border border-[#19352A] rounded-2xl p-4 space-y-3"
            >
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    {srv.connectionStatus === 'connected' ? (
                      <CheckCircle2 className="w-4 h-4 text-[#42D9A0] shrink-0" />
                    ) : srv.connectionStatus === 'error' ? (
                      <XCircle className="w-4 h-4 text-red-400 shrink-0" />
                    ) : (
                      <Plug className="w-4 h-4 text-[#A2B5AA] shrink-0" />
                    )}
                    <span className="text-xs font-bold text-[#F4F8F5]">{srv.name}</span>
                    <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-[#0B1512] text-[#A2B5AA] border border-[#19352A]">
                      {srv.transport}
                    </span>
                  </div>
                  <div className="text-[11px] font-mono text-[#A2B5AA] truncate mt-0.5">
                    {srv.url}
                  </div>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    disabled={testingId === srv.serverId}
                    onClick={() => void handleTestServer(srv)}
                    className="px-2.5 py-1.5 rounded-lg bg-[#16A36A] text-[11px] font-semibold text-[#F4F8F5] inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                  >
                    {testingId === srv.serverId ? (
                      <Loader2 className="w-3 h-3 animate-spin" />
                    ) : (
                      <RefreshCw className="w-3 h-3" />
                    )}
                    <span>Test &amp; Discover Tools</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleToggleEnabled(srv)}
                    className="px-2.5 py-1.5 rounded-lg bg-[#0B1512] border border-[#19352A] text-[11px] text-[#A2B5AA] hover:text-[#F4F8F5] cursor-pointer"
                  >
                    {srv.enabled ? 'Disable' : 'Enable'}
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleDeleteServer(srv)}
                    className="p-1.5 rounded-lg bg-[#0B1512] border border-[#19352A] text-[#A2B5AA] hover:text-red-300 cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>

              {srv.lastError && (
                <div className="text-[11px] text-red-300 bg-red-950/30 border border-red-900/40 rounded-xl px-3 py-2">
                  {srv.lastError}
                </div>
              )}

              {srv.discoveredTools.length > 0 && (
                <div className="border-t border-[#19352A] pt-2.5 space-y-1.5">
                  <div className="text-[11px] font-semibold text-[#A2B5AA]">
                    Discovered MCP Tools ({srv.discoveredTools.length})
                  </div>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                    {srv.discoveredTools.map((tool) => {
                      const perm = srv.toolPermissions[tool.name] || 'allow-approved';
                      return (
                        <div
                          key={tool.name}
                          className="bg-[#0B1512] border border-[#19352A] rounded-xl p-2.5 flex items-center justify-between gap-2 text-xs"
                        >
                          <div className="min-w-0">
                            <div className="font-mono text-[#F4F8F5] truncate">{tool.name}</div>
                            {tool.description && (
                              <div className="text-[10px] text-[#A2B5AA] line-clamp-2">
                                {tool.description}
                              </div>
                            )}
                          </div>
                          <select
                            value={perm}
                            onChange={(e) =>
                              void handleSetToolPerm(
                                srv.serverId,
                                tool.name,
                                e.target.value as DevPermissionLevel
                              )
                            }
                            className="px-2 py-1 rounded-lg bg-[#12231D] border border-[#19352A] text-[11px] text-[#F4F8F5] shrink-0"
                          >
                            <option value="ask-before-changes">Ask First</option>
                            <option value="allow-approved">Allow</option>
                            <option value="restricted">Restricted</option>
                          </select>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

interface PermissionsPanelProps {
  permissions: DevToolPermissionRule[];
  settings: DevModeSettings;
  onRefreshState: () => Promise<void>;
  onNotify: (type: 'ok' | 'error', text: string) => void;
}

export const DevToolPermissionsPanel: React.FC<PermissionsPanelProps> = ({
  permissions,
  settings,
  onRefreshState,
  onNotify
}) => {
  const [applyingPreset, setApplyingPreset] = useState(false);

  const handleChangePerm = async (tool: DevToolName, level: DevPermissionLevel) => {
    try {
      await fetchApiJson('/api/production-studio/dev/permissions', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ updates: [{ tool, level }] })
      });
      await onRefreshState();
    } catch (err: any) {
      onNotify('error', err?.message || 'Failed to update permission rule.');
    }
  };

  const handleApplyTierPreset = async (mode: 'autonomous-l2' | 'ask-l2') => {
    setApplyingPreset(true);
    try {
      const updates = permissions.map((r) => {
        if (r.tier === 'level1-read-inspect') {
          return { tool: r.tool, level: 'allow-approved' as DevPermissionLevel };
        }
        return {
          tool: r.tool,
          level: (mode === 'autonomous-l2'
            ? 'allow-approved'
            : 'ask-before-changes') as DevPermissionLevel
        };
      });
      await fetchApiJson('/api/production-studio/dev/permissions', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ updates })
      });
      await fetchApiJson('/api/production-studio/dev/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirmDestructiveActions: mode !== 'autonomous-l2' })
      });
      await onRefreshState();
      onNotify(
        'ok',
        mode === 'autonomous-l2'
          ? 'Full Autonomous Mode enabled: All agent & video production tools execute directly without asking for permission.'
          : 'Approval Mode enabled: Level 1 read tools run automatically; write & destructive changes queue for user approval.'
      );
    } catch (err: any) {
      onNotify('error', err?.message || 'Could not apply permission preset.');
    } finally {
      setApplyingPreset(false);
    }
  };

  const handleToggleDestructiveConfirm = async (checked: boolean) => {
    try {
      await fetchApiJson('/api/production-studio/dev/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirmDestructiveActions: checked })
      });
      await onRefreshState();
    } catch (err: any) {
      onNotify('error', err?.message || 'Failed to update confirmation preference.');
    }
  };

  const tierGroups: Array<{
    tier: 'level1-read-inspect' | 'level2-modify-execute' | 'level3-sensitive';
    title: string;
    badge: string;
    subtitle: string;
    rules: DevToolPermissionRule[];
  }> = [
    {
      tier: 'level1-read-inspect',
      title: 'Level 1 — Read & Inspect (Default Allowed)',
      badge: 'LEVEL 1 · SAFE READ',
      subtitle:
        'Repository Read, Workspace Filesystem Read, Uploaded Media & Error Log Inspection, and Hybrid Worker Status.',
      rules: permissions.filter((r) => r.tier === 'level1-read-inspect' || (!r.tier && r.category === 'read'))
    },
    {
      tier: 'level2-modify-execute',
      title: 'Level 2 — Modify & Execute (Approval or Autonomous)',
      badge: 'LEVEL 2 · WRITE & RUN',
      subtitle:
        'Workspace File Create/Write, Restricted Sandbox Terminal Command Execution, Build, Test, Studio Scene/Code Edits, and External MCP Calls.',
      rules: permissions.filter(
        (r) => r.tier === 'level2-modify-execute' || (!r.tier && (r.category === 'write' || r.category === 'external'))
      )
    },
    {
      tier: 'level3-sensitive',
      title: 'Level 3 — Scene/Layer Removal & System Operations',
      badge: 'LEVEL 3 · AUTONOMOUS',
      subtitle:
        'Scene/Layer Deletion and System Operations. Auto-backup snapshots are created before changes; you can switch any tool back to Ask Before Changes anytime.',
      rules: permissions.filter((r) => r.tier === 'level3-sensitive' || (!r.tier && r.category === 'destructive'))
    }
  ];

  return (
    <div className="space-y-4">
      <div className="bg-[#12231D] border border-[#19352A] rounded-2xl p-4 space-y-3">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-bold text-[#F4F8F5] flex items-center gap-2">
              <Shield className="w-4 h-4 text-[#42D9A0]" />
              <span>Agent Tool Permission Policy (Full Autonomous Default)</span>
            </h3>
            <p className="text-xs text-[#A2B5AA] mt-0.5">
              All video production and workspace tools are enabled for autonomous execution by default. Secrets, .env files, and path traversal remain unconditionally blocked.
            </p>
          </div>
          <label className="inline-flex items-center gap-2 text-xs text-[#F4F8F5] cursor-pointer shrink-0 bg-[#0B1512] border border-[#19352A] px-3 py-2 rounded-xl">
            <input
              type="checkbox"
              checked={settings.confirmDestructiveActions}
              onChange={(e) => void handleToggleDestructiveConfirm(e.target.checked)}
              className="accent-[#16A36A]"
            />
            <span>Enforce Destructive Confirmation</span>
          </label>
        </div>

        <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-[#19352A]">
          <span className="text-[11px] font-semibold text-[#A2B5AA]">Quick Mode Presets:</span>
          <button
            type="button"
            disabled={applyingPreset}
            onClick={() => void handleApplyTierPreset('autonomous-l2')}
            className="px-3 py-1.5 rounded-xl bg-[#16A36A] hover:bg-[#16A36A]/90 text-xs font-semibold text-[#F4F8F5] cursor-pointer disabled:opacity-50"
          >
            Full Autonomous Mode (Grant All Permissions · No Prompts)
          </button>
          <button
            type="button"
            disabled={applyingPreset}
            onClick={() => void handleApplyTierPreset('ask-l2')}
            className="px-3 py-1.5 rounded-xl bg-[#0B1512] hover:bg-[#19352A] border border-[#19352A] text-xs font-semibold text-[#F4F8F5] cursor-pointer disabled:opacity-50"
          >
            Manual Approval Mode (Ask Before Changes)
          </button>
        </div>
      </div>

      {tierGroups.map((group) => (
        <div
          key={group.tier}
          className="bg-[#12231D] border border-[#19352A] rounded-2xl p-4 space-y-3"
        >
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-[#19352A] pb-2.5">
            <div>
              <div className="flex items-center gap-2">
                <span className="text-xs font-bold text-[#F4F8F5]">{group.title}</span>
                <span
                  className={`text-[10px] font-mono px-2 py-0.5 rounded border ${
                    group.tier === 'level3-sensitive'
                      ? 'bg-amber-950/40 border-amber-600/50 text-amber-300'
                      : group.tier === 'level2-modify-execute'
                        ? 'bg-[#0B1512] border-[#42D9A0]/50 text-[#42D9A0]'
                        : 'bg-[#0B1512] border-[#19352A] text-[#A2B5AA]'
                  }`}
                >
                  {group.badge}
                </span>
              </div>
              <p className="text-[11px] text-[#A2B5AA] mt-0.5">{group.subtitle}</p>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
            {group.rules.map((rule) => {
              const isLevel3 = group.tier === 'level3-sensitive' || rule.tier === 'level3-sensitive';
              return (
                <div
                  key={rule.tool}
                  className="bg-[#0B1512] border border-[#19352A] rounded-xl p-3.5 flex items-center justify-between gap-3 text-xs"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="font-semibold text-[#F4F8F5]">{rule.label}</span>
                      {isLevel3 && (
                        <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                      )}
                    </div>
                    <div className="text-[11px] text-[#A2B5AA] mt-0.5">{rule.description}</div>
                    <div className="text-[10px] font-mono text-[#42D9A0]/80 mt-0.5">
                      {rule.tool}
                    </div>
                  </div>
                  <select
                    value={rule.level}
                    onChange={(e) =>
                      void handleChangePerm(rule.tool, e.target.value as DevPermissionLevel)
                    }
                    className="px-2.5 py-1.5 rounded-lg bg-[#12231D] border border-[#19352A] text-xs text-[#F4F8F5] shrink-0"
                  >
                    <option value="read-only">Read-Only</option>
                    <option value="ask-before-changes">Ask Before Changes</option>
                    <option value="allow-approved">Allow Approved</option>
                    <option value="restricted">Restricted</option>
                  </select>
                </div>
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );
};

interface UsageDiagnosticsProps {
  usage: DevUsageStats;
  toolHistory: DevToolExecutionRecord[];
  diagnostics: DevDiagnosticLogEntry[];
  onRefreshState: () => Promise<void>;
  onNotify: (type: 'ok' | 'error', text: string) => void;
}

export const DevUsageDiagnosticsPanel: React.FC<UsageDiagnosticsProps> = ({
  usage,
  toolHistory,
  diagnostics,
  onRefreshState,
  onNotify
}) => {
  const handleClearLogs = async () => {
    try {
      await fetchApiJson('/api/production-studio/dev/diagnostics', { method: 'DELETE' });
      await onRefreshState();
      onNotify('ok', 'Diagnostic logs cleared.');
    } catch (err: any) {
      onNotify('error', err?.message || 'Could not clear diagnostic logs.');
    }
  };

  return (
    <div className="space-y-4">
      {/* Usage Metric Cards */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="bg-[#12231D] border border-[#19352A] rounded-2xl p-3.5">
          <div className="text-[11px] text-[#A2B5AA]">Total AI Requests</div>
          <div className="text-xl font-bold font-mono tabular-nums text-[#F4F8F5] mt-1">
            {usage.totalRequests}
          </div>
          <div className="text-[10px] text-[#42D9A0] mt-0.5 font-mono">
            {usage.successfulRequests} ok · {usage.failedRequests} failed
          </div>
        </div>
        <div className="bg-[#12231D] border border-[#19352A] rounded-2xl p-3.5">
          <div className="text-[11px] text-[#A2B5AA]">Prompt Tokens</div>
          <div className="text-xl font-bold font-mono tabular-nums text-[#F4F8F5] mt-1">
            {usage.promptTokens.toLocaleString()}
          </div>
          <div className="text-[10px] text-[#A2B5AA] mt-0.5">Reported by providers</div>
        </div>
        <div className="bg-[#12231D] border border-[#19352A] rounded-2xl p-3.5">
          <div className="text-[11px] text-[#A2B5AA]">Completion Tokens</div>
          <div className="text-xl font-bold font-mono tabular-nums text-[#F4F8F5] mt-1">
            {usage.completionTokens.toLocaleString()}
          </div>
          <div className="text-[10px] text-[#A2B5AA] mt-0.5">Reported by providers</div>
        </div>
        <div className="bg-[#12231D] border border-[#19352A] rounded-2xl p-3.5">
          <div className="text-[11px] text-[#A2B5AA]">Total Tokens</div>
          <div className="text-xl font-bold font-mono tabular-nums text-[#42D9A0] mt-1">
            {usage.totalTokens.toLocaleString()}
          </div>
          <div className="text-[10px] text-[#A2B5AA] mt-0.5">Combined session ledger</div>
        </div>
      </div>

      {/* Per-Provider Breakdown */}
      {Object.keys(usage.byProvider).length > 0 && (
        <div className="bg-[#12231D] border border-[#19352A] rounded-2xl p-4 space-y-2.5">
          <h4 className="text-xs font-bold text-[#F4F8F5] flex items-center gap-2">
            <Activity className="w-4 h-4 text-[#42D9A0]" />
            <span>Usage By Provider</span>
          </h4>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2 text-xs">
            {Object.entries(usage.byProvider).map(([pid, stats]) => (
              <div
                key={pid}
                className="bg-[#0B1512] border border-[#19352A] rounded-xl p-3 space-y-1"
              >
                <div className="font-semibold text-[#F4F8F5]">{stats.providerName}</div>
                <div className="text-[11px] font-mono text-[#A2B5AA]">
                  Today: {stats.todayRequests} reqs · Total: {stats.requests} reqs
                </div>
                <div className="text-[11px] font-mono text-[#42D9A0]">
                  {stats.totalTokens.toLocaleString()} tokens
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Tool Execution History */}
      <div className="bg-[#12231D] border border-[#19352A] rounded-2xl p-4 space-y-2.5">
        <h4 className="text-xs font-bold text-[#F4F8F5] flex items-center gap-2">
          <Wrench className="w-4 h-4 text-[#42D9A0]" />
          <span>Recent Tool Executions ({toolHistory.length})</span>
        </h4>
        {toolHistory.length === 0 ? (
          <div className="text-xs text-[#A2B5AA] py-3">No tool executions recorded yet.</div>
        ) : (
          <div className="max-h-56 overflow-y-auto divide-y divide-[#19352A] border border-[#19352A] rounded-xl bg-[#0B1512] text-xs">
            {toolHistory.slice(0, 30).map((item) => (
              <div key={item.executionId} className="px-3 py-2 flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="font-mono text-[#F4F8F5] flex items-center gap-2">
                    <span>{item.toolName}</span>
                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-[#19352A] text-[#42D9A0]">
                      {item.status}
                    </span>
                  </div>
                  <div className="text-[11px] text-[#A2B5AA] break-words mt-0.5">
                    {item.summary}
                  </div>
                </div>
                <span className="text-[10px] font-mono text-[#A2B5AA] shrink-0">
                  {item.durationMs}ms
                </span>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Sanitized Developer Logs */}
      <div className="bg-[#12231D] border border-[#19352A] rounded-2xl p-4 space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <h4 className="text-xs font-bold text-[#F4F8F5] flex items-center gap-2">
            <Terminal className="w-4 h-4 text-[#42D9A0]" />
            <span>Developer Logs &amp; Error Diagnostics (Secrets Redacted)</span>
          </h4>
          {diagnostics.length > 0 && (
            <button
              type="button"
              onClick={() => void handleClearLogs()}
              className="px-2.5 py-1 rounded-lg bg-[#0B1512] border border-[#19352A] text-[11px] text-[#A2B5AA] hover:text-[#F4F8F5] cursor-pointer"
            >
              Clear Logs
            </button>
          )}
        </div>
        {diagnostics.length === 0 ? (
          <div className="text-xs text-[#A2B5AA] py-3">No diagnostic events logged.</div>
        ) : (
          <div className="max-h-60 overflow-y-auto divide-y divide-[#19352A] border border-[#19352A] rounded-xl bg-[#0B1512] text-xs font-mono">
            {diagnostics.slice(0, 50).map((log) => (
              <div key={log.logId} className="px-3 py-2 space-y-0.5">
                <div className="flex items-center justify-between gap-2">
                  <span
                    className={
                      log.level === 'error'
                        ? 'text-red-300'
                        : log.level === 'warn'
                          ? 'text-amber-300'
                          : 'text-[#42D9A0]'
                    }
                  >
                    [{log.category.toUpperCase()}] {log.message}
                  </span>
                  <span className="text-[10px] text-[#A2B5AA] shrink-0">
                    {new Date(log.timestamp).toLocaleTimeString()}
                  </span>
                </div>
                {log.detail && (
                  <div className="text-[10px] text-[#A2B5AA] break-all">{log.detail}</div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};
