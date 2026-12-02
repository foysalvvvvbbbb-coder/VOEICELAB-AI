import type {
  ProductionAiRevision,
  ProductionAiRevisionPatch,
  ProductionCodeValidationReport
} from './productionStudio.ts';

export type DevProviderKind =
  | 'llmsrelay'
  | 'openai-compatible'
  | 'anthropic-compatible'
  | 'google-gemini'
  | 'custom';

export type DevApiProtocol =
  | 'auto'
  | 'openai-chat'
  | 'openai-responses'
  | 'anthropic-messages'
  | 'gemini-generate';

export type DevAuthMethod =
  | 'bearer'
  | 'x-api-key'
  | 'x-goog-api-key'
  | 'custom-header';

export interface DevModelCapabilities {
  chat?: boolean;
  streaming?: boolean;
  tools?: boolean;
  vision?: boolean;
  jsonMode?: boolean;
}

export interface DevDiscoveredModel {
  id: string;
  displayName: string;
  ownedBy?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  capabilities?: DevModelCapabilities;
  source: 'discovered' | 'manual';
  protocolOverride?: Exclude<DevApiProtocol, 'auto'>;
  discoveredAt: string;
}

export interface DevProviderPublicSummary {
  providerId: string;
  name: string;
  kind: DevProviderKind;
  protocol: DevApiProtocol;
  authMethod: DevAuthMethod;
  customAuthHeaderName?: string;
  baseUrl: string;
  organizationId?: string;
  projectId?: string;
  customHeadersKeys: string[]; // Only header names, NEVER values
  hasApiKey: boolean;
  maskedKeyHint: string;
  enabled: boolean;
  isDefault: boolean;
  defaultModelId: string | null;
  discoveredModels: DevDiscoveredModel[];
  manualModels: DevDiscoveredModel[];
  dailyRequestLimit?: number;
  connectionStatus: 'untested' | 'connected' | 'error' | 'auth-error' | 'rate-limited';
  lastTestedAt: string | null;
  lastError: string | null;
  lastLatencyMs: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface DevProviderCreateInput {
  name: string;
  kind: DevProviderKind;
  protocol: DevApiProtocol;
  authMethod: DevAuthMethod;
  customAuthHeaderName?: string;
  baseUrl: string;
  apiKey: string;
  organizationId?: string;
  projectId?: string;
  customHeaders?: Record<string, string>;
  enabled?: boolean;
  isDefault?: boolean;
  defaultModelId?: string;
  dailyRequestLimit?: number;
}

export interface DevProviderUpdateInput {
  name?: string;
  kind?: DevProviderKind;
  protocol?: DevApiProtocol;
  authMethod?: DevAuthMethod;
  customAuthHeaderName?: string;
  baseUrl?: string;
  apiKey?: string; // If omitted or empty, existing encrypted key is retained
  organizationId?: string;
  projectId?: string;
  customHeaders?: Record<string, string>;
  enabled?: boolean;
  isDefault?: boolean;
  defaultModelId?: string | null;
  dailyRequestLimit?: number | null;
}

export type DevTaskType =
  | 'planning'
  | 'code-generation'
  | 'scene-creation'
  | 'error-analysis';

export interface DevTaskRouteTarget {
  providerId: string | null;
  modelId: string | null;
}

export interface DevTaskRoutingConfig {
  autoRoutingEnabled: boolean; // Disabled by default per user control rules
  routes: Record<DevTaskType, DevTaskRouteTarget>;
}

export type DevToolName =
  | 'read_project'
  | 'read_assets'
  | 'read_source_code'
  | 'read_github_repo'
  | 'analyze_uploaded_files'
  | 'read_workspace_filesystem'
  | 'inspect_hybrid_workers'
  | 'write_workspace_filesystem'
  | 'execute_terminal_sandbox'
  | 'sensitive_system_operations'
  | 'create_scene'
  | 'edit_scene'
  | 'delete_scene'
  | 'create_layer'
  | 'edit_layer'
  | 'delete_layer'
  | 'modify_timeline'
  | 'edit_keyframes'
  | 'import_assets'
  | 'modify_subtitles'
  | 'modify_render_settings'
  | 'export_video'
  | 'access_external_mcp'
  | 'use_voice_studio_tts'
  | 'use_voice_cloning_authorized'
  | 'use_subtitle_srt_studio'
  | 'use_sound_music_studio'
  | 'use_asset_library'
  | 'use_pronunciation_lexicon'
  | 'render_and_validate_video'
  | 'manage_provider_credentials'
  | 'delete_shared_library_assets'
  | 'external_publish_deploy';

export type DevPermissionLevel =
  | 'read-only'
  | 'ask-before-changes'
  | 'allow-approved'
  | 'restricted';

export type DevPermissionTier =
  | 'level1-read-inspect'
  | 'level2-modify-execute'
  | 'level3-sensitive';

export interface DevToolPermissionRule {
  tool: DevToolName;
  label: string;
  description: string;
  category: 'read' | 'write' | 'destructive' | 'external';
  tier: DevPermissionTier;
  level: DevPermissionLevel;
  requiresConfirmationWhenDestructive: boolean;
}

export interface DevPendingToolApproval {
  approvalId: string;
  conversationId: string;
  projectId: string | null;
  toolName: string;
  permissionTool: DevToolName;
  tier: DevPermissionTier;
  summary: string;
  args: Record<string, unknown>;
  diffPreview?: string;
  status: 'pending' | 'approved-executed' | 'rejected' | 'execution-error';
  resultSummary?: string;
  resultPayload?: Record<string, unknown>;
  createdAt: string;
  decidedAt?: string | null;
}

export type DevMcpTransport = 'streamable-http' | 'http-sse';

export interface DevMcpToolDescriptor {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface DevMcpServerSummary {
  serverId: string;
  name: string;
  url: string;
  transport: DevMcpTransport;
  authType: 'none' | 'bearer' | 'custom-header';
  customAuthHeaderName?: string;
  hasAuthToken: boolean;
  maskedTokenHint: string;
  enabled: boolean;
  connectionStatus: 'untested' | 'connected' | 'error';
  lastTestedAt: string | null;
  lastError: string | null;
  serverInfo?: {
    name?: string;
    version?: string;
    protocolVersion?: string;
  };
  discoveredTools: DevMcpToolDescriptor[];
  toolPermissions: Record<string, DevPermissionLevel>;
  createdAt: string;
  updatedAt: string;
}

export interface DevMcpServerCreateInput {
  name: string;
  url: string;
  transport: DevMcpTransport;
  authType: 'none' | 'bearer' | 'custom-header';
  customAuthHeaderName?: string;
  authToken?: string;
  enabled?: boolean;
}

export interface DevMcpServerUpdateInput {
  name?: string;
  url?: string;
  transport?: DevMcpTransport;
  authType?: 'none' | 'bearer' | 'custom-header';
  customAuthHeaderName?: string;
  authToken?: string;
  enabled?: boolean;
}

export interface DevToolExecutionRecord {
  executionId: string;
  conversationId: string;
  projectId: string | null;
  toolName: string;
  source: 'studio' | 'mcp';
  mcpServerId?: string;
  status: 'executed' | 'proposed' | 'blocked' | 'requires-confirmation' | 'error';
  summary: string;
  argsPreview?: Record<string, unknown>;
  resultPreview?: Record<string, unknown>;
  revisionId?: string;
  requiresDestructiveConfirmation?: boolean;
  validationReport?: ProductionCodeValidationReport;
  durationMs: number;
  createdAt: string;
}

export interface DevAgentContextOptions {
  focusSceneId?: string | null;
  includeCodeSummary: boolean;
  includeFullCodeFiles: boolean;
  includeAssets: boolean;
  includeSubtitles: boolean;
  includeRenderConfig: boolean;
  changedSinceVersion?: number | null;
}

export interface DevAgentContextSummary {
  projectId: string | null;
  projectName: string | null;
  currentVersionNumber: number | null;
  estimatedChars: number;
  estimatedTokensApprox: number;
  includedSlices: string[];
  contextHash?: string;
  deltaMode?: 'full' | 'incremental-delta' | 'unchanged-skip';
  changedSlices?: string[];
  baselineFullChars?: number;
  savedChars?: number;
  savedTokensApprox?: number;
  compressionRatioPct?: number;
}

export type DevUploadedFileCategory =
  | 'image'
  | 'document'
  | 'code'
  | 'archive'
  | 'audio'
  | 'video'
  | 'log';

export interface DevUploadedAttachmentSummary {
  uploadId: string;
  conversationId: string | null;
  originalName: string;
  safeName: string;
  extension: string;
  mimeType: string;
  category: DevUploadedFileCategory;
  sizeBytes: number;
  sha256: string;
  status: 'ready' | 'error';
  analysisSummary?: string;
  metadata?: Record<string, unknown>;
  storageBackend: 'local-persistent' | 'local-with-personal-cloud';
  previewUrl?: string;
  createdAt: string;
}

export interface DevAgentMessage {
  messageId: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  attachments?: DevUploadedAttachmentSummary[];
  providerId?: string;
  providerName?: string;
  modelId?: string;
  taskType?: DevTaskType;
  usage?: {
    promptTokens?: number;
    completionTokens?: number;
    totalTokens?: number;
    tokensSavedApprox?: number;
    deltaMode?: 'full' | 'incremental-delta' | 'unchanged-skip';
    estimatedCostUsd?: number | null;
  };
  toolExecutions?: DevToolExecutionRecord[];
  pendingToolApprovals?: DevPendingToolApproval[];
  proposedRevisions?: Array<{
    projectId: string;
    revision: ProductionAiRevision;
    requiresDestructiveConfirmation?: boolean;
  }>;
  generatedCodeBlocks?: Array<{
    language: string;
    filename?: string;
    code: string;
  }>;
  error?: string;
  aborted?: boolean;
  createdAt: string;
}

export interface DevAgentConversation {
  conversationId: string;
  title: string;
  projectId: string | null;
  providerId: string | null;
  modelId: string | null;
  taskType: DevTaskType;
  lastSentProjectVersion?: number | null;
  lastSentContextHash?: string | null;
  lastSentSceneHashes?: Record<string, string>;
  lastSentCodeHashes?: {
    react?: string;
    html?: string;
    css?: string;
    js?: string;
    subtitles?: string;
    renderConfig?: string;
  };
  messages: DevAgentMessage[];
  createdAt: string;
  updatedAt: string;
}

export interface DevDiagnosticLogEntry {
  logId: string;
  timestamp: string;
  level: 'info' | 'warn' | 'error';
  category: 'provider' | 'models' | 'agent' | 'tool' | 'mcp' | 'security';
  providerId?: string;
  mcpServerId?: string;
  message: string;
  detail?: string;
}

export interface DevUsageRequestHistoryItem {
  requestId: string;
  timestamp: string;
  providerId: string;
  providerName: string;
  modelId: string;
  taskType: DevTaskType;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  tokensSavedApprox: number;
  estimatedCostUsd: number;
  deltaMode: 'full' | 'incremental-delta' | 'unchanged-skip';
  success: boolean;
}

export interface DevUsageStats {
  totalRequests: number;
  successfulRequests: number;
  failedRequests: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  tokensSavedApprox?: number;
  estimatedCostUsd?: number;
  todayDateKey?: string;
  todayTokens?: number;
  requestHistory?: DevUsageRequestHistoryItem[];
  byProvider: Record<
    string,
    {
      providerName: string;
      requests: number;
      todayRequests: number;
      todayDateKey: string;
      promptTokens: number;
      completionTokens: number;
      totalTokens: number;
      lastUsedAt: string | null;
    }
  >;
}

export interface DevModeSettings {
  enabled: boolean;
  confirmDestructiveActions: boolean;
  warnOnLargeContextChars: number;
  defaultMaxAgentSteps: number;
  enablePaidCostEstimation?: boolean;
  dailyTokenWarningLimit?: number;
  dailyTokenHardLimit?: number;
  isAdminUnlimited?: boolean;
}

export interface DevDeveloperState {
  isOwner?: boolean;
  settings: DevModeSettings;
  providers: DevProviderPublicSummary[];
  taskRouting: DevTaskRoutingConfig;
  permissions: DevToolPermissionRule[];
  mcpServers: DevMcpServerSummary[];
  usage: DevUsageStats;
  toolHistory: DevToolExecutionRecord[];
  toolApprovals?: DevPendingToolApproval[];
  diagnostics: DevDiagnosticLogEntry[];
  conversations: DevAgentConversation[];
}

export interface DevProposalConfirmationPayload {
  confirmDestructive?: boolean;
}

export type DevRevisionProposalInput = {
  sourceLabel: string;
  patch: ProductionAiRevisionPatch;
};
