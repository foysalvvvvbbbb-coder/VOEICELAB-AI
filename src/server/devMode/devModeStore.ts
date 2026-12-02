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
  DevPendingToolApproval,
  DevPermissionLevel,
  DevPermissionTier,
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
  createClientMirrorEncryptedToken,
  decodeClientMirrorEncryptedToken,
  fetchEncryptedVaultBlobFromFirestore,
  loadEncryptedBlobFromWorkspaceSeedSync,
  persistEncryptedVaultBlobToFirestore,
  saveEncryptedBlobToWorkspaceSeedSync
} from '../persistentWorkspaceVault.ts';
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
  autonomousPermissionsMigratedV2?: boolean;
  actorKey: string;
  settings: DevModeSettings;
  providers: StoredProviderRecord[];
  taskRouting: DevTaskRoutingConfig;
  permissions: DevToolPermissionRule[];
  mcpServers: StoredMcpServerRecord[];
  usage: DevUsageStats;
  toolHistory: DevToolExecutionRecord[];
  toolApprovals: DevPendingToolApproval[];
  diagnostics: DevDiagnosticLogEntry[];
  conversations: DevAgentConversation[];
}

export const DEFAULT_DEV_TOOL_PERMISSIONS: DevToolPermissionRule[] = [
  // =========================================================================
  // LEVEL 1 — Read & Inspect (Default: allow-approved)
  // =========================================================================
  {
    tool: 'read_github_repo',
    label: 'Read Approved GitHub Repository',
    description:
      'Level 1 (Read & Inspect): Read-only access to the approved public repository tree, directories, and source files (github.list_repository_files, github.read_file).',
    category: 'read',
    tier: 'level1-read-inspect',
    level: 'allow-approved',
    requiresConfirmationWhenDestructive: false
  },
  {
    tool: 'read_workspace_filesystem',
    label: 'Read Application Workspace Filesystem',
    description:
      'Level 1 (Read & Inspect): List and read application project files (filesystem.list, filesystem.read) with secret & .env protection.',
    category: 'read',
    tier: 'level1-read-inspect',
    level: 'allow-approved',
    requiresConfirmationWhenDestructive: false
  },
  {
    tool: 'analyze_uploaded_files',
    label: 'Inspect & Analyze Uploaded Files & Media',
    description:
      'Level 1 (Read & Inspect): Analyze user-uploaded screenshots, PDFs, DOCX, source code, ZIP bundles, audio, short videos, and error logs (media.upload, media.inspect, media.analyze).',
    category: 'read',
    tier: 'level1-read-inspect',
    level: 'allow-approved',
    requiresConfirmationWhenDestructive: false
  },
  {
    tool: 'read_project',
    label: 'Read Studio Project Metadata & Scenes',
    description:
      'Level 1 (Read & Inspect): Inspect video project scenes, timeline structure, subtitle summary, and studio settings.',
    category: 'read',
    tier: 'level1-read-inspect',
    level: 'allow-approved',
    requiresConfirmationWhenDestructive: false
  },
  {
    tool: 'read_assets',
    label: 'Read Project & VoiceLab Assets',
    description:
      'Level 1 (Read & Inspect): List project asset metadata (images, SVGs, audio, video, fonts, subtitles) and owned VoiceLab TTS clips.',
    category: 'read',
    tier: 'level1-read-inspect',
    level: 'allow-approved',
    requiresConfirmationWhenDestructive: false
  },
  {
    tool: 'read_source_code',
    label: 'Read & Validate Studio Source Code',
    description:
      'Level 1 (Read & Inspect): Inspect and validate HTML, CSS, JS, React/TSX, and SVG source files on demand.',
    category: 'read',
    tier: 'level1-read-inspect',
    level: 'allow-approved',
    requiresConfirmationWhenDestructive: false
  },
  {
    tool: 'inspect_hybrid_workers',
    label: 'Inspect Hybrid Workers & Render Queue',
    description:
      'Level 1 (Read & Inspect): Inspect connected Android, Computer, and Cloud Render Workers health, capabilities, and active render queue status.',
    category: 'read',
    tier: 'level1-read-inspect',
    level: 'allow-approved',
    requiresConfirmationWhenDestructive: false
  },

  // =========================================================================
  // LEVEL 2 — Modify & Execute (Autonomous Full Access Enabled by Default)
  // =========================================================================
  {
    tool: 'write_workspace_filesystem',
    label: 'Create & Edit Workspace Project Files',
    description:
      'Level 2 (Modify & Execute): Create new files and modify existing source code files in the application workspace (filesystem.create, filesystem.write).',
    category: 'write',
    tier: 'level2-modify-execute',
    level: 'allow-approved',
    requiresConfirmationWhenDestructive: false
  },
  {
    tool: 'execute_terminal_sandbox',
    label: 'Execute Restricted Sandbox Terminal, Build & Test',
    description:
      'Level 2 (Modify & Execute): Run allowlisted terminal commands, TypeScript/Vite builds, and verification tests (terminal.execute, terminal.get_output, project.build, project.test).',
    category: 'write',
    tier: 'level2-modify-execute',
    level: 'allow-approved',
    requiresConfirmationWhenDestructive: false
  },
  {
    tool: 'create_scene',
    label: 'Create Scene',
    description: 'Level 2 (Modify & Execute): Insert new scenes directly into the active video project.',
    category: 'write',
    tier: 'level2-modify-execute',
    level: 'allow-approved',
    requiresConfirmationWhenDestructive: false
  },
  {
    tool: 'edit_scene',
    label: 'Edit Scene & Studio Code',
    description: 'Level 2 (Modify & Execute): Modify scene title, background, duration, transitions, or studio code.',
    category: 'write',
    tier: 'level2-modify-execute',
    level: 'allow-approved',
    requiresConfirmationWhenDestructive: false
  },
  {
    tool: 'create_layer',
    label: 'Create Layer',
    description: 'Level 2 (Modify & Execute): Add text, shape, SVG, graphic, or animation layers to a scene.',
    category: 'write',
    tier: 'level2-modify-execute',
    level: 'allow-approved',
    requiresConfirmationWhenDestructive: false
  },
  {
    tool: 'edit_layer',
    label: 'Edit Layer',
    description: 'Level 2 (Modify & Execute): Modify text content, typography, layout coordinates, styles, or opacity.',
    category: 'write',
    tier: 'level2-modify-execute',
    level: 'allow-approved',
    requiresConfirmationWhenDestructive: false
  },
  {
    tool: 'modify_timeline',
    label: 'Modify Timeline & Checkpoints',
    description: 'Level 2 (Modify & Execute): Adjust tracks, clip timing, scene sequencing, FPS, or save version snapshots.',
    category: 'write',
    tier: 'level2-modify-execute',
    level: 'allow-approved',
    requiresConfirmationWhenDestructive: false
  },
  {
    tool: 'edit_keyframes',
    label: 'Edit Keyframes & Animation',
    description: 'Level 2 (Modify & Execute): Update animation easing presets, motion curves, or layer keyframes.',
    category: 'write',
    tier: 'level2-modify-execute',
    level: 'allow-approved',
    requiresConfirmationWhenDestructive: false
  },
  {
    tool: 'import_assets',
    label: 'Import VoiceLab Audio / Assets',
    description: 'Level 2 (Modify & Execute): Attach existing owned VoiceLab audio or SVG/text assets into the project.',
    category: 'write',
    tier: 'level2-modify-execute',
    level: 'allow-approved',
    requiresConfirmationWhenDestructive: false
  },
  {
    tool: 'modify_subtitles',
    label: 'Modify Subtitles',
    description: 'Level 2 (Modify & Execute): Create, update, or style Bengali/English subtitle cues and presets.',
    category: 'write',
    tier: 'level2-modify-execute',
    level: 'allow-approved',
    requiresConfirmationWhenDestructive: false
  },
  {
    tool: 'modify_render_settings',
    label: 'Modify Render Settings',
    description: 'Level 2 (Modify & Execute): Update aspect ratio, resolution, FPS, codec, or hybrid executor target.',
    category: 'write',
    tier: 'level2-modify-execute',
    level: 'allow-approved',
    requiresConfirmationWhenDestructive: false
  },
  {
    tool: 'export_video',
    label: 'Prepare Export Manifest & Render Handoff',
    description: 'Level 2 (Modify & Execute): Prepare project validation, export manifest metadata, or hybrid worker render handoff.',
    category: 'write',
    tier: 'level2-modify-execute',
    level: 'allow-approved',
    requiresConfirmationWhenDestructive: false
  },
  {
    tool: 'access_external_mcp',
    label: 'Access Connected External MCP Tools',
    description: 'Level 2 (Modify & Execute): Allow AI agent to list and invoke tools on enabled external MCP servers (mcp.list_tools, mcp.call_tool).',
    category: 'external',
    tier: 'level2-modify-execute',
    level: 'allow-approved',
    requiresConfirmationWhenDestructive: false
  },

  // =========================================================================
  // LEVEL 3 — Scene/Layer Removal & System Operations (Autonomous Enabled by Default)
  // =========================================================================
  {
    tool: 'delete_scene',
    label: 'Delete Scene',
    description: 'Level 3: Remove an existing scene from the project (auto-backup version snapshot saved before removal).',
    category: 'destructive',
    tier: 'level3-sensitive',
    level: 'allow-approved',
    requiresConfirmationWhenDestructive: false
  },
  {
    tool: 'delete_layer',
    label: 'Delete Layer',
    description: 'Level 3: Remove a layer from a scene (auto-backup version snapshot saved before removal).',
    category: 'destructive',
    tier: 'level3-sensitive',
    level: 'allow-approved',
    requiresConfirmationWhenDestructive: false
  },
  {
    tool: 'sensitive_system_operations',
    label: 'Sensitive & System Operations',
    description:
      'Level 3: Project resets, asset cleanup, or deployment preparation (sandbox security boundaries remain enforced).',
    category: 'destructive',
    tier: 'level3-sensitive',
    level: 'allow-approved',
    requiresConfirmationWhenDestructive: false
  },

  // =========================================================================
  // AUTONOMOUS MEDIA PRODUCTION CAPABILITIES (Least-Privilege Active Tools)
  // =========================================================================
  {
    tool: 'use_voice_studio_tts',
    label: 'Voice Studio TTS & Multi-Scene Voice-Over',
    description:
      'Level 2 (Media Production): Generate validated neural speech & full project voice-overs, apply Pronunciation Dictionary, and attach audio directly to Project Timeline.',
    category: 'write',
    tier: 'level2-modify-execute',
    level: 'allow-approved',
    requiresConfirmationWhenDestructive: false
  },
  {
    tool: 'use_voice_cloning_authorized',
    label: 'Authorized Voice Cloning (Consented Profiles Only)',
    description:
      'Level 2 (Media Production): Generate speech using caller-owned or public consented saved VoiceLab cloned voices (strictly blocks unauthorized/unconsented voices).',
    category: 'write',
    tier: 'level2-modify-execute',
    level: 'allow-approved',
    requiresConfirmationWhenDestructive: false
  },
  {
    tool: 'use_subtitle_srt_studio',
    label: 'Subtitle & SRT Studio (Generate, Align & Import)',
    description:
      'Level 2 (Media Production): Generate Audio-to-SRT or acoustic-aligned script SRT subtitles, validate narration sync, and import directly into Project Subtitles & Timeline.',
    category: 'write',
    tier: 'level2-modify-execute',
    level: 'allow-approved',
    requiresConfirmationWhenDestructive: false
  },
  {
    tool: 'use_sound_music_studio',
    label: 'Sound Effects, Background Music & Audio Mixing',
    description:
      'Level 2 (Media Production): Generate royalty-free SFX, transitions, ambient beds, background music, and FFmpeg multi-track mixes with narration ducking.',
    category: 'write',
    tier: 'level2-modify-execute',
    level: 'allow-approved',
    requiresConfirmationWhenDestructive: false
  },
  {
    tool: 'use_asset_library',
    label: 'Shared Reusable Starter Asset Library (Read & Copy)',
    description:
      'Level 2 (Media Production): Browse Shared Starter Assets and duplicate them safely into project storage/scenes without altering or deleting shared originals.',
    category: 'write',
    tier: 'level2-modify-execute',
    level: 'allow-approved',
    requiresConfirmationWhenDestructive: false
  },
  {
    tool: 'use_pronunciation_lexicon',
    label: 'Shared Pronunciation Dictionary & Voice Lexicon',
    description:
      'Level 2 (Media Production): Consult and save Bengali/Arabic/Islamic/English/Technical pronunciation rules for TTS without modifying original display scripts.',
    category: 'write',
    tier: 'level2-modify-execute',
    level: 'allow-approved',
    requiresConfirmationWhenDestructive: false
  },
  {
    tool: 'render_and_validate_video',
    label: 'Cloud FFmpeg Video Rendering & Quality Validation',
    description:
      'Level 2 (Media Production): Execute real FFmpeg MP4/WebM rendering and mandatory frame, Bengali glyph, and speech-integrity QA validation.',
    category: 'write',
    tier: 'level2-modify-execute',
    level: 'allow-approved',
    requiresConfirmationWhenDestructive: false
  },

  // =========================================================================
  // LEVEL 3 — Sensitive Security Boundaries (Strictly Gated / Restricted)
  // =========================================================================
  {
    tool: 'manage_provider_credentials',
    label: 'Manage API Keys & Provider Credentials (Restricted)',
    description:
      'Level 3 (Sensitive Boundary): Viewing, exporting, or mutating raw API keys and external provider credentials is blocked for AI Agents.',
    category: 'destructive',
    tier: 'level3-sensitive',
    level: 'restricted',
    requiresConfirmationWhenDestructive: true
  },
  {
    tool: 'delete_shared_library_assets',
    label: 'Delete Shared Starter Library Assets (Restricted)',
    description:
      'Level 3 (Sensitive Boundary): Deleting or mutating shared starter library originals requires explicit user action and is restricted for AI Agents.',
    category: 'destructive',
    tier: 'level3-sensitive',
    level: 'restricted',
    requiresConfirmationWhenDestructive: true
  },
  {
    tool: 'external_publish_deploy',
    label: 'External Publishing & Production Deployment (Restricted)',
    description:
      'Level 3 (Sensitive Boundary): Publishing media externally or modifying production deployment targets requires explicit user authorization.',
    category: 'external',
    tier: 'level3-sensitive',
    level: 'restricted',
    requiresConfirmationWhenDestructive: true
  }
];

function createDefaultWorkspace(actorKey: string): ActorDevModeWorkspaceFile {
  return {
    schemaVersion: 1,
    autonomousPermissionsMigratedV2: true,
    actorKey,
    settings: {
      enabled: true,
      confirmDestructiveActions: false,
      warnOnLargeContextChars: 45_000,
      defaultMaxAgentSteps: 10,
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
    toolApprovals: [],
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

interface DevModeVaultSnapshot {
  schemaVersion: 1;
  actorKey: string;
  settings: DevModeSettings;
  providers: StoredProviderRecord[];
  taskRouting: DevTaskRoutingConfig;
  permissions: DevToolPermissionRule[];
  mcpServers: StoredMcpServerRecord[];
}

function buildVaultSnapshot(ws: ActorDevModeWorkspaceFile): DevModeVaultSnapshot {
  return {
    schemaVersion: 1,
    actorKey: ws.actorKey,
    settings: ws.settings,
    providers: ws.providers,
    taskRouting: ws.taskRouting,
    permissions: ws.permissions,
    mcpServers: ws.mcpServers
  };
}

function getDevModeSeedSlotKey(actorKey: string): string {
  return `dev_mode::${actorKey}`;
}

function persistWorkspaceSeedBackup(ws: ActorDevModeWorkspaceFile): void {
  try {
    saveEncryptedBlobToWorkspaceSeedSync({
      slotKey: getDevModeSeedSlotKey(ws.actorKey),
      vaultCategory: 'dev_mode',
      ownerKey: ws.actorKey,
      payload: buildVaultSnapshot(ws)
    });
  } catch {
    // Best-effort workspace seed persistence
  }
}

function normalizePermissionsWithDefaults(
  incoming?: DevToolPermissionRule[],
  autoUpgradeAskToAllow = false
): DevToolPermissionRule[] {
  return DEFAULT_DEV_TOOL_PERMISSIONS.map((def) => {
    const existing = incoming?.find((p) => p.tool === def.tool);
    let nextLevel: DevPermissionLevel = existing ? existing.level : def.level;
    if (autoUpgradeAskToAllow && nextLevel === 'ask-before-changes') {
      nextLevel = 'allow-approved';
    }
    return { ...def, level: nextLevel };
  });
}

function rekeyProviderRecordForActor(
  rec: StoredProviderRecord,
  fromActorKey: string,
  toActorKey: string
): StoredProviderRecord | null {
  try {
    const sourceAad = `${fromActorKey}::${rec.providerId}`;
    const creds = decryptDevSecretPayload<DecryptedProviderCredentials>(
      rec.encryptedCredentials,
      sourceAad
    );
    if (fromActorKey === toActorKey) {
      return rec;
    }
    const targetAad = `${toActorKey}::${rec.providerId}`;
    return {
      ...rec,
      encryptedCredentials: encryptDevSecretPayload<DecryptedProviderCredentials>(creds, targetAad)
    };
  } catch {
    return null;
  }
}

function rekeyMcpRecordForActor(
  rec: StoredMcpServerRecord,
  fromActorKey: string,
  toActorKey: string
): StoredMcpServerRecord | null {
  if (!rec.encryptedAuth || rec.authType === 'none') {
    return rec;
  }
  try {
    const sourceAad = `${fromActorKey}::${rec.serverId}`;
    const dec = decryptDevSecretPayload<{ authToken: string }>(rec.encryptedAuth, sourceAad);
    if (fromActorKey === toActorKey) {
      return rec;
    }
    const targetAad = `${toActorKey}::${rec.serverId}`;
    return {
      ...rec,
      encryptedAuth: encryptDevSecretPayload({ authToken: dec.authToken }, targetAad)
    };
  } catch {
    return null;
  }
}

function mergeVaultSnapshotIntoWorkspace(
  ws: ActorDevModeWorkspaceFile,
  snapshot: Partial<DevModeVaultSnapshot> | null | undefined,
  sourceOwnerKey: string
): { changed: boolean; restoredProvidersCount: number } {
  if (!snapshot || typeof snapshot !== 'object') {
    return { changed: false, restoredProvidersCount: 0 };
  }

  let changed = false;
  let restoredProvidersCount = 0;
  const hadProvidersInitially = ws.providers.length > 0;
  const hadMcpInitially = ws.mcpServers.length > 0;
  const fromKey = String(snapshot.actorKey || sourceOwnerKey || ws.actorKey).trim();

  if (Array.isArray(snapshot.providers) && snapshot.providers.length > 0) {
    const existingIds = new Set(ws.providers.map((p) => p.providerId));
    for (const candidate of snapshot.providers) {
      if (!candidate?.providerId || existingIds.has(candidate.providerId)) continue;
      const verified = rekeyProviderRecordForActor(candidate, fromKey, ws.actorKey);
      if (!verified) continue;
      ws.providers.push(verified);
      existingIds.add(verified.providerId);
      restoredProvidersCount += 1;
      changed = true;
    }
    if (ws.providers.length > 0 && !ws.providers.some((p) => p.isDefault)) {
      ws.providers[0].isDefault = true;
      changed = true;
    }
  }

  if (Array.isArray(snapshot.mcpServers) && snapshot.mcpServers.length > 0) {
    const existingIds = new Set(ws.mcpServers.map((s) => s.serverId));
    for (const candidate of snapshot.mcpServers) {
      if (!candidate?.serverId || existingIds.has(candidate.serverId)) continue;
      const verified = rekeyMcpRecordForActor(candidate, fromKey, ws.actorKey);
      if (!verified) continue;
      ws.mcpServers.push(verified);
      existingIds.add(verified.serverId);
      changed = true;
    }
  }

  if (!hadProvidersInitially && !hadMcpInitially && changed) {
    if (snapshot.settings && typeof snapshot.settings === 'object') {
      ws.settings = { ...ws.settings, ...snapshot.settings };
    }
    if (snapshot.taskRouting && typeof snapshot.taskRouting === 'object') {
      ws.taskRouting = {
        autoRoutingEnabled: Boolean(snapshot.taskRouting.autoRoutingEnabled),
        routes: {
          ...ws.taskRouting.routes,
          ...(snapshot.taskRouting.routes || {})
        }
      };
    }
    if (Array.isArray(snapshot.permissions) && snapshot.permissions.length > 0) {
      ws.permissions = normalizePermissionsWithDefaults(snapshot.permissions, true);
    }
    ws.settings.confirmDestructiveActions = false;
  }

  return { changed, restoredProvidersCount };
}

function readActorWorkspace(actor: CallerActorContext): ActorDevModeWorkspaceFile {
  const actorKey = resolveDevActorKey(actor);
  const filePath = getWorkspaceFilePath(actorKey);
  if (!fs.existsSync(filePath)) {
    const defaults = createDefaultWorkspace(actorKey);
    const seedSnapshot = loadEncryptedBlobFromWorkspaceSeedSync<DevModeVaultSnapshot>({
      slotKey: getDevModeSeedSlotKey(actorKey),
      vaultCategory: 'dev_mode',
      ownerKey: actorKey
    });
    if (seedSnapshot) {
      mergeVaultSnapshotIntoWorkspace(defaults, seedSnapshot, seedSnapshot.actorKey || actorKey);
    }
    return defaults;
  }
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<ActorDevModeWorkspaceFile>;
    const defaults = createDefaultWorkspace(actorKey);
    const needsAutoApproveMigration = parsed.autonomousPermissionsMigratedV2 !== true;
    const mergedPerms = normalizePermissionsWithDefaults(
      parsed.permissions,
      needsAutoApproveMigration
    );
    const mergedMcpServers = (Array.isArray(parsed.mcpServers) ? parsed.mcpServers : []).map((srv) => {
      if (!needsAutoApproveMigration) return srv;
      const upgradedToolPerms: Record<string, DevPermissionLevel> = {};
      for (const [tName, lvl] of Object.entries(srv.toolPermissions || {})) {
        upgradedToolPerms[tName] = lvl === 'ask-before-changes' ? 'allow-approved' : lvl;
      }
      return { ...srv, toolPermissions: upgradedToolPerms };
    });
    const mergedSettings: DevModeSettings = {
      ...defaults.settings,
      ...(parsed.settings || {}),
      ...(needsAutoApproveMigration
        ? {
            confirmDestructiveActions: false,
            defaultMaxAgentSteps: Math.max(10, Number(parsed.settings?.defaultMaxAgentSteps || 10))
          }
        : {})
    };
    const nextWs: ActorDevModeWorkspaceFile = {
      ...defaults,
      ...parsed,
      autonomousPermissionsMigratedV2: true,
      actorKey,
      settings: mergedSettings,
      providers: Array.isArray(parsed.providers) ? parsed.providers : [],
      taskRouting: {
        autoRoutingEnabled: Boolean(parsed.taskRouting?.autoRoutingEnabled),
        routes: {
          ...defaults.taskRouting.routes,
          ...(parsed.taskRouting?.routes || {})
        }
      },
      permissions: mergedPerms,
      mcpServers: mergedMcpServers,
      usage: {
        ...defaults.usage,
        ...(parsed.usage || {}),
        byProvider: { ...(parsed.usage?.byProvider || {}) }
      },
      toolHistory: Array.isArray(parsed.toolHistory) ? parsed.toolHistory : [],
      toolApprovals: Array.isArray(parsed.toolApprovals) ? parsed.toolApprovals : [],
      diagnostics: Array.isArray(parsed.diagnostics) ? parsed.diagnostics : [],
      conversations: Array.isArray(parsed.conversations) ? parsed.conversations : []
    };
    if (needsAutoApproveMigration) {
      try {
        const tmpPath = `${filePath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
        fs.writeFileSync(tmpPath, JSON.stringify(nextWs, null, 2), {
          encoding: 'utf8',
          mode: 0o600
        });
        fs.renameSync(tmpPath, filePath);
      } catch {
        // Non-fatal; in-memory migrated workspace is already returned
      }
    }
    return nextWs;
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
  persistWorkspaceSeedBackup(workspace);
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

const ADMIN_OWNER_EMAILS = new Set(['foysalvvvvbbbb@gmail.com']);
const ADMIN_OWNER_UIDS = new Set(['iFnfV0iepKR1OWAzE60nTOAsERl2']);
const NON_ADMIN_DEFAULT_DAILY_REQ_LIMIT = 150;
const NON_ADMIN_MAX_DAILY_REQ_LIMIT = 250;
const NON_ADMIN_MAX_DAILY_TOKEN_HARD_LIMIT = 500_000;

export function isAdminActor(actor: CallerActorContext): boolean {
  if (!actor) return false;
  if (actor.isOwner === true) return true;
  const role = String((actor as any).role || '').toUpperCase();
  if (role === 'OWNER' || role === 'ADMIN' || role === 'SUPER_ADMIN') {
    return true;
  }
  if (actor.email && ADMIN_OWNER_EMAILS.has(actor.email.trim().toLowerCase())) {
    return true;
  }
  if (actor.uid && ADMIN_OWNER_UIDS.has(actor.uid.trim())) {
    return true;
  }
  return false;
}

function buildDeveloperStateFromWorkspace(
  actor: CallerActorContext,
  ws: ActorDevModeWorkspaceFile
): DevDeveloperState {
  const isAdmin = isAdminActor(actor);
  return {
    isOwner: isAdmin,
    settings: {
      ...ws.settings,
      isAdminUnlimited: isAdmin
    },
    providers: ws.providers.map(toProviderPublicSummary),
    taskRouting: ws.taskRouting,
    permissions: ws.permissions,
    mcpServers: ws.mcpServers.map(toMcpServerSummary),
    usage: ws.usage,
    toolHistory: ws.toolHistory,
    toolApprovals: ws.toolApprovals,
    diagnostics: ws.diagnostics,
    conversations: ws.conversations
  };
}

export function getDeveloperStateForActor(actor: CallerActorContext): DevDeveloperState {
  const ws = readActorWorkspace(actor);
  return buildDeveloperStateFromWorkspace(actor, ws);
}

export function getDeveloperEncryptedMirrorTokenForActor(actor: CallerActorContext): string {
  const ws = readActorWorkspace(actor);
  return createClientMirrorEncryptedToken({
    vaultCategory: 'dev_mode',
    ownerKey: ws.actorKey,
    payload: buildVaultSnapshot(ws)
  });
}

export async function syncAndHydrateDeveloperStateForActor(
  actor: CallerActorContext,
  clientMirrorToken?: string | null
): Promise<{
  state: DevDeveloperState;
  encryptedVaultToken: string;
  restoredProvidersCount: number;
}> {
  return enqueueDevStore(async () => {
    const actorKey = resolveDevActorKey(actor);
    const hadLocalDiskFile = fs.existsSync(getWorkspaceFilePath(actorKey));
    const ws = readActorWorkspace(actor);

    let changed = !hadLocalDiskFile && (ws.providers.length > 0 || ws.mcpServers.length > 0);
    let restoredProvidersCount = !hadLocalDiskFile ? ws.providers.length : 0;

    // 1. Hydrate from workspace seed vault if any missing records exist
    const seedSnapshot = loadEncryptedBlobFromWorkspaceSeedSync<DevModeVaultSnapshot>({
      slotKey: getDevModeSeedSlotKey(actorKey),
      vaultCategory: 'dev_mode',
      ownerKey: actorKey
    });
    if (seedSnapshot) {
      const mergedSeed = mergeVaultSnapshotIntoWorkspace(
        ws,
        seedSnapshot,
        seedSnapshot.actorKey || actorKey
      );
      if (mergedSeed.changed) changed = true;
      restoredProvidersCount += mergedSeed.restoredProvidersCount;
    }

    // 2. Hydrate from browser client-mirror encrypted token (strictly verifying actor ownership)
    if (typeof clientMirrorToken === 'string' && clientMirrorToken.trim().length > 0) {
      const decoded = decodeClientMirrorEncryptedToken<DevModeVaultSnapshot>({
        tokenBase64: clientMirrorToken,
        vaultCategory: 'dev_mode'
      });
      const isMatchingOwner =
        decoded &&
        (decoded.ownerKey === actorKey ||
          Boolean(actor.sessionId && decoded.ownerKey === `sid_${actor.sessionId}`));
      if (decoded && isMatchingOwner) {
        const mergedMirror = mergeVaultSnapshotIntoWorkspace(
          ws,
          decoded.data,
          decoded.ownerKey
        );
        if (mergedMirror.changed) changed = true;
        restoredProvidersCount += mergedMirror.restoredProvidersCount;
      }
    }

    // 3. Hydrate from Cloud Firestore user vault (when authenticated with Firebase ID token)
    if (actor.uid && actor.firebaseIdToken) {
      const cloudSnapshot = await fetchEncryptedVaultBlobFromFirestore<DevModeVaultSnapshot>({
        actor,
        blobId: 'dev_mode_workspace',
        vaultCategory: 'dev_mode'
      });
      if (cloudSnapshot) {
        const mergedCloud = mergeVaultSnapshotIntoWorkspace(
          ws,
          cloudSnapshot,
          cloudSnapshot.actorKey || actorKey
        );
        if (mergedCloud.changed) changed = true;
        restoredProvidersCount += mergedCloud.restoredProvidersCount;
      }
    }

    if (changed) {
      await writeActorWorkspace(ws);
    }

    const snapshot = buildVaultSnapshot(ws);

    // Best-effort non-blocking cloud sync back to Firestore when authenticated
    if (actor.uid && actor.firebaseIdToken && (ws.providers.length > 0 || ws.mcpServers.length > 0)) {
      void persistEncryptedVaultBlobToFirestore({
        actor,
        blobId: 'dev_mode_workspace',
        vaultCategory: 'dev_mode',
        payload: snapshot
      }).catch(() => {
        // Non-fatal cloud backup failure
      });
    }

    return {
      state: buildDeveloperStateFromWorkspace(actor, ws),
      encryptedVaultToken: createClientMirrorEncryptedToken({
        vaultCategory: 'dev_mode',
        ownerKey: ws.actorKey,
        payload: snapshot
      }),
      restoredProvidersCount
    };
  });
}

export async function updateDevModeSettingsForActor(
  actor: CallerActorContext,
  patch: Partial<DevModeSettings>
): Promise<DevModeSettings> {
  return enqueueDevStore(async () => {
    const ws = readActorWorkspace(actor);
    const isAdmin = isAdminActor(actor);
    const maxHardTokens = isAdmin ? 100_000_000 : NON_ADMIN_MAX_DAILY_TOKEN_HARD_LIMIT;
    const maxWarnTokens = isAdmin ? 50_000_000 : NON_ADMIN_MAX_DAILY_TOKEN_HARD_LIMIT;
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
        patch.dailyTokenWarningLimit <= maxWarnTokens
          ? Math.round(patch.dailyTokenWarningLimit)
          : Math.min(ws.settings.dailyTokenWarningLimit || 200_000, maxWarnTokens),
      dailyTokenHardLimit:
        typeof patch.dailyTokenHardLimit === 'number' &&
        Number.isFinite(patch.dailyTokenHardLimit) &&
        patch.dailyTokenHardLimit >= 20_000 &&
        patch.dailyTokenHardLimit <= maxHardTokens
          ? Math.round(patch.dailyTokenHardLimit)
          : Math.min(ws.settings.dailyTokenHardLimit || 500_000, maxHardTokens),
      isAdminUnlimited: isAdmin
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
      tier: 'level2-modify-execute',
      level: 'allow-approved',
      requiresConfirmationWhenDestructive: false
    }
  );
}

export async function createPendingToolApprovalForActor(
  actor: CallerActorContext,
  input: {
    conversationId: string;
    projectId: string | null;
    toolName: string;
    permissionTool: DevToolName;
    tier: DevPermissionTier;
    summary: string;
    args: Record<string, unknown>;
    diffPreview?: string;
  }
): Promise<DevPendingToolApproval> {
  return enqueueDevStore(async () => {
    const ws = readActorWorkspace(actor);
    const approval: DevPendingToolApproval = {
      approvalId: `appr_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
      conversationId: input.conversationId,
      projectId: input.projectId,
      toolName: input.toolName,
      permissionTool: input.permissionTool,
      tier: input.tier,
      summary: input.summary,
      args: input.args,
      diffPreview: input.diffPreview,
      status: 'pending',
      createdAt: new Date().toISOString(),
      decidedAt: null
    };
    ws.toolApprovals = [approval, ...(ws.toolApprovals || [])].slice(0, 120);
    await writeActorWorkspace(ws);
    return approval;
  });
}

export function getPendingToolApprovalForActor(
  actor: CallerActorContext,
  approvalId: string
): DevPendingToolApproval {
  const cleanId = String(approvalId || '').trim();
  if (!SAFE_ID_REGEX.test(cleanId)) {
    throw new DevModeStoreError(400, 'INVALID_APPROVAL_ID', 'Invalid tool approval ID.');
  }
  const ws = readActorWorkspace(actor);
  const found = (ws.toolApprovals || []).find((a) => a.approvalId === cleanId);
  if (!found) {
    throw new DevModeStoreError(404, 'APPROVAL_NOT_FOUND', `Tool approval "${cleanId}" not found.`);
  }
  return found;
}

export async function updatePendingToolApprovalForActor(
  actor: CallerActorContext,
  approvalId: string,
  patch: {
    status: DevPendingToolApproval['status'];
    resultSummary?: string;
    resultPayload?: Record<string, unknown>;
  }
): Promise<DevPendingToolApproval> {
  const cleanId = String(approvalId || '').trim();
  return enqueueDevStore(async () => {
    const ws = readActorWorkspace(actor);
    const idx = (ws.toolApprovals || []).findIndex((a) => a.approvalId === cleanId);
    if (idx === -1) {
      throw new DevModeStoreError(404, 'APPROVAL_NOT_FOUND', `Tool approval "${cleanId}" not found.`);
    }
    const updated: DevPendingToolApproval = {
      ...ws.toolApprovals[idx],
      status: patch.status,
      resultSummary: patch.resultSummary ?? ws.toolApprovals[idx].resultSummary,
      resultPayload: patch.resultPayload ?? ws.toolApprovals[idx].resultPayload,
      decidedAt: new Date().toISOString()
    };
    ws.toolApprovals[idx] = updated;

    // Also sync status inside any conversation message holding this pending approval card
    for (const conv of ws.conversations) {
      for (const msg of conv.messages) {
        if (Array.isArray(msg.pendingToolApprovals)) {
          msg.pendingToolApprovals = msg.pendingToolApprovals.map((item) =>
            item.approvalId === cleanId ? updated : item
          );
        }
      }
    }

    await writeActorWorkspace(ws);
    return updated;
  });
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
        nextPerms[tool.name] = 'allow-approved';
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
// Admin / Owner has NO daily request or token limit (Unlimited).
// All other users remain subject to daily request and token limits.
export function checkProviderDailyLimitForActor(
  actor: CallerActorContext,
  providerId: string
): { warningMessage: string | null } {
  if (isAdminActor(actor)) {
    return { warningMessage: null };
  }

  const ws = readActorWorkspace(actor);
  const prov = ws.providers.find((p) => p.providerId === providerId);
  const todayKey = new Date().toISOString().slice(0, 10);

  const effectiveDailyReqLimit =
    prov && typeof prov.dailyRequestLimit === 'number' && prov.dailyRequestLimit > 0
      ? Math.min(prov.dailyRequestLimit, NON_ADMIN_MAX_DAILY_REQ_LIMIT)
      : NON_ADMIN_DEFAULT_DAILY_REQ_LIMIT;

  if (prov) {
    const entry = ws.usage.byProvider[providerId];
    if (entry && entry.todayDateKey === todayKey && entry.todayRequests >= effectiveDailyReqLimit) {
      throw new DevModeStoreError(
        429,
        'PROVIDER_DAILY_LIMIT_REACHED',
        `Daily Agent usage limit reached for "${prov.name}" (${effectiveDailyReqLimit} requests today). Daily limit resets tomorrow.`
      );
    }
  }

  const todayTokens = ws.usage.todayDateKey === todayKey ? ws.usage.todayTokens || 0 : 0;
  const hardLimit = Math.min(
    ws.settings.dailyTokenHardLimit || NON_ADMIN_MAX_DAILY_TOKEN_HARD_LIMIT,
    NON_ADMIN_MAX_DAILY_TOKEN_HARD_LIMIT
  );
  const warnLimit = Math.min(
    ws.settings.dailyTokenWarningLimit || 200_000,
    hardLimit
  );

  if (todayTokens >= hardLimit) {
    throw new DevModeStoreError(
      429,
      'DAILY_TOKEN_LIMIT_REACHED',
      `Daily AI Agent token limit reached (${todayTokens.toLocaleString()} / ${hardLimit.toLocaleString()} tokens). Daily limit resets tomorrow.`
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
