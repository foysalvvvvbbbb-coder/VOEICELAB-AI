import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type {
  DevMcpServerSummary,
  DevPendingToolApproval,
  DevToolExecutionRecord,
  DevToolName
} from '../../types/productionDevMode.ts';
import type {
  ProductionAiRevision,
  ProductionAiRevisionPatch,
  ProductionCodeValidationReport,
  ProductionProject
} from '../../types/productionStudio.ts';
import { validateProductionCodeBundle } from '../../utils/productionAiInterpreter.ts';
import type { CallerActorContext } from '../externalStudioStore.ts';
import {
  detectFfmpegCapabilities,
  enqueueRenderJobForActor,
  getRenderJobForActor,
  getRenderSystemTelemetryForActor,
  listRenderJobsForActor
} from '../phase6/renderQueueStore.ts';
import { listWorkersForActor } from '../phase6/workerSecurityManager.ts';
import {
  discoverProductionToolRegistryForActor,
  recordProductionToolUsage
} from '../mediaProduction/productionToolCatalog.ts';
import {
  generateAuthorizedClonedVoiceSpeech,
  generateValidatedTtsAudio,
  listAvailableVoiceStudioCapabilities,
  produceFullProjectVoiceOver
} from '../mediaProduction/voiceProductionService.ts';
import {
  generateProjectSubtitles,
  validateSubtitlesAgainstNarration
} from '../mediaProduction/subtitleProductionService.ts';
import {
  generateProjectBackgroundMusic,
  generateProjectSoundEffect,
  listSoundAndMusicPresets,
  mixAndSynchronizeProjectAudio,
  type BackgroundMusicPresetId,
  type SoundEffectPresetId
} from '../mediaProduction/soundAudioProductionService.ts';
import {
  listSharedLibraryAssets,
  materializeSharedAssetIntoProject,
  type SharedAssetCategory
} from '../mediaProduction/sharedAssetLibrary.ts';
import {
  applyPronunciationLexiconForTts,
  listPronunciationEntriesForActor,
  upsertPronunciationEntryForActor,
  type PronunciationCategory,
  type PronunciationLanguage
} from '../mediaProduction/pronunciationDictionaryStore.ts';
import {
  attachAudioAssetsToProjectTimelineSafe,
  attachMediaAssetToScene,
  buildPreviewProjectComposition,
  getCompleteProjectTimeline,
  updateTimelineSceneDirect,
  updateTimelineSubtitlesDirect,
  validateProjectBeforeRender
} from '../mediaProduction/timelineIntegrationService.ts';
import {
  generateVisualAssetForProject
} from '../mediaProduction/visualGenerationService.ts';
import {
  acceptProjectRevisionForActor,
  buildProductionManifest,
  compareProjectVersionForActor,
  createProjectRevisionProposalForActor,
  getProductionProjectForActor,
  importVoiceLabTtsAudioIntoProject,
  listProjectAssetsForActor,
  migrateAndCleanProjectLegacySceneReferences,
  updateProductionProject
} from '../productionStudioStore.ts';
import {
  applyInstructionToProductionRunForActor,
  applySelectiveAiRevisionForActor,
  cancelProductionRunForActor,
  getProductionRunForActor,
  listProductionRunsForProjectForActor,
  pauseProductionRunForActor,
  resumeProductionRunForActor,
  retryFailedProductionStageForActor,
  startProductionRunForActor
} from '../productionPipelineEngine.ts';
import { listImportableVoiceLabAudioForActor } from '../productionVoiceLabAdapter.ts';
import { invokeMcpServerTool } from './devMcpManager.ts';
import {
  appendToolExecutionsForActor,
  createPendingToolApprovalForActor,
  DevModeStoreError,
  getDeveloperStateForActor,
  getPendingToolApprovalForActor,
  getToolPermissionForActor,
  updatePendingToolApprovalForActor
} from './devModeStore.ts';
import type { UnifiedAgentToolDefinition } from './devProviderAdapters.ts';
import {
  APPROVED_GITHUB_REPO_SLUG,
  getApprovedGitHubRepoTree,
  listApprovedGitHubDirectory,
  readApprovedGitHubFile,
  searchApprovedGitHubRepoPaths
} from './githubRepoReader.ts';
import {
  analyzeErrorLogsForActor,
  analyzeUploadedAudioForActor,
  analyzeUploadedDocumentForActor,
  analyzeUploadedVideoForActor,
  getStoredAgentUploadForActor,
  inspectUploadedArchiveForActor,
  inspectUploadedCodeForActor,
  inspectUploadedImageForActor,
  listAgentUploadsForActor,
  registerStreamedAgentUploadForActor
} from './devUploadManager.ts';
import {
  executeSandboxTerminalCommand,
  getSandboxTerminalOutput,
  listWorkspaceDirectory,
  previewOrExecuteWorkspaceFileWrite,
  readWorkspaceFile,
  runWorkspaceProjectBuild,
  runWorkspaceProjectTest,
  validateAndResolveSandboxCommand
} from './devWorkspaceFsAndTerminal.ts';

export interface StudioToolContext {
  actor: CallerActorContext;
  conversationId: string;
  projectId: string | null;
  providerLabel: string;
  mcpServers: DevMcpServerSummary[];
  signal?: AbortSignal;
  bypassApprovalForApprovedAction?: boolean;
}

export interface StudioToolRunOutcome {
  toolResultJson: string;
  record: DevToolExecutionRecord;
  pendingApproval?: DevPendingToolApproval;
  proposedRevision?: {
    projectId: string;
    revision: ProductionAiRevision;
    requiresDestructiveConfirmation?: boolean;
  };
  projectUpdated?: ProductionProject;
}

interface RegisteredToolSpec {
  name: string;
  canonicalName?: string;
  aliases?: string[];
  permissionTool: DevToolName;
  destructive?: boolean;
  requiresProject?: boolean;
  definition: UnifiedAgentToolDefinition;
  buildApprovalPreview?: (
    args: Record<string, unknown>,
    ctx: StudioToolContext
  ) => Promise<{ summary: string; diffPreview?: string }> | { summary: string; diffPreview?: string };
  handler: (
    args: Record<string, unknown>,
    ctx: StudioToolContext
  ) => Promise<{
    result: Record<string, unknown>;
    patch?: ProductionAiRevisionPatch;
    sourceLabel?: string;
    validationReport?: ProductionCodeValidationReport;
  }>;
}

function makeRecord(
  ctx: StudioToolContext,
  toolName: string,
  source: 'studio' | 'mcp',
  status: DevToolExecutionRecord['status'],
  summary: string,
  startedAtMs: number,
  extra: Partial<DevToolExecutionRecord> = {}
): DevToolExecutionRecord {
  return {
    executionId: `texec_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
    conversationId: ctx.conversationId,
    projectId: ctx.projectId,
    toolName,
    source,
    status,
    summary,
    durationMs: Math.max(1, Date.now() - startedAtMs),
    createdAt: new Date().toISOString(),
    ...extra
  };
}

const CORE_STUDIO_TOOLS: RegisteredToolSpec[] = [
  {
    name: 'studio_read_project_summary',
    permissionTool: 'read_project',
    requiresProject: true,
    definition: {
      name: 'studio_read_project_summary',
      description:
        'Read the active Production Studio project metadata, scenes list, timeline FPS/duration, subtitle summary, and render configuration.',
      inputSchema: {
        type: 'object',
        properties: {},
        additionalProperties: false
      }
    },
    handler: async (_args, ctx) => {
      const p = getProductionProjectForActor(ctx.actor, ctx.projectId!);
      return {
        result: {
          projectId: p.projectId,
          name: p.name,
          description: p.description,
          entryMode: p.sourceCode.entryMode,
          currentVersionNumber: p.currentVersionNumber,
          renderConfig: p.renderConfig,
          timeline: {
            fps: p.timeline.fps,
            width: p.timeline.width,
            height: p.timeline.height,
            totalDurationMs: p.timeline.totalDurationMs,
            tracksCount: p.timeline.tracks.length
          },
          scenes: p.scenes.map((s) => ({
            sceneId: s.sceneId,
            title: s.title,
            order: s.order,
            durationMs: s.durationMs,
            backgroundColor: s.backgroundColor,
            layerCount: s.layers.length
          })),
          subtitles: {
            enabled: p.subtitles.enabled,
            stylePreset: p.subtitles.stylePreset,
            cueCount: p.subtitles.items.length
          }
        }
      };
    }
  },
  {
    name: 'studio_read_scene',
    permissionTool: 'read_project',
    requiresProject: true,
    definition: {
      name: 'studio_read_scene',
      description: 'Read complete details and all layers of a specific scene by sceneId.',
      inputSchema: {
        type: 'object',
        properties: {
          sceneId: { type: 'string', description: 'Target sceneId to inspect.' }
        },
        required: ['sceneId']
      }
    },
    handler: async (args, ctx) => {
      const p = getProductionProjectForActor(ctx.actor, ctx.projectId!);
      const scId = String(args.sceneId || '').trim();
      const sc = p.scenes.find((s) => s.sceneId === scId) || p.scenes[0];
      if (!sc) {
        throw new Error(`Scene "${scId}" not found.`);
      }
      return { result: { scene: sc } };
    }
  },
  {
    name: 'studio_read_source_code',
    permissionTool: 'read_source_code',
    requiresProject: true,
    definition: {
      name: 'studio_read_source_code',
      description:
        'Read one or more source code files (reactCode, htmlCode, cssCode, jsCode, primarySvg) on demand without loading unnecessary project payloads.',
      inputSchema: {
        type: 'object',
        properties: {
          files: {
            type: 'array',
            items: {
              type: 'string',
              enum: ['reactCode', 'htmlCode', 'cssCode', 'jsCode', 'primarySvg']
            },
            description: 'Which source files to inspect.'
          }
        }
      }
    },
    handler: async (args, ctx) => {
      const p = getProductionProjectForActor(ctx.actor, ctx.projectId!);
      const requested = Array.isArray(args.files) && args.files.length > 0
        ? args.files.map((x) => String(x))
        : ['reactCode', 'htmlCode', 'cssCode', 'jsCode'];
      const out: Record<string, string> = { entryMode: p.sourceCode.entryMode };
      if (requested.includes('reactCode')) out.reactCode = p.sourceCode.reactCode.slice(0, 16000);
      if (requested.includes('htmlCode')) out.htmlCode = p.sourceCode.htmlCode.slice(0, 16000);
      if (requested.includes('cssCode')) out.cssCode = p.sourceCode.cssCode.slice(0, 16000);
      if (requested.includes('jsCode')) out.jsCode = p.sourceCode.jsCode.slice(0, 16000);
      if (requested.includes('primarySvg')) {
        out.primarySvg = (p.svgGraphics[0]?.svgMarkup || '').slice(0, 16000);
      }
      return { result: out };
    }
  },
  {
    name: 'studio_validate_code',
    permissionTool: 'read_source_code',
    requiresProject: true,
    definition: {
      name: 'studio_validate_code',
      description:
        'Run the Production Studio static security scanner and TypeScript/React/Sucrase compiler check on project code or candidate code snippets.',
      inputSchema: {
        type: 'object',
        properties: {
          entryMode: { type: 'string', enum: ['react', 'html', 'scene-json'] },
          reactCode: { type: 'string' },
          htmlCode: { type: 'string' },
          cssCode: { type: 'string' },
          jsCode: { type: 'string' },
          svgMarkup: { type: 'string' }
        }
      }
    },
    handler: async (args, ctx) => {
      const p = getProductionProjectForActor(ctx.actor, ctx.projectId!);
      const report = validateProductionCodeBundle({
        entryMode:
          args.entryMode === 'html' || args.entryMode === 'scene-json' || args.entryMode === 'react'
            ? args.entryMode
            : p.sourceCode.entryMode,
        reactCode: typeof args.reactCode === 'string' ? args.reactCode : p.sourceCode.reactCode,
        htmlCode: typeof args.htmlCode === 'string' ? args.htmlCode : p.sourceCode.htmlCode,
        cssCode: typeof args.cssCode === 'string' ? args.cssCode : p.sourceCode.cssCode,
        jsCode: typeof args.jsCode === 'string' ? args.jsCode : p.sourceCode.jsCode,
        svgMarkup: typeof args.svgMarkup === 'string' ? args.svgMarkup : undefined
      });
      return { result: { report }, validationReport: report };
    }
  },
  {
    name: 'studio_list_assets',
    permissionTool: 'read_assets',
    requiresProject: true,
    definition: {
      name: 'studio_list_assets',
      description: 'List project assets (images, audio, video, SVG, fonts, subtitles) metadata.',
      inputSchema: { type: 'object', properties: {} }
    },
    handler: async (_args, ctx) => {
      const p = getProductionProjectForActor(ctx.actor, ctx.projectId!);
      const { assets } = listProjectAssetsForActor(ctx.actor, p.projectId);
      return {
        result: {
          assets: assets.slice(0, 60),
          svgGraphics: p.svgGraphics.map((g) => ({ id: g.id, name: g.name }))
        }
      };
    }
  },
  {
    name: 'studio_list_voicelab_audio',
    permissionTool: 'read_assets',
    requiresProject: false,
    definition: {
      name: 'studio_list_voicelab_audio',
      description:
        'List existing user-owned VoiceLab TTS & External Voice Studio generated audio clips available for importing into a project.',
      inputSchema: { type: 'object', properties: {} }
    },
    handler: async (_args, ctx) => {
      const items = await listImportableVoiceLabAudioForActor(ctx.actor);
      return { result: { audioClips: items.slice(0, 40) } };
    }
  },
  {
    name: 'github_list_repository_files',
    canonicalName: 'github.list_repository_files',
    aliases: ['github.list_repository_files', 'github_get_repo_tree'],
    permissionTool: 'read_github_repo',
    requiresProject: false,
    definition: {
      name: 'github_list_repository_files',
      description: `[Capability: github.list_repository_files] List the file tree of the approved public GitHub repository (${APPROVED_GITHUB_REPO_SLUG}) using GitHub API with caching and fallback. Supports optional pathPrefix (e.g. "src", "src/components") and ref/branch (default "main").`,
      inputSchema: {
        type: 'object',
        properties: {
          pathPrefix: {
            type: 'string',
            description: 'Optional folder prefix to filter files, e.g. "src", "src/server", or "" for root.'
          },
          ref: {
            type: 'string',
            description: 'Optional Git branch or tag name (defaults to "main").'
          },
          limit: {
            type: 'number',
            description: 'Maximum entries to return (1-500, default 250).'
          },
          repository: {
            type: 'string',
            description: `Optional repository slug; only ${APPROVED_GITHUB_REPO_SLUG} is permitted.`
          }
        }
      }
    },
    handler: async (args, ctx) => {
      const tree = await getApprovedGitHubRepoTree({
        repository: typeof args.repository === 'string' ? args.repository : undefined,
        ref: typeof args.ref === 'string' ? args.ref : undefined,
        pathPrefix: typeof args.pathPrefix === 'string' ? args.pathPrefix : undefined,
        limit: typeof args.limit === 'number' ? args.limit : undefined,
        signal: ctx.signal
      });
      return { result: tree as unknown as Record<string, unknown> };
    }
  },
  {
    name: 'github_list_directory',
    canonicalName: 'github.list_directory',
    aliases: ['github.list_directory'],
    permissionTool: 'read_github_repo',
    requiresProject: false,
    definition: {
      name: 'github_list_directory',
      description: `List files and subdirectories inside a directory of the approved GitHub repository (${APPROVED_GITHUB_REPO_SLUG}). Pass "" for root, or "src", "src/server", "src/components", etc.`,
      inputSchema: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Relative directory path inside the repository (empty string for root).'
          },
          ref: {
            type: 'string',
            description: 'Optional Git branch or tag name (defaults to "main").'
          },
          repository: {
            type: 'string',
            description: `Optional repository slug; only ${APPROVED_GITHUB_REPO_SLUG} is permitted.`
          }
        }
      }
    },
    handler: async (args, ctx) => {
      const dir = await listApprovedGitHubDirectory({
        repository: typeof args.repository === 'string' ? args.repository : undefined,
        ref: typeof args.ref === 'string' ? args.ref : undefined,
        path: typeof args.path === 'string' ? args.path : '',
        signal: ctx.signal
      });
      return { result: dir as unknown as Record<string, unknown> };
    }
  },
  {
    name: 'github_search_repo_paths',
    permissionTool: 'read_github_repo',
    requiresProject: false,
    definition: {
      name: 'github_search_repo_paths',
      description: `Search file paths in the approved GitHub repository (${APPROVED_GITHUB_REPO_SLUG}) matching a substring or filename pattern.`,
      inputSchema: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'Case-insensitive substring to match against file paths (e.g. "ProductionStudio", "server.ts", "devMode").'
          },
          ref: {
            type: 'string',
            description: 'Optional Git branch or tag name (defaults to "main").'
          },
          limit: {
            type: 'number',
            description: 'Maximum matching paths to return (1-100, default 40).'
          },
          repository: {
            type: 'string',
            description: `Optional repository slug; only ${APPROVED_GITHUB_REPO_SLUG} is permitted.`
          }
        },
        required: ['query']
      }
    },
    handler: async (args, ctx) => {
      const matches = await searchApprovedGitHubRepoPaths({
        repository: typeof args.repository === 'string' ? args.repository : undefined,
        ref: typeof args.ref === 'string' ? args.ref : undefined,
        query: String(args.query || ''),
        limit: typeof args.limit === 'number' ? args.limit : undefined,
        signal: ctx.signal
      });
      return { result: matches as unknown as Record<string, unknown> };
    }
  },
  {
    name: 'github_read_file',
    canonicalName: 'github.read_file',
    aliases: ['github.read_file'],
    permissionTool: 'read_github_repo',
    requiresProject: false,
    definition: {
      name: 'github_read_file',
      description: `[Capability: github.read_file] Read source code or text file content from the approved public GitHub repository (${APPROVED_GITHUB_REPO_SLUG}), such as README.md, package.json, server.ts, or files under src/. Supports optional startLine and endLine (1-indexed) for large files.`,
      inputSchema: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Relative path inside the repository (e.g. "README.md", "package.json", "server.ts", "src/App.tsx").'
          },
          startLine: {
            type: 'number',
            description: 'Optional 1-indexed start line number for reading slices of large files.'
          },
          endLine: {
            type: 'number',
            description: 'Optional 1-indexed end line number.'
          },
          ref: {
            type: 'string',
            description: 'Optional Git branch or tag name (defaults to "main").'
          },
          repository: {
            type: 'string',
            description: `Optional repository slug; only ${APPROVED_GITHUB_REPO_SLUG} is permitted.`
          }
        },
        required: ['path']
      }
    },
    handler: async (args, ctx) => {
      const fileData = await readApprovedGitHubFile({
        repository: typeof args.repository === 'string' ? args.repository : undefined,
        ref: typeof args.ref === 'string' ? args.ref : undefined,
        path: String(args.path || ''),
        startLine: typeof args.startLine === 'number' ? args.startLine : undefined,
        endLine: typeof args.endLine === 'number' ? args.endLine : undefined,
        signal: ctx.signal
      });
      return { result: fileData as unknown as Record<string, unknown> };
    }
  },
  {
    name: 'inspect_uploaded_image',
    permissionTool: 'analyze_uploaded_files',
    requiresProject: false,
    definition: {
      name: 'inspect_uploaded_image',
      description:
        'Inspect a user-uploaded screenshot or image attachment (PNG, JPG, JPEG, WEBP) by uploadId. Returns resolution, aspect ratio, luminance stats, and verification metadata.',
      inputSchema: {
        type: 'object',
        properties: {
          uploadId: {
            type: 'string',
            description: 'The uploadId of the uploaded image attachment.'
          }
        },
        required: ['uploadId']
      }
    },
    handler: async (args, ctx) => {
      const res = await inspectUploadedImageForActor(ctx.actor, String(args.uploadId || ''));
      return { result: res };
    }
  },
  {
    name: 'analyze_uploaded_document',
    permissionTool: 'analyze_uploaded_files',
    requiresProject: false,
    definition: {
      name: 'analyze_uploaded_document',
      description:
        'Extract and analyze text content, headings, and metadata from a user-uploaded document (PDF, DOCX, TXT, MD) by uploadId.',
      inputSchema: {
        type: 'object',
        properties: {
          uploadId: {
            type: 'string',
            description: 'The uploadId of the uploaded document.'
          },
          maxChars: {
            type: 'number',
            description: 'Optional maximum characters to return (500-24000, default 14000).'
          }
        },
        required: ['uploadId']
      }
    },
    handler: async (args, ctx) => {
      const res = await analyzeUploadedDocumentForActor(ctx.actor, String(args.uploadId || ''), {
        maxChars: typeof args.maxChars === 'number' ? args.maxChars : undefined
      });
      return { result: res };
    }
  },
  {
    name: 'inspect_uploaded_code',
    permissionTool: 'analyze_uploaded_files',
    requiresProject: false,
    definition: {
      name: 'inspect_uploaded_code',
      description:
        'Read and run compiler/static diagnostics on a user-uploaded code file (TS, TSX, JS, JSX, JSON, CSS, HTML, PY) by uploadId.',
      inputSchema: {
        type: 'object',
        properties: {
          uploadId: {
            type: 'string',
            description: 'The uploadId of the uploaded code file.'
          },
          startLine: {
            type: 'number',
            description: 'Optional 1-indexed start line.'
          },
          endLine: {
            type: 'number',
            description: 'Optional 1-indexed end line.'
          }
        },
        required: ['uploadId']
      }
    },
    handler: async (args, ctx) => {
      const res = await inspectUploadedCodeForActor(ctx.actor, String(args.uploadId || ''), {
        startLine: typeof args.startLine === 'number' ? args.startLine : undefined,
        endLine: typeof args.endLine === 'number' ? args.endLine : undefined
      });
      return { result: res };
    }
  },
  {
    name: 'analyze_uploaded_audio',
    permissionTool: 'analyze_uploaded_files',
    requiresProject: false,
    definition: {
      name: 'analyze_uploaded_audio',
      description:
        'Run FFprobe and FFmpeg acoustic signal analysis (duration, codec, sample rate, channels, volume, silence detection, clipping check) on a user-uploaded audio file (MP3, WAV, M4A, AAC, OGG, FLAC, WEBM) by uploadId.',
      inputSchema: {
        type: 'object',
        properties: {
          uploadId: {
            type: 'string',
            description: 'The uploadId of the uploaded audio file.'
          }
        },
        required: ['uploadId']
      }
    },
    handler: async (args, ctx) => {
      const res = await analyzeUploadedAudioForActor(ctx.actor, String(args.uploadId || ''));
      return { result: res };
    }
  },
  {
    name: 'analyze_uploaded_video',
    permissionTool: 'analyze_uploaded_files',
    requiresProject: false,
    definition: {
      name: 'analyze_uploaded_video',
      description:
        'Run FFprobe stream inspection, audio track signal analysis, and keyframe extraction on a user-uploaded short video (MP4, WEBM, MOV) by uploadId.',
      inputSchema: {
        type: 'object',
        properties: {
          uploadId: {
            type: 'string',
            description: 'The uploadId of the uploaded video file.'
          }
        },
        required: ['uploadId']
      }
    },
    handler: async (args, ctx) => {
      const res = await analyzeUploadedVideoForActor(ctx.actor, String(args.uploadId || ''));
      return { result: res };
    }
  },
  {
    name: 'inspect_uploaded_archive',
    permissionTool: 'analyze_uploaded_files',
    requiresProject: false,
    definition: {
      name: 'inspect_uploaded_archive',
      description:
        'Safely inspect a user-uploaded ZIP archive (path traversal check, file inventory, and extracted text/code samples) by uploadId.',
      inputSchema: {
        type: 'object',
        properties: {
          uploadId: {
            type: 'string',
            description: 'The uploadId of the uploaded ZIP archive.'
          },
          targetEntryPath: {
            type: 'string',
            description: 'Optional relative file path inside the ZIP archive to read in full.'
          }
        },
        required: ['uploadId']
      }
    },
    handler: async (args, ctx) => {
      const res = await inspectUploadedArchiveForActor(ctx.actor, String(args.uploadId || ''), {
        targetEntryPath:
          typeof args.targetEntryPath === 'string' ? args.targetEntryPath : undefined
      });
      return { result: res };
    }
  },
  {
    name: 'analyze_error_logs',
    permissionTool: 'analyze_uploaded_files',
    requiresProject: false,
    definition: {
      name: 'analyze_error_logs',
      description:
        'Parse error lines, stack traces, and referenced source files (src/*, server.ts) from an uploaded log/text file (via uploadId) or inline rawLogText.',
      inputSchema: {
        type: 'object',
        properties: {
          uploadId: {
            type: 'string',
            description: 'Optional uploadId of an uploaded log or text file.'
          },
          rawLogText: {
            type: 'string',
            description: 'Optional raw error log or stack trace string.'
          }
        }
      }
    },
    handler: async (args, ctx) => {
      const res = await analyzeErrorLogsForActor(ctx.actor, {
        uploadId: typeof args.uploadId === 'string' ? args.uploadId : undefined,
        rawLogText: typeof args.rawLogText === 'string' ? args.rawLogText : undefined
      });
      return { result: res };
    }
  },
  {
    name: 'studio_create_scene',
    permissionTool: 'create_scene',
    requiresProject: true,
    definition: {
      name: 'studio_create_scene',
      description: 'Create a new scene with title, durationMs, backgroundColor, and optional layers.',
      inputSchema: {
        type: 'object',
        properties: {
          sceneId: { type: 'string' },
          title: { type: 'string' },
          durationMs: { type: 'number' },
          backgroundColor: { type: 'string' },
          notes: { type: 'string' },
          layers: { type: 'array', items: { type: 'object' } }
        },
        required: ['title', 'durationMs']
      }
    },
    handler: async (args) => {
      const sceneId =
        String(args.sceneId || '').trim() || `scene_ai_${Date.now().toString(36)}`;
      return {
        sourceLabel: `AI Create Scene (${String(args.title || sceneId)})`,
        patch: {
          mode: 'scene-patch',
          targetSceneId: sceneId,
          scenePatch: {
            sceneId,
            title: String(args.title || 'AI Scene').slice(0, 100),
            durationMs: Math.max(500, Math.min(600_000, Number(args.durationMs) || 4000)),
            backgroundColor: String(args.backgroundColor || '#0B1512'),
            notes: typeof args.notes === 'string' ? args.notes.slice(0, 400) : undefined,
            layers: Array.isArray(args.layers) ? (args.layers as any[]) : []
          }
        },
        result: { targetSceneId: sceneId }
      };
    }
  },
  {
    name: 'studio_edit_scene',
    permissionTool: 'edit_scene',
    requiresProject: true,
    definition: {
      name: 'studio_edit_scene',
      description: 'Edit an existing scene properties (title, durationMs, backgroundColor, notes).',
      inputSchema: {
        type: 'object',
        properties: {
          sceneId: { type: 'string' },
          title: { type: 'string' },
          durationMs: { type: 'number' },
          backgroundColor: { type: 'string' },
          notes: { type: 'string' }
        },
        required: ['sceneId']
      }
    },
    handler: async (args) => {
      const sceneId = String(args.sceneId || '').trim();
      const scenePatch: Record<string, unknown> = { sceneId };
      if (typeof args.title === 'string') scenePatch.title = args.title.slice(0, 100);
      if (typeof args.durationMs === 'number') {
        scenePatch.durationMs = Math.max(500, Math.min(600_000, args.durationMs));
      }
      if (typeof args.backgroundColor === 'string') scenePatch.backgroundColor = args.backgroundColor;
      if (typeof args.notes === 'string') scenePatch.notes = args.notes.slice(0, 400);
      return {
        sourceLabel: `AI Edit Scene (${sceneId})`,
        patch: {
          mode: 'scene-patch',
          targetSceneId: sceneId,
          scenePatch: scenePatch as any
        },
        result: { targetSceneId: sceneId }
      };
    }
  },
  {
    name: 'studio_delete_scene',
    permissionTool: 'delete_scene',
    destructive: true,
    requiresProject: true,
    definition: {
      name: 'studio_delete_scene',
      description:
        'Propose deleting an existing scene (destructive — always requires explicit user confirmation).',
      inputSchema: {
        type: 'object',
        properties: {
          sceneId: { type: 'string' }
        },
        required: ['sceneId']
      }
    },
    handler: async (args) => {
      const sceneId = String(args.sceneId || '').trim();
      return {
        sourceLabel: `AI Delete Scene (${sceneId})`,
        patch: {
          mode: 'scene-delete',
          targetSceneId: sceneId
        },
        result: { targetSceneId: sceneId }
      };
    }
  },
  {
    name: 'studio_create_layer',
    permissionTool: 'create_layer',
    requiresProject: true,
    definition: {
      name: 'studio_create_layer',
      description:
        'Add a new visual layer (text, shape, svg, background, custom-graphic) to a scene.',
      inputSchema: {
        type: 'object',
        properties: {
          sceneId: { type: 'string' },
          type: {
            type: 'string',
            enum: ['text', 'shape', 'svg', 'background', 'custom-graphic']
          },
          name: { type: 'string' },
          x: { type: 'number' },
          y: { type: 'number' },
          width: { type: 'number' },
          height: { type: 'number' },
          text: { type: 'string' },
          fontSize: { type: 'number' },
          color: { type: 'string' },
          backgroundColor: { type: 'string' },
          fontFamily: { type: 'string' },
          animation: { type: 'string' },
          svgMarkup: { type: 'string' }
        },
        required: ['sceneId', 'type', 'name']
      }
    },
    handler: async (args) => {
      const layerId = `layer_ai_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`;
      const props: Record<string, string | number | boolean | null> = {};
      if (typeof args.text === 'string') props.text = args.text;
      if (typeof args.fontSize === 'number') props.fontSize = args.fontSize;
      if (typeof args.color === 'string') props.color = args.color;
      if (typeof args.backgroundColor === 'string') props.backgroundColor = args.backgroundColor;
      if (typeof args.fontFamily === 'string') props.fontFamily = args.fontFamily;
      if (typeof args.animation === 'string') props.animation = args.animation;
      if (typeof args.svgMarkup === 'string') props.svgMarkup = args.svgMarkup;

      return {
        sourceLabel: `AI Create Layer (${String(args.name || layerId)})`,
        patch: {
          mode: 'layer-patch',
          targetSceneId: String(args.sceneId || '').trim(),
          targetLayerId: layerId,
          layerPatch: {
            layerId,
            type: (String(args.type || 'text') as any) || 'text',
            name: String(args.name || 'AI Layer').slice(0, 80),
            x: typeof args.x === 'number' ? args.x : 140,
            y: typeof args.y === 'number' ? args.y : 180,
            width: typeof args.width === 'number' ? Math.max(20, args.width) : 720,
            height: typeof args.height === 'number' ? Math.max(20, args.height) : 160,
            props
          }
        },
        result: { targetLayerId: layerId }
      };
    }
  },
  {
    name: 'studio_edit_layer',
    permissionTool: 'edit_layer',
    requiresProject: true,
    definition: {
      name: 'studio_edit_layer',
      description:
        'Edit an existing layer text, typography, position, size, opacity, visibility, or custom properties.',
      inputSchema: {
        type: 'object',
        properties: {
          sceneId: { type: 'string' },
          layerId: { type: 'string' },
          name: { type: 'string' },
          x: { type: 'number' },
          y: { type: 'number' },
          width: { type: 'number' },
          height: { type: 'number' },
          opacity: { type: 'number' },
          rotationDeg: { type: 'number' },
          visible: { type: 'boolean' },
          text: { type: 'string' },
          fontSize: { type: 'number' },
          color: { type: 'string' },
          fontFamily: { type: 'string' },
          backgroundColor: { type: 'string' },
          animation: { type: 'string' }
        },
        required: ['sceneId', 'layerId']
      }
    },
    handler: async (args) => {
      const props: Record<string, string | number | boolean | null> = {};
      if (typeof args.text === 'string') props.text = args.text;
      if (typeof args.fontSize === 'number') props.fontSize = args.fontSize;
      if (typeof args.color === 'string') props.color = args.color;
      if (typeof args.fontFamily === 'string') props.fontFamily = args.fontFamily;
      if (typeof args.backgroundColor === 'string') props.backgroundColor = args.backgroundColor;
      if (typeof args.animation === 'string') props.animation = args.animation;

      const layerPatch: Record<string, unknown> = { props };
      for (const k of ['name', 'x', 'y', 'width', 'height', 'opacity', 'rotationDeg', 'visible'] as const) {
        if (args[k] !== undefined) layerPatch[k] = args[k];
      }
      return {
        sourceLabel: `AI Edit Layer (${String(args.layerId)})`,
        patch: {
          mode: 'layer-patch',
          targetSceneId: String(args.sceneId || '').trim(),
          targetLayerId: String(args.layerId || '').trim(),
          layerPatch: layerPatch as any
        },
        result: { targetLayerId: String(args.layerId) }
      };
    }
  },
  {
    name: 'studio_delete_layer',
    permissionTool: 'delete_layer',
    destructive: true,
    requiresProject: true,
    definition: {
      name: 'studio_delete_layer',
      description:
        'Propose removing a layer from a scene (destructive — always requires explicit user confirmation).',
      inputSchema: {
        type: 'object',
        properties: {
          sceneId: { type: 'string' },
          layerId: { type: 'string' }
        },
        required: ['sceneId', 'layerId']
      }
    },
    handler: async (args) => {
      return {
        sourceLabel: `AI Delete Layer (${String(args.layerId)})`,
        patch: {
          mode: 'layer-delete',
          targetSceneId: String(args.sceneId || '').trim(),
          targetLayerId: String(args.layerId || '').trim()
        },
        result: { targetLayerId: String(args.layerId) }
      };
    }
  },
  {
    name: 'studio_edit_keyframes',
    permissionTool: 'edit_keyframes',
    requiresProject: true,
    definition: {
      name: 'studio_edit_keyframes',
      description: 'Update animation preset or keyframe sequence on a layer.',
      inputSchema: {
        type: 'object',
        properties: {
          sceneId: { type: 'string' },
          layerId: { type: 'string' },
          animation: { type: 'string' },
          keyframes: { type: 'array', items: { type: 'object' } }
        },
        required: ['sceneId', 'layerId']
      }
    },
    handler: async (args) => {
      return {
        sourceLabel: `AI Animation/Keyframes (${String(args.layerId)})`,
        patch: {
          mode: 'animation-update',
          targetSceneId: String(args.sceneId || '').trim(),
          targetLayerId: String(args.layerId || '').trim(),
          animationPatch: {
            animation: typeof args.animation === 'string' ? args.animation : undefined,
            keyframes: Array.isArray(args.keyframes) ? (args.keyframes as any[]) : undefined
          }
        },
        result: { targetLayerId: String(args.layerId) }
      };
    }
  },
  {
    name: 'studio_modify_subtitles',
    permissionTool: 'modify_subtitles',
    requiresProject: true,
    definition: {
      name: 'studio_modify_subtitles',
      description:
        'Update subtitle enabled status, stylePreset, fontSizePx, colors, or subtitle cues list.',
      inputSchema: {
        type: 'object',
        properties: {
          enabled: { type: 'boolean' },
          stylePreset: {
            type: 'string',
            enum: ['clean-bottom', 'bengali-caption', 'bold-reel', 'minimal-outline']
          },
          fontSizePx: { type: 'number' },
          fontFamily: { type: 'string' },
          primaryColor: { type: 'string' },
          position: { type: 'string', enum: ['bottom', 'center', 'top'] },
          items: { type: 'array', items: { type: 'object' } }
        }
      }
    },
    handler: async (args) => {
      const subtitlePatch: Record<string, unknown> = {};
      for (const k of [
        'enabled',
        'stylePreset',
        'fontSizePx',
        'fontFamily',
        'primaryColor',
        'position',
        'items'
      ] as const) {
        if (args[k] !== undefined) subtitlePatch[k] = args[k];
      }
      return {
        sourceLabel: 'AI Update Subtitles',
        patch: {
          mode: 'subtitle-update',
          subtitlePatch: subtitlePatch as any
        },
        result: { updatedFields: Object.keys(subtitlePatch) }
      };
    }
  },
  {
    name: 'studio_modify_render_settings',
    permissionTool: 'modify_render_settings',
    requiresProject: true,
    definition: {
      name: 'studio_modify_render_settings',
      description: 'Update render configuration (aspectRatio, fps, format, quality, codec, targetExecutor).',
      inputSchema: {
        type: 'object',
        properties: {
          aspectRatio: { type: 'string', enum: ['16:9', '9:16', '1:1', '4:5'] },
          fps: { type: 'number', enum: [24, 30, 60] },
          format: { type: 'string', enum: ['mp4', 'webm', 'mov'] },
          quality: { type: 'string', enum: ['draft', 'standard', 'high'] },
          targetExecutor: { type: 'string', enum: ['browser', 'cloud', 'android', 'computer'] }
        }
      }
    },
    handler: async (args) => {
      const renderConfigPatch: Record<string, unknown> = {};
      for (const k of ['aspectRatio', 'fps', 'format', 'quality', 'targetExecutor'] as const) {
        if (args[k] !== undefined) renderConfigPatch[k] = args[k];
      }
      return {
        sourceLabel: 'AI Update Render Settings',
        patch: {
          mode: 'render-settings-update',
          renderConfigPatch: renderConfigPatch as any
        },
        result: { updatedFields: Object.keys(renderConfigPatch) }
      };
    }
  },
  {
    name: 'studio_update_source_code',
    permissionTool: 'edit_scene',
    requiresProject: true,
    definition: {
      name: 'studio_update_source_code',
      description:
        'Propose validated updates to reactCode, htmlCode, cssCode, jsCode, or svgMarkup. Static security + compiler check runs automatically before creating proposal.',
      inputSchema: {
        type: 'object',
        properties: {
          entryMode: { type: 'string', enum: ['react', 'html', 'scene-json'] },
          reactCode: { type: 'string' },
          htmlCode: { type: 'string' },
          cssCode: { type: 'string' },
          jsCode: { type: 'string' },
          svgMarkup: { type: 'string' }
        }
      }
    },
    handler: async (args, ctx) => {
      const p = getProductionProjectForActor(ctx.actor, ctx.projectId!);
      const codePatch: Record<string, unknown> = {};
      for (const k of ['entryMode', 'reactCode', 'htmlCode', 'cssCode', 'jsCode', 'svgMarkup'] as const) {
        if (typeof args[k] === 'string') codePatch[k] = args[k];
      }
      const validationReport = validateProductionCodeBundle({
        entryMode: (codePatch.entryMode as any) || p.sourceCode.entryMode,
        reactCode:
          typeof codePatch.reactCode === 'string' ? codePatch.reactCode : p.sourceCode.reactCode,
        htmlCode:
          typeof codePatch.htmlCode === 'string' ? codePatch.htmlCode : p.sourceCode.htmlCode,
        cssCode:
          typeof codePatch.cssCode === 'string' ? codePatch.cssCode : p.sourceCode.cssCode,
        jsCode: typeof codePatch.jsCode === 'string' ? codePatch.jsCode : p.sourceCode.jsCode,
        svgMarkup: typeof codePatch.svgMarkup === 'string' ? codePatch.svgMarkup : undefined
      });
      if (!validationReport.valid) {
        throw new Error(
          `Code validation blocked update: ${validationReport.issues
            .map((i) => `${i.file}:${i.line || 1} ${i.message}`)
            .join(' | ')}`
        );
      }
      return {
        sourceLabel: 'AI Code Update',
        validationReport,
        patch: {
          mode: 'code-update',
          codePatch: codePatch as any
        },
        result: { valid: true, compiledJsLength: validationReport.compiledJsLength }
      };
    }
  },
  {
    name: 'studio_save_version_snapshot',
    permissionTool: 'modify_timeline',
    requiresProject: true,
    definition: {
      name: 'studio_save_version_snapshot',
      description: 'Save a named rollback checkpoint version snapshot of the current project.',
      inputSchema: {
        type: 'object',
        properties: {
          message: { type: 'string' }
        },
        required: ['message']
      }
    },
    handler: async (args, ctx) => {
      const perm = getToolPermissionForActor(ctx.actor, 'modify_timeline');
      if (perm.level === 'restricted' || perm.level === 'read-only') {
        throw new Error(`Permission denied (${perm.level}).`);
      }
      const updated = await updateProductionProject(ctx.actor, ctx.projectId!, {
        createVersionSnapshot: true,
        versionMessage: String(args.message || 'AI Checkpoint').slice(0, 120)
      });
      return {
        result: {
          savedVersionNumber: updated.currentVersionNumber,
          message: String(args.message || 'AI Checkpoint')
        }
      };
    }
  },
  {
    name: 'studio_import_voicelab_audio',
    permissionTool: 'import_assets',
    requiresProject: true,
    definition: {
      name: 'studio_import_voicelab_audio',
      description:
        'Import an owned VoiceLab TTS or External Voice Studio audio clip into the active project audio assets and timeline.',
      inputSchema: {
        type: 'object',
        properties: {
          sourceId: { type: 'string' },
          sourceType: { type: 'string', enum: ['voicelab-tts', 'external-voice-studio'] },
          addToTimeline: { type: 'boolean' },
          addToSceneId: { type: 'string' }
        },
        required: ['sourceId', 'sourceType']
      }
    },
    handler: async (args, ctx) => {
      const imported = await importVoiceLabTtsAudioIntoProject(ctx.actor, ctx.projectId!, {
        sourceId: String(args.sourceId || '').trim(),
        sourceType:
          args.sourceType === 'external-voice-studio' ? 'external-voice-studio' : 'voicelab-tts',
        addToTimeline: Boolean(args.addToTimeline),
        addToSceneId: typeof args.addToSceneId === 'string' ? args.addToSceneId : undefined
      });
      return {
        result: {
          assetId: imported.asset.assetId,
          name: imported.asset.name,
          durationSec: imported.asset.durationSec
        }
      };
    }
  },
  // =========================================================================
  // Workspace Filesystem Tools (filesystem.list, filesystem.read, filesystem.write, filesystem.create)
  // =========================================================================
  {
    name: 'filesystem_list',
    canonicalName: 'filesystem.list',
    aliases: ['filesystem.list'],
    permissionTool: 'read_workspace_filesystem',
    requiresProject: false,
    definition: {
      name: 'filesystem_list',
      description:
        '[Capability: filesystem.list] List files and directories inside the VoiceLab AI application workspace (e.g. "", "src", "src/components", "src/server"). Excludes .env, secrets, .git, and node_modules.',
      inputSchema: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Relative workspace directory path ("" or "." for root, "src", "src/server", etc.).'
          },
          recursive: {
            type: 'boolean',
            description: 'If true, recursively list nested files and folders.'
          },
          limit: {
            type: 'number',
            description: 'Max entries to return (1-400, default 150).'
          }
        }
      }
    },
    handler: async (args) => {
      const res = listWorkspaceDirectory({
        path: typeof args.path === 'string' ? args.path : '',
        recursive: Boolean(args.recursive),
        limit: typeof args.limit === 'number' ? args.limit : undefined
      });
      return { result: res as unknown as Record<string, unknown> };
    }
  },
  {
    name: 'filesystem_read',
    canonicalName: 'filesystem.read',
    aliases: ['filesystem.read'],
    permissionTool: 'read_workspace_filesystem',
    requiresProject: false,
    definition: {
      name: 'filesystem_read',
      description:
        '[Capability: filesystem.read] Read source code or text file content from the local application workspace (e.g. "package.json", "server.ts", "src/App.tsx"). Automatically blocks .env/secrets and redacts inline credentials.',
      inputSchema: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Relative path inside the application workspace (e.g. "src/App.tsx", "server.ts", "README.md").'
          },
          startLine: {
            type: 'number',
            description: 'Optional 1-indexed start line.'
          },
          endLine: {
            type: 'number',
            description: 'Optional 1-indexed end line.'
          }
        },
        required: ['path']
      }
    },
    handler: async (args) => {
      const res = readWorkspaceFile({
        path: String(args.path || ''),
        startLine: typeof args.startLine === 'number' ? args.startLine : undefined,
        endLine: typeof args.endLine === 'number' ? args.endLine : undefined
      });
      return { result: res as unknown as Record<string, unknown> };
    }
  },
  {
    name: 'filesystem_write',
    canonicalName: 'filesystem.write',
    aliases: ['filesystem.write'],
    permissionTool: 'write_workspace_filesystem',
    requiresProject: false,
    definition: {
      name: 'filesystem_write',
      description:
        '[Capability: filesystem.write] Modify or overwrite an existing file in the application workspace (src/, public/, server.ts, README.md, index.html, package.json). Validates TypeScript/JSX/JSON syntax before writing.',
      inputSchema: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Relative file path inside the workspace (e.g. "src/components/Example.tsx").'
          },
          content: {
            type: 'string',
            description: 'Complete updated file content.'
          }
        },
        required: ['path', 'content']
      }
    },
    buildApprovalPreview: (args) => {
      const preview = previewOrExecuteWorkspaceFileWrite({
        path: String(args.path || ''),
        content: String(args.content ?? ''),
        mode: 'write',
        overwrite: true,
        executeNow: false
      });
      return {
        summary: `Modify workspace file "${preview.path}" (${preview.lineCount} lines, ${preview.bytesWritten} bytes, syntax verified)`,
        diffPreview: preview.diffPreview
      };
    },
    handler: async (args) => {
      const written = previewOrExecuteWorkspaceFileWrite({
        path: String(args.path || ''),
        content: String(args.content ?? ''),
        mode: 'write',
        overwrite: true,
        executeNow: true
      });
      return { result: written as unknown as Record<string, unknown> };
    }
  },
  {
    name: 'filesystem_create',
    canonicalName: 'filesystem.create',
    aliases: ['filesystem.create'],
    permissionTool: 'write_workspace_filesystem',
    requiresProject: false,
    definition: {
      name: 'filesystem_create',
      description:
        '[Capability: filesystem.create] Create a new file in the application workspace (under src/ or public/). Validates TypeScript/JSX/JSON syntax before creating.',
      inputSchema: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Relative path for the new file (e.g. "src/utils/newHelper.ts").'
          },
          content: {
            type: 'string',
            description: 'Complete file content to write.'
          },
          overwrite: {
            type: 'boolean',
            description: 'If true, allow overwriting if the file already exists (default false).'
          }
        },
        required: ['path', 'content']
      }
    },
    buildApprovalPreview: (args) => {
      const preview = previewOrExecuteWorkspaceFileWrite({
        path: String(args.path || ''),
        content: String(args.content ?? ''),
        mode: 'create',
        overwrite: Boolean(args.overwrite),
        executeNow: false
      });
      return {
        summary: `Create new workspace file "${preview.path}" (${preview.lineCount} lines, ${preview.bytesWritten} bytes, syntax verified)`,
        diffPreview: preview.diffPreview
      };
    },
    handler: async (args) => {
      const created = previewOrExecuteWorkspaceFileWrite({
        path: String(args.path || ''),
        content: String(args.content ?? ''),
        mode: 'create',
        overwrite: Boolean(args.overwrite),
        executeNow: true
      });
      return { result: created as unknown as Record<string, unknown> };
    }
  },
  // =========================================================================
  // Restricted Sandbox Terminal, Build & Test Tools (terminal.execute, terminal.get_output, project.build, project.test)
  // =========================================================================
  {
    name: 'terminal_execute',
    canonicalName: 'terminal.execute',
    aliases: ['terminal.execute'],
    permissionTool: 'execute_terminal_sandbox',
    requiresProject: false,
    definition: {
      name: 'terminal_execute',
      description:
        '[Capability: terminal.execute] Execute an allowlisted development/diagnostic command inside the Restricted Sandbox (e.g. "npx tsc --noEmit", "npm run lint", "npm run build", "git status", "git diff", "git log -n 5", "ls src", "ffmpeg -version"). Arbitrary shell operators and secret access are blocked.',
      inputSchema: {
        type: 'object',
        properties: {
          command: {
            type: 'string',
            description: 'Safe command string to execute in the workspace root.'
          },
          timeoutMs: {
            type: 'number',
            description: 'Optional timeout in milliseconds (2000-60000, default 35000).'
          }
        },
        required: ['command']
      }
    },
    buildApprovalPreview: (args) => {
      const resolved = validateAndResolveSandboxCommand(String(args.command || ''));
      return {
        summary: `Execute sandbox command: ${resolved.normalizedCommand}`,
        diffPreview: `$ ${resolved.normalizedCommand}\n(Working directory: workspace root, restricted sandbox env)`
      };
    },
    handler: async (args) => {
      const res = await executeSandboxTerminalCommand({
        command: String(args.command || ''),
        timeoutMs: typeof args.timeoutMs === 'number' ? args.timeoutMs : undefined
      });
      return { result: res as unknown as Record<string, unknown> };
    }
  },
  {
    name: 'terminal_get_output',
    canonicalName: 'terminal.get_output',
    aliases: ['terminal.get_output'],
    permissionTool: 'read_workspace_filesystem',
    requiresProject: false,
    definition: {
      name: 'terminal_get_output',
      description:
        '[Capability: terminal.get_output] Retrieve stdout, stderr, exit code, and recent run history from the Restricted Sandbox terminal by terminalRunId (or the most recent run if omitted).',
      inputSchema: {
        type: 'object',
        properties: {
          terminalRunId: {
            type: 'string',
            description: 'Optional terminalRunId returned by terminal.execute, project.build, or project.test.'
          },
          tailLines: {
            type: 'number',
            description: 'Optional number of trailing lines to return from stdout/stderr.'
          }
        }
      }
    },
    handler: async (args) => {
      const res = getSandboxTerminalOutput({
        terminalRunId: typeof args.terminalRunId === 'string' ? args.terminalRunId : undefined,
        tailLines: typeof args.tailLines === 'number' ? args.tailLines : undefined
      });
      return { result: res as unknown as Record<string, unknown> };
    }
  },
  {
    name: 'project_build',
    canonicalName: 'project.build',
    aliases: ['project.build'],
    permissionTool: 'execute_terminal_sandbox',
    requiresProject: false,
    definition: {
      name: 'project_build',
      description:
        '[Capability: project.build] Run real TypeScript compiler check ("typecheck" -> npx tsc --noEmit) or full production Vite bundle build ("full-build" -> npm run build) and return structured compiler diagnostics.',
      inputSchema: {
        type: 'object',
        properties: {
          mode: {
            type: 'string',
            enum: ['typecheck', 'full-build'],
            description: 'Build verification mode: "typecheck" (fast tsc --noEmit) or "full-build" (npm run build).'
          }
        }
      }
    },
    buildApprovalPreview: (args) => {
      const mode = args.mode === 'full-build' ? 'full-build (npm run build)' : 'typecheck (npx tsc --noEmit)';
      return {
        summary: `Run project build verification: ${mode}`
      };
    },
    handler: async (args) => {
      const res = await runWorkspaceProjectBuild({
        mode: args.mode === 'full-build' ? 'full-build' : 'typecheck'
      });
      return { result: res as unknown as Record<string, unknown> };
    }
  },
  {
    name: 'project_test',
    canonicalName: 'project.test',
    aliases: ['project.test'],
    permissionTool: 'execute_terminal_sandbox',
    requiresProject: false,
    definition: {
      name: 'project_test',
      description:
        '[Capability: project.test] Run syntax and TypeScript verification tests across the workspace and optionally on a specific targetFile.',
      inputSchema: {
        type: 'object',
        properties: {
          targetFile: {
            type: 'string',
            description: 'Optional relative workspace file path to syntax-check before running project typecheck.'
          }
        }
      }
    },
    buildApprovalPreview: (args) => {
      const tf = typeof args.targetFile === 'string' && args.targetFile.trim() ? ` (target: ${args.targetFile.trim()})` : '';
      return {
        summary: `Run project verification test suite${tf}`
      };
    },
    handler: async (args) => {
      const res = await runWorkspaceProjectTest({
        targetFile: typeof args.targetFile === 'string' ? args.targetFile : undefined
      });
      return { result: res as unknown as Record<string, unknown> };
    }
  },
  // =========================================================================
  // Unified Media Upload, Inspect & Analyze Tools (media.upload, media.inspect, media.analyze)
  // =========================================================================
  {
    name: 'media_upload',
    canonicalName: 'media.upload',
    aliases: ['media.upload'],
    permissionTool: 'analyze_uploaded_files',
    requiresProject: false,
    definition: {
      name: 'media_upload',
      description:
        '[Capability: media.upload] List all files/media uploaded by the user in the current conversation or register an inline text/code/log diagnostic snippet into the upload analysis pipeline.',
      inputSchema: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['list', 'register_inline_text'],
            description: 'Use "list" to inspect currently attached user uploads, or "register_inline_text" to save a text/code/log snippet as an analyzable upload.'
          },
          fileName: {
            type: 'string',
            description: 'When action="register_inline_text", the file name (e.g. "diagnostic.log", "snippet.tsx", "notes.md").'
          },
          content: {
            type: 'string',
            description: 'When action="register_inline_text", the text content to register.'
          }
        }
      }
    },
    handler: async (args, ctx) => {
      if (args.action === 'register_inline_text' && typeof args.content === 'string' && args.content.trim()) {
        const rawName = String(args.fileName || 'inline_snippet.txt').trim();
        const ext = path.extname(rawName).toLowerCase() || '.txt';
        const allowedInline = new Set(['.txt', '.md', '.log', '.ts', '.tsx', '.js', '.jsx', '.json', '.css', '.html', '.py']);
        const safeName = allowedInline.has(ext) ? rawName : `${rawName}.txt`;
        const tmpFile = path.join(
          os.tmpdir(),
          `voicelab_inline_${Date.now()}_${crypto.randomBytes(4).toString('hex')}_${path.basename(safeName)}`
        );
        fs.writeFileSync(tmpFile, args.content, 'utf8');
        const sizeBytes = fs.statSync(tmpFile).size;
        const registered = await registerStreamedAgentUploadForActor({
          actor: ctx.actor,
          tempDiskPath: tmpFile,
          originalName: safeName,
          declaredMimeType: 'text/plain',
          sizeBytes,
          conversationId: ctx.conversationId
        });
        return {
          result: {
            action: 'register_inline_text',
            uploaded: registered
          }
        };
      }
      const uploads = listAgentUploadsForActor(ctx.actor, ctx.conversationId);
      return {
        result: {
          action: 'list',
          totalUploads: uploads.length,
          uploads
        }
      };
    }
  },
  {
    name: 'media_inspect',
    canonicalName: 'media.inspect',
    aliases: ['media.inspect'],
    permissionTool: 'analyze_uploaded_files',
    requiresProject: false,
    definition: {
      name: 'media_inspect',
      description:
        '[Capability: media.inspect] Universal media & file inspector: automatically inspects an uploaded screenshot/image, source code file, ZIP archive, document, audio, or video by uploadId.',
      inputSchema: {
        type: 'object',
        properties: {
          uploadId: {
            type: 'string',
            description: 'The uploadId of the attached file to inspect.'
          },
          startLine: {
            type: 'number',
            description: 'Optional 1-indexed startLine for code inspection.'
          },
          endLine: {
            type: 'number',
            description: 'Optional 1-indexed endLine for code inspection.'
          },
          targetEntryPath: {
            type: 'string',
            description: 'Optional file path inside a ZIP archive to read.'
          }
        },
        required: ['uploadId']
      }
    },
    handler: async (args, ctx) => {
      const uploadId = String(args.uploadId || '').trim();
      const { record } = getStoredAgentUploadForActor(ctx.actor, uploadId);
      if (record.category === 'image') {
        return { result: await inspectUploadedImageForActor(ctx.actor, uploadId) };
      }
      if (record.category === 'code') {
        return {
          result: await inspectUploadedCodeForActor(ctx.actor, uploadId, {
            startLine: typeof args.startLine === 'number' ? args.startLine : undefined,
            endLine: typeof args.endLine === 'number' ? args.endLine : undefined
          })
        };
      }
      if (record.category === 'archive') {
        return {
          result: await inspectUploadedArchiveForActor(ctx.actor, uploadId, {
            targetEntryPath: typeof args.targetEntryPath === 'string' ? args.targetEntryPath : undefined
          })
        };
      }
      if (record.category === 'audio') {
        return { result: await analyzeUploadedAudioForActor(ctx.actor, uploadId) };
      }
      if (record.category === 'video') {
        return { result: await analyzeUploadedVideoForActor(ctx.actor, uploadId) };
      }
      if (record.category === 'log') {
        return { result: await analyzeErrorLogsForActor(ctx.actor, { uploadId }) };
      }
      return { result: await analyzeUploadedDocumentForActor(ctx.actor, uploadId) };
    }
  },
  {
    name: 'media_analyze',
    canonicalName: 'media.analyze',
    aliases: ['media.analyze'],
    permissionTool: 'analyze_uploaded_files',
    requiresProject: false,
    definition: {
      name: 'media_analyze',
      description:
        '[Capability: media.analyze] Deep analysis tool for uploaded documents (PDF, DOCX, MD, TXT), audio files (WAV, MP3, M4A, AAC, OGG, FLAC), short videos (MP4, WEBM, MOV), code, screenshots, and error logs by uploadId.',
      inputSchema: {
        type: 'object',
        properties: {
          uploadId: {
            type: 'string',
            description: 'The uploadId of the uploaded file or media attachment.'
          },
          maxChars: {
            type: 'number',
            description: 'Optional maxChars for document text extraction.'
          }
        },
        required: ['uploadId']
      }
    },
    handler: async (args, ctx) => {
      const uploadId = String(args.uploadId || '').trim();
      const { record } = getStoredAgentUploadForActor(ctx.actor, uploadId);
      if (record.category === 'audio') {
        return { result: await analyzeUploadedAudioForActor(ctx.actor, uploadId) };
      }
      if (record.category === 'video') {
        return { result: await analyzeUploadedVideoForActor(ctx.actor, uploadId) };
      }
      if (record.category === 'log') {
        return { result: await analyzeErrorLogsForActor(ctx.actor, { uploadId }) };
      }
      if (record.category === 'code') {
        return { result: await inspectUploadedCodeForActor(ctx.actor, uploadId) };
      }
      if (record.category === 'image') {
        return { result: await inspectUploadedImageForActor(ctx.actor, uploadId) };
      }
      if (record.category === 'archive') {
        return { result: await inspectUploadedArchiveForActor(ctx.actor, uploadId) };
      }
      return {
        result: await analyzeUploadedDocumentForActor(ctx.actor, uploadId, {
          maxChars: typeof args.maxChars === 'number' ? args.maxChars : undefined
        })
      };
    }
  },
  // =========================================================================
  // Unified MCP Tools (mcp.list_tools, mcp.call_tool) & Hybrid Workers / Export
  // =========================================================================
  {
    name: 'mcp_list_tools',
    canonicalName: 'mcp.list_tools',
    aliases: ['mcp.list_tools'],
    permissionTool: 'read_project',
    requiresProject: false,
    definition: {
      name: 'mcp_list_tools',
      description:
        '[Capability: mcp.list_tools] List all configured external MCP servers, their connection statuses, and all discovered MCP tools with their permission levels.',
      inputSchema: {
        type: 'object',
        properties: {}
      }
    },
    handler: async (_args, ctx) => {
      const servers = ctx.mcpServers.map((s) => ({
        serverId: s.serverId,
        name: s.name,
        enabled: s.enabled,
        connectionStatus: s.connectionStatus,
        transport: s.transport,
        discoveredToolsCount: s.discoveredTools.length,
        tools: s.discoveredTools.map((t) => ({
          name: t.name,
          description: t.description || '',
          permission: s.toolPermissions[t.name] || 'allow-approved'
        }))
      }));
      return {
        result: {
          connectedServersCount: servers.filter((s) => s.enabled && s.connectionStatus === 'connected').length,
          totalServersCount: servers.length,
          servers
        }
      };
    }
  },
  {
    name: 'mcp_call_tool',
    canonicalName: 'mcp.call_tool',
    aliases: ['mcp.call_tool'],
    permissionTool: 'access_external_mcp',
    requiresProject: false,
    definition: {
      name: 'mcp_call_tool',
      description:
        '[Capability: mcp.call_tool] Invoke a discovered tool on an enabled external MCP server by serverId (or serverName) and toolName.',
      inputSchema: {
        type: 'object',
        properties: {
          serverId: {
            type: 'string',
            description: 'The serverId (or server name) of the target connected MCP server.'
          },
          toolName: {
            type: 'string',
            description: 'Exact name of the tool on the MCP server.'
          },
          arguments: {
            type: 'object',
            description: 'JSON object arguments for the MCP tool.'
          }
        },
        required: ['serverId', 'toolName']
      }
    },
    buildApprovalPreview: (args) => ({
      summary: `Invoke external MCP tool "${String(args.toolName || '')}" on server "${String(args.serverId || '')}"`,
      diffPreview: JSON.stringify(args.arguments || {}, null, 2)
    }),
    handler: async (args, ctx) => {
      const targetKey = String(args.serverId || '').trim();
      const srv = ctx.mcpServers.find(
        (s) => s.serverId === targetKey || s.name.toLowerCase() === targetKey.toLowerCase()
      );
      if (!srv) {
        throw new DevModeStoreError(
          404,
          'MCP_SERVER_NOT_FOUND',
          `MCP server "${targetKey}" not found. Call mcp.list_tools first to see configured MCP servers.`
        );
      }
      const outcome = await invokeMcpServerTool({
        actor: ctx.actor,
        serverId: srv.serverId,
        toolName: String(args.toolName || '').trim(),
        argumentsPayload:
          args.arguments && typeof args.arguments === 'object'
            ? (args.arguments as Record<string, unknown>)
            : {},
        allowAskApproved: true,
        signal: ctx.signal
      });
      if (outcome.status !== 'executed') {
        throw new DevModeStoreError(403, 'MCP_CALL_BLOCKED', outcome.reason);
      }
      return {
        result: {
          serverId: srv.serverId,
          serverName: srv.name,
          toolName: String(args.toolName || '').trim(),
          mcpResult: outcome.result
        }
      };
    }
  },
  {
    name: 'workers_inspect_status',
    canonicalName: 'workers.inspect_status',
    aliases: ['workers.inspect_status'],
    permissionTool: 'inspect_hybrid_workers',
    requiresProject: false,
    definition: {
      name: 'workers_inspect_status',
      description:
        'Inspect registered Hybrid Render Workers (Android, Computer, Cloud), FFmpeg/FFprobe capabilities, and active render queue telemetry.',
      inputSchema: {
        type: 'object',
        properties: {}
      }
    },
    handler: async (_args, ctx) => {
      const workers = listWorkersForActor(ctx.actor);
      const jobs = listRenderJobsForActor(ctx.actor).slice(0, 15);
      const telemetry = getRenderSystemTelemetryForActor(ctx.actor);
      const ffmpeg = detectFfmpegCapabilities();
      return {
        result: {
          ffmpegCapabilities: ffmpeg,
          telemetry,
          workersCount: workers.length,
          onlineWorkersCount: workers.filter((w) => w.status === 'online' || w.status === 'busy').length,
          workers,
          recentRenderJobs: jobs
        }
      };
    }
  },
  {
    name: 'studio_prepare_export',
    canonicalName: 'project.export_video',
    aliases: ['project.export_video'],
    permissionTool: 'export_video',
    requiresProject: true,
    definition: {
      name: 'studio_prepare_export',
      description:
        'Validate active Production Studio project source code and build the v1 export manifest for browser, cloud, or hybrid worker rendering.',
      inputSchema: {
        type: 'object',
        properties: {}
      }
    },
    buildApprovalPreview: (_args, ctx) => ({
      summary: `Validate and prepare export manifest for project "${ctx.projectId}"`
    }),
    handler: async (_args, ctx) => {
      const project = getProductionProjectForActor(ctx.actor, ctx.projectId!);
      const validation = validateProductionCodeBundle({
        entryMode: project.sourceCode.entryMode,
        reactCode: project.sourceCode.reactCode,
        htmlCode: project.sourceCode.htmlCode,
        cssCode: project.sourceCode.cssCode,
        jsCode: project.sourceCode.jsCode
      });
      const manifest = buildProductionManifest(project);
      return {
        validationReport: validation,
        result: {
          projectId: project.projectId,
          projectName: project.name,
          codeValid: validation.valid,
          issuesCount: validation.issues.length,
          manifestSchemaVersion: manifest.schemaVersion,
          renderConfig: manifest.project.renderConfig,
          scenesCount: manifest.project.scenes.length
        }
      };
    }
  },
  // =========================================================================
  // Project ID Binding, 12-Stage Autonomous Production Pipeline & Selective Revision Tools
  // =========================================================================
  {
    name: 'studio_select_project_by_id',
    canonicalName: 'project.select_by_id',
    aliases: ['project.select_by_id'],
    permissionTool: 'read_project',
    requiresProject: false,
    definition: {
      name: 'studio_select_project_by_id',
      description:
        '[Capability: project.select_by_id] Verify a permanent Project ID and caller ownership, load the project metadata, scenes, script, timeline, and exported videos, and bind the Production Agent session to that exact projectId.',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: {
            type: 'string',
            description: 'Permanent Project ID (e.g. "ps_..."). If omitted, uses the active context projectId.'
          }
        }
      }
    },
    handler: async (args, ctx) => {
      const targetId = String(args.projectId || ctx.projectId || '').trim();
      if (!targetId) {
        throw new Error('A valid permanent projectId is required.');
      }
      const p = getProductionProjectForActor(ctx.actor, targetId);
      ctx.projectId = p.projectId;
      const runs = listProductionRunsForProjectForActor(ctx.actor, p.projectId).slice(0, 5);
      return {
        result: {
          boundProjectId: p.projectId,
          name: p.name,
          description: p.description,
          currentVersionNumber: p.currentVersionNumber,
          scenesCount: p.scenes.length,
          scenes: p.scenes.map((s) => ({
            sceneId: s.sceneId,
            title: s.title,
            order: s.order,
            durationMs: s.durationMs,
            backgroundColor: s.backgroundColor,
            layerCount: s.layers.length
          })),
          totalDurationMs: p.timeline.totalDurationMs,
          scriptSegmentsCount: p.script?.length || 0,
          storyboardFramesCount: p.storyboard?.length || 0,
          exportedVideosCount: p.exportedVideos?.length || 0,
          recentProductionRuns: runs.map((r) => ({
            runId: r.runId,
            status: r.status,
            overallProgressPercent: r.overallProgressPercent,
            currentStageId: r.currentStageId,
            exportedVideoUrl: r.exportedVideoUrl
          }))
        }
      };
    }
  },
  {
    name: 'studio_start_production_pipeline',
    canonicalName: 'production.start_pipeline',
    aliases: ['production.start_pipeline'],
    permissionTool: 'edit_scene',
    requiresProject: false,
    definition: {
      name: 'studio_start_production_pipeline',
      description:
        '[Capability: production.start_pipeline] Start the 12-stage Autonomous AI Video Production Pipeline under a verified permanent Project ID (Project Initialization -> Creative Planning -> Script -> Storyboard -> Scenes -> Voice -> Visual Assets -> Animation -> Subtitles -> Timeline Assembly -> FFmpeg Rendering -> Final Export).',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: {
            type: 'string',
            description: 'Target permanent Project ID (defaults to active context projectId).'
          },
          prompt: {
            type: 'string',
            description: 'Natural-language video production instruction in Bengali or English.'
          },
          targetSceneIds: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional specific sceneIds to generate/modify.'
          },
          preserveSceneIds: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional sceneIds that must remain 100% untouched.'
          },
          awaitCompletion: {
            type: 'boolean',
            description: 'If true, wait for all 12 stages including FFmpeg render to complete.'
          }
        },
        required: ['prompt']
      }
    },
    buildApprovalPreview: (args, ctx) => ({
      summary: `Start 12-stage AI video production pipeline on project "${String(args.projectId || ctx.projectId || '')}"`
    }),
    handler: async (args, ctx) => {
      const targetId = String(args.projectId || ctx.projectId || '').trim();
      if (!targetId) {
        throw new Error('A valid permanent projectId is required to start video production.');
      }
      const started = await startProductionRunForActor({
        actor: ctx.actor,
        projectId: targetId,
        prompt: String(args.prompt || ''),
        targetSceneIds: Array.isArray(args.targetSceneIds)
          ? args.targetSceneIds.map((x) => String(x))
          : undefined,
        preserveSceneIds: Array.isArray(args.preserveSceneIds)
          ? args.preserveSceneIds.map((x) => String(x))
          : undefined,
        awaitCompletion: Boolean(args.awaitCompletion)
      });
      return {
        result: {
          runId: started.run.runId,
          projectId: started.project.projectId,
          status: started.run.status,
          overallProgressPercent: started.run.overallProgressPercent,
          currentStageId: started.run.currentStageId,
          currentTaskSummary: started.run.currentTaskSummary,
          completedStages: started.run.completedStages,
          pendingStages: started.run.pendingStages,
          exportedVideoUrl: started.run.exportedVideoUrl
        }
      };
    }
  },
  {
    name: 'studio_control_production_pipeline',
    canonicalName: 'production.control_pipeline',
    aliases: ['production.control_pipeline'],
    permissionTool: 'edit_scene',
    requiresProject: false,
    definition: {
      name: 'studio_control_production_pipeline',
      description:
        '[Capability: production.control_pipeline] Inspect or control a live 12-stage video production run (status, pause, resume, cancel, retry-failed-stage, or send additional mid-run instruction).',
      inputSchema: {
        type: 'object',
        properties: {
          runId: {
            type: 'string',
            description: 'The production runId (e.g. "prun_...").'
          },
          action: {
            type: 'string',
            enum: ['status', 'pause', 'resume', 'cancel', 'retry', 'instruct'],
            description: 'Control action to perform.'
          },
          instruction: {
            type: 'string',
            description: 'Required when action="instruct": additional natural-language instruction.'
          },
          awaitCompletion: {
            type: 'boolean',
            description: 'Optional flag to wait for completion when resuming or retrying.'
          }
        },
        required: ['runId', 'action']
      }
    },
    handler: async (args, ctx) => {
      const runId = String(args.runId || '').trim();
      const action = String(args.action || 'status').trim();
      if (action === 'pause') {
        const run = await pauseProductionRunForActor(ctx.actor, runId);
        return { result: { run } };
      }
      if (action === 'resume') {
        const run = await resumeProductionRunForActor(ctx.actor, runId, Boolean(args.awaitCompletion));
        return { result: { run } };
      }
      if (action === 'cancel') {
        const run = await cancelProductionRunForActor(ctx.actor, runId);
        return { result: { run } };
      }
      if (action === 'retry') {
        const run = await retryFailedProductionStageForActor(
          ctx.actor,
          runId,
          Boolean(args.awaitCompletion)
        );
        return { result: { run } };
      }
      if (action === 'instruct') {
        const out = await applyInstructionToProductionRunForActor({
          actor: ctx.actor,
          runId,
          instruction: String(args.instruction || ''),
          awaitCompletion: Boolean(args.awaitCompletion)
        });
        return {
          result: {
            run: out.run,
            modifiedSceneIds: out.revisionResult.modifiedSceneIds,
            preservedSceneIds: out.revisionResult.preservedSceneIds,
            changesApplied: out.revisionResult.changesApplied,
            summary: out.revisionResult.summary
          }
        };
      }
      const run = getProductionRunForActor(ctx.actor, runId);
      return { result: { run } };
    }
  },
  {
    name: 'studio_selective_ai_revise',
    canonicalName: 'project.selective_revise',
    aliases: ['project.selective_revise'],
    permissionTool: 'edit_scene',
    requiresProject: false,
    definition: {
      name: 'studio_selective_ai_revise',
      description:
        '[Capability: project.selective_revise] Apply a natural-language selective AI revision (Bengali or English) to a project under its permanent Project ID. Modifies ONLY targeted scenes/subtitles/durations/animations while strictly preserving all other scenes and synchronizing the timeline & version history.',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: {
            type: 'string',
            description: 'Target permanent Project ID (defaults to active context projectId).'
          },
          instruction: {
            type: 'string',
            description: 'Natural-language revision instruction (e.g. "প্রথম Scene পরিবর্তন করো, দ্বিতীয় Scene অপরিবর্তিত রাখো").'
          },
          targetSceneIds: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional explicit sceneIds to modify.'
          },
          preserveSceneIds: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional explicit sceneIds to keep untouched.'
          },
          reRenderVideo: {
            type: 'boolean',
            description: 'If true, trigger a fresh FFmpeg video render after applying the revision.'
          }
        },
        required: ['instruction']
      }
    },
    buildApprovalPreview: (args, ctx) => ({
      summary: `Apply selective AI revision on project "${String(args.projectId || ctx.projectId || '')}": ${String(args.instruction || '').slice(0, 100)}`
    }),
    handler: async (args, ctx) => {
      const targetId = String(args.projectId || ctx.projectId || '').trim();
      if (!targetId) {
        throw new Error('A valid permanent projectId is required for selective AI revision.');
      }
      const res = await applySelectiveAiRevisionForActor(ctx.actor, targetId, {
        instruction: String(args.instruction || ''),
        targetSceneIds: Array.isArray(args.targetSceneIds)
          ? args.targetSceneIds.map((x) => String(x))
          : undefined,
        preserveSceneIds: Array.isArray(args.preserveSceneIds)
          ? args.preserveSceneIds.map((x) => String(x))
          : undefined,
        reRenderVideo: Boolean(args.reRenderVideo)
      });
      return {
        result: {
          projectId: res.project.projectId,
          versionNumber: res.versionNumber,
          modifiedSceneIds: res.modifiedSceneIds,
          preservedSceneIds: res.preservedSceneIds,
          changesApplied: res.changesApplied,
          renderJobId: res.renderJobId,
          summary: res.summary
        }
      };
    }
  },
  {
    name: 'studio_compare_project_versions',
    canonicalName: 'project.compare_versions',
    aliases: ['project.compare_versions'],
    permissionTool: 'read_project',
    requiresProject: false,
    definition: {
      name: 'studio_compare_project_versions',
      description:
        '[Capability: project.compare_versions] Compare a saved project version snapshot against the current active project state (added, removed, modified, and preserved scenes, duration delta, subtitle cue delta).',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: {
            type: 'string',
            description: 'Target permanent Project ID (defaults to active context projectId).'
          },
          versionId: {
            type: 'string',
            description: 'The versionId to compare against current workspace state.'
          }
        },
        required: ['versionId']
      }
    },
    handler: async (args, ctx) => {
      const targetId = String(args.projectId || ctx.projectId || '').trim();
      if (!targetId) {
        throw new Error('A valid permanent projectId is required.');
      }
      const report = compareProjectVersionForActor(
        ctx.actor,
        targetId,
        String(args.versionId || '').trim()
      );
      return { result: { comparison: report } };
    }
  },
  // =========================================================================
  // FULL AUTONOMOUS MEDIA PRODUCTION TOOLS (Modules 1 - 10)
  // =========================================================================
  {
    name: 'production_discover_tools',
    canonicalName: 'production.discover_tools',
    aliases: ['production.discover_tools', 'studio_discover_production_tools'],
    permissionTool: 'read_project',
    requiresProject: false,
    definition: {
      name: 'production_discover_tools',
      description:
        '[Capability: production.discover_tools] Discover ALL live VoiceLab AI media production tools (Voice TTS, Voice Cloning, Voice-Over, SRT Subtitles, SFX, Background Music, Multi-Track Mixing, Shared Asset Library, Pronunciation Dictionary, Rendering) with real runtime availability and permission tiers.',
      inputSchema: { type: 'object', properties: {} }
    },
    handler: async (_args, ctx) => {
      const registry = await discoverProductionToolRegistryForActor(ctx.actor);
      return { result: registry as unknown as Record<string, unknown> };
    }
  },
  {
    name: 'voice_list_capabilities',
    canonicalName: 'voice.list_capabilities',
    aliases: ['voice.list_capabilities', 'voice.list_voices'],
    permissionTool: 'use_voice_studio_tts',
    requiresProject: false,
    definition: {
      name: 'voice_list_capabilities',
      description:
        '[Capability: voice.list_capabilities] List available built-in neural TTS voices (Bangla, English, Hindi, Arabic), authorized consented cloned voices, and connected External Voice Studio providers.',
      inputSchema: { type: 'object', properties: {} }
    },
    handler: async (_args, ctx) => {
      recordProductionToolUsage('prod.voice.list_capabilities');
      const caps = listAvailableVoiceStudioCapabilities(ctx.actor);
      return { result: caps as unknown as Record<string, unknown> };
    }
  },
  {
    name: 'voice_generate_tts',
    canonicalName: 'voice.generate_tts',
    aliases: ['voice.generate_tts'],
    permissionTool: 'use_voice_studio_tts',
    requiresProject: true,
    definition: {
      name: 'voice_generate_tts',
      description:
        '[Capability: voice.generate_tts] Generate validated real neural TTS speech from script, consulting the Pronunciation Dictionary (without altering original display text), verifying real speech audio integrity (zero "po-po-po" tones), and saving directly into Project Audio Assets & Timeline.',
      inputSchema: {
        type: 'object',
        required: ['text'],
        properties: {
          text: { type: 'string', description: 'Narration script to speak.' },
          language: { type: 'string', enum: ['bn', 'en', 'hi', 'ar'] },
          voiceId: { type: 'string', description: 'Optional neural voice ID (e.g. bn-BD-PradeepNeural, bn-BD-NabanitaNeural, en-US-AndrewNeural).' },
          speakingSpeed: { type: 'number', description: 'Speaking rate multiplier (0.75 to 1.35).' },
          emotionStyle: { type: 'string', enum: ['neutral', 'calm', 'enthusiastic', 'serious', 'storytelling'] },
          attachToTimeline: { type: 'boolean' },
          sceneId: { type: 'string', description: 'Optional target sceneId to attach narration clip directly without replacing other scenes.' },
          startMs: { type: 'number', description: 'Optional timeline start offset in ms.' },
          replaceRoleTrackClips: { type: 'boolean', description: 'If true, replaces existing narration clips on track (default false when sceneId is provided).' }
        }
      }
    },
    handler: async (args, ctx) => {
      recordProductionToolUsage('prod.voice.generate_tts');
      const res = await generateValidatedTtsAudio(ctx.actor, {
        text: String(args.text || ''),
        language: args.language ? String(args.language) : undefined,
        voiceId: args.voiceId ? String(args.voiceId) : undefined,
        speakingSpeed: typeof args.speakingSpeed === 'number' ? args.speakingSpeed : undefined,
        emotionStyle: args.emotionStyle as any,
        projectId: ctx.projectId!,
        sceneId: args.sceneId ? String(args.sceneId) : undefined,
        startMs: typeof args.startMs === 'number' ? args.startMs : undefined,
        replaceRoleTrackClips:
          typeof args.replaceRoleTrackClips === 'boolean' ? args.replaceRoleTrackClips : undefined,
        attachToTimeline: args.attachToTimeline !== false
      });
      return {
        result: {
          projectId: ctx.projectId!,
          assetId: res.savedAsset?.assetId,
          assetName: res.savedAsset?.name,
          engineUsed: res.engineUsed,
          voiceUsed: res.voiceUsed,
          language: res.language,
          durationSec: res.durationSec,
          integrityPassed: res.integrity.passed,
          integritySummary: res.integrity.summary,
          pronunciationApplied: res.pronunciationReport.appliedEntries,
          suggestedMissingPronunciations: res.pronunciationReport.suggestedMissingEntries,
          segmentsCount: res.segments.length
        }
      };
    }
  },
  {
    name: 'voice_clone_speak',
    canonicalName: 'voice.clone_speak',
    aliases: ['voice.clone_speak'],
    permissionTool: 'use_voice_cloning_authorized',
    requiresProject: true,
    definition: {
      name: 'voice_clone_speak',
      description:
        '[Capability: voice.clone_speak] Synthesize narration using an authorized, consented saved VoiceLab cloned voice profile (enforces ownership/public visibility, explicit speaker consent, and same-language compatibility).',
      inputSchema: {
        type: 'object',
        required: ['savedVoiceId', 'text'],
        properties: {
          savedVoiceId: { type: 'string', description: 'Authorized saved VoiceLab voiceId.' },
          text: { type: 'string', description: 'Script in the same language as the voice profile.' },
          language: { type: 'string', enum: ['bn', 'hi', 'en'] },
          speakingSpeed: { type: 'number' },
          attachToTimeline: { type: 'boolean' }
        }
      }
    },
    handler: async (args, ctx) => {
      recordProductionToolUsage('prod.voice.clone_speak');
      const res = await generateAuthorizedClonedVoiceSpeech(ctx.actor, {
        savedVoiceId: String(args.savedVoiceId || ''),
        text: String(args.text || ''),
        language: args.language as any,
        speakingSpeed: typeof args.speakingSpeed === 'number' ? args.speakingSpeed : undefined,
        projectId: ctx.projectId!,
        attachToTimeline: args.attachToTimeline !== false
      });
      return {
        result: {
          assetId: res.savedAsset?.assetId,
          assetName: res.savedAsset?.name,
          engineUsed: res.engineUsed,
          voiceUsed: res.voiceUsed,
          durationSec: res.durationSec,
          integrityPassed: res.integrity.passed,
          integritySummary: res.integrity.summary
        }
      };
    }
  },
  {
    name: 'voice_produce_voiceover',
    canonicalName: 'voice.produce_voiceover',
    aliases: ['voice.produce_voiceover'],
    permissionTool: 'use_voice_studio_tts',
    requiresProject: true,
    definition: {
      name: 'voice_produce_voiceover',
      description:
        '[Capability: voice.produce_voiceover] Produce a complete multi-scene voice-over from the active project script, applying the Pronunciation Dictionary, validating every scene segment individually, merging cleanly, syncing scene durations if requested, and attaching directly to the Narration timeline track.',
      inputSchema: {
        type: 'object',
        properties: {
          language: { type: 'string', enum: ['bn', 'en', 'hi', 'ar'] },
          voiceId: { type: 'string' },
          speakingSpeed: { type: 'number' },
          emotionStyle: { type: 'string', enum: ['neutral', 'calm', 'enthusiastic', 'serious', 'storytelling'] },
          syncSceneDurationsToSpeech: { type: 'boolean' }
        }
      }
    },
    handler: async (args, ctx) => {
      recordProductionToolUsage('prod.voice.produce_voiceover');
      const res = await produceFullProjectVoiceOver(ctx.actor, {
        projectId: ctx.projectId!,
        language: args.language ? String(args.language) : undefined,
        voiceId: args.voiceId ? String(args.voiceId) : undefined,
        speakingSpeed: typeof args.speakingSpeed === 'number' ? args.speakingSpeed : undefined,
        emotionStyle: args.emotionStyle as any,
        syncSceneDurationsToSpeech: args.syncSceneDurationsToSpeech !== false
      });
      return {
        result: {
          assetId: res.savedAsset?.assetId,
          assetName: res.savedAsset?.name,
          engineUsed: res.engineUsed,
          voiceUsed: res.voiceUsed,
          durationSec: res.durationSec,
          integrityPassed: res.integrity.passed,
          segments: res.segments,
          pronunciationApplied: res.pronunciationReport.appliedEntries
        }
      };
    }
  },
  {
    name: 'subtitle_generate_srt',
    canonicalName: 'subtitle.generate_srt',
    aliases: ['subtitle.generate_srt'],
    permissionTool: 'use_subtitle_srt_studio',
    requiresProject: true,
    definition: {
      name: 'subtitle_generate_srt',
      description:
        '[Capability: subtitle.generate_srt] Generate synchronized SRT subtitles from narration audio or acoustic-aligned script (preserving original Bengali/Arabic/English spelling), validate coverage & zero overlaps, preserve previous backup version, and import directly into Project Subtitle Assets & Timeline.',
      inputSchema: {
        type: 'object',
        properties: {
          audioAssetId: { type: 'string' },
          language: { type: 'string' },
          preferAsr: { type: 'boolean' },
          burnedInEnabled: { type: 'boolean' },
          stylePreset: { type: 'string', enum: ['clean-bottom', 'bengali-caption', 'bold-reel', 'minimal-outline'] },
          position: { type: 'string', enum: ['bottom', 'center', 'top'] }
        }
      }
    },
    handler: async (args, ctx) => {
      recordProductionToolUsage('prod.subtitle.generate_srt');
      const res = await generateProjectSubtitles(ctx.actor, {
        projectId: ctx.projectId!,
        audioAssetId: args.audioAssetId ? String(args.audioAssetId) : undefined,
        language: args.language ? String(args.language) : undefined,
        preferAsr: Boolean(args.preferAsr),
        burnedInEnabled: args.burnedInEnabled !== false,
        stylePreset: args.stylePreset as any,
        position: args.position as any
      });
      return {
        result: {
          method: res.method,
          assetId: res.asset.assetId,
          assetName: res.asset.name,
          cueCount: res.cues.length,
          validation: res.validation,
          preservedOriginalBackupVersion: res.preservedOriginalBackupVersion
        }
      };
    }
  },
  {
    name: 'subtitle_validate_sync',
    canonicalName: 'subtitle.validate_sync',
    aliases: ['subtitle.validate_sync'],
    permissionTool: 'use_subtitle_srt_studio',
    requiresProject: true,
    definition: {
      name: 'subtitle_validate_sync',
      description:
        '[Capability: subtitle.validate_sync] Verify active project subtitles against narration script and timeline duration for missing words, overlaps, duplicate lines, and sync drift.',
      inputSchema: { type: 'object', properties: {} }
    },
    handler: async (_args, ctx) => {
      recordProductionToolUsage('prod.subtitle.validate_sync');
      const p = getProductionProjectForActor(ctx.actor, ctx.projectId!);
      const narration =
        (p.script || []).map((s) => s.narrationText).join(' ') ||
        p.scenes.map((s) => s.notes || s.title).join(' ');
      const report = validateSubtitlesAgainstNarration({
        cues: p.subtitles?.items || [],
        expectedNarrationText: narration,
        targetDurationMs: p.timeline?.totalDurationMs || 10000
      });
      return { result: report as unknown as Record<string, unknown> };
    }
  },
  {
    name: 'audio_generate_sfx',
    canonicalName: 'audio.generate_sfx',
    aliases: ['audio.generate_sfx'],
    permissionTool: 'use_sound_music_studio',
    requiresProject: true,
    definition: {
      name: 'audio_generate_sfx',
      description:
        '[Capability: audio.generate_sfx] Generate a royalty-free sound effect or scene transition swoosh/chime/impact and attach it to the separated Sound Effects timeline track.',
      inputSchema: {
        type: 'object',
        required: ['presetId'],
        properties: {
          presetId: {
            type: 'string',
            enum: listSoundAndMusicPresets().soundEffects.map((p) => p.presetId)
          },
          startMs: { type: 'number', description: 'Timeline start position in milliseconds.' },
          durationSec: { type: 'number' },
          volume: { type: 'number', description: 'Gain 0.05 to 1.0 (default 0.42).' }
        }
      }
    },
    handler: async (args, ctx) => {
      recordProductionToolUsage('prod.audio.generate_sfx');
      const res = await generateProjectSoundEffect(ctx.actor, {
        projectId: ctx.projectId!,
        presetId: String(args.presetId || 'whoosh-transition') as SoundEffectPresetId,
        startMs: typeof args.startMs === 'number' ? args.startMs : 0,
        durationSec: typeof args.durationSec === 'number' ? args.durationSec : undefined,
        volume: typeof args.volume === 'number' ? args.volume : undefined,
        attachToTimeline: true
      });
      return {
        result: {
          assetId: res.asset.assetId,
          assetName: res.asset.name,
          preset: res.preset,
          durationSec: res.integrity.durationSec,
          integrityPassed: res.integrity.passed
        }
      };
    }
  },
  {
    name: 'audio_generate_music',
    canonicalName: 'audio.generate_music',
    aliases: ['audio.generate_music'],
    permissionTool: 'use_sound_music_studio',
    requiresProject: true,
    definition: {
      name: 'audio_generate_music',
      description:
        '[Capability: audio.generate_music] Generate royalty-free mood-matched background music or ambient bed matching project duration and attach it to the separated Background Music track.',
      inputSchema: {
        type: 'object',
        properties: {
          presetId: {
            type: 'string',
            enum: listSoundAndMusicPresets().backgroundMusic.map((p) => p.presetId)
          },
          durationSec: { type: 'number' },
          volume: { type: 'number', description: 'Recommended 0.12 - 0.22 under narration.' }
        }
      }
    },
    handler: async (args, ctx) => {
      recordProductionToolUsage('prod.audio.generate_music');
      const res = await generateProjectBackgroundMusic(ctx.actor, {
        projectId: ctx.projectId!,
        presetId: args.presetId ? (String(args.presetId) as BackgroundMusicPresetId) : undefined,
        durationSec: typeof args.durationSec === 'number' ? args.durationSec : undefined,
        volume: typeof args.volume === 'number' ? args.volume : 0.16,
        attachToTimeline: true
      });
      return {
        result: {
          assetId: res.asset.assetId,
          assetName: res.asset.name,
          preset: res.preset,
          durationSec: res.integrity.durationSec,
          integrityPassed: res.integrity.passed
        }
      };
    }
  },
  {
    name: 'audio_mix_tracks',
    canonicalName: 'audio.mix_tracks',
    aliases: ['audio.mix_tracks'],
    permissionTool: 'use_sound_music_studio',
    requiresProject: true,
    definition: {
      name: 'audio_mix_tracks',
      description:
        '[Capability: audio.mix_tracks] Mix active Narration, Background Music (with automatic FFmpeg sidechain ducking under speech), and Sound Effects with clean fade-outs, validating the mix and saving a master audio asset while preserving individual editable tracks.',
      inputSchema: {
        type: 'object',
        properties: {
          narrationVolume: { type: 'number' },
          musicVolume: { type: 'number' },
          sfxVolume: { type: 'number' },
          duckMusicUnderNarration: { type: 'boolean' },
          fadeOutEndingSec: { type: 'number' }
        }
      }
    },
    handler: async (args, ctx) => {
      recordProductionToolUsage('prod.audio.mix_tracks');
      const res = await mixAndSynchronizeProjectAudio(ctx.actor, {
        projectId: ctx.projectId!,
        narrationVolume: typeof args.narrationVolume === 'number' ? args.narrationVolume : 1.0,
        musicVolume: typeof args.musicVolume === 'number' ? args.musicVolume : 1.0,
        sfxVolume: typeof args.sfxVolume === 'number' ? args.sfxVolume : 1.0,
        duckMusicUnderNarration: args.duckMusicUnderNarration !== false,
        fadeOutEndingSec: typeof args.fadeOutEndingSec === 'number' ? args.fadeOutEndingSec : 0.6
      });
      return {
        result: {
          mixedAssetId: res.mixedAsset.assetId,
          mixedAssetName: res.mixedAsset.name,
          tracksMixed: res.tracksMixed,
          duckingApplied: res.duckingApplied,
          integrityPassed: res.integrity.passed,
          integritySummary: res.integrity.summary
        }
      };
    }
  },
  {
    name: 'assets_browse_library',
    canonicalName: 'assets.browse_library',
    aliases: ['assets.browse_library'],
    permissionTool: 'use_asset_library',
    requiresProject: false,
    definition: {
      name: 'assets_browse_library',
      description:
        '[Capability: assets.browse_library] Browse and search the Shared Reusable Starter Asset Library (backgrounds, gradients-textures, motion-graphics, title-templates, lower-thirds, icons-indicators, decorative-elements, transition-overlays, scene-templates, typography-styles, intro-outro).',
      inputSchema: {
        type: 'object',
        properties: {
          category: { type: 'string' },
          query: { type: 'string' }
        }
      }
    },
    handler: async (args) => {
      recordProductionToolUsage('prod.assets.browse_library');
      const items = listSharedLibraryAssets({
        category: args.category ? (String(args.category) as SharedAssetCategory) : undefined,
        query: args.query ? String(args.query) : undefined
      });
      return {
        result: {
          total: items.length,
          assets: items.map((it) => ({
            libraryAssetId: it.libraryAssetId,
            category: it.category,
            title: it.name,
            name: it.name,
            description: it.description,
            tags: it.tags,
            width: it.width,
            height: it.height,
            license: it.license,
            deletableByAgent: it.deletableByAgent
          }))
        }
      };
    }
  },
  {
    name: 'assets_use_library_asset',
    canonicalName: 'assets.use_library_asset',
    aliases: ['assets.use_library_asset'],
    permissionTool: 'use_asset_library',
    requiresProject: true,
    definition: {
      name: 'assets_use_library_asset',
      description:
        '[Capability: assets.use_library_asset] Duplicate a Shared Starter Library asset into isolated project storage (rasterized PNG/SVG) and optionally attach it directly to a target scene without modifying the shared original.',
      inputSchema: {
        type: 'object',
        required: ['libraryAssetId'],
        properties: {
          libraryAssetId: { type: 'string' },
          attachToSceneId: { type: 'string' },
          layerRole: { type: 'string', enum: ['background', 'overlay', 'graphic'] },
          customHeadline: { type: 'string' },
          customSubtitle: { type: 'string' }
        }
      }
    },
    handler: async (args, ctx) => {
      recordProductionToolUsage('prod.assets.use_library_asset');
      const res = await materializeSharedAssetIntoProject({
        actor: ctx.actor,
        projectId: ctx.projectId!,
        libraryAssetId: String(args.libraryAssetId || ''),
        attachToSceneId: args.attachToSceneId ? String(args.attachToSceneId) : undefined,
        layerRole: args.layerRole as 'background' | 'overlay' | 'graphic' | undefined,
        rasterizePng: true
      });
      return {
        result: {
          projectAssetId: res.projectAsset.assetId,
          projectAssetName: res.projectAsset.name,
          attachedLayerId: res.attachedLayerId,
          attachedSceneId: res.attachedSceneId,
          libraryAssetId: res.libraryAsset.libraryAssetId,
          license: res.libraryAsset.license,
          sharedOriginalProtected: true
        }
      };
    }
  },
  {
    name: 'lexicon_query_and_apply',
    canonicalName: 'lexicon.query_and_apply',
    aliases: ['lexicon.query_and_apply', 'lexicon.query'],
    permissionTool: 'use_pronunciation_lexicon',
    requiresProject: false,
    definition: {
      name: 'lexicon_query_and_apply',
      description:
        '[Capability: lexicon.query_and_apply] Consult the shared Pronunciation Dictionary (Bengali, Arabic, Islamic, English, Hindi, Technical, Custom) to inspect entries or generate a TTS spoken script while preserving original display/subtitle spelling untouched.',
      inputSchema: {
        type: 'object',
        properties: {
          scriptText: { type: 'string', description: 'Optional script to run through pronunciation rules.' },
          language: { type: 'string' },
          category: { type: 'string' },
          query: { type: 'string' }
        }
      }
    },
    handler: async (args, ctx) => {
      recordProductionToolUsage('prod.lexicon.query_and_apply');
      const scriptText = args.scriptText ? String(args.scriptText) : '';
      const langArg = args.language ? String(args.language).toLowerCase() : 'bn';
      const targetLang = (['bn', 'hi', 'en', 'ar'].includes(langArg) ? langArg : 'bn') as
        | 'bn'
        | 'hi'
        | 'en'
        | 'ar';
      const applied = scriptText
        ? applyPronunciationLexiconForTts(scriptText, ctx.actor, targetLang)
        : null;
      const entries = listPronunciationEntriesForActor(ctx.actor, {
        language: args.language ? (String(args.language) as PronunciationLanguage) : undefined,
        category: args.category ? (String(args.category) as PronunciationCategory) : undefined,
        query: args.query ? String(args.query) : undefined
      });
      return {
        result: {
          totalEntries: entries.length,
          entries: entries.slice(0, 40),
          applied
        }
      };
    }
  },
  {
    name: 'lexicon_save_entry',
    canonicalName: 'lexicon.save_entry',
    aliases: ['lexicon.save_entry'],
    permissionTool: 'use_pronunciation_lexicon',
    requiresProject: false,
    definition: {
      name: 'lexicon_save_entry',
      description:
        '[Capability: lexicon.save_entry] Save or update a custom pronunciation dictionary entry (originalWord, preferredPronunciation, phoneticGuide, language, category, context, preferredSpelling, notes).',
      inputSchema: {
        type: 'object',
        required: ['originalWord', 'preferredPronunciation'],
        properties: {
          originalWord: { type: 'string' },
          preferredPronunciation: { type: 'string' },
          phoneticGuide: { type: 'string' },
          language: { type: 'string', enum: ['bn', 'ar', 'en', 'hi', 'mixed'] },
          category: { type: 'string', enum: ['bengali', 'arabic', 'islamic', 'english', 'hindi', 'names', 'technical', 'custom'] },
          context: { type: 'string' },
          preferredSpelling: { type: 'string' },
          notes: { type: 'string' }
        }
      }
    },
    handler: async (args, ctx) => {
      recordProductionToolUsage('prod.lexicon.save_entry');
      const saved = await upsertPronunciationEntryForActor(ctx.actor, {
        originalWord: String(args.originalWord || ''),
        preferredPronunciation: String(args.preferredPronunciation || ''),
        phoneticGuide: args.phoneticGuide ? String(args.phoneticGuide) : undefined,
        language: args.language as any,
        category: args.category as any,
        context: args.context ? String(args.context) : undefined,
        preferredSpelling: args.preferredSpelling ? String(args.preferredSpelling) : undefined,
        notes: args.notes ? String(args.notes) : undefined
      });
      return { result: { saved: true, entry: saved } };
    }
  },
  {
    name: 'studio_render_video',
    canonicalName: 'studio.render_video',
    aliases: ['studio.render_video'],
    permissionTool: 'render_and_validate_video',
    requiresProject: true,
    definition: {
      name: 'studio_render_video',
      description:
        '[Capability: studio.render_video] Enqueue and execute a real Cloud FFmpeg MP4/WebM render of the active project with NotoSansBengali shaping, multi-track audio mixing, and full post-render QA validation (frames, Bengali glyphs, speech integrity).',
      inputSchema: {
        type: 'object',
        properties: {
          qualityProfile: { type: 'string', enum: ['preview-fast', 'final-standard', 'final-high'] },
          waitForCompletion: { type: 'boolean', description: 'Wait up to 60s for FFmpeg render & QA completion (default true).' }
        }
      }
    },
    handler: async (args, ctx) => {
      recordProductionToolUsage('prod.render.video_and_validate');
      const job = await enqueueRenderJobForActor({
        actor: ctx.actor,
        projectId: ctx.projectId!,
        targetExecutor: 'cloud',
        qualityProfile: (args.qualityProfile as any) || 'preview-fast',
        forceRerender: true
      });
      let latest = job;
      if (args.waitForCompletion !== false) {
        const deadline = Date.now() + 60_000;
        while (Date.now() < deadline && (latest.status === 'queued' || latest.status === 'running')) {
          await new Promise((r) => setTimeout(r, 350));
          latest = getRenderJobForActor(ctx.actor, job.jobId);
        }
      }
      return {
        result: {
          projectId: ctx.projectId!,
          jobId: latest.jobId,
          status: latest.status,
          downloadUrl: latest.downloadUrl,
          outputSizeBytes: latest.outputSizeBytes,
          durationMs: latest.durationMs,
          error: latest.error,
          qualityReport: latest.qualityReport
        }
      };
    }
  },
  // =========================================================================
  // TIMELINE INTEGRATION, MEDIA ATTACHMENT, PREVIEW & PRE-RENDER VALIDATION TOOLS
  // =========================================================================
  {
    name: 'project_get_timeline',
    canonicalName: 'project.get_timeline',
    aliases: ['project.get_timeline', 'timeline_get_project'],
    permissionTool: 'read_project',
    requiresProject: true,
    definition: {
      name: 'project_get_timeline',
      description:
        '[Capability: project.get_timeline] Read the COMPLETE authoritative project timeline: ordered scenes (exact startMs/endMs/durationMs/layers), all audio & video tracks, every audio asset with attachedToTimeline true/false status, unattached narration assets, visual assets, subtitles, preserved version backups (e.g. Backup v14), and MainComposition sync status.',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: { type: 'string', description: 'Optional explicit Project ID (defaults to active project).' }
        }
      }
    },
    handler: async (args, ctx) => {
      recordProductionToolUsage('prod.project.get_timeline');
      const targetProjectId = args.projectId ? String(args.projectId).trim() : ctx.projectId!;
      const timeline = getCompleteProjectTimeline(ctx.actor, targetProjectId);
      return { result: timeline as unknown as Record<string, unknown> };
    }
  },
  {
    name: 'timeline_attach_audio',
    canonicalName: 'timeline.attach_audio',
    aliases: ['timeline.attach_audio'],
    permissionTool: 'modify_timeline',
    requiresProject: true,
    definition: {
      name: 'timeline_attach_audio',
      description:
        '[Capability: timeline.attach_audio] Safely attach one or more EXISTING verified project audio assets (e.g. narration assets with attachToTimeline=false) to specific scenes or timeline offsets WITHOUT regenerating audio, WITHOUT deleting existing scenes/layers/backups, and WITHOUT destructive audio stretching. Supports single attachment, batch attachments[], or autoMatchUnattachedNarrationToScenes, plus exact targetTotalDurationMs (e.g. 30000).',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          assetId: { type: 'string', description: 'Single existing audio assetId to attach.' },
          sceneId: { type: 'string', description: 'Target sceneId for single attachment.' },
          startMs: { type: 'number', description: 'Optional explicit start time in ms.' },
          durationMs: { type: 'number', description: 'Optional trimmed clip duration in ms (never stretches audio).' },
          role: { type: 'string', enum: ['narration', 'background-music', 'ambient', 'sfx', 'transition'] },
          volume: { type: 'number', description: 'Volume gain 0.0 to 1.5.' },
          attachments: {
            type: 'array',
            description: 'Batch attachments: [{ assetId, sceneId, role?, volume?, startMs? }].',
            items: {
              type: 'object',
              required: ['assetId'],
              properties: {
                assetId: { type: 'string' },
                sceneId: { type: 'string' },
                startMs: { type: 'number' },
                durationMs: { type: 'number' },
                role: { type: 'string', enum: ['narration', 'background-music', 'ambient', 'sfx', 'transition'] },
                volume: { type: 'number' }
              }
            }
          },
          autoMatchUnattachedNarrationToScenes: {
            type: 'boolean',
            description: 'Automatically match existing unattached narration audio assets chronologically to Scene 1..N.'
          },
          replaceTrackClips: { type: 'boolean', description: 'Default false so other scenes narration clips are preserved.' },
          replaceSceneClips: { type: 'boolean', description: 'Replace only clips belonging to the target sceneId.' },
          alignSceneDurationsToAudio: {
            type: 'boolean',
            description: 'Non-destructively adjust scene durations to fit natural narration audio without stretching audio.'
          },
          targetTotalDurationMs: {
            type: 'number',
            description: 'Optional exact total project duration in ms (e.g. 30000 for 30s) achieved via natural visual padding, NEVER audio stretching.'
          },
          versionMessage: { type: 'string' }
        }
      }
    },
    handler: async (args, ctx) => {
      recordProductionToolUsage('prod.timeline.attach_audio');
      const targetProjectId = args.projectId ? String(args.projectId).trim() : ctx.projectId!;
      const out = await attachAudioAssetsToProjectTimelineSafe(ctx.actor, {
        projectId: targetProjectId,
        assetId: args.assetId ? String(args.assetId).trim() : undefined,
        sceneId: args.sceneId ? String(args.sceneId).trim() : undefined,
        startMs: typeof args.startMs === 'number' ? args.startMs : undefined,
        durationMs: typeof args.durationMs === 'number' ? args.durationMs : undefined,
        role: args.role as any,
        volume: typeof args.volume === 'number' ? args.volume : undefined,
        attachments: Array.isArray(args.attachments) ? (args.attachments as any) : undefined,
        autoMatchUnattachedNarrationToScenes: Boolean(args.autoMatchUnattachedNarrationToScenes),
        replaceTrackClips: Boolean(args.replaceTrackClips),
        replaceSceneClips: Boolean(args.replaceSceneClips),
        alignSceneDurationsToAudio: Boolean(args.alignSceneDurationsToAudio),
        targetTotalDurationMs:
          typeof args.targetTotalDurationMs === 'number' ? args.targetTotalDurationMs : undefined,
        versionMessage: args.versionMessage ? String(args.versionMessage) : undefined
      });
      return {
        result: {
          jobId: out.jobId,
          projectId: out.projectId,
          newVersionNumber: out.newVersionNumber,
          preservedVersionsCount: out.preservedVersionsCount,
          attachedClips: out.attachedClips,
          totalDurationMs: out.totalDurationMs,
          audioStretchingUsed: out.audioStretchingUsed,
          audioExceedsTargetDuration: out.audioExceedsTargetDuration,
          overflowMs: out.overflowMs,
          sceneDurations: out.sceneDurations
        }
      };
    }
  },
  {
    name: 'timeline_update_scene',
    canonicalName: 'timeline.update_scene',
    aliases: ['timeline.update_scene'],
    permissionTool: 'edit_scene',
    requiresProject: true,
    definition: {
      name: 'timeline_update_scene',
      description:
        '[Capability: timeline.update_scene] Directly update a scene duration, title, backgroundColor, notes, narrationText, order, or transitions on the timeline while preserving all existing layers, assets, and backup versions, and keeping attached audio clips synchronized.',
      inputSchema: {
        type: 'object',
        required: ['sceneId'],
        properties: {
          projectId: { type: 'string' },
          sceneId: { type: 'string' },
          title: { type: 'string' },
          durationMs: { type: 'number', description: 'New scene duration in milliseconds (500 to 300000).' },
          backgroundColor: { type: 'string' },
          notes: { type: 'string' },
          narrationText: { type: 'string' },
          order: { type: 'number' },
          transitionIn: {
            type: 'object',
            properties: {
              type: { type: 'string', enum: ['none', 'fade', 'slide-left', 'slide-right', 'zoom', 'wipe'] },
              durationMs: { type: 'number' }
            }
          },
          transitionOut: {
            type: 'object',
            properties: {
              type: { type: 'string', enum: ['none', 'fade', 'slide-left', 'slide-right', 'zoom', 'wipe'] },
              durationMs: { type: 'number' }
            }
          },
          resyncAttachedSceneAudio: { type: 'boolean', description: 'Keep scene-bound narration clips aligned to updated scene startMs (default true).' }
        }
      }
    },
    handler: async (args, ctx) => {
      recordProductionToolUsage('prod.timeline.update_scene');
      const targetProjectId = args.projectId ? String(args.projectId).trim() : ctx.projectId!;
      const out = await updateTimelineSceneDirect(ctx.actor, {
        projectId: targetProjectId,
        sceneId: String(args.sceneId || '').trim(),
        title: typeof args.title === 'string' ? args.title : undefined,
        durationMs: typeof args.durationMs === 'number' ? args.durationMs : undefined,
        backgroundColor: typeof args.backgroundColor === 'string' ? args.backgroundColor : undefined,
        notes: typeof args.notes === 'string' ? args.notes : undefined,
        narrationText: typeof args.narrationText === 'string' ? args.narrationText : undefined,
        order: typeof args.order === 'number' ? args.order : undefined,
        transitionIn: args.transitionIn as any,
        transitionOut: args.transitionOut as any,
        resyncAttachedSceneAudio: args.resyncAttachedSceneAudio !== false
      });
      return {
        result: {
          jobId: out.jobId,
          projectId: out.projectId,
          sceneId: out.sceneId,
          newVersionNumber: out.newVersionNumber,
          totalDurationMs: out.totalDurationMs,
          durationInFrames: out.durationInFrames,
          scene: out.scene
        }
      };
    }
  },
  {
    name: 'timeline_update_subtitle',
    canonicalName: 'timeline.update_subtitle',
    aliases: ['timeline.update_subtitle'],
    permissionTool: 'modify_subtitles',
    requiresProject: true,
    definition: {
      name: 'timeline_update_subtitle',
      description:
        '[Capability: timeline.update_subtitle] Update subtitle cues, patch an individual cue, change styling, or automatically synchronize subtitle timing directly from each scene and its attached narration audio clip (preserving exact Bengali/Arabic/English spelling and creating a backup version).',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          syncFromScenesAndNarration: {
            type: 'boolean',
            description: 'Rebuild clean non-overlapping subtitle cues aligned precisely to each scene narration audio timing.'
          },
          items: {
            type: 'array',
            items: {
              type: 'object',
              required: ['startMs', 'endMs', 'text'],
              properties: {
                id: { type: 'string' },
                startMs: { type: 'number' },
                endMs: { type: 'number' },
                text: { type: 'string' }
              }
            }
          },
          patchCue: {
            type: 'object',
            required: ['id'],
            properties: {
              id: { type: 'string' },
              startMs: { type: 'number' },
              endMs: { type: 'number' },
              text: { type: 'string' }
            }
          },
          enabled: { type: 'boolean' },
          burnIn: { type: 'boolean' },
          position: { type: 'string', enum: ['bottom', 'center', 'top'] },
          fontFamily: { type: 'string' },
          fontSizePx: { type: 'number' }
        }
      }
    },
    handler: async (args, ctx) => {
      recordProductionToolUsage('prod.timeline.update_subtitle');
      const targetProjectId = args.projectId ? String(args.projectId).trim() : ctx.projectId!;
      const out = await updateTimelineSubtitlesDirect(ctx.actor, {
        projectId: targetProjectId,
        syncFromScenesAndNarration: Boolean(args.syncFromScenesAndNarration),
        items: Array.isArray(args.items) ? (args.items as any) : undefined,
        patchCue: args.patchCue as any,
        enabled: typeof args.enabled === 'boolean' ? args.enabled : undefined,
        burnIn: typeof args.burnIn === 'boolean' ? args.burnIn : undefined,
        position: args.position as any,
        fontFamily: typeof args.fontFamily === 'string' ? args.fontFamily : undefined,
        fontSizePx: typeof args.fontSizePx === 'number' ? args.fontSizePx : undefined
      });
      return {
        result: {
          jobId: out.jobId,
          projectId: out.projectId,
          newVersionNumber: out.newVersionNumber,
          cueCount: out.cueCount,
          enabled: out.enabled,
          burnIn: out.burnIn,
          validation: out.validation,
          items: out.items
        }
      };
    }
  },
  {
    name: 'media_generate_visual',
    canonicalName: 'media.generate_visual',
    aliases: ['media.generate_visual'],
    permissionTool: 'import_assets',
    requiresProject: true,
    definition: {
      name: 'media_generate_visual',
      description:
        '[Capability: media.generate_visual] Generate a real visual image asset via a configured server-side Visual Provider Adapter (Gemini Image / OpenAI-compatible Images API), save it into Project Assets, and optionally attach it to a scene. Honestly reports VISUAL_PROVIDER_NOT_CONFIGURED and required setup when no image provider key is configured (never fakes realistic images).',
      inputSchema: {
        type: 'object',
        required: ['prompt'],
        properties: {
          projectId: { type: 'string' },
          prompt: { type: 'string', description: 'Detailed visual generation prompt.' },
          sceneId: { type: 'string', description: 'Optional sceneId to attach the generated visual.' },
          aspectRatio: { type: 'string', enum: ['16:9', '9:16', '1:1', '4:3', '3:4'] },
          styleHint: { type: 'string' },
          layerRole: { type: 'string', enum: ['background', 'overlay', 'foreground', 'graphic'] },
          assetFileName: { type: 'string' },
          preferredProviderId: { type: 'string', enum: ['gemini-image', 'openai-compatible-image'] },
          attachToScene: { type: 'boolean' }
        }
      }
    },
    handler: async (args, ctx) => {
      recordProductionToolUsage('prod.media.generate_visual');
      const targetProjectId = args.projectId ? String(args.projectId).trim() : ctx.projectId!;
      const out = await generateVisualAssetForProject(ctx.actor, {
        projectId: targetProjectId,
        prompt: String(args.prompt || ''),
        sceneId: args.sceneId ? String(args.sceneId).trim() : undefined,
        aspectRatio: args.aspectRatio as any,
        styleHint: args.styleHint ? String(args.styleHint) : undefined,
        layerRole: args.layerRole as any,
        assetFileName: args.assetFileName ? String(args.assetFileName) : undefined,
        preferredProviderId: args.preferredProviderId ? String(args.preferredProviderId) : undefined,
        attachToScene: args.attachToScene !== false
      });
      return {
        result: {
          jobId: out.jobId,
          projectId: out.projectId,
          generated: out.generated,
          configured: out.configured,
          code: out.code,
          message: out.message,
          providerId: out.providerId,
          providerName: out.providerName,
          modelUsed: out.modelUsed,
          assetId: out.asset?.assetId,
          assetName: out.asset?.name,
          attachedSceneId: out.attachedSceneId,
          attachedLayerId: out.attachedLayerId,
          requiredConfiguration: out.requiredConfiguration,
          availableProviders: out.availableProviders
        }
      };
    }
  },
  {
    name: 'media_attach_asset',
    canonicalName: 'media.attach_asset',
    aliases: ['media.attach_asset'],
    permissionTool: 'edit_layer',
    requiresProject: true,
    definition: {
      name: 'media_attach_asset',
      description:
        '[Capability: media.attach_asset] Attach any existing verified project asset (image, video, SVG, or audio) by assetId directly to a target scene with positioning/role while preserving all existing scenes, layers, and assets.',
      inputSchema: {
        type: 'object',
        required: ['sceneId', 'assetId'],
        properties: {
          projectId: { type: 'string' },
          sceneId: { type: 'string' },
          assetId: { type: 'string' },
          role: { type: 'string', enum: ['background', 'overlay', 'foreground', 'graphic', 'audio'] },
          name: { type: 'string' },
          x: { type: 'number' },
          y: { type: 'number' },
          width: { type: 'number' },
          height: { type: 'number' },
          opacity: { type: 'number' },
          zIndex: { type: 'number' },
          startMs: { type: 'number' },
          endMs: { type: 'number' },
          objectFit: { type: 'string', enum: ['cover', 'contain', 'fill'] },
          replaceRoleLayer: { type: 'boolean' }
        }
      }
    },
    handler: async (args, ctx) => {
      recordProductionToolUsage('prod.media.attach_asset');
      const targetProjectId = args.projectId ? String(args.projectId).trim() : ctx.projectId!;
      const out = await attachMediaAssetToScene(ctx.actor, {
        projectId: targetProjectId,
        sceneId: String(args.sceneId || '').trim(),
        assetId: String(args.assetId || '').trim(),
        role: args.role as any,
        name: args.name ? String(args.name) : undefined,
        x: typeof args.x === 'number' ? args.x : undefined,
        y: typeof args.y === 'number' ? args.y : undefined,
        width: typeof args.width === 'number' ? args.width : undefined,
        height: typeof args.height === 'number' ? args.height : undefined,
        opacity: typeof args.opacity === 'number' ? args.opacity : undefined,
        zIndex: typeof args.zIndex === 'number' ? args.zIndex : undefined,
        startMs: typeof args.startMs === 'number' ? args.startMs : undefined,
        endMs: typeof args.endMs === 'number' ? args.endMs : undefined,
        objectFit: args.objectFit as any,
        replaceRoleLayer: Boolean(args.replaceRoleLayer)
      });
      return {
        result: {
          jobId: out.jobId,
          projectId: out.projectId,
          sceneId: out.sceneId,
          assetId: out.assetId,
          assetKind: out.assetKind,
          layerId: out.layerId,
          newVersionNumber: out.newVersionNumber
        }
      };
    }
  },
  {
    name: 'preview_render_project',
    canonicalName: 'preview.render_project',
    aliases: ['preview.render_project'],
    permissionTool: 'edit_scene',
    requiresProject: true,
    definition: {
      name: 'preview_render_project',
      description:
        '[Capability: preview.render_project] Synchronize MainComposition with actual project scenes/timeline (replacing outdated starter template), verify zero CSP unsafe-eval violations and zero compile errors, confirm Preview & Final Render composition parity, and return the live preview frame manifest (does NOT start a final MP4 export).',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          syncMainComposition: { type: 'boolean', description: 'Force-refresh MainComposition code from authoritative project scenes.' },
          enforceUnifiedEntryMode: { type: 'boolean' }
        }
      }
    },
    handler: async (args, ctx) => {
      recordProductionToolUsage('prod.preview.render_project');
      const targetProjectId = args.projectId ? String(args.projectId).trim() : ctx.projectId!;
      const out = await buildPreviewProjectComposition(ctx.actor, {
        projectId: targetProjectId,
        syncMainComposition: args.syncMainComposition !== false,
        enforceUnifiedEntryMode: Boolean(args.enforceUnifiedEntryMode)
      });
      return {
        result: {
          jobId: out.jobId,
          projectId: out.projectId,
          newVersionNumber: out.newVersionNumber,
          mainCompositionSynced: out.mainCompositionSynced,
          previousMainCompositionStatus: out.previousMainCompositionStatus,
          entryMode: out.entryMode,
          cspCheck: out.cspCheck,
          previewParityWithFinalRender: out.previewParityWithFinalRender,
          totalDurationMs: out.totalDurationMs,
          totalFrames: out.totalFrames,
          fps: out.fps,
          scenes: out.scenes,
          subtitleCueCount: out.subtitleCueCount,
          finalRenderTriggered: out.finalRenderTriggered
        }
      };
    }
  },
  {
    name: 'project_validate_before_render',
    canonicalName: 'project.validate_before_render',
    aliases: ['project.validate_before_render'],
    permissionTool: 'read_project',
    requiresProject: true,
    definition: {
      name: 'project_validate_before_render',
      description:
        '[Capability: project.validate_before_render] Run a complete non-destructive pre-render audit checking Project ID, preserved backups (e.g. Backup v14), exact total duration (e.g. 30000ms), attached narration speech integrity, subtitle sync, visual asset existence, and Preview/Final Render CSP parity. Never triggers final rendering.',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          expectedTotalDurationMs: { type: 'number', description: 'Optional expected total project duration in ms (e.g. 30000).' },
          requireNarrationOnEveryScene: { type: 'boolean' },
          requireVisualAssetOnEveryScene: { type: 'boolean' }
        }
      }
    },
    handler: async (args, ctx) => {
      recordProductionToolUsage('prod.project.validate_before_render');
      const targetProjectId = args.projectId ? String(args.projectId).trim() : ctx.projectId!;
      const report = await validateProjectBeforeRender(ctx.actor, {
        projectId: targetProjectId,
        expectedTotalDurationMs:
          typeof args.expectedTotalDurationMs === 'number'
            ? args.expectedTotalDurationMs
            : undefined,
        requireNarrationOnEveryScene: args.requireNarrationOnEveryScene !== false,
        requireVisualAssetOnEveryScene: Boolean(args.requireVisualAssetOnEveryScene)
      });
      return { result: report as unknown as Record<string, unknown> };
    }
  },
  {
    name: 'project_cleanup_legacy_scenes',
    canonicalName: 'project.cleanup_legacy_scenes',
    aliases: ['project.cleanup_legacy_scenes'],
    permissionTool: 'modify_timeline',
    requiresProject: true,
    definition: {
      name: 'project_cleanup_legacy_scenes',
      description:
        '[Capability: project.cleanup_legacy_scenes] Safely migrate and remove legacy deleted scene entries (e.g. "scene_intro") from script, storyboard, and timeline clips without altering active scenes, narrations, subtitles, or Backups v1–v14.',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: {
            type: 'string',
            description: 'The Project ID to clean up. Defaults to current active project.'
          }
        }
      }
    },
    handler: async (args, ctx) => {
      recordProductionToolUsage('prod.project.cleanup_legacy_scenes');
      const pid = String(args.projectId || ctx.projectId || '').trim();
      if (!pid) {
        throw new DevModeStoreError(400, 'PROJECT_REQUIRED', 'projectId is required.');
      }
      const report = await migrateAndCleanProjectLegacySceneReferences(ctx.actor, pid);
      return { result: report as unknown as Record<string, unknown> };
    }
  }
];

function findRegisteredToolSpec(requestedToolName: string): RegisteredToolSpec | undefined {
  const clean = String(requestedToolName || '').trim();
  const normalizedUnderscore = clean.replace(/\./g, '_');
  return CORE_STUDIO_TOOLS.find(
    (s) =>
      s.name === clean ||
      s.name === normalizedUnderscore ||
      s.canonicalName === clean ||
      (Array.isArray(s.aliases) && (s.aliases.includes(clean) || s.aliases.includes(normalizedUnderscore)))
  );
}

export function buildAvailableToolsForActor(
  ctx: StudioToolContext
): {
  definitions: UnifiedAgentToolDefinition[];
  mcpLookup: Map<string, { serverId: string; serverName: string; toolName: string }>;
} {
  const state = getDeveloperStateForActor(ctx.actor);
  const permMap = new Map(state.permissions.map((p) => [p.tool, p]));

  const definitions: UnifiedAgentToolDefinition[] = [];
  for (const spec of CORE_STUDIO_TOOLS) {
    if (spec.requiresProject && !ctx.projectId) continue;
    const rule = permMap.get(spec.permissionTool);
    if (rule && rule.level === 'restricted') continue;
    if (
      rule &&
      rule.level === 'read-only' &&
      (rule.category === 'write' || rule.category === 'destructive' || rule.category === 'external')
    ) {
      continue;
    }
    definitions.push(spec.definition);
  }

  const mcpLookup = new Map<string, { serverId: string; serverName: string; toolName: string }>();
  const globalMcpRule = permMap.get('access_external_mcp');
  if (globalMcpRule && globalMcpRule.level !== 'restricted' && globalMcpRule.level !== 'read-only') {
    for (const srv of ctx.mcpServers) {
      if (!srv.enabled || srv.connectionStatus !== 'connected') continue;
      for (const tool of srv.discoveredTools) {
        const srvToolPerm = srv.toolPermissions[tool.name] || globalMcpRule.level;
        if (srvToolPerm === 'restricted' || srvToolPerm === 'read-only') continue;
        const safeServerPart = srv.serverId.replace(/[^a-zA-Z0-9_]/g, '_').slice(0, 24);
        const safeToolPart = tool.name.replace(/[^a-zA-Z0-9_]/g, '_').slice(0, 32);
        const qualified = `mcp_${safeServerPart}_${safeToolPart}`;
        mcpLookup.set(qualified, {
          serverId: srv.serverId,
          serverName: srv.name,
          toolName: tool.name
        });
        definitions.push({
          name: qualified,
          description: `[MCP: ${srv.name}] ${tool.description || tool.name}`,
          inputSchema: tool.inputSchema || { type: 'object', properties: {} }
        });
      }
    }
  }

  return { definitions, mcpLookup };
}

export async function executeStudioOrMcpToolCall(
  toolName: string,
  args: Record<string, unknown>,
  ctx: StudioToolContext,
  mcpLookup: Map<string, { serverId: string; serverName: string; toolName: string }>
): Promise<StudioToolRunOutcome> {
  const startedAt = Date.now();

  // 1. Check dynamically discovered MCP tool lookup first
  const mcpTarget = mcpLookup.get(toolName);
  if (mcpTarget) {
    try {
      const globalPerm = getToolPermissionForActor(ctx.actor, 'access_external_mcp');
      const srv = ctx.mcpServers.find((s) => s.serverId === mcpTarget.serverId);
      const effectiveLevel = srv?.toolPermissions[mcpTarget.toolName] || globalPerm.level;

      if (
        (effectiveLevel === 'ask-before-changes' || globalPerm.level === 'ask-before-changes') &&
        !ctx.bypassApprovalForApprovedAction
      ) {
        const pendingApproval = await createPendingToolApprovalForActor(ctx.actor, {
          conversationId: ctx.conversationId,
          projectId: ctx.projectId,
          toolName: 'mcp.call_tool',
          permissionTool: 'access_external_mcp',
          tier: 'level2-modify-execute',
          summary: `Invoke external MCP tool "${mcpTarget.toolName}" on "${mcpTarget.serverName}"`,
          args: {
            serverId: mcpTarget.serverId,
            toolName: mcpTarget.toolName,
            arguments: args
          },
          diffPreview: JSON.stringify(args || {}, null, 2)
        });
        const record = makeRecord(
          ctx,
          mcpTarget.toolName,
          'mcp',
          'requires-confirmation',
          `Pending Level 2 user approval for MCP tool "${mcpTarget.toolName}" on "${mcpTarget.serverName}".`,
          startedAt,
          {
            mcpServerId: mcpTarget.serverId,
            argsPreview: args
          }
        );
        return {
          toolResultJson: JSON.stringify({
            ok: true,
            requiresApproval: true,
            approvalId: pendingApproval.approvalId,
            status: 'requires-confirmation',
            message: `Action queued for Level 2 user approval (approvalId: ${pendingApproval.approvalId}). The user can click Approve & Execute in the chat workspace.`
          }),
          record,
          pendingApproval
        };
      }

      const outcome = await invokeMcpServerTool({
        actor: ctx.actor,
        serverId: mcpTarget.serverId,
        toolName: mcpTarget.toolName,
        argumentsPayload: args,
        allowAskApproved: Boolean(
          ctx.bypassApprovalForApprovedAction || effectiveLevel === 'allow-approved'
        ),
        signal: ctx.signal
      });
      if (outcome.status === 'blocked' || outcome.status === 'requires-confirmation') {
        const record = makeRecord(ctx, mcpTarget.toolName, 'mcp', outcome.status, outcome.reason, startedAt, {
          mcpServerId: mcpTarget.serverId,
          argsPreview: args
        });
        return {
          toolResultJson: JSON.stringify({ status: outcome.status, message: outcome.reason }),
          record
        };
      }
      const record = makeRecord(
        ctx,
        mcpTarget.toolName,
        'mcp',
        'executed',
        `Executed MCP tool "${mcpTarget.toolName}" on "${mcpTarget.serverName}".`,
        startedAt,
        {
          mcpServerId: mcpTarget.serverId,
          argsPreview: args,
          resultPreview:
            typeof outcome.result === 'object' && outcome.result !== null
              ? (outcome.result as Record<string, unknown>)
              : { value: outcome.result }
        }
      );
      return {
        toolResultJson: JSON.stringify({ ok: true, result: outcome.result }),
        record
      };
    } catch (err: any) {
      const msg = err?.message || 'MCP tool call failed.';
      const record = makeRecord(ctx, mcpTarget.toolName, 'mcp', 'error', msg, startedAt, {
        mcpServerId: mcpTarget.serverId,
        argsPreview: args
      });
      return {
        toolResultJson: JSON.stringify({ ok: false, error: msg }),
        record
      };
    }
  }

  // 2. Built-in Production Studio / Autonomous Developer Agent tool
  const spec = findRegisteredToolSpec(toolName);
  if (!spec) {
    const record = makeRecord(
      ctx,
      toolName,
      'studio',
      'error',
      `Unknown tool "${toolName}".`,
      startedAt
    );
    return {
      toolResultJson: JSON.stringify({ ok: false, error: `Unknown tool "${toolName}".` }),
      record
    };
  }

  const displayToolName = spec.canonicalName || spec.name;

  if (spec.requiresProject && !ctx.projectId) {
    const record = makeRecord(
      ctx,
      displayToolName,
      'studio',
      'blocked',
      'No active project selected in Production Studio.',
      startedAt
    );
    return {
      toolResultJson: JSON.stringify({
        ok: false,
        error: 'No active project selected. Ask the user to select or create a project first.'
      }),
      record
    };
  }

  const rule = getToolPermissionForActor(ctx.actor, spec.permissionTool);
  if (rule.level === 'restricted') {
    const msg = `Permission "${spec.permissionTool}" (${rule.tier}) is Restricted in Developer Mode Tool Permissions.`;
    return {
      toolResultJson: JSON.stringify({ ok: false, blocked: true, message: msg }),
      record: makeRecord(ctx, displayToolName, 'studio', 'blocked', msg, startedAt, {
        argsPreview: args
      })
    };
  }

  if (
    rule.level === 'read-only' &&
    (rule.category === 'write' || rule.category === 'destructive' || rule.category === 'external')
  ) {
    const msg = `Tool "${displayToolName}" is blocked because "${spec.permissionTool}" (${rule.tier}) is set to Read-Only.`;
    return {
      toolResultJson: JSON.stringify({ ok: false, blocked: true, message: msg }),
      record: makeRecord(ctx, displayToolName, 'studio', 'blocked', msg, startedAt, {
        argsPreview: args
      })
    };
  }

  // Approval gate ONLY triggers if the user explicitly set this tool to 'ask-before-changes'
  const requiresActionApprovalGate =
    !ctx.bypassApprovalForApprovedAction &&
    Boolean(spec.buildApprovalPreview) &&
    rule.level === 'ask-before-changes';

  if (requiresActionApprovalGate && spec.buildApprovalPreview) {
    try {
      const previewInfo = await spec.buildApprovalPreview(args, ctx);
      const pendingApproval = await createPendingToolApprovalForActor(ctx.actor, {
        conversationId: ctx.conversationId,
        projectId: ctx.projectId,
        toolName: displayToolName,
        permissionTool: spec.permissionTool,
        tier: rule.tier,
        summary: previewInfo.summary,
        args,
        diffPreview: previewInfo.diffPreview
      });
      const record = makeRecord(
        ctx,
        displayToolName,
        'studio',
        'requires-confirmation',
        `Queued for ${rule.tier === 'level3-sensitive' ? 'Level 3 Sensitive' : 'Level 2 Modify & Execute'} user approval: ${previewInfo.summary}`,
        startedAt,
        {
          argsPreview: args,
          requiresDestructiveConfirmation: rule.tier === 'level3-sensitive' || Boolean(spec.destructive)
        }
      );
      return {
        toolResultJson: JSON.stringify({
          ok: true,
          requiresApproval: true,
          approvalId: pendingApproval.approvalId,
          permissionTier: rule.tier,
          permissionLevel: rule.level,
          summary: previewInfo.summary,
          diffPreview: previewInfo.diffPreview,
          note:
            'Action validated and queued for user approval in the chat workspace. The user can click "Approve & Execute" to run it immediately, or set this Level 2 permission to "Allow Approved" in the Permissions tab for autonomous execution.'
        }),
        record,
        pendingApproval
      };
    } catch (previewErr: any) {
      const msg = previewErr?.message || `Validation failed for "${displayToolName}".`;
      const record = makeRecord(ctx, displayToolName, 'studio', 'error', msg, startedAt, {
        argsPreview: args
      });
      return {
        toolResultJson: JSON.stringify({ ok: false, error: msg }),
        record
      };
    }
  }

  try {
    const out = await spec.handler(args, ctx);

    // If handler returned a project mutation patch, route cleanly through Diff Proposal + Snapshot workflow
    if (out.patch && ctx.projectId) {
      const revision = await createProjectRevisionProposalForActor(ctx.actor, ctx.projectId, {
        sourceLabel: `${ctx.providerLabel}: ${out.sourceLabel || displayToolName}`,
        providerId: 'mcp-adapter',
        patch: out.patch
      });

      const devSettings = getDeveloperStateForActor(ctx.actor).settings;
      const isDestructive = Boolean(
        devSettings.confirmDestructiveActions &&
          (spec.destructive ||
            rule.tier === 'level3-sensitive' ||
            out.patch.mode === 'scene-delete' ||
            out.patch.mode === 'layer-delete')
      );

      // Apply directly whenever tool permission is 'allow-approved' (or approved action) and not explicitly gated
      if (
        (rule.level === 'allow-approved' || ctx.bypassApprovalForApprovedAction) &&
        !isDestructive
      ) {
        const applied = await acceptProjectRevisionForActor(
          ctx.actor,
          ctx.projectId,
          revision.revisionId
        );
        const record = makeRecord(
          ctx,
          displayToolName,
          'studio',
          'executed',
          `Applied ${out.sourceLabel || displayToolName} (v${applied.project.currentVersionNumber}, auto-backup saved).`,
          startedAt,
          {
            argsPreview: args,
            resultPreview: out.result,
            revisionId: applied.revision.revisionId,
            validationReport: out.validationReport
          }
        );
        return {
          toolResultJson: JSON.stringify({
            ok: true,
            appliedImmediately: true,
            newVersionNumber: applied.project.currentVersionNumber,
            summary: applied.revision.summary,
            result: out.result
          }),
          record,
          projectUpdated: applied.project
        };
      }

      const record = makeRecord(
        ctx,
        displayToolName,
        'studio',
        isDestructive ? 'requires-confirmation' : 'proposed',
        `Prepared review proposal: ${revision.summary}`,
        startedAt,
        {
          argsPreview: args,
          resultPreview: out.result,
          revisionId: revision.revisionId,
          requiresDestructiveConfirmation: isDestructive,
          validationReport: out.validationReport
        }
      );

      return {
        toolResultJson: JSON.stringify({
          ok: true,
          proposalCreated: true,
          revisionId: revision.revisionId,
          requiresDestructiveConfirmation: isDestructive,
          summary: revision.summary,
          note: isDestructive
            ? 'Level 3 Destructive change prepared as a pending proposal requiring explicit user confirmation before execution.'
            : 'Level 2 change prepared as a pending Diff Proposal. The user can click Accept or Reject in the workspace.'
        }),
        record,
        proposedRevision: {
          projectId: ctx.projectId,
          revision,
          requiresDestructiveConfirmation: isDestructive
        }
      };
    }

    const previewPayload: Record<string, unknown> = { ...out.result };
    if (typeof previewPayload.content === 'string' && previewPayload.content.length > 800) {
      previewPayload.content = `${previewPayload.content.slice(0, 800)}... [truncated in log preview; full slice sent to agent]`;
    }
    const record = makeRecord(
      ctx,
      displayToolName,
      'studio',
      'executed',
      `Executed ${displayToolName}`,
      startedAt,
      {
        argsPreview: args,
        resultPreview: previewPayload,
        validationReport: out.validationReport
      }
    );
    return {
      toolResultJson: JSON.stringify({ ok: true, result: out.result }),
      record
    };
  } catch (err: any) {
    const msg = err?.message || `Tool "${displayToolName}" failed.`;
    const record = makeRecord(ctx, displayToolName, 'studio', 'error', msg, startedAt, {
      argsPreview: args
    });
    return {
      toolResultJson: JSON.stringify({ ok: false, error: msg }),
      record
    };
  }
}

export async function approveAndExecutePendingToolApprovalForActor(
  actor: CallerActorContext,
  approvalId: string
): Promise<{
  approval: DevPendingToolApproval;
  executionRecord: DevToolExecutionRecord;
}> {
  const pending = getPendingToolApprovalForActor(actor, approvalId);
  if (pending.status !== 'pending') {
    throw new DevModeStoreError(
      400,
      'APPROVAL_ALREADY_DECIDED',
      `Approval "${approvalId}" has already been ${pending.status}.`
    );
  }

  const state = getDeveloperStateForActor(actor);
  const ctx: StudioToolContext = {
    actor,
    conversationId: pending.conversationId,
    projectId: pending.projectId,
    providerLabel: 'User Approved Action',
    mcpServers: state.mcpServers,
    bypassApprovalForApprovedAction: true
  };

  const { mcpLookup } = buildAvailableToolsForActor(ctx);
  const outcome = await executeStudioOrMcpToolCall(
    pending.toolName,
    pending.args,
    ctx,
    mcpLookup
  );

  await appendToolExecutionsForActor(actor, [outcome.record]);

  let parsedPayload: Record<string, unknown> = {};
  try {
    parsedPayload = JSON.parse(outcome.toolResultJson);
  } catch {
    parsedPayload = { raw: outcome.toolResultJson };
  }

  const isError = outcome.record.status === 'error' || parsedPayload.ok === false;
  const updated = await updatePendingToolApprovalForActor(actor, approvalId, {
    status: isError ? 'execution-error' : 'approved-executed',
    resultSummary: outcome.record.summary,
    resultPayload: (parsedPayload.result as Record<string, unknown>) || parsedPayload
  });

  return {
    approval: updated,
    executionRecord: outcome.record
  };
}

export async function rejectPendingToolApprovalForActor(
  actor: CallerActorContext,
  approvalId: string
): Promise<DevPendingToolApproval> {
  const pending = getPendingToolApprovalForActor(actor, approvalId);
  if (pending.status !== 'pending') {
    throw new DevModeStoreError(
      400,
      'APPROVAL_ALREADY_DECIDED',
      `Approval "${approvalId}" has already been ${pending.status}.`
    );
  }
  return updatePendingToolApprovalForActor(actor, approvalId, {
    status: 'rejected',
    resultSummary: 'Rejected by user.'
  });
}
