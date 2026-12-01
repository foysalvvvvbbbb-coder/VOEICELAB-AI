import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type {
  DevAgentConversation,
  DevAgentMessage,
  DevDeveloperState,
  DevDiagnosticLogEntry,
  DevDiscoveredModel,
  DevMcpServerCreateInput,
  DevMcpServerSummary,
  DevMcpServerUpdateInput,
  DevMcpToolDescriptor,
  DevModeSettings,
  DevPermissionLevel,
  DevProviderCreateInput,
  DevProviderPublicSummary,
  DevProviderUpdateInput,
  DevTaskRoutingConfig,
  DevToolExecutionRecord,
  DevToolName,
  DevToolPermissionRule,
  DevUsageStats
} from '../../types/productionDevMode.ts';
import type { CallerActorContext } from '../externalStudioStore.ts';
import {
  decryptDevSecretPayload,
  type EncryptedEnvelope,
  encryptDevSecretPayload,
  getDevModeRootDir,
  maskSecretValue,
  normalizeBaseUrl,
  scrubSecretsFromText,
  validateOutboundEndpointUrl
} from './devSecretStore.ts';

const SAFE_ID_REGEX = /^[a-zA-Z0-9._-]+$/;

export class DevModeStoreError extends Error {
  statusCode: number;
  code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface DecryptedProviderCredentials {
  apiKey: string;
  customHeaders: Record<string, string>;
}

interface StoredProviderRecord {
  providerId: string;
  name: string;
  kind: DevProviderCreateInput['kind'];
  protocol: DevProviderCreateInput['protocol'];
  authMethod: DevProviderCreateInput['authMethod'];
  customAuthHeaderName?: string;
  baseUrl: string;
  organizationId?: string;
  projectId?: string;
  customHeadersKeys: string[];
  maskedKeyHint: string;
  encryptedCredentials: EncryptedEnvelope;
  enabled: boolean;
  isDefault: boolean;
  defaultModelId: string | null;
  discoveredModels: DevDiscoveredModel[];
  manualModels: DevDiscoveredModel[];
  dailyRequestLimit?: number;
  connectionStatus: DevProviderPublicSummary['connectionStatus'];
  lastTestedAt: string | null;
  lastError: string | null;
  lastLatencyMs: number | null;
  createdAt: string;
  updatedAt: string;
}

interface StoredMcpServerRecord {
  serverId: string;
  name: string;
  url: string;
  transport: DevMcpServerCreateInput['transport'];
  authType: DevMcpServerCreateInput['authType'];
  customAuthHeaderName?: string;
  hasAuthToken: boolean;
  maskedTokenHint: string;
  encryptedAuth?: EncryptedEnvelope;
  enabled: boolean;
  connectionStatus: DevMcpServerSummary['connectionStatus'];
  lastTestedAt: string | null;
  lastError: string | null;
  serverInfo?: DevMcpServerSummary['serverInfo'];
  discoveredTools: DevMcpToolDescriptor[];
  toolPermissions: Record<string, DevPermissionLevel>;
  createdAt: string;
  updatedAt: string;
}

interface ActorDevModeWorkspaceFile {
  schemaVersion: 1;
  actorKey: string;
  settings: DevModeSettings;
  providers: StoredProviderRecord[];
  taskRouting: DevTaskRoutingConfig;
  permissions: DevToolPermissionRule[];
  mcpServers: StoredMcpServerRecord[];
  usage: DevUsageStats;
  toolHistory: DevToolExecutionRecord[];
  diagnostics: DevDiagnosticLogEntry[];
  conversations: DevAgentConversation[];
}

export const DEFAULT_DEV_TOOL_PERMISSIONS: DevToolPermissionRule[] = [
  {
    tool: 'read_project',
    label: 'Read Project Metadata & Scenes',
    description: 'Inspect scenes, timeline structure, subtitle summary, and studio settings.',
    category: 'read',
    level: 'allow-approved',
    requiresConfirmationWhenDestructive: false
  },
  {
    tool: 'read_assets',
    label: 'Read Project Assets',
    description: 'List asset metadata (images, SVGs, audio, video, fonts, subtitles).',
    category: 'read',
    level: 'allow-approved',
    requiresConfirmationWhenDestructive: false
  },
  {
    tool: 'read_source_code',
    label: 'Read Source Code',
    description: 'Inspect HTML, CSS, JS, React/TSX, and SVG source files on demand.',
    category: 'read',
    level: 'allow-approved',
    requiresConfirmationWhenDestructive: false
  },
  {
    tool: 'read_github_repo',
    label: 'Read Approved GitHub Repository',
    description:
      'Read-only access to the approved public repository tree, directories, and source files (foysalvvvvbbbb-coder/VOEICELAB-AI).',
    category: 'read',
    level: 'allow-approved',
    requiresConfirmationWhenDestructive: false
  },
  {
    tool: 'analyze_uploaded_files',
    label: 'Inspect Uploaded Files & Media',
    description:
      'Analyze user-uploaded screenshots, documents, source code, ZIP bundles, audio, short videos, and error logs attached to the conversation.',
    category: 'read',
    level: 'allow-approved',
    requiresConfirmationWhenDestructive: false
  },
  {
    tool: 'analyze_uploaded_files',
    label: 'Inspect Uploaded Files & Media',
    description:
      'Analyze user-uploaded screenshots, documents, source code, ZIP bundles, audio, short videos, and error logs attached to the conversation.',
    category: 'read',
    level: 'allow-approved',
    requiresConfirmationWhenDestructive: false
  },
  {
    tool: 'create_scene',
    label: 'Create Scene',
    description: 'Propose or insert new scenes into the active video project.',
    category: 'write',
    level: 'ask-before-changes',
    requiresConfirmationWhenDestructive: false
  },
  {
    tool: 'edit_scene',
    label: 'Edit Scene',
    description: 'Modify scene title, background, duration, transitions, or notes.',
    category: 'write',
    level: 'ask-before-changes',
    requiresConfirmationWhenDestructive: false
  },
  {
    tool: 'delete_scene',
    label: 'Delete Scene',
    description: 'Remove an existing scene from the project (requires explicit confirmation).',
    category: 'destructive',
    level: 'ask-before-changes',
    requiresConfirmationWhenDestructive: true
  },
  {
    tool: 'create_layer',
    label: 'Create Layer',
    description: 'Add text, shape, SVG, graphic, or animation layers to a scene.',
    category: 'write',
    level: 'ask-before-changes',
    requiresConfirmationWhenDestructive: false
  },
  {
    tool: 'edit_layer',
    label: 'Edit Layer',
    description: 'Modify text content, typography, layout coordinates, styles, or opacity.',
    category: 'write',
    level: 'ask-before-changes',
    requiresConfirmationWhenDestructive: false
  },
  {
    tool: 'delete_layer',
    label: 'Delete Layer',
    description: 'Remove a layer from a scene (requires explicit confirmation).',
    category: 'destructive',
    level: 'ask-before-changes',
    requiresConfirmationWhenDestructive: true
  },
  {
    tool: 'modify_timeline',
    label: 'Modify Timeline',
    description: 'Adjust tracks, clip timing, scene sequencing, FPS, or duration.',
    category: 'write',
    level: 'ask-before-changes',
    requiresConfirmationWhenDestructive: false
  },
  {
    tool: 'edit_keyframes',
    label: 'Edit Keyframes & Animation',
    description: 'Update animation easing presets, motion curves, or layer keyframes.',
    category: 'write',
    level: 'ask-before-changes',
    requiresConfirmationWhenDestructive: false
  },
  {
    tool: 'import_assets',
    label: 'Import VoiceLab Audio / Assets',
    description: 'Attach existing owned VoiceLab audio or SVG/text assets into the project.',
    category: 'write',
    level: 'ask-before-changes',
    requiresConfirmationWhenDestructive: false
  },
  {
    tool: 'modify_subtitles',
    label: 'Modify Subtitles',
    description: 'Create, update, or style Bengali/English subtitle cues and presets.',
    category: 'write',
    level: 'ask-before-changes',
    requiresConfirmationWhenDestructive: false
  },
  {
    tool: 'modify_render_settings',
    label: 'Modify Render Settings',
    description: 'Update aspect ratio, resolution, FPS, codec, or hybrid executor target.',
    category: 'write',
    level: 'ask-before-changes',
    requiresConfirmationWhenDestructive: false
  },
  {
    tool: 'export_video',
    label: 'Trigger Export / Manifest Action',
    description: 'Prepare project validation, manifest export metadata, or render handoff.',
    category: 'write',
    level: 'read-only',
    requiresConfirmationWhenDestructive: false
  },
  {
    tool: 'access_external_mcp',
    label: 'Access External MCP Tools',
    description: 'Allow AI agent to invoke tools on enabled external MCP servers.',
    category: 'external',
    level: 'ask-before-changes',
    requiresConfirmationWhenDestructive: false
  }
];

function createDefaultWorkspace(actorKey: string): ActorDevModeWorkspaceFile {
  return {
    schemaVersion: 1,
    actorKey,
    settings: {
      enabled: true,
      confirmDestructiveActions: true,
      warnOnLargeContextChars: 45_000,
      defaultMaxAgentSteps: 6,
      enablePaidCostEstimation: false,
      dailyTokenWarningLimit: 200_000,
      dailyTokenHardLimit: 500_000
    },
    providers: [],
    taskRouting: {
      autoRoutingEnabled: false,
      routes: {
        planning: { providerId: null, modelId: null },
        'code-generation': { providerId: null, modelId: null },
        'scene-creation': { providerId: null, modelId: null },
        'error-analysis': { providerId: null, modelId: null }
      }
    },
    permissions: DEFAULT_DEV_TOOL_PERMISSIONS.map((p) => ({ ...p })),
    mcpServers: [],
    usage: {
      totalRequests: 0,
      successfulRequests: 0,
      failedRequests: 0,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      tokensSavedApprox: 0,
      estimatedCostUsd: 0,
      todayDateKey: new Date().toISOString().slice(0, 10),
      todayTokens: 0,
      requestHistory: [],
      byProvider: {}
    },
    toolHistory: [],
    diagnostics: [],
    conversations: []
  };
}

export function resolveDevActorKey(actor: CallerActorContext): string {
  if (actor.uid && SAFE_ID_REGEX.test(actor.uid)) {
    return `uid_${actor.uid}`;
  }
  if (actor.sessionId && SAFE_ID_REGEX.test(actor.sessionId)) {
    return `sid_${actor.sessionId}`;
  }
  throw new DevModeStoreError(401, 'UNAUTHORIZED', 'Valid session required for Developer Mode.');
}

function getWorkspaceFilePath(actorKey: string): string {
  const rootDir = getDevModeRootDir();
  const actorsDir = path.join(rootDir, 'actors');
  fs.mkdirSync(actorsDir, { recursive: true });
  const target = path.resolve(actorsDir, `${actorKey}.json`);
  if (!target.startsWith(path.resolve(actorsDir) + path.sep)) {
    throw new DevModeStoreError(400, 'INVALID_ACTOR_KEY', 'Invalid workspace actor identifier.');
  }
  return target;
}

let storeMutex: Promise<void> = Promise.resolve();
function enqueueDevStore<T>(fn: () => Promise<T>): Promise<T> {
  const next = storeMutex.then(fn, fn);
  storeMutex = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

function readActorWorkspace(actor: CallerActorContext): ActorDevModeWorkspaceFile {
  const actorKey = resolveDevActorKey(actor);
  const filePath = getWorkspaceFilePath(actorKey);
  if (!fs.existsSync(filePath)) {
    return createDefaultWorkspace(actorKey);
  }
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<ActorDevModeWorkspaceFile>;
    const defaults = createDefaultWorkspace(actorKey);
    const mergedPerms = DEFAULT_DEV_TOOL_PERMISSIONS.map((def) => {
      const existing = parsed.permissions?.find((p) => p.tool === def.tool);
      return existing ? { ...def, level: existing.level } : { ...def };
    });
    return {
      ...defaults,
      ...parsed,
      actorKey,
      settings: { ...defaults.settings, ...(parsed.settings || {}) },
      providers: Array.isArray(parsed.providers) ? parsed.providers : [],
      taskRouting: {
        autoRoutingEnabled: Boolean(parsed.taskRouting?.autoRoutingEnabled),
        routes: {
          ...defaults.taskRouting.routes,
          ...(parsed.taskRouting?.routes || {})
        }
      },
      permissions: mergedPerms,
      mcpServers: Array.isArray(parsed.mcpServers) ? parsed.mcpServers : [],
      usage: {
        ...defaults.usage,
        ...(parsed.usage || {}),
        byProvider: { ...(parsed.usage?.byProvider || {}) }
      },
      toolHistory: Array.isArray(parsed.toolHistory) ? parsed.toolHistory : [],
      diagnostics: Array.isArray(parsed.diagnostics) ? parsed.diagnostics : [],
      conversations: Array.isArray(parsed.conversations) ? parsed.conversations : []
    };
  } catch {
    return createDefaultWorkspace(actorKey);
  }
}

async function writeActorWorkspace(workspace: ActorDevModeWorkspaceFile): Promise<void> {
  const filePath = getWorkspaceFilePath(workspace.actorKey);
  const tmpPath = `${filePath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  await fs.promises.writeFile(tmpPath, JSON.stringify(workspace, null, 2), {
    encoding: 'utf8',
    mode: 0o600
  });
  await fs.promises.rename(tmpPath, filePath);
}

function toProviderPublicSummary(rec: StoredProviderRecord): DevProviderPublicSummary {
  return {
    providerId: rec.providerId,
    name: rec.name,
    kind: rec.kind,
    protocol: rec.protocol,
    authMethod: rec.authMethod,
    customAuthHeaderName: rec.customAuthHeaderName,
    baseUrl: rec.baseUrl,
    organizationId: rec.organizationId,
    projectId: rec.projectId,
    customHeadersKeys: rec.customHeadersKeys,
    hasApiKey: Boolean(rec.encryptedCredentials?.ciphertextHex),
    maskedKeyHint: rec.maskedKeyHint,
    enabled: rec.enabled,
    isDefault: rec.isDefault,
    defaultModelId: rec.defaultModelId,
    discoveredModels: rec.discoveredModels,
    manualModels: rec.manualModels,
    dailyRequestLimit: rec.dailyRequestLimit,
    connectionStatus: rec.connectionStatus,
    lastTestedAt: rec.lastTestedAt,
    lastError: rec.lastError,
    lastLatencyMs: rec.lastLatencyMs,
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt
  };
}

function toMcpServerSummary(rec: StoredMcpServerRecord): DevMcpServerSummary {
  return {
    serverId: rec.serverId,
    name: rec.name,
    url: rec.url,
    transport: rec.transport,
    authType: rec.authType,
    customAuthHeaderName: rec.customAuthHeaderName,
    hasAuthToken: rec.hasAuthToken,
    maskedTokenHint: rec.maskedTokenHint,
    enabled: rec.enabled,
    connectionStatus: rec.connectionStatus,
    lastTestedAt: rec.lastTestedAt,
    lastError: rec.lastError,
    serverInfo: rec.serverInfo,
    discoveredTools: rec.discoveredTools,
    toolPermissions: rec.toolPermissions,
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt
  };
}

function sanitizeCustomHeadersInput(
  input?: Record<string, string>
): Record<string, string> {
  if (!input || typeof input !== 'object') return {};
  const out: Record<string, string> = {};
  const entries = Object.entries(input).slice(0, 15);
  for (const [k, v] of entries) {
    const cleanKey = String(k || '').trim();
    const cleanVal = String(v || '').trim();
    if (!cleanKey || !cleanVal) continue;
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(cleanKey)) {
      throw new DevModeStoreError(
        400,
        'INVALID_HEADER_NAME',
        `Invalid custom header name "${cleanKey}".`
      );
    }
    const lower = cleanKey.toLowerCase();
    if (lower === 'host' || lower === 'content-length' || lower === 'connection') {
      continue;
    }
    out[cleanKey] = cleanVal.slice(0, 2048);
  }
  return out;
}

export function getDeveloperStateForActor(actor: CallerActorContext): DevDeveloperState {
  const ws = readActorWorkspace(actor);
  return {
    settings: ws.settings,
    providers: ws.providers.map(toProviderPublicSummary),
    taskRouting: ws.taskRouting,
    permissions: ws.permissions,
    mcpServers: ws.mcpServers.map(toMcpServerSummary),
    usage: ws.usage,
    toolHistory: ws.toolHistory,
    diagnostics: ws.diagnostics,
    conversations: ws.conversations
  };
}

export async function updateDevModeSettingsForActor(
  actor: CallerActorContext,
  patch: Partial<DevModeSettings>
): Promise<DevModeSettings> {
  return enqueueDevStore(async () => {
    const ws = readActorWorkspace(actor);
    ws.settings = {
      enabled:
        typeof patch.enabled === 'boolean' ? patch.enabled : ws.settings.enabled,
      confirmDestructiveActions:
        typeof patch.confirmDestructiveActions === 'boolean'
          ? patch.confirmDestructiveActions
          : ws.settings.confirmDestructiveActions,
      warnOnLargeContextChars:
        typeof patch.warnOnLargeContextChars === 'number' &&
        Number.isFinite(patch.warnOnLargeContextChars) &&
        patch.warnOnLargeContextChars >= 5000 &&
        patch.warnOnLargeContextChars <= 300_000
          ? Math.round(patch.warnOnLargeContextChars)
          : ws.settings.warnOnLargeContextChars,
      defaultMaxAgentSteps:
        typeof patch.defaultMaxAgentSteps === 'number' &&
        Number.isFinite(patch.defaultMaxAgentSteps) &&
        patch.defaultMaxAgentSteps >= 1 &&
        patch.defaultMaxAgentSteps <= 15
          ? Math.round(patch.defaultMaxAgentSteps)
          : ws.settings.defaultMaxAgentSteps,
      enablePaidCostEstimation:
        typeof patch.enablePaidCostEstimation === 'boolean'
          ? patch.enablePaidCostEstimation
          : Boolean(ws.settings.enablePaidCostEstimation),
      dailyTokenWarningLimit:
        typeof patch.dailyTokenWarningLimit === 'number' &&
        Number.isFinite(patch.dailyTokenWarningLimit) &&
        patch.dailyTokenWarningLimit >= 10_000 &&
        patch.dailyTokenWarningLimit <= 50_000_000
          ? Math.round(patch.dailyTokenWarningLimit)
          : ws.settings.dailyTokenWarningLimit || 200_000,
      dailyTokenHardLimit:
        typeof patch.dailyTokenHardLimit === 'number' &&
        Number.isFinite(patch.dailyTokenHardLimit) &&
        patch.dailyTokenHardLimit >= 20_000 &&
        patch.dailyTokenHardLimit <= 100_000_000
          ? Math.round(patch.dailyTokenHardLimit)
          : ws.settings.dailyTokenHardLimit || 500_000
    };
    await writeActorWorkspace(ws);
    return ws.settings;
  });
}

export async function appendDiagnosticLogForActor(
  actor: CallerActorContext,
  entry: Omit<DevDiagnosticLogEntry, 'logId' | 'timestamp'>,
  secretsToScrub: Array<string | undefined | null> = []
): Promise<void> {
  return enqueueDevStore(async () => {
    const ws = readActorWorkspace(actor);
    const cleanEntry: DevDiagnosticLogEntry = {
      logId: `log_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
      timestamp: new Date().toISOString(),
      level: entry.level,
      category: entry.category,
      providerId: entry.providerId,
      mcpServerId: entry.mcpServerId,
      message: scrubSecretsFromText(entry.message, secretsToScrub).slice(0, 400),
      detail: entry.detail
        ? scrubSecretsFromText(entry.detail, secretsToScrub).slice(0, 1200)
        : undefined
    };
    ws.diagnostics = [cleanEntry, ...ws.diagnostics].slice(0, 150);
    await writeActorWorkspace(ws);
  });
}

export async function clearDiagnosticsForActor(actor: CallerActorContext): Promise<void> {
  return enqueueDevStore(async () => {
    const ws = readActorWorkspace(actor);
    ws.diagnostics = [];
    await writeActorWorkspace(ws);
  });
}

export async function createProviderForActor(
  actor: CallerActorContext,
  input: DevProviderCreateInput
): Promise<DevProviderPublicSummary> {
  const cleanName = String(input.name || '').trim().slice(0, 80);
  if (!cleanName) {
    throw new DevModeStoreError(400, 'PROVIDER_NAME_REQUIRED', 'Provider name is required.');
  }
  const cleanApiKey = String(input.apiKey || '').trim();
  if (!cleanApiKey) {
    throw new DevModeStoreError(400, 'API_KEY_REQUIRED', 'API key is required.');
  }
  const normalizedBaseUrl = normalizeBaseUrl(input.baseUrl);
  await validateOutboundEndpointUrl(normalizedBaseUrl, { allowLocalhostHttp: true });

  const customHeaders = sanitizeCustomHeadersInput(input.customHeaders);

  return enqueueDevStore(async () => {
    const ws = readActorWorkspace(actor);
    const providerId = `prov_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    const nowIso = new Date().toISOString();
    const aad = `${ws.actorKey}::${providerId}`;

    const encryptedCredentials = encryptDevSecretPayload<DecryptedProviderCredentials>(
      { apiKey: cleanApiKey, customHeaders },
      aad
    );

    const makeDefault =
      typeof input.isDefault === 'boolean' ? input.isDefault : ws.providers.length === 0;
    if (makeDefault) {
      ws.providers = ws.providers.map((p) => ({ ...p, isDefault: false }));
    }

    const manualModels: DevDiscoveredModel[] = input.defaultModelId?.trim()
      ? [
          {
            id: input.defaultModelId.trim(),
            displayName: input.defaultModelId.trim(),
            source: 'manual',
            discoveredAt: nowIso
          }
        ]
      : [];

    const record: StoredProviderRecord = {
      providerId,
      name: cleanName,
      kind: input.kind || 'custom',
      protocol: input.protocol || 'auto',
      authMethod: input.authMethod || 'bearer',
      customAuthHeaderName: input.customAuthHeaderName?.trim() || undefined,
      baseUrl: normalizedBaseUrl,
      organizationId: input.organizationId?.trim() || undefined,
      projectId: input.projectId?.trim() || undefined,
      customHeadersKeys: Object.keys(customHeaders),
      maskedKeyHint: maskSecretValue(cleanApiKey),
      encryptedCredentials,
      enabled: input.enabled !== false,
      isDefault: makeDefault,
      defaultModelId: input.defaultModelId?.trim() || null,
      discoveredModels: [],
      manualModels,
      dailyRequestLimit:
        typeof input.dailyRequestLimit === 'number' && input.dailyRequestLimit > 0
          ? Math.round(input.dailyRequestLimit)
          : undefined,
      connectionStatus: 'untested',
      lastTestedAt: null,
      lastError: null,
      lastLatencyMs: null,
      createdAt: nowIso,
      updatedAt: nowIso
    };

    ws.providers.unshift(record);
    await writeActorWorkspace(ws);
    return toProviderPublicSummary(record);
  });
}

export async function updateProviderForActor(
  actor: CallerActorContext,
  providerId: string,
  patch: DevProviderUpdateInput
): Promise<DevProviderPublicSummary> {
  if (!SAFE_ID_REGEX.test(providerId)) {
    throw new DevModeStoreError(400, 'INVALID_PROVIDER_ID', 'Invalid provider identifier.');
  }
  if (patch.baseUrl !== undefined) {
    await validateOutboundEndpointUrl(normalizeBaseUrl(patch.baseUrl), {
      allowLocalhostHttp: true
    });
  }

  return enqueueDevStore(async () => {
    const ws = readActorWorkspace(actor);
    const idx = ws.providers.findIndex((p) => p.providerId === providerId);
    if (idx === -1) {
      throw new DevModeStoreError(404, 'PROVIDER_NOT_FOUND', 'Provider configuration not found.');
    }

    const existing = ws.providers[idx];
    const aad = `${ws.actorKey}::${existing.providerId}`;
    const prevCreds = decryptDevSecretPayload<DecryptedProviderCredentials>(
      existing.encryptedCredentials,
      aad
    );

    const nextApiKey =
      typeof patch.apiKey === 'string' && patch.apiKey.trim()
        ? patch.apiKey.trim()
        : prevCreds.apiKey;
    const nextHeaders =
      patch.customHeaders !== undefined
        ? sanitizeCustomHeadersInput(patch.customHeaders)
        : prevCreds.customHeaders;

    const encryptedCredentials = encryptDevSecretPayload<DecryptedProviderCredentials>(
      { apiKey: nextApiKey, customHeaders: nextHeaders },
      aad
    );

    if (patch.isDefault === true) {
      ws.providers = ws.providers.map((p) => ({
        ...p,
        isDefault: p.providerId === providerId
      }));
    }

    const updated: StoredProviderRecord = {
      ...existing,
      name:
        typeof patch.name === 'string' && patch.name.trim()
          ? patch.name.trim().slice(0, 80)
          : existing.name,
      kind: patch.kind || existing.kind,
      protocol: patch.protocol || existing.protocol,
      authMethod: patch.authMethod || existing.authMethod,
      customAuthHeaderName:
        patch.customAuthHeaderName !== undefined
          ? patch.customAuthHeaderName.trim() || undefined
          : existing.customAuthHeaderName,
      baseUrl:
        patch.baseUrl !== undefined ? normalizeBaseUrl(patch.baseUrl) : existing.baseUrl,
      organizationId:
        patch.organizationId !== undefined
          ? patch.organizationId.trim() || undefined
          : existing.organizationId,
      projectId:
        patch.projectId !== undefined
          ? patch.projectId.trim() || undefined
          : existing.projectId,
      customHeadersKeys: Object.keys(nextHeaders),
      maskedKeyHint: maskSecretValue(nextApiKey),
      encryptedCredentials,
      enabled: typeof patch.enabled === 'boolean' ? patch.enabled : existing.enabled,
      isDefault:
        typeof patch.isDefault === 'boolean' ? patch.isDefault : existing.isDefault,
      defaultModelId:
        patch.defaultModelId !== undefined
          ? patch.defaultModelId?.trim() || null
          : existing.defaultModelId,
      dailyRequestLimit:
        patch.dailyRequestLimit === null
          ? undefined
          : typeof patch.dailyRequestLimit === 'number' && patch.dailyRequestLimit > 0
            ? Math.round(patch.dailyRequestLimit)
            : existing.dailyRequestLimit,
      updatedAt: new Date().toISOString()
    };

    ws.providers[idx] = updated;
    await writeActorWorkspace(ws);
    return toProviderPublicSummary(updated);
  });
}

export async function deleteProviderForActor(
  actor: CallerActorContext,
  providerId: string
): Promise<void> {
  if (!SAFE_ID_REGEX.test(providerId)) {
    throw new DevModeStoreError(400, 'INVALID_PROVIDER_ID', 'Invalid provider identifier.');
  }
  return enqueueDevStore(async () => {
    const ws = readActorWorkspace(actor);
    const before = ws.providers.length;
    ws.providers = ws.providers.filter((p) => p.providerId !== providerId);
    if (ws.providers.length === before) {
      throw new DevModeStoreError(404, 'PROVIDER_NOT_FOUND', 'Provider configuration not found.');
    }
    if (ws.providers.length > 0 && !ws.providers.some((p) => p.isDefault)) {
      ws.providers[0].isDefault = true;
    }
    // Clear stale task routing pointers
    for (const taskKey of Object.keys(ws.taskRouting.routes) as Array<
      keyof DevTaskRoutingConfig['routes']
    >) {
      if (ws.taskRouting.routes[taskKey].providerId === providerId) {
        ws.taskRouting.routes[taskKey] = { providerId: null, modelId: null };
      }
    }
    await writeActorWorkspace(ws);
  });
}

export function resolveProviderAndCredentialsForActor(
  actor: CallerActorContext,
  providerId: string
): { provider: DevProviderPublicSummary; credentials: DecryptedProviderCredentials } {
  const ws = readActorWorkspace(actor);
  const rec = ws.providers.find((p) => p.providerId === providerId);
  if (!rec) {
    throw new DevModeStoreError(404, 'PROVIDER_NOT_FOUND', 'Provider configuration not found.');
  }
  const aad = `${ws.actorKey}::${rec.providerId}`;
  const credentials = decryptDevSecretPayload<DecryptedProviderCredentials>(
    rec.encryptedCredentials,
    aad
  );
  return { provider: toProviderPublicSummary(rec), credentials };
}

export async function saveProviderTestResultForActor(
  actor: CallerActorContext,
  providerId: string,
  result: {
    connectionStatus: DevProviderPublicSummary['connectionStatus'];
    lastError: string | null;
    lastLatencyMs: number | null;
    discoveredModels?: DevDiscoveredModel[];
  },
  secretsToScrub: Array<string | undefined | null> = []
): Promise<DevProviderPublicSummary> {
  return enqueueDevStore(async () => {
    const ws = readActorWorkspace(actor);
    const idx = ws.providers.findIndex((p) => p.providerId === providerId);
    if (idx === -1) {
      throw new DevModeStoreError(404, 'PROVIDER_NOT_FOUND', 'Provider configuration not found.');
    }
    const existing = ws.providers[idx];
    const nowIso = new Date().toISOString();
    const nextDiscovered =
      result.discoveredModels !== undefined
        ? result.discoveredModels
        : existing.discoveredModels;

    // Auto-select first discovered model only if user has no defaultModelId yet
    let nextDefaultModel = existing.defaultModelId;
    if (!nextDefaultModel && nextDiscovered.length > 0) {
      nextDefaultModel = nextDiscovered[0].id;
    }

    const updated: StoredProviderRecord = {
      ...existing,
      connectionStatus: result.connectionStatus,
      lastTestedAt: nowIso,
      lastError: result.lastError
        ? scrubSecretsFromText(result.lastError, secretsToScrub).slice(0, 600)
        : null,
      lastLatencyMs: result.lastLatencyMs,
      discoveredModels: nextDiscovered,
      defaultModelId: nextDefaultModel,
      updatedAt: nowIso
    };
    ws.providers[idx] = updated;
    await writeActorWorkspace(ws);
    return toProviderPublicSummary(updated);
  });
}

export async function addManualModelForActor(
  actor: CallerActorContext,
  providerId: string,
  modelInput: {
    id: string;
    displayName?: string;
    protocolOverride?: DevDiscoveredModel['protocolOverride'];
    setAsDefault?: boolean;
  }
): Promise<DevProviderPublicSummary> {
  const cleanId = String(modelInput.id || '').trim().slice(0, 140);
  if (!cleanId) {
    throw new DevModeStoreError(400, 'MODEL_ID_REQUIRED', 'Model ID is required.');
  }
  return enqueueDevStore(async () => {
    const ws = readActorWorkspace(actor);
    const idx = ws.providers.findIndex((p) => p.providerId === providerId);
    if (idx === -1) {
      throw new DevModeStoreError(404, 'PROVIDER_NOT_FOUND', 'Provider configuration not found.');
    }
    const existing = ws.providers[idx];
    const nowIso = new Date().toISOString();
    const modelEntry: DevDiscoveredModel = {
      id: cleanId,
      displayName: String(modelInput.displayName || cleanId).trim().slice(0, 140),
      source: 'manual',
      protocolOverride: modelInput.protocolOverride,
      discoveredAt: nowIso
    };
    const nextManual = [
      modelEntry,
      ...existing.manualModels.filter((m) => m.id !== cleanId)
    ].slice(0, 100);

    const updated: StoredProviderRecord = {
      ...existing,
      manualModels: nextManual,
      defaultModelId:
        modelInput.setAsDefault || !existing.defaultModelId ? cleanId : existing.defaultModelId,
      updatedAt: nowIso
    };
    ws.providers[idx] = updated;
    await writeActorWorkspace(ws);
    return toProviderPublicSummary(updated);
  });
}

export async function removeManualModelForActor(
  actor: CallerActorContext,
  providerId: string,
  modelId: string
): Promise<DevProviderPublicSummary> {
  return enqueueDevStore(async () => {
    const ws = readActorWorkspace(actor);
    const idx = ws.providers.findIndex((p) => p.providerId === providerId);
    if (idx === -1) {
      throw new DevModeStoreError(404, 'PROVIDER_NOT_FOUND', 'Provider configuration not found.');
    }
    const existing = ws.providers[idx];
    const updated: StoredProviderRecord = {
      ...existing,
      manualModels: existing.manualModels.filter((m) => m.id !== modelId),
      defaultModelId:
        existing.defaultModelId === modelId
          ? existing.discoveredModels[0]?.id || null
          : existing.defaultModelId,
      updatedAt: new Date().toISOString()
    };
    ws.providers[idx] = updated;
    await writeActorWorkspace(ws);
    return toProviderPublicSummary(updated);
  });
}

export async function updateTaskRoutingForActor(
  actor: CallerActorContext,
  patch: Partial<DevTaskRoutingConfig>
): Promise<DevTaskRoutingConfig> {
  return enqueueDevStore(async () => {
    const ws = readActorWorkspace(actor);
    ws.taskRouting = {
      autoRoutingEnabled:
        typeof patch.autoRoutingEnabled === 'boolean'
          ? patch.autoRoutingEnabled
          : ws.taskRouting.autoRoutingEnabled,
      routes: {
        ...ws.taskRouting.routes,
        ...(patch.routes || {})
      }
    };
    await writeActorWorkspace(ws);
    return ws.taskRouting;
  });
}

export async function updateToolPermissionsForActor(
  actor: CallerActorContext,
  updates: Array<{ tool: DevToolName; level: DevPermissionLevel }>
): Promise<DevToolPermissionRule[]> {
  const validLevels = new Set<DevPermissionLevel>([
    'read-only',
    'ask-before-changes',
    'allow-approved',
    'restricted'
  ]);
  return enqueueDevStore(async () => {
    const ws = readActorWorkspace(actor);
    for (const u of updates) {
      if (!validLevels.has(u.level)) continue;
      const target = ws.permissions.find((p) => p.tool === u.tool);
      if (target) {
        target.level = u.level;
      }
    }
    await writeActorWorkspace(ws);
    return ws.permissions;
  });
}

export function getToolPermissionForActor(
  actor: CallerActorContext,
  tool: DevToolName
): DevToolPermissionRule {
  const ws = readActorWorkspace(actor);
  const found = ws.permissions.find((p) => p.tool === tool);
  return (
    found || {
      tool,
      label: tool,
      description: '',
      category: 'write',
      level: 'ask-before-changes',
      requiresConfirmationWhenDestructive: false
    }
  );
}

// MCP Server CRUD
export async function createMcpServerForActor(
  actor: CallerActorContext,
  input: DevMcpServerCreateInput
): Promise<DevMcpServerSummary> {
  const cleanName = String(input.name || '').trim().slice(0, 80);
  if (!cleanName) {
    throw new DevModeStoreError(400, 'MCP_NAME_REQUIRED', 'MCP server name is required.');
  }
  const cleanUrl = normalizeBaseUrl(input.url);
  await validateOutboundEndpointUrl(cleanUrl, { allowLocalhostHttp: true });

  return enqueueDevStore(async () => {
    const ws = readActorWorkspace(actor);
    const serverId = `mcp_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    const nowIso = new Date().toISOString();
    const token = String(input.authToken || '').trim();
    const hasAuthToken = Boolean(token && input.authType !== 'none');

    const encryptedAuth = hasAuthToken
      ? encryptDevSecretPayload({ authToken: token }, `${ws.actorKey}::${serverId}`)
      : undefined;

    const record: StoredMcpServerRecord = {
      serverId,
      name: cleanName,
      url: cleanUrl,
      transport: input.transport === 'http-sse' ? 'http-sse' : 'streamable-http',
      authType: input.authType || 'none',
      customAuthHeaderName: input.customAuthHeaderName?.trim() || undefined,
      hasAuthToken,
      maskedTokenHint: hasAuthToken ? maskSecretValue(token) : '',
      encryptedAuth,
      enabled: input.enabled !== false,
      connectionStatus: 'untested',
      lastTestedAt: null,
      lastError: null,
      discoveredTools: [],
      toolPermissions: {},
      createdAt: nowIso,
      updatedAt: nowIso
    };
    ws.mcpServers.unshift(record);
    await writeActorWorkspace(ws);
    return toMcpServerSummary(record);
  });
}

export async function updateMcpServerForActor(
  actor: CallerActorContext,
  serverId: string,
  patch: DevMcpServerUpdateInput
): Promise<DevMcpServerSummary> {
  if (!SAFE_ID_REGEX.test(serverId)) {
    throw new DevModeStoreError(400, 'INVALID_MCP_ID', 'Invalid MCP server identifier.');
  }
  if (patch.url !== undefined) {
    await validateOutboundEndpointUrl(normalizeBaseUrl(patch.url), {
      allowLocalhostHttp: true
    });
  }
  return enqueueDevStore(async () => {
    const ws = readActorWorkspace(actor);
    const idx = ws.mcpServers.findIndex((s) => s.serverId === serverId);
    if (idx === -1) {
      throw new DevModeStoreError(404, 'MCP_NOT_FOUND', 'MCP server not found.');
    }
    const existing = ws.mcpServers[idx];
    let nextAuth = existing.encryptedAuth;
    let nextHasToken = existing.hasAuthToken;
    let nextMask = existing.maskedTokenHint;
    const nextAuthType = patch.authType || existing.authType;

    if (nextAuthType === 'none') {
      nextAuth = undefined;
      nextHasToken = false;
      nextMask = '';
    } else if (typeof patch.authToken === 'string' && patch.authToken.trim()) {
      const cleanToken = patch.authToken.trim();
      nextAuth = encryptDevSecretPayload(
        { authToken: cleanToken },
        `${ws.actorKey}::${serverId}`
      );
      nextHasToken = true;
      nextMask = maskSecretValue(cleanToken);
    }

    const updated: StoredMcpServerRecord = {
      ...existing,
      name:
        typeof patch.name === 'string' && patch.name.trim()
          ? patch.name.trim().slice(0, 80)
          : existing.name,
      url: patch.url !== undefined ? normalizeBaseUrl(patch.url) : existing.url,
      transport: patch.transport || existing.transport,
      authType: nextAuthType,
      customAuthHeaderName:
        patch.customAuthHeaderName !== undefined
          ? patch.customAuthHeaderName.trim() || undefined
          : existing.customAuthHeaderName,
      hasAuthToken: nextHasToken,
      maskedTokenHint: nextMask,
      encryptedAuth: nextAuth,
      enabled: typeof patch.enabled === 'boolean' ? patch.enabled : existing.enabled,
      updatedAt: new Date().toISOString()
    };
    ws.mcpServers[idx] = updated;
    await writeActorWorkspace(ws);
    return toMcpServerSummary(updated);
  });
}

export async function deleteMcpServerForActor(
  actor: CallerActorContext,
  serverId: string
): Promise<void> {
  if (!SAFE_ID_REGEX.test(serverId)) {
    throw new DevModeStoreError(400, 'INVALID_MCP_ID', 'Invalid MCP server identifier.');
  }
  return enqueueDevStore(async () => {
    const ws = readActorWorkspace(actor);
    const before = ws.mcpServers.length;
    ws.mcpServers = ws.mcpServers.filter((s) => s.serverId !== serverId);
    if (ws.mcpServers.length === before) {
      throw new DevModeStoreError(404, 'MCP_NOT_FOUND', 'MCP server not found.');
    }
    await writeActorWorkspace(ws);
  });
}

export function resolveMcpServerWithTokenForActor(
  actor: CallerActorContext,
  serverId: string
): { server: DevMcpServerSummary; authToken: string | null } {
  const ws = readActorWorkspace(actor);
  const rec = ws.mcpServers.find((s) => s.serverId === serverId);
  if (!rec) {
    throw new DevModeStoreError(404, 'MCP_NOT_FOUND', 'MCP server not found.');
  }
  let authToken: string | null = null;
  if (rec.encryptedAuth && rec.authType !== 'none') {
    const dec = decryptDevSecretPayload<{ authToken: string }>(
      rec.encryptedAuth,
      `${ws.actorKey}::${rec.serverId}`
    );
    authToken = dec.authToken;
  }
  return { server: toMcpServerSummary(rec), authToken };
}

export async function saveMcpDiscoveryResultForActor(
  actor: CallerActorContext,
  serverId: string,
  result: {
    connectionStatus: DevMcpServerSummary['connectionStatus'];
    lastError: string | null;
    serverInfo?: DevMcpServerSummary['serverInfo'];
    discoveredTools?: DevMcpToolDescriptor[];
  },
  secretsToScrub: Array<string | undefined | null> = []
): Promise<DevMcpServerSummary> {
  return enqueueDevStore(async () => {
    const ws = readActorWorkspace(actor);
    const idx = ws.mcpServers.findIndex((s) => s.serverId === serverId);
    if (idx === -1) {
      throw new DevModeStoreError(404, 'MCP_NOT_FOUND', 'MCP server not found.');
    }
    const existing = ws.mcpServers[idx];
    const nextTools = result.discoveredTools ?? existing.discoveredTools;
    const nextPerms: Record<string, DevPermissionLevel> = { ...existing.toolPermissions };
    for (const tool of nextTools) {
      if (!nextPerms[tool.name]) {
        nextPerms[tool.name] = 'ask-before-changes';
      }
    }
    const updated: StoredMcpServerRecord = {
      ...existing,
      connectionStatus: result.connectionStatus,
      lastTestedAt: new Date().toISOString(),
      lastError: result.lastError
        ? scrubSecretsFromText(result.lastError, secretsToScrub).slice(0, 600)
        : null,
      serverInfo: result.serverInfo ?? existing.serverInfo,
      discoveredTools: nextTools,
      toolPermissions: nextPerms,
      updatedAt: new Date().toISOString()
    };
    ws.mcpServers[idx] = updated;
    await writeActorWorkspace(ws);
    return toMcpServerSummary(updated);
  });
}

export async function setMcpToolPermissionForActor(
  actor: CallerActorContext,
  serverId: string,
  toolName: string,
  level: DevPermissionLevel
): Promise<DevMcpServerSummary> {
  return enqueueDevStore(async () => {
    const ws = readActorWorkspace(actor);
    const idx = ws.mcpServers.findIndex((s) => s.serverId === serverId);
    if (idx === -1) {
      throw new DevModeStoreError(404, 'MCP_NOT_FOUND', 'MCP server not found.');
    }
    ws.mcpServers[idx].toolPermissions = {
      ...ws.mcpServers[idx].toolPermissions,
      [toolName]: level
    };
    ws.mcpServers[idx].updatedAt = new Date().toISOString();
    await writeActorWorkspace(ws);
    return toMcpServerSummary(ws.mcpServers[idx]);
  });
}

function estimateModelTokenCostUsd(
  modelId: string,
  promptTokens: number,
  completionTokens: number
): number {
  const m = String(modelId || '').toLowerCase();
  // Conservative default reference rates ONLY computed when user explicitly enables paid cost tracking
  let inPer1M = 1.5;
  let outPer1M = 5.0;
  if (m.includes('claude') && (m.includes('opus') || m.includes('sonnet'))) {
    inPer1M = m.includes('opus') ? 15.0 : 3.0;
    outPer1M = m.includes('opus') ? 75.0 : 15.0;
  } else if (m.includes('claude') && m.includes('haiku')) {
    inPer1M = 0.8;
    outPer1M = 4.0;
  } else if (m.includes('gpt-4o-mini') || m.includes('gpt-4.1-mini') || m.includes('flash')) {
    inPer1M = 0.15;
    outPer1M = 0.6;
  } else if (m.includes('gpt-4') || m.includes('o1') || m.includes('o3')) {
    inPer1M = 2.5;
    outPer1M = 10.0;
  }
  const usd = (promptTokens / 1_000_000) * inPer1M + (completionTokens / 1_000_000) * outPer1M;
  return Number(usd.toFixed(6));
}

// Usage tracking & daily rate limits
export function checkProviderDailyLimitForActor(
  actor: CallerActorContext,
  providerId: string
): { warningMessage: string | null } {
  const ws = readActorWorkspace(actor);
  const prov = ws.providers.find((p) => p.providerId === providerId);
  const todayKey = new Date().toISOString().slice(0, 10);

  if (prov && prov.dailyRequestLimit) {
    const entry = ws.usage.byProvider[providerId];
    if (entry && entry.todayDateKey === todayKey && entry.todayRequests >= prov.dailyRequestLimit) {
      throw new DevModeStoreError(
        429,
        'PROVIDER_DAILY_LIMIT_REACHED',
        `Daily Developer Mode safety limit reached for "${prov.name}" (${prov.dailyRequestLimit} requests today). Increase the limit in Provider Settings if intentional.`
      );
    }
  }

  const todayTokens = ws.usage.todayDateKey === todayKey ? ws.usage.todayTokens || 0 : 0;
  const hardLimit = ws.settings.dailyTokenHardLimit || 500_000;
  const warnLimit = ws.settings.dailyTokenWarningLimit || 200_000;

  if (todayTokens >= hardLimit) {
    throw new DevModeStoreError(
      429,
      'DAILY_TOKEN_LIMIT_REACHED',
      `Daily AI token limit reached (${todayTokens.toLocaleString()} / ${hardLimit.toLocaleString()} tokens). Adjust your Usage Quota in Settings if needed.`
    );
  }

  const warningMessage =
    todayTokens >= Math.floor(warnLimit * 0.8)
      ? `Pre-limit warning: ${todayTokens.toLocaleString()} tokens used today (warning threshold: ${warnLimit.toLocaleString()}).`
      : null;

  return { warningMessage };
}

export async function recordUsageForActor(
  actor: CallerActorContext,
  params: {
    providerId: string;
    providerName: string;
    modelId?: string;
    taskType?: DevAgentConversation['taskType'];
    success: boolean;
    promptTokens?: number;
    completionTokens?: number;
    totalTokens?: number;
    tokensSavedApprox?: number;
    deltaMode?: 'full' | 'incremental-delta' | 'unchanged-skip';
  }
): Promise<DevUsageStats> {
  return enqueueDevStore(async () => {
    const ws = readActorWorkspace(actor);
    const pTok = Math.max(0, Math.round(params.promptTokens || 0));
    const cTok = Math.max(0, Math.round(params.completionTokens || 0));
    const tTok = Math.max(pTok + cTok, Math.round(params.totalTokens || 0));
    const savedTok = Math.max(0, Math.round(params.tokensSavedApprox || 0));
    const todayKey = new Date().toISOString().slice(0, 10);

    const billingEnabled = Boolean(ws.settings.enablePaidCostEstimation);
    const reqCostUsd = billingEnabled
      ? estimateModelTokenCostUsd(params.modelId || '', pTok, cTok)
      : 0;

    ws.usage.totalRequests += 1;
    if (params.success) {
      ws.usage.successfulRequests += 1;
    } else {
      ws.usage.failedRequests += 1;
    }
    ws.usage.promptTokens += pTok;
    ws.usage.completionTokens += cTok;
    ws.usage.totalTokens += tTok;
    ws.usage.tokensSavedApprox = (ws.usage.tokensSavedApprox || 0) + savedTok;
    ws.usage.estimatedCostUsd = Number(((ws.usage.estimatedCostUsd || 0) + reqCostUsd).toFixed(6));

    const sameDayGlobal = ws.usage.todayDateKey === todayKey;
    ws.usage.todayDateKey = todayKey;
    ws.usage.todayTokens = (sameDayGlobal ? ws.usage.todayTokens || 0 : 0) + tTok;

    const historyEntry = {
      requestId: `req_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
      timestamp: new Date().toISOString(),
      providerId: params.providerId,
      providerName: params.providerName,
      modelId: params.modelId || 'unknown',
      taskType: params.taskType || 'planning',
      promptTokens: pTok,
      completionTokens: cTok,
      totalTokens: tTok,
      tokensSavedApprox: savedTok,
      estimatedCostUsd: reqCostUsd,
      deltaMode: params.deltaMode || 'full',
      success: params.success
    };
    ws.usage.requestHistory = [historyEntry, ...(ws.usage.requestHistory || [])].slice(0, 100);

    const prev = ws.usage.byProvider[params.providerId];
    const isSameDay = prev?.todayDateKey === todayKey;
    ws.usage.byProvider[params.providerId] = {
      providerName: params.providerName,
      requests: (prev?.requests || 0) + 1,
      todayDateKey: todayKey,
      todayRequests: (isSameDay ? prev.todayRequests : 0) + 1,
      promptTokens: (prev?.promptTokens || 0) + pTok,
      completionTokens: (prev?.completionTokens || 0) + cTok,
      totalTokens: (prev?.totalTokens || 0) + tTok,
      lastUsedAt: new Date().toISOString()
    };

    await writeActorWorkspace(ws);
    return ws.usage;
  });
}

export async function appendToolExecutionsForActor(
  actor: CallerActorContext,
  records: DevToolExecutionRecord[]
): Promise<void> {
  if (!records.length) return;
  return enqueueDevStore(async () => {
    const ws = readActorWorkspace(actor);
    ws.toolHistory = [...records.reverse(), ...ws.toolHistory].slice(0, 150);
    await writeActorWorkspace(ws);
  });
}

// Conversations
export async function createConversationForActor(
  actor: CallerActorContext,
  input: {
    title?: string;
    projectId?: string | null;
    providerId?: string | null;
    modelId?: string | null;
    taskType?: DevAgentConversation['taskType'];
  }
): Promise<DevAgentConversation> {
  return enqueueDevStore(async () => {
    const ws = readActorWorkspace(actor);
    const nowIso = new Date().toISOString();
    const conv: DevAgentConversation = {
      conversationId: `conv_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
      title: String(input.title || 'New Agent Session').trim().slice(0, 120) || 'New Agent Session',
      projectId: input.projectId || null,
      providerId: input.providerId || ws.providers.find((p) => p.isDefault)?.providerId || null,
      modelId: input.modelId || null,
      taskType: input.taskType || 'planning',
      messages: [],
      createdAt: nowIso,
      updatedAt: nowIso
    };
    ws.conversations = [conv, ...ws.conversations].slice(0, 40);
    await writeActorWorkspace(ws);
    return conv;
  });
}

export function getConversationForActor(
  actor: CallerActorContext,
  conversationId: string
): DevAgentConversation {
  if (!SAFE_ID_REGEX.test(conversationId)) {
    throw new DevModeStoreError(400, 'INVALID_CONVERSATION_ID', 'Invalid conversation ID.');
  }
  const ws = readActorWorkspace(actor);
  const found = ws.conversations.find((c) => c.conversationId === conversationId);
  if (!found) {
    throw new DevModeStoreError(404, 'CONVERSATION_NOT_FOUND', 'Conversation not found.');
  }
  return found;
}

export async function appendConversationMessagesForActor(
  actor: CallerActorContext,
  conversationId: string,
  newMessages: DevAgentMessage[],
  metadataPatch?: Partial<
    Pick<
      DevAgentConversation,
      | 'title'
      | 'projectId'
      | 'providerId'
      | 'modelId'
      | 'taskType'
      | 'lastSentProjectVersion'
      | 'lastSentContextHash'
      | 'lastSentSceneHashes'
      | 'lastSentCodeHashes'
    >
  >
): Promise<DevAgentConversation> {
  return enqueueDevStore(async () => {
    const ws = readActorWorkspace(actor);
    const idx = ws.conversations.findIndex((c) => c.conversationId === conversationId);
    if (idx === -1) {
      throw new DevModeStoreError(404, 'CONVERSATION_NOT_FOUND', 'Conversation not found.');
    }
    const existing = ws.conversations[idx];
    const updated: DevAgentConversation = {
      ...existing,
      ...(metadataPatch || {}),
      messages: [...existing.messages, ...newMessages].slice(-80),
      updatedAt: new Date().toISOString()
    };
    ws.conversations[idx] = updated;
    await writeActorWorkspace(ws);
    return updated;
  });
}

export async function deleteConversationForActor(
  actor: CallerActorContext,
  conversationId: string
): Promise<void> {
  if (!SAFE_ID_REGEX.test(conversationId)) {
    throw new DevModeStoreError(400, 'INVALID_CONVERSATION_ID', 'Invalid conversation ID.');
  }
  return enqueueDevStore(async () => {
    const ws = readActorWorkspace(actor);
    ws.conversations = ws.conversations.filter((c) => c.conversationId !== conversationId);
    await writeActorWorkspace(ws);
  });
}
