import React, { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  Bot,
  Cpu,
  KeyRound,
  Loader2,
  Plug,
  Shield,
  Terminal
} from 'lucide-react';
import type { DevDeveloperState } from '../../types/productionDevMode';
import type { ProductionProject } from '../../types/productionStudio';
import { fetchApiJson } from '../../utils/apiClient';
import { DevAgentWorkspacePanel } from './DevAgentWorkspacePanel';
import {
  DevMcpServersPanel,
  DevToolPermissionsPanel,
  DevUsageDiagnosticsPanel
} from './DevMcpPermissionsPanels';
import { DevProvidersPanel } from './DevProvidersPanel';
import { UsageReliabilityPanel } from '../phase6/UsageReliabilityPanel';

interface DeveloperModeWorkspaceProps {
  activeProject: ProductionProject | null;
  onProjectUpdated: (project: ProductionProject) => Promise<void>;
  onRestoreVersion: (versionId: string) => Promise<void>;
  onNotify: (type: 'ok' | 'error', text: string) => void;
}

type DevSubTab = 'agent' | 'providers' | 'mcp' | 'permissions' | 'diagnostics';

export const DeveloperModeWorkspace: React.FC<DeveloperModeWorkspaceProps> = ({
  activeProject,
  onProjectUpdated,
  onRestoreVersion,
  onNotify
}) => {
  const [devState, setDevState] = useState<DevDeveloperState | null>(null);
  const [loading, setLoading] = useState(true);
  const [activeTab, setActiveTab] = useState<DevSubTab>('agent');

  const refreshState = useCallback(async () => {
    try {
      const res = await fetchApiJson<{ state: DevDeveloperState }>(
        '/api/production-studio/dev/state'
      );
      setDevState(res.state);
    } catch (err: any) {
      onNotify('error', err?.message || 'Could not load Developer Mode workspace.');
    } finally {
      setLoading(false);
    }
  }, [onNotify]);

  useEffect(() => {
    void refreshState();
  }, [refreshState]);

  const handleToggleMasterEnabled = async () => {
    if (!devState) return;
    try {
      await fetchApiJson('/api/production-studio/dev/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: !devState.settings.enabled })
      });
      await refreshState();
      onNotify(
        'ok',
        !devState.settings.enabled
          ? 'Claude Desktop-Style Developer Mode enabled.'
          : 'Developer Mode paused.'
      );
    } catch (err: any) {
      onNotify('error', err?.message || 'Failed to toggle Developer Mode.');
    }
  };

  if (loading || !devState) {
    return (
      <div className="bg-[#12231D] border border-[#19352A] rounded-2xl p-8 flex items-center justify-center gap-2 text-xs text-[#A2B5AA]">
        <Loader2 className="w-4 h-4 animate-spin text-[#42D9A0]" />
        <span>Loading Claude Desktop-Style Developer Mode...</span>
      </div>
    );
  }

  const connectedProviders = devState.providers.filter(
    (p) => p.enabled && p.connectionStatus === 'connected'
  ).length;
  const authorizedModelsCount = devState.providers.reduce(
    (sum, p) => sum + p.discoveredModels.length + p.manualModels.length,
    0
  );
  const connectedMcpCount = devState.mcpServers.filter(
    (m) => m.enabled && m.connectionStatus === 'connected'
  ).length;

  const SUB_TABS: Array<{
    id: DevSubTab;
    label: string;
    icon: React.ComponentType<{ className?: string }>;
  }> = [
    { id: 'agent', label: 'AI Agent Workspace', icon: Bot },
    { id: 'providers', label: 'Providers & Models', icon: KeyRound },
    { id: 'mcp', label: 'MCP Servers', icon: Plug },
    { id: 'permissions', label: 'Tool Permissions', icon: Shield },
    { id: 'diagnostics', label: 'Usage & Diagnostics', icon: Activity }
  ];

  return (
    <div className="space-y-4">
      {/* Developer Dashboard Header */}
      <div className="bg-[#12231D] border border-[#19352A] rounded-2xl p-4 space-y-3">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-bold text-[#F4F8F5] flex items-center gap-2">
              <Terminal className="w-4 h-4 text-[#42D9A0]" />
              <span>Developer Mode — Universal AI &amp; MCP Workspace</span>
            </h2>
            <p className="text-xs text-[#A2B5AA] mt-0.5">
              Connect LLMsRelay or custom AI providers, inspect authorized models, connect MCP tools, and edit your Production Studio project through gated AI change proposals.
            </p>
          </div>

          <button
            type="button"
            onClick={() => void handleToggleMasterEnabled()}
            className={`px-3.5 py-2 rounded-xl text-xs font-semibold border transition cursor-pointer shrink-0 ${
              devState.settings.enabled
                ? 'bg-[#16A36A] border-[#42D9A0]/50 text-[#F4F8F5]'
                : 'bg-[#0B1512] border-amber-500/40 text-amber-300'
            }`}
          >
            {devState.settings.enabled ? 'Developer Mode: Enabled' : 'Developer Mode: Disabled'}
          </button>
        </div>

        {/* Metrics Strip */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
          <div className="bg-[#0B1512] border border-[#19352A] rounded-xl px-3 py-2 flex items-center justify-between">
            <span className="text-[#A2B5AA]">Providers</span>
            <span className="font-mono font-bold text-[#F4F8F5]">
              {connectedProviders}/{devState.providers.length}
            </span>
          </div>
          <div className="bg-[#0B1512] border border-[#19352A] rounded-xl px-3 py-2 flex items-center justify-between">
            <span className="text-[#A2B5AA]">Models</span>
            <span className="font-mono font-bold text-[#42D9A0]">{authorizedModelsCount}</span>
          </div>
          <div className="bg-[#0B1512] border border-[#19352A] rounded-xl px-3 py-2 flex items-center justify-between">
            <span className="text-[#A2B5AA]">MCP Servers</span>
            <span className="font-mono font-bold text-[#F4F8F5]">
              {connectedMcpCount}/{devState.mcpServers.length}
            </span>
          </div>
          <div className="bg-[#0B1512] border border-[#19352A] rounded-xl px-3 py-2 flex items-center justify-between">
            <span className="text-[#A2B5AA]">Key Vault</span>
            <span className="font-mono font-semibold text-[#42D9A0] flex items-center gap-1">
              <Cpu className="w-3 h-3" />
              <span>AES-256</span>
            </span>
          </div>
        </div>

        {/* Sub-Tab Bar */}
        <div className="flex flex-wrap gap-1.5 pt-1 border-t border-[#19352A]">
          {SUB_TABS.map((tab) => {
            const Icon = tab.icon;
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveTab(tab.id)}
                className={`px-3 py-1.5 rounded-xl text-xs font-medium inline-flex items-center gap-1.5 transition cursor-pointer ${
                  active
                    ? 'bg-[#19352A] text-[#F4F8F5] border border-[#42D9A0]/50'
                    : 'bg-[#0B1512] text-[#A2B5AA] border border-[#19352A] hover:text-[#F4F8F5]'
                }`}
              >
                <Icon className="w-3.5 h-3.5 text-[#42D9A0]" />
                <span>{tab.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Active Sub-View */}
      {!devState.settings.enabled && (
        <div className="bg-amber-950/30 border border-amber-600/40 rounded-2xl p-3 text-xs text-amber-200">
          Developer Mode is currently paused. Enable Developer Mode above to run AI Agent turns; your encrypted provider configurations and permissions remain saved safely.
        </div>
      )}

      {activeTab === 'agent' && (
        <DevAgentWorkspacePanel
          activeProject={activeProject}
          settings={devState.settings}
          providers={devState.providers}
          conversations={devState.conversations}
          onRefreshState={refreshState}
          onProjectUpdated={onProjectUpdated}
          onRestoreVersion={onRestoreVersion}
          onNotify={onNotify}
          onGoToProviders={() => setActiveTab('providers')}
        />
      )}

      {activeTab === 'providers' && (
        <DevProvidersPanel
          isOwner={Boolean(devState.isOwner || devState.settings.isAdminUnlimited)}
          providers={devState.providers}
          taskRouting={devState.taskRouting}
          onRefreshState={refreshState}
          onNotify={onNotify}
        />
      )}

      {activeTab === 'mcp' && (
        <DevMcpServersPanel
          servers={devState.mcpServers}
          onRefreshState={refreshState}
          onNotify={onNotify}
        />
      )}

      {activeTab === 'permissions' && (
        <DevToolPermissionsPanel
          permissions={devState.permissions}
          settings={devState.settings}
          onRefreshState={refreshState}
          onNotify={onNotify}
        />
      )}

      {activeTab === 'diagnostics' && (
        <div className="space-y-4">
          <UsageReliabilityPanel
            devUsage={devState.usage}
            onNotify={onNotify}
            onRefreshDevState={refreshState}
          />
          <DevUsageDiagnosticsPanel
            usage={devState.usage}
            toolHistory={devState.toolHistory}
            diagnostics={devState.diagnostics}
            onRefreshState={refreshState}
            onNotify={onNotify}
          />
        </div>
      )}
    </div>
  );
};
