import crypto from 'crypto';
import type {
  DevMcpServerSummary,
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
  acceptProjectRevisionForActor,
  createProjectRevisionProposalForActor,
  getProductionProjectForActor,
  importVoiceLabTtsAudioIntoProject,
  listProjectAssetsForActor,
  updateProductionProject
} from '../productionStudioStore.ts';
import { listImportableVoiceLabAudioForActor } from '../productionVoiceLabAdapter.ts';
import { invokeMcpServerTool } from './devMcpManager.ts';
import {
  getDeveloperStateForActor,
  getToolPermissionForActor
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
  inspectUploadedArchiveForActor,
  inspectUploadedCodeForActor,
  inspectUploadedImageForActor
} from './devUploadManager.ts';

export interface StudioToolContext {
  actor: CallerActorContext;
  conversationId: string;
  projectId: string | null;
  providerLabel: string;
  mcpServers: DevMcpServerSummary[];
  signal?: AbortSignal;
}

export interface StudioToolRunOutcome {
  toolResultJson: string;
  record: DevToolExecutionRecord;
  proposedRevision?: {
    projectId: string;
    revision: ProductionAiRevision;
    requiresDestructiveConfirmation?: boolean;
  };
  projectUpdated?: ProductionProject;
}

interface RegisteredToolSpec {
  name: string;
  permissionTool: DevToolName;
  destructive?: boolean;
  requiresProject?: boolean;
  definition: UnifiedAgentToolDefinition;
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
    name: 'github_get_repo_tree',
    permissionTool: 'read_github_repo',
    requiresProject: false,
    definition: {
      name: 'github_get_repo_tree',
      description: `List the file tree of the approved public GitHub repository (${APPROVED_GITHUB_REPO_SLUG}) using GitHub API. Supports optional pathPrefix (e.g. "src", "src/components") and ref/branch (default "main").`,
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
    permissionTool: 'read_github_repo',
    requiresProject: false,
    definition: {
      name: 'github_read_file',
      description: `Read source code or text file content from the approved public GitHub repository (${APPROVED_GITHUB_REPO_SLUG}), such as README.md, package.json, server.ts, or files under src/. Supports optional startLine and endLine (1-indexed) for large files.`,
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
  }
];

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

  // 1. Check MCP tool lookup first
  const mcpTarget = mcpLookup.get(toolName);
  if (mcpTarget) {
    try {
      const outcome = await invokeMcpServerTool({
        actor: ctx.actor,
        serverId: mcpTarget.serverId,
        toolName: mcpTarget.toolName,
        argumentsPayload: args,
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

  // 2. Built-in Production Studio tool
  const spec = CORE_STUDIO_TOOLS.find((s) => s.name === toolName);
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

  if (spec.requiresProject && !ctx.projectId) {
    const record = makeRecord(
      ctx,
      toolName,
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
    const msg = `Permission "${spec.permissionTool}" is Restricted in Developer Mode Tool Permissions.`;
    return {
      toolResultJson: JSON.stringify({ ok: false, blocked: true, message: msg }),
      record: makeRecord(ctx, toolName, 'studio', 'blocked', msg, startedAt, {
        argsPreview: args
      })
    };
  }

  if (
    rule.level === 'read-only' &&
    (rule.category === 'write' || rule.category === 'destructive')
  ) {
    const msg = `Tool "${toolName}" is blocked because "${spec.permissionTool}" is set to Read-Only.`;
    return {
      toolResultJson: JSON.stringify({ ok: false, blocked: true, message: msg }),
      record: makeRecord(ctx, toolName, 'studio', 'blocked', msg, startedAt, {
        argsPreview: args
      })
    };
  }

  try {
    const out = await spec.handler(args, ctx);

    // If handler returned a project mutation patch, route cleanly through Diff Proposal + Snapshot workflow
    if (out.patch && ctx.projectId) {
      const revision = await createProjectRevisionProposalForActor(ctx.actor, ctx.projectId, {
        sourceLabel: `${ctx.providerLabel}: ${out.sourceLabel || toolName}`,
        providerId: 'mcp-adapter',
        patch: out.patch
      });

      const devSettings = getDeveloperStateForActor(ctx.actor).settings;
      const isDestructive = Boolean(spec.destructive || devSettings.confirmDestructiveActions && (out.patch.mode === 'scene-delete' || out.patch.mode === 'layer-delete'));

      // Only auto-apply non-destructive mutations when user explicitly granted allow-approved!
      if (rule.level === 'allow-approved' && !spec.destructive) {
        const applied = await acceptProjectRevisionForActor(
          ctx.actor,
          ctx.projectId,
          revision.revisionId
        );
        const record = makeRecord(
          ctx,
          toolName,
          'studio',
          'executed',
          `Applied ${out.sourceLabel || toolName} (v${applied.project.currentVersionNumber}, auto-backup saved).`,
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
        toolName,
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
            ? 'Destructive change prepared as a pending proposal requiring explicit user confirmation before execution.'
            : 'Change prepared as a pending Diff Proposal. The user can click Accept or Reject in the workspace.'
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
      toolName,
      'studio',
      'executed',
      `Executed ${toolName}`,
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
    const msg = err?.message || `Tool "${toolName}" failed.`;
    const record = makeRecord(ctx, toolName, 'studio', 'error', msg, startedAt, {
      argsPreview: args
    });
    return {
      toolResultJson: JSON.stringify({ ok: false, error: msg }),
      record
    };
  }
}
