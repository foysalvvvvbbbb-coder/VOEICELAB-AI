import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import type {
  ProductionAiMetadata,
  ProductionAiProviderId,
  ProductionAiRevision,
  ProductionAiRevisionPatch,
  ProductionAnimationSettings,
  ProductionAspectRatio,
  ProductionAssetKind,
  ProductionAssetRef,
  ProductionCodeValidationReport,
  ProductionEntryMode,
  ProductionFontSpec,
  ProductionInterpretedResult,
  ProductionInterpreterInput,
  ProductionLayer,
  ProductionManifestV1,
  ProductionProject,
  ProductionProjectSummary,
  ProductionProjectTemplate,
  ProductionReactComponentFile,
  ProductionRenderConfig,
  ProductionScene,
  ProductionSourceCode,
  ProductionStorageProviderId,
  ProductionStudioUserSettings,
  ProductionSubtitleConfig,
  ProductionSvgGraphic,
  ProductionTimeline,
  ProductionTransition,
  ProductionVersionComparisonReport,
  ProductionVersionSnapshot,
  ProductionVersionSummary,
  ProductionScriptSegment,
  ProductionStoryboardFrame,
  ProductionPromptHistoryEntry,
  ProductionExportedVideoRecord
} from '../types/productionStudio.ts';
import {
  applyRevisionPatchToProject,
  buildRevisionProposalDiff,
  extractEditableScenesFromCode,
  interpretAiInputToStudioBundle,
  validateProductionCodeBundle
} from '../utils/productionAiInterpreter.ts';
import {
  createSubtitleTextLayersFromCues,
  parseSrtContent
} from '../utils/productionSrtUtils.ts';
import { resolveAiProviderAdapter } from './productionAiAdapter.ts';
import type { CallerActorContext } from './externalStudioStore.ts';
import {
  deleteEncryptedVaultBlobFromFirestore,
  fetchEncryptedVaultBlobFromFirestore,
  listEncryptedBlobsFromWorkspaceSeedSync,
  loadEncryptedBlobFromWorkspaceSeedSync,
  persistEncryptedVaultBlobToFirestore,
  removeEncryptedBlobFromWorkspaceSeedSync,
  saveEncryptedBlobToWorkspaceSeedSync
} from './persistentWorkspaceVault.ts';
import {
  getStorageAdapterForRead,
  resolveStorageAdapter,
  StorageAdapterUnavailableError
} from './productionStorageAdapter.ts';
import {
  extractWavDurationSeconds,
  resolveOwnedVoiceLabAudioBuffer,
  VoiceLabAdapterError
} from './productionVoiceLabAdapter.ts';
import { resolveVoiceLabStoragePaths } from './storagePaths.ts';

const SAFE_ID_REGEX = /^[a-zA-Z0-9._-]+$/;
const MAX_VERSIONS_PER_PROJECT = 40;
const MAX_ZIP_ARCHIVE_BYTES = 15 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 200;
const MAX_ZIP_UNCOMPRESSED_BYTES = 30 * 1024 * 1024;
const MAX_CODE_FIELD_BYTES = 512 * 1024;

const ALLOWED_ZIP_IMPORT_EXTS = new Set([
  '.json',
  '.tsx',
  '.jsx',
  '.ts',
  '.js',
  '.html',
  '.css',
  '.svg',
  '.md',
  '.txt',
  '.srt',
  '.vtt',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.wav',
  '.mp3',
  '.ogg',
  '.flac',
  '.m4a'
]);

export class ProductionStudioError extends Error {
  statusCode: number;
  code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

export const PRODUCTION_PROJECT_TEMPLATES: ProductionProjectTemplate[] = [
  {
    templateId: 'blank',
    name: 'Blank Production Canvas',
    description: 'Clean 16:9 workspace ready for custom React, HTML/CSS/JS, or Scene JSON.',
    aspectRatio: '16:9',
    entryMode: 'react'
  },
  {
    templateId: 'bengali-explainer',
    name: 'Bengali Explainer Studio',
    description: '16:9 starter with Hind Siliguri typography, SVG emblem, and Bengali subtitle track.',
    aspectRatio: '16:9',
    entryMode: 'react'
  },
  {
    templateId: 'kinetic-typography',
    name: 'Kinetic Typography Reel',
    description: 'Code-driven animated headline composition with spring physics presets.',
    aspectRatio: '16:9',
    entryMode: 'html'
  },
  {
    templateId: 'shorts-vertical',
    name: 'Vertical Shorts / Reels (9:16)',
    description: '1080×1920 mobile-first short video layout with bottom caption safe zone.',
    aspectRatio: '9:16',
    entryMode: 'react'
  }
];

interface ProductionStudioPaths {
  rootDir: string;
  projectsDir: string;
  versionsDir: string;
  assetsDir: string;
  settingsDir: string;
  revisionsDir: string;
  indexFile: string;
}

function getProductionStudioPaths(): ProductionStudioPaths {
  const baseRoot = resolveVoiceLabStoragePaths().rootDir;
  const rootDir = path.join(baseRoot, 'production_studio');
  const projectsDir = path.join(rootDir, 'projects');
  const versionsDir = path.join(rootDir, 'versions');
  const assetsDir = path.join(rootDir, 'assets');
  const settingsDir = path.join(rootDir, 'settings');
  const revisionsDir = path.join(rootDir, 'revisions');
  fs.mkdirSync(rootDir, { recursive: true });
  fs.mkdirSync(projectsDir, { recursive: true });
  fs.mkdirSync(versionsDir, { recursive: true });
  fs.mkdirSync(assetsDir, { recursive: true });
  fs.mkdirSync(settingsDir, { recursive: true });
  fs.mkdirSync(revisionsDir, { recursive: true });
  return {
    rootDir,
    projectsDir,
    versionsDir,
    assetsDir,
    settingsDir,
    revisionsDir,
    indexFile: path.join(rootDir, 'projects_index.json')
  };
}

function resolveSafeChild(baseDir: string, filename: string): string | null {
  const clean = path.basename(String(filename || '').trim());
  if (!clean || !SAFE_ID_REGEX.test(clean) || clean === '.' || clean === '..') {
    return null;
  }
  const baseResolved = path.resolve(baseDir);
  const target = path.resolve(baseResolved, clean);
  if (!target.startsWith(baseResolved + path.sep)) {
    return null;
  }
  return target;
}

let writeQueue: Promise<void> = Promise.resolve();
function enqueueStoreMutation<T>(fn: () => Promise<T>): Promise<T> {
  const next = writeQueue.then(fn, fn);
  writeQueue = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  await fs.promises.writeFile(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  await fs.promises.rename(tmpPath, filePath);
}

function readJsonSafe<T>(filePath: string, fallback: T): T {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw.trim()) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function isActorAuthorizedForProject(
  project: Pick<ProductionProject, 'ownerUid' | 'ownerSessionId'>,
  actor: CallerActorContext
): boolean {
  if (project.ownerUid) {
    return Boolean(actor.uid && project.ownerUid === actor.uid);
  }
  if (actor.sessionId && project.ownerSessionId) {
    return project.ownerSessionId === actor.sessionId;
  }
  return false;
}

export function generateUniquePermanentProjectId(): string {
  const paths = getProductionStudioPaths();
  const indexList = readJsonSafe<Array<Record<string, unknown>>>(paths.indexFile, []);
  const indexedIds = new Set(indexList.map((i) => String(i?.projectId || '')));
  for (let attempt = 0; attempt < 20; attempt++) {
    const candidate = `ps_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const candidatePath = resolveSafeChild(paths.projectsDir, `${candidate}.json`);
    if (candidatePath && !fs.existsSync(candidatePath) && !indexedIds.has(candidate)) {
      return candidate;
    }
  }
  return `ps_${Date.now()}_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

export function synchronizeProjectTimelineWithScenes(
  scenes: ProductionScene[],
  existingTimeline: ProductionTimeline,
  dims?: { width: number; height: number; fps?: 24 | 30 | 60 }
): ProductionTimeline {
  const ordered = [...scenes].sort((a, b) => a.order - b.order);
  let cursorMs = 0;
  const videoClips = ordered.map((sc, idx) => {
    const dur = Math.max(500, Math.round(sc.durationMs || 4000));
    const clip = {
      clipId: `clip_${sc.sceneId || idx}`,
      sceneId: sc.sceneId,
      label: sc.title || `Scene ${idx + 1}`,
      startMs: cursorMs,
      durationMs: dur
    };
    cursorMs += dur;
    return clip;
  });
  const totalDurationMs = Math.max(1000, cursorMs);
  const existingTracks = Array.isArray(existingTimeline?.tracks) ? existingTimeline.tracks : [];
  const hasVideoTrack = existingTracks.some((tr) => tr.kind === 'video');
  const nextTracks = hasVideoTrack
    ? existingTracks.map((tr, idx) =>
        tr.kind === 'video' && idx === existingTracks.findIndex((t) => t.kind === 'video')
          ? { ...tr, clips: videoClips }
          : tr
      )
    : [
        {
          trackId: 'track_video_main',
          name: 'Video Scenes',
          kind: 'video' as const,
          muted: false,
          locked: false,
          clips: videoClips
        },
        ...existingTracks
      ];

  return {
    fps: dims?.fps || existingTimeline?.fps || 30,
    width: dims?.width || existingTimeline?.width || 1920,
    height: dims?.height || existingTimeline?.height || 1080,
    totalDurationMs,
    tracks: nextTracks
  };
}

export function ensureMigratedProjectSchema(
  rawProject: ProductionProject,
  fallbackIdFromFilename?: string
): { project: ProductionProject; migrated: boolean } {
  let migrated = false;
  const project = { ...rawProject };

  if (!project.projectId || !SAFE_ID_REGEX.test(project.projectId)) {
    project.projectId =
      fallbackIdFromFilename && SAFE_ID_REGEX.test(fallbackIdFromFilename)
        ? fallbackIdFromFilename
        : generateUniquePermanentProjectId();
    migrated = true;
  }
  if (!Array.isArray(project.script)) {
    let cursor = 0;
    project.script = (Array.isArray(project.scenes) ? project.scenes : []).map((sc, idx) => {
      const dur = Math.max(1000, sc.durationMs || 4000);
      const textLayer = sc.layers?.find((l) => l.type === 'text' && l.props?.text);
      const seg: ProductionScriptSegment = {
        segmentId: `seg_${sc.sceneId || idx + 1}`,
        sceneId: sc.sceneId,
        order: idx,
        title: sc.title || `Scene ${idx + 1}`,
        narrationText: String(textLayer?.props?.text || sc.notes || sc.title || ''),
        visualDirection: sc.notes || `Visual composition for ${sc.title}`,
        startMs: cursor,
        durationMs: dur,
        language: /[\u0980-\u09FF]/.test(String(textLayer?.props?.text || sc.title || '')) ? 'bn' : 'en'
      };
      cursor += dur;
      return seg;
    });
    migrated = true;
  }
  if (!Array.isArray(project.storyboard)) {
    project.storyboard = (Array.isArray(project.scenes) ? project.scenes : []).map((sc, idx) => {
      const textLayer = sc.layers?.find((l) => l.type === 'text' && l.props?.text);
      return {
        frameId: `sb_${sc.sceneId || idx + 1}`,
        sceneId: sc.sceneId,
        order: idx,
        title: sc.title || `Scene ${idx + 1}`,
        visualDescription: sc.notes || `Scene ${idx + 1} visual layout`,
        headlineText: String(textLayer?.props?.text || sc.title || ''),
        backgroundStyle: sc.backgroundColor || '#0B1512',
        cameraMotion: 'smooth-drift',
        durationMs: Math.max(1000, sc.durationMs || 4000)
      };
    });
    migrated = true;
  }
  if (!Array.isArray(project.aiPrompts)) {
    project.aiPrompts = project.aiMetadata?.promptSummary
      ? [
          {
            promptId: `prm_init_${Date.now()}`,
            prompt: project.aiMetadata.promptSummary,
            kind: 'initial-production',
            createdAt: project.createdAt || new Date().toISOString(),
            summary: 'Initial project creation prompt'
          }
        ]
      : [];
    migrated = true;
  }
  if (!Array.isArray(project.exportedVideos)) {
    project.exportedVideos = [];
    migrated = true;
  }
  if (!Array.isArray(project.images)) { project.images = []; migrated = true; }
  if (!Array.isArray(project.videoAssets)) { project.videoAssets = []; migrated = true; }
  if (!Array.isArray(project.audioAssets)) { project.audioAssets = []; migrated = true; }
  if (!Array.isArray(project.svgGraphics)) { project.svgGraphics = []; migrated = true; }
  if (!Array.isArray(project.fontAssets)) { project.fontAssets = []; migrated = true; }
  if (!Array.isArray(project.subtitleAssets)) { project.subtitleAssets = []; migrated = true; }
  if (!Array.isArray(project.versions)) { project.versions = []; migrated = true; }
  return { project, migrated };
}

function getActorSettingsKey(actor: CallerActorContext): string {
  if (actor.uid && SAFE_ID_REGEX.test(actor.uid)) {
    return `uid_${actor.uid}`;
  }
  if (actor.sessionId && SAFE_ID_REGEX.test(actor.sessionId)) {
    return `sid_${actor.sessionId}`;
  }
  return 'guest_default';
}

function dimensionsForAspectRatio(ratio: ProductionAspectRatio): { width: number; height: number } {
  switch (ratio) {
    case '9:16':
      return { width: 1080, height: 1920 };
    case '1:1':
      return { width: 1080, height: 1080 };
    case '4:5':
      return { width: 1080, height: 1350 };
    default:
      return { width: 1920, height: 1080 };
  }
}

function buildStarterProjectPayload(params: {
  templateId?: ProductionProjectTemplate['templateId'];
  name?: string;
  description?: string;
  entryMode?: ProductionEntryMode;
  aspectRatio?: ProductionAspectRatio;
}): Omit<
  ProductionProject,
  | 'projectId'
  | 'visibility'
  | 'ownerUid'
  | 'ownerSessionId'
  | 'ownerEmail'
  | 'versions'
  | 'currentVersionNumber'
  | 'createdAt'
  | 'updatedAt'
> {
  const template =
    PRODUCTION_PROJECT_TEMPLATES.find((t) => t.templateId === params.templateId) ||
    PRODUCTION_PROJECT_TEMPLATES[0];

  const aspectRatio: ProductionAspectRatio = params.aspectRatio || template.aspectRatio || '16:9';
  const entryMode: ProductionEntryMode = params.entryMode || template.entryMode || 'react';
  const dims = dimensionsForAspectRatio(aspectRatio);
  const nowIso = new Date().toISOString();

  const isBengali = template.templateId === 'bengali-explainer';
  const isKinetic = template.templateId === 'kinetic-typography';
  const isVertical = aspectRatio === '9:16';

  const reactCode = isBengali
    ? `import React from 'react';

export const MainComposition: React.FC<{ frame: number; fps: number }> = ({ frame, fps }) => {
  const progress = Math.min(1, frame / Math.max(1, fps * 0.8));
  return (
    <div
      style={{
        width: '100%',
        height: '100%',
        background: 'linear-gradient(135deg, #0B1512 0%, #12231D 55%, #19352A 100%)',
        color: '#F4F8F5',
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'center',
        padding: '80px',
        fontFamily: 'Hind Siliguri, Plus Jakarta Sans, sans-serif'
      }}
    >
      <div style={{ color: '#42D9A0', fontSize: 28, fontWeight: 600, opacity: progress }}>
        VoiceLab AI Production Studio
      </div>
      <h1 style={{ fontSize: 72, fontWeight: 700, marginTop: 18, lineHeight: 1.15 }}>
        বাংলা কোড-টু-ভিডিও স্টুডিও
      </h1>
      <p style={{ color: '#A2B5AA', fontSize: 32, marginTop: 20 }}>
        সহজ কোড, ভয়েস এবং সাবটাইটেল দিয়ে প্রফেশনাল ভিডিও তৈরি করুন।
      </p>
    </div>
  );
};
`
    : `import React from 'react';

export const MainComposition: React.FC<{ frame: number; fps: number }> = ({ frame, fps }) => {
  const opacity = Math.min(1, frame / Math.max(1, fps * 0.6));
  return (
    <div
      style={{
        width: '100%',
        height: '100%',
        backgroundColor: '#0B1512',
        color: '#F4F8F5',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '${isVertical ? '64px' : '80px'}',
        textAlign: 'center',
        fontFamily: 'Plus Jakarta Sans, sans-serif'
      }}
    >
      <h1 style={{ fontSize: ${isVertical ? 64 : 76}, fontWeight: 700, opacity }}>
        ${(params.name || template.name).replace(/['"`]/g, '')}
      </h1>
      <p style={{ color: '#42D9A0', fontSize: 28, marginTop: 16 }}>
        Editable Scene · ${dims.width}×${dims.height}
      </p>
    </div>
  );
};
`;

  const htmlCode = isKinetic
    ? `<div class="stage kinetic-stage">
  <div class="kinetic-badge">KINETIC TYPOGRAPHY ENGINE</div>
  <h1 class="kinetic-line">
    <span class="kinetic-word" data-idx="0">Code</span>
    <span class="kinetic-word" data-idx="1">Drives</span>
    <span class="kinetic-word accent" data-idx="2">Every</span>
    <span class="kinetic-word accent" data-idx="3">Frame.</span>
  </h1>
  <p class="subhead" id="kinetic-sub">সহজ কোড ও টাইমলাইন অ্যানিমেশন · Deterministic Playback</p>
  <div class="progress-track"><div class="progress-fill" id="progress-fill"></div></div>
</div>`
    : `<div class="stage">
  <div class="accent-bar"></div>
  <h1 class="headline">${isBengali ? 'ভয়েসল্যাব প্রোডাকশন স্টুডিও' : 'Code-Driven Video Canvas'}</h1>
  <p class="subhead">${isBengali ? 'সম্পূর্ণ বিনামূল্যে হাইব্রিড রেন্ডারিং আর্কিটেকচার' : 'Modular HTML, CSS & JS animation ready'}</p>
</div>`;

  const cssCode = isKinetic
    ? `.kinetic-stage {
  width: 100%;
  height: 100%;
  background: radial-gradient(circle at 80% 20%, #19352A, #0B1512 72%);
  color: #F4F8F5;
  display: flex;
  flex-direction: column;
  justify-content: center;
  padding: 80px;
  font-family: 'Plus Jakarta Sans', 'Hind Siliguri', sans-serif;
}
.kinetic-badge {
  font-family: 'IBM Plex Mono', monospace;
  font-size: 20px;
  letter-spacing: 0.16em;
  color: #42D9A0;
  margin-bottom: 24px;
}
.kinetic-line {
  font-size: 92px;
  font-weight: 700;
  line-height: 1.08;
  margin: 0;
  display: flex;
  flex-wrap: wrap;
  gap: 24px;
}
.kinetic-word {
  display: inline-block;
  will-change: transform, opacity;
}
.kinetic-word.accent {
  color: #42D9A0;
}
.subhead {
  font-size: 32px;
  color: #A2B5AA;
  margin-top: 28px;
}
.progress-track {
  margin-top: 40px;
  width: 420px;
  height: 6px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.12);
  overflow: hidden;
}
.progress-fill {
  height: 100%;
  width: 0%;
  background: #42D9A0;
}`
    : `.stage {
  width: 100%;
  height: 100%;
  background: radial-gradient(circle at top right, #19352A, #0B1512 70%);
  color: #F4F8F5;
  display: flex;
  flex-direction: column;
  justify-content: center;
  padding: 64px;
  font-family: 'Plus Jakarta Sans', 'Hind Siliguri', sans-serif;
}
.accent-bar {
  width: 96px;
  height: 6px;
  background: #42D9A0;
  margin-bottom: 24px;
}
.headline {
  font-size: 64px;
  font-weight: 700;
  margin: 0;
}
.subhead {
  font-size: 28px;
  color: #A2B5AA;
  margin-top: 16px;
}`;

  const jsCode = isKinetic
    ? `// Deterministic Kinetic Typography frame hook
export function onFrame({ frame, fps, durationInFrames, stageEl }) {
  const words = stageEl.querySelectorAll('.kinetic-word');
  const staggerFrames = Math.max(4, Math.round(fps * 0.28));
  words.forEach((word, idx) => {
    const localFrame = Math.max(0, frame - idx * staggerFrames);
    const t = Math.min(1, localFrame / Math.max(6, fps * 0.45));
    const eased = 1 - Math.pow(1 - t, 3);
    word.style.opacity = String(eased);
    word.style.transform = 'translateY(' + ((1 - eased) * 42).toFixed(1) + 'px) scale(' + (0.84 + 0.16 * eased).toFixed(3) + ')';
  });
  const sub = stageEl.querySelector('#kinetic-sub');
  if (sub) {
    const subT = Math.min(1, Math.max(0, (frame - fps * 0.8) / Math.max(1, fps * 0.6)));
    sub.style.opacity = String(subT);
  }
  const fill = stageEl.querySelector('#progress-fill');
  const progress = durationInFrames > 0 ? Math.min(1, frame / durationInFrames) : 0;
  if (fill) {
    fill.style.width = (progress * 100).toFixed(2) + '%';
  }
  return { progress, timeSec: frame / Math.max(1, fps) };
}`
    : `// Frame update hook for deterministic timeline rendering
export function onFrame({ frame, fps, durationInFrames }) {
  const progress = durationInFrames > 0 ? frame / durationInFrames : 0;
  return { progress, timeSec: frame / Math.max(1, fps) };
}`;

  const svgMarkup = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120" width="120" height="120">
  <rect x="8" y="8" width="104" height="104" rx="22" fill="#12231D" stroke="#42D9A0" stroke-width="4" />
  <polygon points="48,38 84,60 48,82" fill="#42D9A0" />
</svg>`;

  const scene1Id = 'scene_intro';
  const scene2Id = 'scene_main';
  const defaultScenes: ProductionScene[] = [
    {
      sceneId: scene1Id,
      title: isBengali ? 'সূচনা দৃশ্য (Intro)' : 'Intro Scene',
      order: 0,
      durationMs: 4000,
      backgroundColor: '#0B1512',
      layers: [
        {
          layerId: 'layer_title_1',
          type: 'text',
          name: 'Main Headline',
          visible: true,
          locked: false,
          x: 80,
          y: isVertical ? 640 : 380,
          width: dims.width - 160,
          height: 180,
          rotationDeg: 0,
          opacity: 1,
          zIndex: 2,
          startMs: 0,
          endMs: 4000,
          props: {
            text: isBengali ? 'বাংলা কোড-টু-ভিডিও স্টুডিও' : params.name || template.name,
            fontSize: isVertical ? 64 : 72,
            color: '#F4F8F5',
            fontWeight: 700,
            animation: isKinetic ? 'kinetic-typography' : 'fade-in'
          }
        },
        {
          layerId: 'layer_badge_svg',
          type: 'svg',
          name: 'Play Emblem SVG',
          visible: true,
          locked: false,
          x: 80,
          y: isVertical ? 480 : 220,
          width: 96,
          height: 96,
          rotationDeg: 0,
          opacity: 1,
          zIndex: 1,
          startMs: 0,
          endMs: 4000,
          props: {
            svgId: 'svg_studio_emblem'
          }
        }
      ],
      transitionIn: {
        transitionId: 'tr_intro_in',
        type: 'fade',
        durationMs: 450,
        easing: 'ease-out'
      },
      transitionOut: {
        transitionId: 'tr_intro_out',
        type: 'dissolve',
        durationMs: 400,
        easing: 'ease-in-out'
      },
      notes: 'Opening title scene'
    },
    {
      sceneId: scene2Id,
      title: isBengali ? 'মূল কনটেন্ট (Main Beat)' : 'Main Content Scene',
      order: 1,
      durationMs: 6000,
      backgroundColor: '#12231D',
      layers: [
        {
          layerId: 'layer_body_2',
          type: 'react-component',
          name: 'MainComposition Component',
          visible: true,
          locked: false,
          x: 0,
          y: 0,
          width: dims.width,
          height: dims.height,
          rotationDeg: 0,
          opacity: 1,
          zIndex: 1,
          startMs: 0,
          endMs: 6000,
          props: {
            componentName: 'MainComposition'
          }
        }
      ],
      notes: 'Primary code-driven visual beat'
    }
  ];

  const totalDurationMs = defaultScenes.reduce((acc, s) => acc + s.durationMs, 0);

  const defaultTimeline: ProductionTimeline = {
    fps: 30,
    width: dims.width,
    height: dims.height,
    totalDurationMs,
    tracks: [
      {
        trackId: 'track_video_main',
        name: 'Video Scenes',
        kind: 'video',
        muted: false,
        locked: false,
        clips: [
          {
            clipId: 'clip_scene_intro',
            sceneId: scene1Id,
            label: defaultScenes[0].title,
            startMs: 0,
            durationMs: 4000
          },
          {
            clipId: 'clip_scene_main',
            sceneId: scene2Id,
            label: defaultScenes[1].title,
            startMs: 4000,
            durationMs: 6000
          }
        ]
      },
      {
        trackId: 'track_audio_voice',
        name: 'Voiceover & Music',
        kind: 'audio',
        muted: false,
        locked: false,
        clips: []
      },
      {
        trackId: 'track_subtitles',
        name: 'Subtitles',
        kind: 'subtitle',
        muted: false,
        locked: false,
        clips: []
      }
    ]
  };

  return {
    name: (params.name || template.name).trim().slice(0, 120),
    description: (params.description || template.description).trim().slice(0, 500),
    tags: isBengali ? ['bengali', 'explainer', 'code-to-video'] : ['code-to-video', template.templateId],
    sourceCode: {
      entryMode,
      reactCode,
      htmlCode,
      cssCode,
      jsCode
    },
    reactComponents: [
      {
        id: 'cmp_main',
        name: 'MainComposition',
        filePath: 'src/MainComposition.tsx',
        code: reactCode,
        updatedAt: nowIso
      }
    ],
    svgGraphics: [
      {
        id: 'svg_studio_emblem',
        name: 'Studio Emblem',
        svgMarkup,
        width: 120,
        height: 120,
        updatedAt: nowIso
      }
    ],
    images: [],
    videoAssets: [],
    audioAssets: [],
    fonts: [
      {
        id: 'font_plus_jakarta',
        family: 'Plus Jakarta Sans',
        source: 'google',
        weights: [400, 600, 700]
      },
      {
        id: 'font_hind_siliguri',
        family: 'Hind Siliguri',
        source: 'google',
        weights: [400, 600, 700]
      }
    ],
    scenes: defaultScenes,
    timeline: defaultTimeline,
    transitions: [
      {
        transitionId: 'tr_intro_in',
        type: 'fade',
        durationMs: 450,
        easing: 'ease-out'
      },
      {
        transitionId: 'tr_intro_out',
        type: 'dissolve',
        durationMs: 400,
        easing: 'ease-in-out'
      }
    ],
    subtitles: {
      enabled: true,
      stylePreset: isBengali ? 'bengali-caption' : 'clean-bottom',
      fontFamily: isBengali ? 'Hind Siliguri' : 'Plus Jakarta Sans',
      fontSizePx: isVertical ? 42 : 36,
      primaryColor: '#F4F8F5',
      backgroundColor: 'rgba(11, 21, 18, 0.78)',
      position: 'bottom',
      items: isBengali
        ? [
            {
              id: 1,
              startTimeMs: 300,
              endTimeMs: 3800,
              text: 'ভয়েসল্যাব এআই প্রোডাকশন স্টুডিওতে স্বাগতম।'
            }
          ]
        : []
    },
    animationSettings: {
      easingPreset: 'smooth',
      defaultMotionDurationMs: 500,
      springDamping: 16,
      springStiffness: 180,
      enableMotionBlur: false
    },
    renderConfig: {
      aspectRatio,
      width: dims.width,
      height: dims.height,
      fps: 30,
      format: 'mp4',
      quality: 'standard',
      targetExecutor: 'browser',
      codec: 'h264',
      audioBitrateKbps: 192
    },
    aiMetadata: {
      importedVia: 'template',
      promptSummary: template.description,
      generatedAt: nowIso
    }
  };
}

function summarizeProject(p: ProductionProject): ProductionProjectSummary {
  const assetCount =
    (p.images?.length || 0) +
    (p.videoAssets?.length || 0) +
    (p.audioAssets?.length || 0) +
    (p.fontAssets?.length || 0) +
    (p.subtitleAssets?.length || 0) +
    (p.svgGraphics?.length || 0);
  return {
    projectId: p.projectId,
    name: p.name,
    description: p.description,
    tags: p.tags,
    entryMode: p.sourceCode?.entryMode || 'react',
    aspectRatio: p.renderConfig?.aspectRatio || '16:9',
    fps: p.renderConfig?.fps || 30,
    totalDurationMs: p.timeline?.totalDurationMs || 0,
    sceneCount: (p.scenes || []).length,
    assetCount,
    currentVersionNumber: p.currentVersionNumber,
    targetExecutor: p.renderConfig?.targetExecutor,
    importedVia: p.aiMetadata?.importedVia,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt
  };
}

function sanitizeSourceCode(input: unknown, fallback: ProductionSourceCode): ProductionSourceCode {
  const obj = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const entryMode: ProductionEntryMode =
    obj.entryMode === 'html' || obj.entryMode === 'scene-json' || obj.entryMode === 'react'
      ? obj.entryMode
      : fallback.entryMode;
  return {
    entryMode,
    reactCode:
      typeof obj.reactCode === 'string'
        ? obj.reactCode.slice(0, MAX_CODE_FIELD_BYTES)
        : fallback.reactCode,
    htmlCode:
      typeof obj.htmlCode === 'string'
        ? obj.htmlCode.slice(0, MAX_CODE_FIELD_BYTES)
        : fallback.htmlCode,
    cssCode:
      typeof obj.cssCode === 'string'
        ? obj.cssCode.slice(0, MAX_CODE_FIELD_BYTES)
        : fallback.cssCode,
    jsCode:
      typeof obj.jsCode === 'string'
        ? obj.jsCode.slice(0, MAX_CODE_FIELD_BYTES)
        : fallback.jsCode
  };
}

function sanitizeTags(input: unknown, fallback: string[]): string[] {
  if (!Array.isArray(input)) return fallback;
  return input
    .map((t) => String(t || '').trim().slice(0, 40))
    .filter(Boolean)
    .slice(0, 20);
}

function sanitizeRenderConfig(
  input: unknown,
  fallback: ProductionRenderConfig
): ProductionRenderConfig {
  const obj = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const aspectRatio: ProductionAspectRatio =
    obj.aspectRatio === '9:16' ||
    obj.aspectRatio === '1:1' ||
    obj.aspectRatio === '4:5' ||
    obj.aspectRatio === '16:9'
      ? obj.aspectRatio
      : fallback.aspectRatio;
  const dims = dimensionsForAspectRatio(aspectRatio);
  const fps: 24 | 30 | 60 =
    obj.fps === 24 || obj.fps === 30 || obj.fps === 60 ? obj.fps : fallback.fps;
  const format: 'mp4' | 'webm' | 'mov' =
    obj.format === 'webm' || obj.format === 'mov' || obj.format === 'mp4'
      ? obj.format
      : fallback.format;
  const quality: 'draft' | 'standard' | 'high' =
    obj.quality === 'draft' || obj.quality === 'high' || obj.quality === 'standard'
      ? obj.quality
      : fallback.quality;
  const targetExecutor =
    obj.targetExecutor === 'cloud' ||
    obj.targetExecutor === 'android' ||
    obj.targetExecutor === 'computer' ||
    obj.targetExecutor === 'browser'
      ? obj.targetExecutor
      : fallback.targetExecutor;
  const codec =
    obj.codec === 'vp9' || obj.codec === 'av1' || obj.codec === 'h264'
      ? obj.codec
      : fallback.codec;
  const width =
    typeof obj.width === 'number' && Number.isFinite(obj.width) && obj.width >= 240 && obj.width <= 3840
      ? Math.round(obj.width)
      : dims.width;
  const height =
    typeof obj.height === 'number' && Number.isFinite(obj.height) && obj.height >= 240 && obj.height <= 3840
      ? Math.round(obj.height)
      : dims.height;
  const audioBitrateKbps =
    typeof obj.audioBitrateKbps === 'number' &&
    Number.isFinite(obj.audioBitrateKbps) &&
    obj.audioBitrateKbps >= 64 &&
    obj.audioBitrateKbps <= 320
      ? Math.round(obj.audioBitrateKbps)
      : fallback.audioBitrateKbps;
  return {
    aspectRatio,
    width,
    height,
    fps,
    format,
    quality,
    targetExecutor,
    codec,
    audioBitrateKbps
  };
}

function getProjectFilePath(projectId: string): string | null {
  const paths = getProductionStudioPaths();
  return resolveSafeChild(paths.projectsDir, `${projectId}.json`);
}

function getProjectVersionsDir(projectId: string): string | null {
  if (!SAFE_ID_REGEX.test(projectId)) return null;
  const paths = getProductionStudioPaths();
  const baseResolved = path.resolve(paths.versionsDir);
  const target = path.resolve(baseResolved, projectId);
  if (!target.startsWith(baseResolved + path.sep)) return null;
  return target;
}

async function saveVersionSnapshotFile(
  project: ProductionProject,
  versionNumber: number,
  message: string,
  actorEmail: string | null,
  category?: ProductionVersionSummary['category']
): Promise<ProductionVersionSummary> {
  const verDir = getProjectVersionsDir(project.projectId);
  if (!verDir) {
    throw new ProductionStudioError(400, 'INVALID_PROJECT_ID', 'Invalid project identifier.');
  }
  await fs.promises.mkdir(verDir, { recursive: true });
  const versionId = `ver_${versionNumber}_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const createdAt = new Date().toISOString();
  const { versions: _ignored, ...rest } = project;
  const snapshotRecord: ProductionVersionSnapshot = {
    versionId,
    projectId: project.projectId,
    versionNumber,
    message: message.trim().slice(0, 160) || `Snapshot v${versionNumber}`,
    category: category || 'manual-edit',
    createdAt,
    createdByEmail: actorEmail,
    snapshot: {
      ...rest,
      currentVersionNumber: versionNumber
    }
  };
  const snapPath = resolveSafeChild(verDir, `${versionId}.json`);
  if (!snapPath) {
    throw new ProductionStudioError(400, 'INVALID_VERSION_ID', 'Invalid version identifier.');
  }
  await writeJsonAtomic(snapPath, snapshotRecord);
  return {
    versionId,
    versionNumber,
    message: snapshotRecord.message,
    category: snapshotRecord.category,
    createdAt,
    createdByEmail: actorEmail
  };
}

const PROJECT_CLOUD_INDEX_BLOB_ID = 'prod_proj_index';
const hydrationCooldownByActor = new Map<string, number>();

export function getProjectVaultSlotKey(projectId: string): string {
  return `prod_proj_${projectId}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128);
}

export function getProjectOwnerKey(project: Pick<ProductionProject, 'ownerUid' | 'ownerSessionId'>): string {
  if (project.ownerUid) return `uid_${project.ownerUid}`;
  if (project.ownerSessionId) return `sid_${project.ownerSessionId}`;
  return 'anon';
}

function buildDurableProjectSnapshot(project: ProductionProject): ProductionProject {
  // Keep full editable project structure (scenes, timeline, code, subtitles, renderConfig, versions metadata)
  // while keeping asset metadata compact so compressed encrypted blobs stay well under Firestore 750 KB cap.
  const trimDataUrls = (refs: ProductionAssetRef[] = []): ProductionAssetRef[] =>
    refs.map((r) => {
      if (!r || typeof r !== 'object') return r;
      const raw = r as ProductionAssetRef & { dataUrl?: string };
      if (typeof raw.dataUrl === 'string' && raw.dataUrl.length > 64_000) {
        const { dataUrl: _omit, ...rest } = raw;
        return rest;
      }
      return r;
    });

  return {
    ...project,
    images: trimDataUrls(project.images),
    videoAssets: trimDataUrls(project.videoAssets),
    audioAssets: trimDataUrls(project.audioAssets),
    fontAssets: trimDataUrls(project.fontAssets || []),
    subtitleAssets: trimDataUrls(project.subtitleAssets || []),
    versions: Array.isArray(project.versions) ? project.versions.slice(0, MAX_VERSIONS_PER_PROJECT) : []
  };
}

function listLocalProjectIdsForActor(actor: CallerActorContext): string[] {
  const paths = getProductionStudioPaths();
  if (!fs.existsSync(paths.projectsDir)) return [];
  const ids: string[] = [];
  for (const file of fs.readdirSync(paths.projectsDir)) {
    if (!file.endsWith('.json') || file.endsWith('.tmp')) continue;
    const full = resolveSafeChild(paths.projectsDir, file);
    if (!full) continue;
    const raw = readJsonSafe<ProductionProject | null>(full, null);
    if (raw && raw.projectId && isActorAuthorizedForProject(raw, actor)) {
      ids.push(raw.projectId);
    }
  }
  return ids;
}

async function syncProjectDurableBackup(
  project: ProductionProject,
  actor?: CallerActorContext
): Promise<void> {
  const snapshot = buildDurableProjectSnapshot(project);
  const slotKey = getProjectVaultSlotKey(project.projectId);
  const ownerKey = getProjectOwnerKey(project);

  // 1. Always save encrypted backup into workspace seed snapshot
  try {
    saveEncryptedBlobToWorkspaceSeedSync({
      slotKey,
      vaultCategory: 'production_projects',
      ownerKey,
      payload: snapshot
    });
  } catch {
    // Best-effort workspace seed backup
  }

  // 2. Non-blocking Cloud Firestore backup when authenticated with Firebase ID token
  if (actor?.uid && actor.firebaseIdToken) {
    const projectIds = Array.from(
      new Set([project.projectId, ...listLocalProjectIdsForActor(actor)])
    ).slice(0, 120);
    void persistEncryptedVaultBlobToFirestore({
      actor,
      blobId: slotKey,
      vaultCategory: 'production_projects',
      payload: snapshot
    })
      .then((ok) => {
        if (!ok) return;
        return persistEncryptedVaultBlobToFirestore({
          actor,
          blobId: PROJECT_CLOUD_INDEX_BLOB_ID,
          vaultCategory: 'production_projects',
          payload: {
            schemaVersion: 1,
            updatedAt: new Date().toISOString(),
            projectIds
          }
        });
      })
      .catch(() => {
        // Non-fatal cloud backup failure
      });
  }
}

async function removeProjectDurableBackup(
  projectId: string,
  actor?: CallerActorContext
): Promise<void> {
  const slotKey = getProjectVaultSlotKey(projectId);
  removeEncryptedBlobFromWorkspaceSeedSync(slotKey);

  if (actor?.uid && actor.firebaseIdToken) {
    const remainingIds = listLocalProjectIdsForActor(actor).filter((id) => id !== projectId);
    void deleteEncryptedVaultBlobFromFirestore({
      actor,
      blobId: slotKey
    }).catch(() => {});
    void persistEncryptedVaultBlobToFirestore({
      actor,
      blobId: PROJECT_CLOUD_INDEX_BLOB_ID,
      vaultCategory: 'production_projects',
      payload: {
        schemaVersion: 1,
        updatedAt: new Date().toISOString(),
        projectIds: remainingIds.slice(0, 120)
      }
    }).catch(() => {});
  }
}

async function restoreHydratedProjectToDisk(rawProject: ProductionProject): Promise<ProductionProject | null> {
  if (!rawProject || typeof rawProject !== 'object') return null;
  const pid = String(rawProject.projectId || '').trim();
  if (!pid || !SAFE_ID_REGEX.test(pid)) return null;
  const filePath = getProjectFilePath(pid);
  if (!filePath) return null;

  const { project } = ensureMigratedProjectSchema(rawProject, pid);
  if (!project.projectId) return null;

  if (fs.existsSync(filePath)) {
    const existing = readJsonSafe<ProductionProject | null>(filePath, null);
    if (existing) {
      const existingUpdated = Date.parse(existing.updatedAt || '') || 0;
      const incomingUpdated = Date.parse(project.updatedAt || '') || 0;
      const existingVer = Number(existing.currentVersionNumber || 0);
      const incomingVer = Number(project.currentVersionNumber || 0);
      if (existingUpdated >= incomingUpdated && existingVer >= incomingVer) {
        return existing;
      }
    }
  }

  await writeJsonAtomic(filePath, project);
  const paths = getProductionStudioPaths();
  const list = readJsonSafe<Array<Record<string, unknown>>>(paths.indexFile, []);
  const filtered = list.filter((item) => item?.projectId !== project.projectId);
  filtered.unshift({
    ...summarizeProject(project),
    ownerUid: project.ownerUid,
    ownerSessionId: project.ownerSessionId
  });
  await writeJsonAtomic(paths.indexFile, filtered);
  return project;
}

/**
 * Hydrates any missing Production Studio projects for the authenticated actor from:
 * 1) Workspace seed encrypted vault
 * 2) Cloud Firestore user vault (`/userVaults/{uid}/blobs/prod_proj_index` & `prod_proj_<id>`)
 * Ensures projects seamlessly survive ephemeral container restarts (e.g. Render / Cloud Run).
 */
export async function hydrateProductionProjectsForActor(
  actor: CallerActorContext,
  options?: { force?: boolean }
): Promise<{ restoredCount: number }> {
  const actorKey = actor.uid ? `uid_${actor.uid}` : actor.sessionId ? `sid_${actor.sessionId}` : '';
  if (!actorKey) return { restoredCount: 0 };

  const now = Date.now();
  const lastSync = hydrationCooldownByActor.get(actorKey) || 0;
  if (!options?.force && now - lastSync < 15_000) {
    return { restoredCount: 0 };
  }
  hydrationCooldownByActor.set(actorKey, now);

  let restoredCount = 0;

  // 1. Hydrate from workspace seed vault
  try {
    const seedEntries = listEncryptedBlobsFromWorkspaceSeedSync<ProductionProject>(
      'production_projects'
    );
    for (const entry of seedEntries) {
      const candidate = entry.payload;
      if (!candidate || !candidate.projectId || !SAFE_ID_REGEX.test(candidate.projectId)) continue;
      if (!isActorAuthorizedForProject(candidate, actor)) continue;
      const targetPath = getProjectFilePath(candidate.projectId);
      if (targetPath && !fs.existsSync(targetPath)) {
        const restored = await restoreHydratedProjectToDisk(candidate);
        if (restored) restoredCount += 1;
      }
    }
  } catch {
    // Non-fatal seed hydration error
  }

  // 2. Hydrate from Cloud Firestore user vault when authenticated
  if (actor.uid && actor.firebaseIdToken) {
    try {
      const indexBlob = await fetchEncryptedVaultBlobFromFirestore<{
        projectIds?: string[];
      }>({
        actor,
        blobId: PROJECT_CLOUD_INDEX_BLOB_ID,
        vaultCategory: 'production_projects'
      });

      const cloudIds = Array.isArray(indexBlob?.projectIds)
        ? indexBlob.projectIds
            .map((id) => String(id || '').trim())
            .filter((id) => id && SAFE_ID_REGEX.test(id))
            .slice(0, 60)
        : [];

      const missingIds = cloudIds.filter((pid) => {
        const p = getProjectFilePath(pid);
        return Boolean(p && !fs.existsSync(p));
      });

      // Fetch missing project blobs in small parallel batches
      for (let i = 0; i < missingIds.length; i += 4) {
        const batch = missingIds.slice(i, i + 4);
        await Promise.all(
          batch.map(async (pid) => {
            const cloudProj = await fetchEncryptedVaultBlobFromFirestore<ProductionProject>({
              actor,
              blobId: getProjectVaultSlotKey(pid),
              vaultCategory: 'production_projects'
            });
            if (cloudProj && cloudProj.projectId === pid && isActorAuthorizedForProject(cloudProj, actor)) {
              const restored = await restoreHydratedProjectToDisk(cloudProj);
              if (restored) restoredCount += 1;
            }
          })
        );
      }
    } catch {
      // Non-fatal Firestore hydration error
    }
  }

  return { restoredCount };
}

/**
 * Ensures a specific `projectId` exists on local disk by hydrating it on-demand from
 * the workspace seed vault or Cloud Firestore user vault if the ephemeral disk was wiped.
 */
export async function ensureProductionProjectHydratedForActor(
  actor: CallerActorContext,
  projectId: string
): Promise<boolean> {
  const cleanId = String(projectId || '').trim();
  if (!cleanId || !SAFE_ID_REGEX.test(cleanId)) return false;

  const filePath = getProjectFilePath(cleanId);
  if (filePath && fs.existsSync(filePath)) {
    return true;
  }

  const slotKey = getProjectVaultSlotKey(cleanId);
  const ownerKey = actor.uid ? `uid_${actor.uid}` : actor.sessionId ? `sid_${actor.sessionId}` : 'anon';

  // 1. Check workspace seed vault
  try {
    const seedProj = loadEncryptedBlobFromWorkspaceSeedSync<ProductionProject>({
      slotKey,
      vaultCategory: 'production_projects',
      ownerKey
    });
    if (seedProj && seedProj.projectId === cleanId && isActorAuthorizedForProject(seedProj, actor)) {
      const restored = await restoreHydratedProjectToDisk(seedProj);
      if (restored) return true;
    }
  } catch {
    // Continue to Firestore check
  }

  // 2. Check Cloud Firestore user vault
  if (actor.uid && actor.firebaseIdToken) {
    try {
      const cloudProj = await fetchEncryptedVaultBlobFromFirestore<ProductionProject>({
        actor,
        blobId: slotKey,
        vaultCategory: 'production_projects'
      });
      if (cloudProj && cloudProj.projectId === cleanId && isActorAuthorizedForProject(cloudProj, actor)) {
        const restored = await restoreHydratedProjectToDisk(cloudProj);
        if (restored) return true;
      }
    } catch {
      // Non-fatal
    }
  }

  return false;
}

/**
 * Rehydrates an open project from a browser-cached snapshot after an ephemeral server restart,
 * strictly preserving its permanent `projectId` and enforcing actor ownership boundaries.
 */
export async function rehydrateProductionProjectFromClientSnapshot(
  actor: CallerActorContext,
  rawCandidate: unknown
): Promise<{ project: ProductionProject; rehydrated: boolean }> {
  if (!actor.uid && !actor.sessionId) {
    throw new ProductionStudioError(401, 'UNAUTHORIZED', 'Valid session required to restore project.');
  }
  if (!rawCandidate || typeof rawCandidate !== 'object') {
    throw new ProductionStudioError(400, 'INVALID_PROJECT_SNAPSHOT', 'Valid project snapshot is required.');
  }
  const candidate = rawCandidate as Partial<ProductionProject>;
  const projectId = String(candidate.projectId || '').trim();
  if (!projectId || !SAFE_ID_REGEX.test(projectId) || !projectId.startsWith('ps_')) {
    throw new ProductionStudioError(400, 'INVALID_PROJECT_ID', 'Invalid permanent project identifier.');
  }

  // First try hydrating from server-authoritative seed/cloud backup
  await ensureProductionProjectHydratedForActor(actor, projectId);

  return enqueueStoreMutation(async () => {
    const filePath = getProjectFilePath(projectId)!;
    if (fs.existsSync(filePath)) {
      const existing = readJsonSafe<ProductionProject | null>(filePath, null);
      if (existing) {
        if (!isActorAuthorizedForProject(existing, actor)) {
          throw new ProductionStudioError(
            403,
            'PROJECT_FORBIDDEN',
            'Access denied: This project belongs to another user workspace.'
          );
        }
        return { project: existing, rehydrated: false };
      }
    }

    const nowIso = new Date().toISOString();
    const cleanName = String(candidate.name || 'Recovered Video Project').trim().slice(0, 120) || 'Recovered Video Project';
    const starter = buildStarterProjectPayload({
      templateId: 'blank',
      name: cleanName,
      description: typeof candidate.description === 'string' ? candidate.description : ''
    });

    const baseRehydrated: ProductionProject = {
      ...starter,
      ...candidate,
      projectId,
      name: cleanName,
      description: typeof candidate.description === 'string' ? candidate.description.slice(0, 500) : starter.description,
      visibility: 'PRIVATE',
      ownerUid: actor.uid,
      ownerSessionId: actor.uid ? null : actor.sessionId,
      ownerEmail: actor.email,
      currentVersionNumber: Math.max(1, Number(candidate.currentVersionNumber) || 1),
      versions: Array.isArray(candidate.versions) ? candidate.versions.slice(0, MAX_VERSIONS_PER_PROJECT) : [],
      createdAt: typeof candidate.createdAt === 'string' && candidate.createdAt ? candidate.createdAt : nowIso,
      updatedAt: typeof candidate.updatedAt === 'string' && candidate.updatedAt ? candidate.updatedAt : nowIso
    };

    const { project } = ensureMigratedProjectSchema(baseRehydrated, projectId);
    if (!Array.isArray(project.versions) || project.versions.length === 0) {
      const snap = await saveVersionSnapshotFile(
        project,
        project.currentVersionNumber || 1,
        'Restored from workspace recovery mirror',
        actor.email,
        'initial'
      );
      project.versions = [snap];
    }

    await writeJsonAtomic(filePath, project);
    await upsertIndexRecord(project, actor);
    return { project, rehydrated: true };
  });
}

async function upsertIndexRecord(
  project: ProductionProject,
  actor?: CallerActorContext
): Promise<void> {
  const paths = getProductionStudioPaths();
  const list = readJsonSafe<Array<Record<string, unknown>>>(paths.indexFile, []);
  const filtered = list.filter((item) => item?.projectId !== project.projectId);
  filtered.unshift({
    ...summarizeProject(project),
    ownerUid: project.ownerUid,
    ownerSessionId: project.ownerSessionId
  });
  await writeJsonAtomic(paths.indexFile, filtered);
  await syncProjectDurableBackup(project, actor);
}

async function removeIndexRecord(
  projectId: string,
  actor?: CallerActorContext
): Promise<void> {
  const paths = getProductionStudioPaths();
  const list = readJsonSafe<Array<Record<string, unknown>>>(paths.indexFile, []);
  const filtered = list.filter((item) => item?.projectId !== projectId);
  await writeJsonAtomic(paths.indexFile, filtered);
  await removeProjectDurableBackup(projectId, actor);
}

export function listProductionProjectsForActor(actor: CallerActorContext): ProductionProjectSummary[] {
  const paths = getProductionStudioPaths();
  const files = fs.existsSync(paths.projectsDir) ? fs.readdirSync(paths.projectsDir) : [];
  const summaries: ProductionProjectSummary[] = [];
  for (const file of files) {
    if (!file.endsWith('.json') || file.endsWith('.tmp')) continue;
    const full = resolveSafeChild(paths.projectsDir, file);
    if (!full) continue;
    const rawProj = readJsonSafe<ProductionProject | null>(full, null);
    if (!rawProj) continue;
    const fallbackId = file.replace(/\.json$/i, '');
    const { project: proj, migrated } = ensureMigratedProjectSchema(rawProj, fallbackId);
    if (!proj.projectId) continue;
    if (migrated) {
      try {
        fs.writeFileSync(full, JSON.stringify(proj, null, 2), 'utf8');
      } catch {
        // non-fatal
      }
    }
    if (!isActorAuthorizedForProject(proj, actor)) continue;
    summaries.push(summarizeProject(proj));
  }
  return summaries.sort(
    (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()
  );
}

export function getProductionProjectForActor(
  actor: CallerActorContext,
  projectId: string
): ProductionProject {
  if (!SAFE_ID_REGEX.test(projectId)) {
    throw new ProductionStudioError(400, 'INVALID_PROJECT_ID', 'Invalid project identifier.');
  }
  const filePath = getProjectFilePath(projectId);
  if (!filePath || !fs.existsSync(filePath)) {
    throw new ProductionStudioError(404, 'PROJECT_NOT_FOUND', 'Production project not found.');
  }
  const rawProject = readJsonSafe<ProductionProject | null>(filePath, null);
  if (!rawProject) {
    throw new ProductionStudioError(404, 'PROJECT_NOT_FOUND', 'Production project not found.');
  }
  const { project, migrated } = ensureMigratedProjectSchema(rawProject, projectId);
  if (!project.projectId) {
    throw new ProductionStudioError(404, 'PROJECT_NOT_FOUND', 'Production project not found.');
  }
  if (!isActorAuthorizedForProject(project, actor)) {
    throw new ProductionStudioError(
      403,
      'PROJECT_FORBIDDEN',
      'Access denied: This project belongs to another user workspace.'
    );
  }
  if (migrated) {
    try {
      fs.writeFileSync(filePath, JSON.stringify(project, null, 2), 'utf8');
    } catch {
      // non-fatal
    }
  }
  return project;
}

export async function createProductionProject(params: {
  actor: CallerActorContext;
  name: string;
  description?: string;
  templateId?: ProductionProjectTemplate['templateId'];
  entryMode?: ProductionEntryMode;
  aspectRatio?: ProductionAspectRatio;
  tags?: string[];
}): Promise<ProductionProject> {
  if (!params.actor.uid && !params.actor.sessionId) {
    throw new ProductionStudioError(401, 'UNAUTHORIZED', 'Valid session required to create a project.');
  }
  const cleanName = String(params.name || '').trim().slice(0, 120);
  if (!cleanName) {
    throw new ProductionStudioError(400, 'PROJECT_NAME_REQUIRED', 'Project name is required.');
  }

  return enqueueStoreMutation(async () => {
    const nowIso = new Date().toISOString();
    const projectId = generateUniquePermanentProjectId();
    const starter = buildStarterProjectPayload({
      templateId: params.templateId,
      name: cleanName,
      description: params.description,
      entryMode: params.entryMode,
      aspectRatio: params.aspectRatio
    });

    const baseProject: ProductionProject = {
      projectId,
      ...starter,
      name: cleanName,
      tags: params.tags ? sanitizeTags(params.tags, starter.tags) : starter.tags,
      visibility: 'PRIVATE',
      ownerUid: params.actor.uid,
      ownerSessionId: params.actor.uid ? null : params.actor.sessionId,
      ownerEmail: params.actor.email,
      versions: [],
      currentVersionNumber: 1,
      createdAt: nowIso,
      updatedAt: nowIso
    };
    const { project } = ensureMigratedProjectSchema(baseProject, projectId);

    const initialVer = await saveVersionSnapshotFile(
      project,
      1,
      `Initial project created (${params.templateId || 'blank'})`,
      params.actor.email,
      'initial'
    );
    project.versions = [initialVer];

    const filePath = getProjectFilePath(projectId)!;
    await writeJsonAtomic(filePath, project);
    await upsertIndexRecord(project, params.actor);
    return project;
  });
}

export interface UpdateProductionProjectPayload {
  name?: string;
  description?: string;
  tags?: string[];
  sourceCode?: Partial<ProductionSourceCode>;
  reactComponents?: ProductionReactComponentFile[];
  svgGraphics?: ProductionSvgGraphic[];
  images?: ProductionAssetRef[];
  videoAssets?: ProductionAssetRef[];
  audioAssets?: ProductionAssetRef[];
  fontAssets?: ProductionAssetRef[];
  subtitleAssets?: ProductionAssetRef[];
  fonts?: ProductionFontSpec[];
  preferredStorageProvider?: ProductionStorageProviderId;
  script?: ProductionScriptSegment[];
  storyboard?: ProductionStoryboardFrame[];
  scenes?: ProductionScene[];
  timeline?: ProductionTimeline;
  transitions?: ProductionTransition[];
  subtitles?: ProductionSubtitleConfig;
  animationSettings?: ProductionAnimationSettings;
  renderConfig?: Partial<ProductionRenderConfig>;
  aiMetadata?: Partial<ProductionAiMetadata>;
  aiPrompts?: ProductionPromptHistoryEntry[];
  exportedVideos?: ProductionExportedVideoRecord[];
  createVersionSnapshot?: boolean;
  versionMessage?: string;
  versionCategory?: ProductionVersionSummary['category'];
}

export async function updateProductionProject(
  actor: CallerActorContext,
  projectId: string,
  patch: UpdateProductionProjectPayload
): Promise<ProductionProject> {
  if (patch.preferredStorageProvider) {
    try {
      resolveStorageAdapter(patch.preferredStorageProvider);
    } catch (err) {
      if (err instanceof StorageAdapterUnavailableError) {
        throw new ProductionStudioError(err.statusCode, err.code, err.message);
      }
      throw err;
    }
  }

  return enqueueStoreMutation(async () => {
    const existing = getProductionProjectForActor(actor, projectId);
    const nowIso = new Date().toISOString();

    const nextName =
      typeof patch.name === 'string' && patch.name.trim()
        ? patch.name.trim().slice(0, 120)
        : existing.name;
    if (!nextName) {
      throw new ProductionStudioError(400, 'INVALID_PROJECT_NAME', 'Project name cannot be empty.');
    }

    const nextRenderConfig = patch.renderConfig
      ? sanitizeRenderConfig(patch.renderConfig, existing.renderConfig)
      : existing.renderConfig;

    const nextScenes = Array.isArray(patch.scenes) ? patch.scenes.slice(0, 200) : existing.scenes;
    const baseTimeline =
      patch.timeline && typeof patch.timeline === 'object' ? patch.timeline : existing.timeline;

    // Ensure timeline stays synchronized whenever scenes are modified (whether by AI or manual Visual Editor)
    const synchronizedTimeline =
      Array.isArray(patch.scenes) && !patch.timeline
        ? synchronizeProjectTimelineWithScenes(nextScenes, baseTimeline, {
            width: nextRenderConfig.width,
            height: nextRenderConfig.height,
            fps: nextRenderConfig.fps
          })
        : baseTimeline;

    const nextProject: ProductionProject = {
      ...existing,
      projectId: existing.projectId, // strictly immutable
      name: nextName,
      description:
        typeof patch.description === 'string'
          ? patch.description.trim().slice(0, 500)
          : existing.description,
      tags: patch.tags ? sanitizeTags(patch.tags, existing.tags) : existing.tags,
      sourceCode: patch.sourceCode
        ? sanitizeSourceCode(patch.sourceCode, existing.sourceCode)
        : existing.sourceCode,
      reactComponents: Array.isArray(patch.reactComponents)
        ? patch.reactComponents.slice(0, 50)
        : existing.reactComponents,
      svgGraphics: Array.isArray(patch.svgGraphics)
        ? patch.svgGraphics.slice(0, 100)
        : existing.svgGraphics,
      images: Array.isArray(patch.images) ? patch.images.slice(0, 200) : existing.images,
      videoAssets: Array.isArray(patch.videoAssets)
        ? patch.videoAssets.slice(0, 100)
        : existing.videoAssets,
      audioAssets: Array.isArray(patch.audioAssets)
        ? patch.audioAssets.slice(0, 100)
        : existing.audioAssets,
      fontAssets: Array.isArray(patch.fontAssets)
        ? patch.fontAssets.slice(0, 60)
        : existing.fontAssets || [],
      subtitleAssets: Array.isArray(patch.subtitleAssets)
        ? patch.subtitleAssets.slice(0, 60)
        : existing.subtitleAssets || [],
      fonts: Array.isArray(patch.fonts) ? patch.fonts.slice(0, 40) : existing.fonts,
      preferredStorageProvider:
        patch.preferredStorageProvider || existing.preferredStorageProvider || 'local-fs',
      script: Array.isArray(patch.script)
        ? patch.script.slice(0, 200)
        : existing.script || [],
      storyboard: Array.isArray(patch.storyboard)
        ? patch.storyboard.slice(0, 200)
        : existing.storyboard || [],
      scenes: nextScenes,
      timeline: synchronizedTimeline,
      transitions: Array.isArray(patch.transitions)
        ? patch.transitions.slice(0, 200)
        : existing.transitions,
      subtitles:
        patch.subtitles && typeof patch.subtitles === 'object'
          ? patch.subtitles
          : existing.subtitles,
      animationSettings:
        patch.animationSettings && typeof patch.animationSettings === 'object'
          ? patch.animationSettings
          : existing.animationSettings,
      renderConfig: nextRenderConfig,
      aiMetadata:
        patch.aiMetadata && typeof patch.aiMetadata === 'object'
          ? { ...existing.aiMetadata, ...patch.aiMetadata }
          : existing.aiMetadata,
      aiPrompts: Array.isArray(patch.aiPrompts)
        ? patch.aiPrompts.slice(0, 150)
        : existing.aiPrompts || [],
      exportedVideos: Array.isArray(patch.exportedVideos)
        ? patch.exportedVideos.slice(0, 80)
        : existing.exportedVideos || [],
      updatedAt: nowIso
    };

    if (patch.createVersionSnapshot) {
      const nextVerNum = (existing.currentVersionNumber || 1) + 1;
      const snapSummary = await saveVersionSnapshotFile(
        nextProject,
        nextVerNum,
        String(patch.versionMessage || `Saved v${nextVerNum}`),
        actor.email,
        patch.versionCategory || 'manual-edit'
      );
      const nextVersions = [snapSummary, ...existing.versions];
      // Bound retained versions cleanly on disk
      if (nextVersions.length > MAX_VERSIONS_PER_PROJECT) {
        const dropped = nextVersions.splice(MAX_VERSIONS_PER_PROJECT);
        const verDir = getProjectVersionsDir(projectId);
        if (verDir) {
          for (const d of dropped) {
            const p = resolveSafeChild(verDir, `${d.versionId}.json`);
            if (p && fs.existsSync(p)) {
              await fs.promises.unlink(p).catch(() => {});
            }
          }
        }
      }
      nextProject.versions = nextVersions;
      nextProject.currentVersionNumber = nextVerNum;
    }

    const filePath = getProjectFilePath(projectId)!;
    await writeJsonAtomic(filePath, nextProject);
    await upsertIndexRecord(nextProject, actor);
    return nextProject;
  });
}

export async function duplicateProductionProject(
  actor: CallerActorContext,
  sourceProjectId: string,
  newName?: string
): Promise<ProductionProject> {
  return enqueueStoreMutation(async () => {
    const source = getProductionProjectForActor(actor, sourceProjectId);
    const nowIso = new Date().toISOString();
    const copyId = generateUniquePermanentProjectId();
    const finalName = (String(newName || '').trim() || `${source.name} (Copy)`).slice(0, 120);

    const cloned: ProductionProject = {
      ...JSON.parse(JSON.stringify(source)),
      projectId: copyId,
      name: finalName,
      ownerUid: actor.uid,
      ownerSessionId: actor.uid ? null : actor.sessionId,
      ownerEmail: actor.email,
      versions: [],
      currentVersionNumber: 1,
      createdAt: nowIso,
      updatedAt: nowIso
    };

    const initSnap = await saveVersionSnapshotFile(
      cloned,
      1,
      `Duplicated from "${source.name}"`,
      actor.email,
      'initial'
    );
    cloned.versions = [initSnap];

    const filePath = getProjectFilePath(copyId)!;
    await writeJsonAtomic(filePath, cloned);
    await upsertIndexRecord(cloned, actor);
    return cloned;
  });
}

export async function restoreProductionProjectVersion(
  actor: CallerActorContext,
  projectId: string,
  versionId: string
): Promise<ProductionProject> {
  if (!SAFE_ID_REGEX.test(versionId)) {
    throw new ProductionStudioError(400, 'INVALID_VERSION_ID', 'Invalid version identifier.');
  }
  return enqueueStoreMutation(async () => {
    const current = getProductionProjectForActor(actor, projectId);
    const verDir = getProjectVersionsDir(projectId);
    const snapPath = verDir ? resolveSafeChild(verDir, `${versionId}.json`) : null;
    if (!snapPath || !fs.existsSync(snapPath)) {
      throw new ProductionStudioError(404, 'VERSION_NOT_FOUND', 'Version snapshot not found.');
    }
    const snapRecord = readJsonSafe<ProductionVersionSnapshot | null>(snapPath, null);
    if (!snapRecord || snapRecord.projectId !== projectId) {
      throw new ProductionStudioError(404, 'VERSION_NOT_FOUND', 'Version snapshot is invalid.');
    }

    const nextVerNum = (current.currentVersionNumber || 1) + 1;
    const nowIso = new Date().toISOString();
    const restored: ProductionProject = {
      ...JSON.parse(JSON.stringify(snapRecord.snapshot)),
      projectId: current.projectId,
      ownerUid: current.ownerUid,
      ownerSessionId: current.ownerSessionId,
      ownerEmail: current.ownerEmail,
      versions: [...current.versions],
      currentVersionNumber: nextVerNum,
      createdAt: current.createdAt,
      updatedAt: nowIso
    };

    const restoreSnap = await saveVersionSnapshotFile(
      restored,
      nextVerNum,
      `Restored from v${snapRecord.versionNumber}`,
      actor.email
    );
    restored.versions = [restoreSnap, ...restored.versions].slice(0, MAX_VERSIONS_PER_PROJECT);

    const filePath = getProjectFilePath(projectId)!;
    await writeJsonAtomic(filePath, restored);
    await upsertIndexRecord(restored, actor);
    return restored;
  });
}

export async function deleteProductionProject(
  actor: CallerActorContext,
  projectId: string
): Promise<void> {
  return enqueueStoreMutation(async () => {
    // Performs strict ownership validation
    getProductionProjectForActor(actor, projectId);
    const filePath = getProjectFilePath(projectId);
    if (filePath && fs.existsSync(filePath)) {
      await fs.promises.unlink(filePath).catch(() => {});
    }
    const verDir = getProjectVersionsDir(projectId);
    if (verDir && fs.existsSync(verDir)) {
      await fs.promises.rm(verDir, { recursive: true, force: true }).catch(() => {});
    }
    const revPath = resolveSafeChild(getProductionStudioPaths().revisionsDir, `${projectId}.json`);
    if (revPath && fs.existsSync(revPath)) {
      await fs.promises.unlink(revPath).catch(() => {});
    }
    await getStorageAdapterForRead('local-fs').deleteProjectAssets(projectId).catch(() => {});
    await removeIndexRecord(projectId, actor);
  });
}

function stripAssetPrivateFields<T extends Record<string, any>>(items: T[] = []): T[] {
  return items.map((item) => {
    if (!item || typeof item !== 'object') return item;
    const clone: Record<string, any> = { ...item };
    delete clone.storagePath;
    delete clone.ownerUid;
    delete clone.ownerSessionId;
    delete clone.ownerEmail;
    return clone as T;
  });
}

export function buildProductionManifest(project: ProductionProject): ProductionManifestV1 {
  return {
    schemaVersion: 'voicelab-production-manifest-v1',
    exportedAt: new Date().toISOString(),
    project: {
      name: project.name,
      description: project.description,
      tags: project.tags,
      sourceCode: project.sourceCode,
      reactComponents: project.reactComponents,
      svgGraphics: project.svgGraphics,
      images: stripAssetPrivateFields(project.images),
      videoAssets: stripAssetPrivateFields(project.videoAssets),
      audioAssets: stripAssetPrivateFields(project.audioAssets),
      fontAssets: stripAssetPrivateFields(project.fontAssets || []),
      subtitleAssets: stripAssetPrivateFields(project.subtitleAssets || []),
      fonts: project.fonts,
      preferredStorageProvider: project.preferredStorageProvider || 'local-fs',
      script: project.script || [],
      storyboard: project.storyboard || [],
      scenes: project.scenes,
      timeline: project.timeline,
      transitions: project.transitions,
      subtitles: project.subtitles,
      animationSettings: project.animationSettings,
      renderConfig: project.renderConfig,
      aiMetadata: project.aiMetadata,
      aiPrompts: project.aiPrompts || [],
      exportedVideos: project.exportedVideos || []
    }
  };
}

export function exportProductionProjectAsZip(
  actor: CallerActorContext,
  projectId: string
): { filename: string; zipBuffer: Buffer } {
  const project = getProductionProjectForActor(actor, projectId);
  const manifest = buildProductionManifest(project);

  const entries: Record<string, Uint8Array> = {
    'project.manifest.json': strToU8(JSON.stringify(manifest, null, 2)),
    'README.md': strToU8(
      `# ${project.name}\n\n${project.description}\n\n- Entry Mode: ${project.sourceCode.entryMode}\n- Resolution: ${project.renderConfig.width}x${project.renderConfig.height} (${project.renderConfig.fps} fps)\n- Exported by VoiceLab AI Production Studio\n`
    ),
    'src/App.tsx': strToU8(project.sourceCode.reactCode || ''),
    'src/index.html': strToU8(project.sourceCode.htmlCode || ''),
    'src/styles.css': strToU8(project.sourceCode.cssCode || ''),
    'src/script.js': strToU8(project.sourceCode.jsCode || ''),
    'scenes/scenes.json': strToU8(JSON.stringify(project.scenes, null, 2)),
    'timeline/timeline.json': strToU8(JSON.stringify(project.timeline, null, 2))
  };

  for (const cmp of project.reactComponents) {
    const cleanFile = path.basename(cmp.filePath || `${cmp.name}.tsx`).replace(/[^a-zA-Z0-9._-]/g, '_');
    if (cleanFile) {
      entries[`src/components/${cleanFile}`] = strToU8(cmp.code || '');
    }
  }

  for (const svg of project.svgGraphics) {
    const cleanSvg = (svg.name || svg.id || 'graphic').replace(/[^a-zA-Z0-9._-]/g, '_');
    entries[`assets/svg/${cleanSvg}.svg`] = strToU8(svg.svgMarkup || '');
  }

  const zipped = zipSync(entries, { level: 6 });
  const safeBase = project.name.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '') || projectId;
  return {
    filename: `${safeBase}.voicelab-studio.zip`,
    zipBuffer: Buffer.from(zipped)
  };
}

export async function importProductionProjectFromManifest(params: {
  actor: CallerActorContext;
  rawManifest: unknown;
  overrideName?: string;
  importedVia?: 'json-import' | 'zip-import' | 'ai-bridge';
}): Promise<ProductionProject> {
  if (!params.actor.uid && !params.actor.sessionId) {
    throw new ProductionStudioError(401, 'UNAUTHORIZED', 'Valid session required to import a project.');
  }

  const obj = (params.rawManifest && typeof params.rawManifest === 'object'
    ? params.rawManifest
    : null) as Record<string, unknown> | null;
  if (!obj) {
    throw new ProductionStudioError(400, 'INVALID_MANIFEST', 'Imported JSON must be a valid object.');
  }

  // Support both wrapped ProductionManifestV1 ({ schemaVersion, project }) and direct project object
  const projectBody = (
    obj.schemaVersion === 'voicelab-production-manifest-v1' &&
    obj.project &&
    typeof obj.project === 'object'
      ? obj.project
      : obj
  ) as Record<string, unknown>;

  const rawName = String(params.overrideName || projectBody.name || '').trim().slice(0, 120);
  if (!rawName) {
    throw new ProductionStudioError(
      400,
      'MISSING_PROJECT_NAME',
      'Imported manifest must include a project name.'
    );
  }

  const starter = buildStarterProjectPayload({
    templateId: 'blank',
    name: rawName,
    description: typeof projectBody.description === 'string' ? projectBody.description : undefined
  });

  const candidateSource = sanitizeSourceCode(projectBody.sourceCode, starter.sourceCode);
  const candidateComponents = Array.isArray(projectBody.reactComponents)
    ? (projectBody.reactComponents as ProductionReactComponentFile[]).slice(0, 50)
    : starter.reactComponents;
  const candidateSvgs = Array.isArray(projectBody.svgGraphics)
    ? (projectBody.svgGraphics as ProductionSvgGraphic[]).slice(0, 100)
    : starter.svgGraphics;

  const codeValidation = validateProductionCodeBundle({
    entryMode: candidateSource.entryMode,
    reactCode: candidateSource.reactCode,
    htmlCode: candidateSource.htmlCode,
    cssCode: candidateSource.cssCode,
    jsCode: candidateSource.jsCode,
    svgMarkup: candidateSvgs[0]?.svgMarkup,
    reactComponents: candidateComponents
  });
  if (!codeValidation.valid) {
    throw new ProductionStudioError(
      400,
      'UNSAFE_OR_INVALID_MANIFEST_CODE',
      codeValidation.issues.map((i) => `${i.file}${i.line ? `:${i.line}` : ''}: ${i.message}`).join(' | ')
    );
  }

  return enqueueStoreMutation(async () => {
    const nowIso = new Date().toISOString();
    const projectId = generateUniquePermanentProjectId();
    const importedVia = params.importedVia || 'json-import';

    const project: ProductionProject = {
      projectId,
      name: rawName,
      description:
        typeof projectBody.description === 'string'
          ? projectBody.description.trim().slice(0, 500)
          : starter.description,
      tags: sanitizeTags(projectBody.tags, starter.tags),
      visibility: 'PRIVATE',
      ownerUid: params.actor.uid,
      ownerSessionId: params.actor.uid ? null : params.actor.sessionId,
      ownerEmail: params.actor.email,
      sourceCode: candidateSource,
      reactComponents: candidateComponents,
      svgGraphics: candidateSvgs,
      images: Array.isArray(projectBody.images)
        ? (projectBody.images as ProductionAssetRef[]).slice(0, 200)
        : [],
      videoAssets: Array.isArray(projectBody.videoAssets)
        ? (projectBody.videoAssets as ProductionAssetRef[]).slice(0, 100)
        : [],
      audioAssets: Array.isArray(projectBody.audioAssets)
        ? (projectBody.audioAssets as ProductionAssetRef[]).slice(0, 100)
        : [],
      fonts: Array.isArray(projectBody.fonts)
        ? (projectBody.fonts as ProductionFontSpec[]).slice(0, 40)
        : starter.fonts,
      scenes:
        Array.isArray(projectBody.scenes) && projectBody.scenes.length > 0
          ? (projectBody.scenes as ProductionScene[]).slice(0, 200)
          : starter.scenes,
      timeline:
        projectBody.timeline && typeof projectBody.timeline === 'object'
          ? (projectBody.timeline as ProductionTimeline)
          : starter.timeline,
      transitions: Array.isArray(projectBody.transitions)
        ? (projectBody.transitions as ProductionTransition[]).slice(0, 200)
        : starter.transitions,
      subtitles:
        projectBody.subtitles && typeof projectBody.subtitles === 'object'
          ? (projectBody.subtitles as ProductionSubtitleConfig)
          : starter.subtitles,
      animationSettings:
        projectBody.animationSettings && typeof projectBody.animationSettings === 'object'
          ? (projectBody.animationSettings as ProductionAnimationSettings)
          : starter.animationSettings,
      renderConfig: sanitizeRenderConfig(projectBody.renderConfig, starter.renderConfig),
      aiMetadata: {
        ...(projectBody.aiMetadata && typeof projectBody.aiMetadata === 'object'
          ? (projectBody.aiMetadata as Partial<ProductionAiMetadata>)
          : {}),
        importedVia,
        generatedAt: nowIso
      },
      versions: [],
      currentVersionNumber: 1,
      createdAt: nowIso,
      updatedAt: nowIso
    };

    const snap = await saveVersionSnapshotFile(
      project,
      1,
      `Imported via ${importedVia}`,
      params.actor.email
    );
    project.versions = [snap];

    const filePath = getProjectFilePath(projectId)!;
    await writeJsonAtomic(filePath, project);
    await upsertIndexRecord(project);
    return project;
  });
}

function validateSafeZipEntryPath(rawName: string): string {
  if (!rawName || rawName.includes('\0') || rawName.includes('\\')) {
    throw new ProductionStudioError(
      400,
      'ZIP_PATH_TRAVERSAL_BLOCKED',
      `Unsafe archive path blocked: "${rawName}".`
    );
  }
  if (rawName.startsWith('/') || /^[a-zA-Z]:/.test(rawName)) {
    throw new ProductionStudioError(
      400,
      'ZIP_ABSOLUTE_PATH_BLOCKED',
      `Absolute path in ZIP archive is not allowed: "${rawName}".`
    );
  }
  const normalized = path.posix.normalize(rawName);
  if (normalized === '..' || normalized.startsWith('../') || normalized.includes('/../')) {
    throw new ProductionStudioError(
      400,
      'ZIP_PATH_TRAVERSAL_BLOCKED',
      `Directory traversal sequence blocked in ZIP: "${rawName}".`
    );
  }
  return normalized;
}

export async function importProductionProjectFromZip(params: {
  actor: CallerActorContext;
  zipBuffer: Buffer;
  overrideName?: string;
}): Promise<ProductionProject> {
  if (!params.actor.uid && !params.actor.sessionId) {
    throw new ProductionStudioError(401, 'UNAUTHORIZED', 'Valid session required to import ZIP.');
  }
  if (!Buffer.isBuffer(params.zipBuffer) || params.zipBuffer.length === 0) {
    throw new ProductionStudioError(400, 'EMPTY_ZIP', 'Uploaded ZIP archive is empty.');
  }
  if (params.zipBuffer.length > MAX_ZIP_ARCHIVE_BYTES) {
    throw new ProductionStudioError(
      400,
      'ZIP_TOO_LARGE',
      'ZIP archive exceeds maximum allowed 15 MB size.'
    );
  }

  let unzipped: Record<string, Uint8Array>;
  try {
    unzipped = unzipSync(new Uint8Array(params.zipBuffer));
  } catch {
    throw new ProductionStudioError(400, 'CORRUPT_ZIP', 'Unable to parse ZIP archive.');
  }

  const keys = Object.keys(unzipped);
  if (keys.length === 0) {
    throw new ProductionStudioError(400, 'EMPTY_ZIP', 'ZIP archive contains no files.');
  }
  if (keys.length > MAX_ZIP_ENTRIES) {
    throw new ProductionStudioError(
      400,
      'ZIP_TOO_MANY_ENTRIES',
      `ZIP archive exceeds maximum ${MAX_ZIP_ENTRIES} entries.`
    );
  }

  let totalBytes = 0;
  const normalizedEntries = new Map<string, Uint8Array>();

  for (const rawKey of keys) {
    if (rawKey.endsWith('/')) continue;
    const safePath = validateSafeZipEntryPath(rawKey);
    const ext = path.posix.extname(safePath).toLowerCase();
    if (!ALLOWED_ZIP_IMPORT_EXTS.has(ext)) {
      throw new ProductionStudioError(
        400,
        'ZIP_DISALLOWED_FILE_TYPE',
        `Disallowed file type in ZIP (${ext || 'unknown'}): ${safePath}`
      );
    }
    const bytes = unzipped[rawKey];
    totalBytes += bytes.byteLength;
    if (totalBytes > MAX_ZIP_UNCOMPRESSED_BYTES) {
      throw new ProductionStudioError(
        400,
        'ZIP_BOMB_LIMIT_EXCEEDED',
        'Uncompressed ZIP payload exceeds maximum 30 MB limit.'
      );
    }
    normalizedEntries.set(safePath, bytes);
  }

  const BINARY_MEDIA_EXTS = new Set([
    '.png',
    '.jpg',
    '.jpeg',
    '.webp',
    '.gif',
    '.wav',
    '.mp3',
    '.ogg',
    '.flac',
    '.m4a'
  ]);

  // Case 1: Official manifest inside ZIP
  const manifestBytes =
    normalizedEntries.get('project.manifest.json') || normalizedEntries.get('manifest.json');
  if (manifestBytes) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(strFromU8(manifestBytes));
    } catch {
      throw new ProductionStudioError(
        400,
        'INVALID_ZIP_MANIFEST',
        'project.manifest.json inside ZIP is not valid JSON.'
      );
    }
    const project = await importProductionProjectFromManifest({
      actor: params.actor,
      rawManifest: parsed,
      overrideName: params.overrideName,
      importedVia: 'zip-import'
    });
    // Also attach any bundled media assets inside ZIP
    for (const [entryPath, bytes] of normalizedEntries.entries()) {
      const ext = path.posix.extname(entryPath).toLowerCase();
      if (BINARY_MEDIA_EXTS.has(ext)) {
        const mime =
          ext === '.png'
            ? 'image/png'
            : ext === '.jpg' || ext === '.jpeg'
            ? 'image/jpeg'
            : ext === '.webp'
            ? 'image/webp'
            : ext === '.gif'
            ? 'image/gif'
            : ext === '.wav'
            ? 'audio/wav'
            : ext === '.mp3'
            ? 'audio/mpeg'
            : ext === '.ogg'
            ? 'audio/ogg'
            : ext === '.flac'
            ? 'audio/flac'
            : 'audio/mp4';
        await saveProjectAssetForActor(params.actor, project.projectId, {
          buffer: Buffer.from(bytes),
          originalName: path.posix.basename(entryPath),
          mimeType: mime,
          sourceOrigin: 'uploaded'
        }).catch(() => {});
      }
    }
    return getProductionProjectForActor(params.actor, project.projectId);
  }

  // Case 2: Generic AI Code/Media Bundle ZIP
  let reactCode = '';
  let htmlCode = '';
  let cssCode = '';
  let jsCode = '';
  let rawSrt = '';
  let explicitScenes: ProductionScene[] | undefined;
  let explicitTimeline: ProductionTimeline | undefined;
  const reactComponents: ProductionReactComponentFile[] = [];
  const svgGraphics: ProductionSvgGraphic[] = [];
  const binaryAssets: Array<{ name: string; ext: string; buffer: Buffer }> = [];
  const nowIso = new Date().toISOString();

  for (const [entryPath, bytes] of normalizedEntries.entries()) {
    const ext = path.posix.extname(entryPath).toLowerCase();
    const base = path.posix.basename(entryPath);

    if (BINARY_MEDIA_EXTS.has(ext)) {
      binaryAssets.push({ name: base, ext, buffer: Buffer.from(bytes) });
      continue;
    }

    const text = strFromU8(bytes).slice(0, MAX_CODE_FIELD_BYTES);

    if (base === 'scenes.json' || entryPath === 'scenes/scenes.json') {
      let parsedScenes: unknown;
      try {
        parsedScenes = JSON.parse(text);
      } catch {
        throw new ProductionStudioError(
          400,
          'INVALID_ZIP_SCENES',
          `Invalid JSON in ${entryPath}.`
        );
      }
      if (!Array.isArray(parsedScenes) || parsedScenes.length === 0) {
        throw new ProductionStudioError(
          400,
          'INVALID_ZIP_SCENES',
          `${entryPath} must contain a non-empty array of scenes.`
        );
      }
      explicitScenes = parsedScenes as ProductionScene[];
    } else if (base === 'timeline.json' || entryPath === 'timeline/timeline.json') {
      try {
        const parsedTl = JSON.parse(text);
        if (parsedTl && typeof parsedTl === 'object') {
          explicitTimeline = parsedTl as ProductionTimeline;
        }
      } catch {
        throw new ProductionStudioError(
          400,
          'INVALID_ZIP_TIMELINE',
          `Invalid JSON in ${entryPath}.`
        );
      }
    } else if ((base === 'App.tsx' || base === 'App.jsx' || base === 'MainComposition.tsx') && !reactCode) {
      reactCode = text;
    } else if (ext === '.tsx' || ext === '.jsx') {
      reactComponents.push({
        id: `cmp_${reactComponents.length + 1}`,
        name: base.replace(/\.(tsx|jsx)$/i, ''),
        filePath: entryPath,
        code: text,
        updatedAt: nowIso
      });
    } else if (ext === '.html' && !htmlCode) {
      htmlCode = text;
    } else if (ext === '.css' && !cssCode) {
      cssCode = text;
    } else if ((ext === '.js' || ext === '.ts') && !jsCode) {
      jsCode = text;
    } else if (ext === '.svg') {
      svgGraphics.push({
        id: `svg_${svgGraphics.length + 1}`,
        name: base.replace(/\.svg$/i, ''),
        svgMarkup: text,
        updatedAt: nowIso
      });
    } else if ((ext === '.srt' || ext === '.vtt') && !rawSrt) {
      rawSrt = text;
    }
  }

  if (!reactCode && reactComponents.length > 0) {
    reactCode = reactComponents[0].code;
  }

  const derivedMode: ProductionEntryMode = reactCode
    ? 'react'
    : htmlCode || cssCode || jsCode
    ? 'html'
    : 'scene-json';

  if (
    !reactCode &&
    !htmlCode &&
    !jsCode &&
    !explicitScenes &&
    svgGraphics.length === 0 &&
    !rawSrt &&
    binaryAssets.length === 0
  ) {
    throw new ProductionStudioError(
      400,
      'EMPTY_ZIP_PROJECT',
      'ZIP archive contains no supported code, scenes, SVGs, subtitles, or media assets.'
    );
  }

  const codeValidation = validateProductionCodeBundle({
    entryMode: derivedMode,
    reactCode,
    htmlCode,
    cssCode,
    jsCode,
    svgMarkup: svgGraphics[0]?.svgMarkup,
    scenesJson: explicitScenes ? JSON.stringify(explicitScenes) : undefined,
    reactComponents
  });
  if (!codeValidation.valid) {
    throw new ProductionStudioError(
      400,
      'ZIP_CODE_VALIDATION_FAILED',
      codeValidation.issues.map((i) => `${i.file}${i.line ? `:${i.line}` : ''}: ${i.message}`).join(' | ')
    );
  }

  const extracted = explicitScenes
    ? { scenes: explicitScenes, svgGraphics }
    : extractEditableScenesFromCode({
        entryMode: derivedMode,
        reactCode,
        htmlCode,
        cssCode,
        jsCode,
        svgGraphics,
        compWidth: 1920,
        compHeight: 1080
      });

  const subtitleCues = rawSrt ? parseSrtContent(rawSrt) : [];
  const fallbackName = params.overrideName?.trim() || `Imported ZIP Studio (${new Date().toLocaleDateString()})`;

  let imported = await importProductionProjectFromManifest({
    actor: params.actor,
    overrideName: fallbackName,
    importedVia: 'zip-import',
    rawManifest: {
      name: fallbackName,
      description: 'Imported from code & asset ZIP bundle',
      tags: ['zip-import'],
      sourceCode: {
        entryMode: derivedMode,
        reactCode,
        htmlCode,
        cssCode,
        jsCode
      },
      reactComponents,
      svgGraphics: extracted.svgGraphics,
      scenes: extracted.scenes,
      timeline: explicitTimeline,
      subtitles: subtitleCues.length
        ? {
            enabled: true,
            stylePreset: 'bengali-caption',
            fontFamily: 'Hind Siliguri',
            fontSizePx: 38,
            primaryColor: '#F4F8F5',
            backgroundColor: 'rgba(11, 21, 18, 0.8)',
            position: 'bottom',
            sourceSrt: rawSrt,
            items: subtitleCues
          }
        : undefined
    }
  });

  // Save bundled binary media files safely into project storage
  for (const media of binaryAssets) {
    const mime =
      media.ext === '.png'
        ? 'image/png'
        : media.ext === '.jpg' || media.ext === '.jpeg'
        ? 'image/jpeg'
        : media.ext === '.webp'
        ? 'image/webp'
        : media.ext === '.gif'
        ? 'image/gif'
        : media.ext === '.wav'
        ? 'audio/wav'
        : media.ext === '.mp3'
        ? 'audio/mpeg'
        : media.ext === '.ogg'
        ? 'audio/ogg'
        : media.ext === '.flac'
        ? 'audio/flac'
        : 'audio/mp4';
    const saved = await saveProjectAssetForActor(params.actor, imported.projectId, {
      buffer: media.buffer,
      originalName: media.name,
      mimeType: mime,
      sourceOrigin: 'uploaded'
    });
    imported = saved.project;
  }

  return imported;
}

export function getProductionStudioSettings(actor: CallerActorContext): ProductionStudioUserSettings {
  const paths = getProductionStudioPaths();
  const key = getActorSettingsKey(actor);
  const filePath = resolveSafeChild(paths.settingsDir, `${key}.json`);
  const defaults: ProductionStudioUserSettings = {
    defaultAspectRatio: '16:9',
    defaultFps: 30,
    defaultRenderTarget: 'browser',
    autosaveEnabled: true,
    autosaveIntervalSeconds: 20,
    preferredLanguage: 'bn'
  };
  if (!filePath) return defaults;
  return { ...defaults, ...readJsonSafe<Partial<ProductionStudioUserSettings>>(filePath, {}) };
}

export async function updateProductionStudioSettings(
  actor: CallerActorContext,
  patch: Partial<ProductionStudioUserSettings>
): Promise<ProductionStudioUserSettings> {
  const current = getProductionStudioSettings(actor);
  const next: ProductionStudioUserSettings = {
    defaultAspectRatio:
      patch.defaultAspectRatio === '9:16' ||
      patch.defaultAspectRatio === '1:1' ||
      patch.defaultAspectRatio === '4:5' ||
      patch.defaultAspectRatio === '16:9'
        ? patch.defaultAspectRatio
        : current.defaultAspectRatio,
    defaultFps:
      patch.defaultFps === 24 || patch.defaultFps === 30 || patch.defaultFps === 60
        ? patch.defaultFps
        : current.defaultFps,
    defaultRenderTarget:
      patch.defaultRenderTarget === 'cloud' ||
      patch.defaultRenderTarget === 'android' ||
      patch.defaultRenderTarget === 'computer' ||
      patch.defaultRenderTarget === 'browser'
        ? patch.defaultRenderTarget
        : current.defaultRenderTarget,
    autosaveEnabled:
      typeof patch.autosaveEnabled === 'boolean'
        ? patch.autosaveEnabled
        : current.autosaveEnabled,
    autosaveIntervalSeconds:
      typeof patch.autosaveIntervalSeconds === 'number' &&
      patch.autosaveIntervalSeconds >= 5 &&
      patch.autosaveIntervalSeconds <= 300
        ? Math.round(patch.autosaveIntervalSeconds)
        : current.autosaveIntervalSeconds,
    preferredLanguage:
      patch.preferredLanguage === 'en' ||
      patch.preferredLanguage === 'hi' ||
      patch.preferredLanguage === 'bn'
        ? patch.preferredLanguage
        : current.preferredLanguage
  };

  const paths = getProductionStudioPaths();
  const key = getActorSettingsKey(actor);
  const filePath = resolveSafeChild(paths.settingsDir, `${key}.json`);
  if (filePath) {
    await writeJsonAtomic(filePath, next);
  }
  return next;
}

function sanitizeSvgString(rawSvg: string): string {
  return rawSvg
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<foreignObject[\s\S]*?<\/foreignObject>/gi, '')
    .replace(/<iframe[\s\S]*?<\/iframe>/gi, '')
    .replace(/<object[\s\S]*?<\/object>/gi, '')
    .replace(/<embed[\s\S]*?>/gi, '')
    .replace(/\son[a-z]+\s*=\s*(['"])[\s\S]*?\1/gi, '')
    .replace(/\son[a-z]+\s*=\s*[^\s>]+/gi, '')
    .replace(/javascript:/gi, '');
}

function extractImageDimensions(
  buffer: Buffer,
  ext: string
): { width?: number; height?: number } {
  try {
    if (ext === '.png' && buffer.length >= 24) {
      return {
        width: buffer.readUInt32BE(16),
        height: buffer.readUInt32BE(20)
      };
    }
    if (ext === '.gif' && buffer.length >= 10) {
      return {
        width: buffer.readUInt16LE(6),
        height: buffer.readUInt16LE(8)
      };
    }
    if (ext === '.jpg' && buffer.length > 4) {
      let i = 2;
      while (i + 8 < buffer.length) {
        if (buffer[i] !== 0xff) break;
        const marker = buffer[i + 1];
        const segLen = buffer.readUInt16BE(i + 2);
        if (
          marker === 0xc0 ||
          marker === 0xc1 ||
          marker === 0xc2
        ) {
          if (i + 9 < buffer.length) {
            return {
              height: buffer.readUInt16BE(i + 5),
              width: buffer.readUInt16BE(i + 7)
            };
          }
          break;
        }
        if (segLen < 2) break;
        i += 2 + segLen;
      }
    }
  } catch {
    // Dimensions optional
  }
  return {};
}

interface DetectedAssetInfo {
  kind: ProductionAssetKind;
  ext: string;
  mimeType: string;
  cleanBuffer: Buffer;
  width?: number;
  height?: number;
  durationSec?: number;
}

function detectValidatedImageFormat(
  buffer: Buffer,
  declaredMime: string
): { ext: '.png' | '.jpg' | '.webp' | '.gif' | '.svg'; mimeType: string; cleanBuffer: Buffer } | null {
  if (!buffer || buffer.length < 4 || buffer.length > 10 * 1024 * 1024) {
    return null;
  }
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    return { ext: '.png', mimeType: 'image/png', cleanBuffer: buffer };
  }
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { ext: '.jpg', mimeType: 'image/jpeg', cleanBuffer: buffer };
  }
  const header6 = buffer.subarray(0, 6).toString('ascii');
  if (header6 === 'GIF87a' || header6 === 'GIF89a') {
    return { ext: '.gif', mimeType: 'image/gif', cleanBuffer: buffer };
  }
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { ext: '.webp', mimeType: 'image/webp', cleanBuffer: buffer };
  }
  const textHead = buffer.subarray(0, 512).toString('utf8').trim().toLowerCase();
  if (
    (declaredMime.includes('svg') || textHead.startsWith('<svg') || textHead.includes('<svg')) &&
    textHead.includes('<svg')
  ) {
    const cleanSvg = sanitizeSvgString(buffer.toString('utf8'));
    return {
      ext: '.svg',
      mimeType: 'image/svg+xml',
      cleanBuffer: Buffer.from(cleanSvg, 'utf8')
    };
  }
  return null;
}

function detectValidatedAssetFormat(
  buffer: Buffer,
  declaredMime: string,
  originalName: string
): DetectedAssetInfo | null {
  if (!buffer || buffer.length < 4 || buffer.length > 50 * 1024 * 1024) {
    return null;
  }

  const lowerName = String(originalName || '').toLowerCase();
  const lowerMime = String(declaredMime || '').toLowerCase();

  // 1. Image or SVG
  const img = detectValidatedImageFormat(buffer, lowerMime);
  if (img) {
    const dims = extractImageDimensions(img.cleanBuffer, img.ext);
    return {
      kind: img.ext === '.svg' ? 'svg' : 'image',
      ext: img.ext,
      mimeType: img.mimeType,
      cleanBuffer: img.cleanBuffer,
      width: dims.width,
      height: dims.height
    };
  }

  // 2. Audio (WAV, MP3, OGG, FLAC, AAC, M4A)
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WAVE'
  ) {
    return {
      kind: 'audio',
      ext: '.wav',
      mimeType: 'audio/wav',
      cleanBuffer: buffer,
      durationSec: extractWavDurationSeconds(buffer)
    };
  }
  if (
    buffer.subarray(0, 3).toString('ascii') === 'ID3' ||
    (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0)
  ) {
    // Distinguish ADTS AAC vs MP3 by declared extension/mime if needed
    if (lowerName.endsWith('.aac') || lowerMime.includes('aac')) {
      return { kind: 'audio', ext: '.aac', mimeType: 'audio/aac', cleanBuffer: buffer };
    }
    return { kind: 'audio', ext: '.mp3', mimeType: 'audio/mpeg', cleanBuffer: buffer };
  }
  if (buffer.subarray(0, 4).toString('ascii') === 'OggS') {
    return { kind: 'audio', ext: '.ogg', mimeType: 'audio/ogg', cleanBuffer: buffer };
  }
  if (buffer.subarray(0, 4).toString('ascii') === 'fLaC') {
    return { kind: 'audio', ext: '.flac', mimeType: 'audio/flac', cleanBuffer: buffer };
  }

  // 3. Video (WebM EBML, MP4/MOV/M4A ftyp)
  if (
    buffer[0] === 0x1a &&
    buffer[1] === 0x45 &&
    buffer[2] === 0xdf &&
    buffer[3] === 0xa3
  ) {
    return { kind: 'video', ext: '.webm', mimeType: 'video/webm', cleanBuffer: buffer };
  }
  if (buffer.length >= 12 && buffer.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brand = buffer.subarray(8, 12).toString('ascii');
    if (brand === 'M4A ' || lowerName.endsWith('.m4a') || lowerMime.startsWith('audio/')) {
      return { kind: 'audio', ext: '.m4a', mimeType: 'audio/mp4', cleanBuffer: buffer };
    }
    if (brand === 'qt  ' || lowerName.endsWith('.mov')) {
      return { kind: 'video', ext: '.mov', mimeType: 'video/quicktime', cleanBuffer: buffer };
    }
    return { kind: 'video', ext: '.mp4', mimeType: 'video/mp4', cleanBuffer: buffer };
  }

  // 4. Font (WOFF2, WOFF, TTF, OTF)
  const magic4 = buffer.subarray(0, 4).toString('ascii');
  if (magic4 === 'wOF2') {
    return { kind: 'font', ext: '.woff2', mimeType: 'font/woff2', cleanBuffer: buffer };
  }
  if (magic4 === 'wOFF') {
    return { kind: 'font', ext: '.woff', mimeType: 'font/woff', cleanBuffer: buffer };
  }
  if (
    (buffer[0] === 0x00 && buffer[1] === 0x01 && buffer[2] === 0x00 && buffer[3] === 0x00) ||
    magic4 === 'true'
  ) {
    return { kind: 'font', ext: '.ttf', mimeType: 'font/ttf', cleanBuffer: buffer };
  }
  if (magic4 === 'OTTO') {
    return { kind: 'font', ext: '.otf', mimeType: 'font/otf', cleanBuffer: buffer };
  }

  // 5. Subtitle (.srt, .vtt)
  if (
    lowerName.endsWith('.srt') ||
    lowerName.endsWith('.vtt') ||
    lowerMime.includes('subrip') ||
    lowerMime.includes('vtt')
  ) {
    // Ensure it is valid UTF-8 text without NUL bytes and contains valid subtitle structure or lines
    if (buffer.includes(0x00)) return null;
    const rawText = buffer.toString('utf8');
    const cues = parseSrtContent(rawText);
    if (cues.length === 0 && !rawText.includes('-->')) {
      return null;
    }
    const cleanText = rawText.replace(/<script[\s\S]*?<\/script>/gi, '');
    const ext = lowerName.endsWith('.vtt') ? '.vtt' : '.srt';
    return {
      kind: 'subtitle',
      ext,
      mimeType: ext === '.vtt' ? 'text/vtt' : 'application/x-subrip',
      cleanBuffer: Buffer.from(cleanText, 'utf8')
    };
  }

  return null;
}

function getAllProjectAssetsFlat(project: ProductionProject): ProductionAssetRef[] {
  return [
    ...project.images,
    ...project.videoAssets,
    ...project.audioAssets,
    ...(project.fontAssets || []),
    ...(project.subtitleAssets || [])
  ];
}

function setAssetInProjectArrays(
  project: ProductionProject,
  asset: ProductionAssetRef
): ProductionProject {
  const replaceOrPrepend = (arr: ProductionAssetRef[], limit: number) =>
    arr.some((a) => a.assetId === asset.assetId)
      ? arr.map((a) => (a.assetId === asset.assetId ? asset : a))
      : [asset, ...arr].slice(0, limit);

  const removeFrom = (arr: ProductionAssetRef[]) =>
    arr.filter((a) => a.assetId !== asset.assetId);

  let images = removeFrom(project.images);
  let videoAssets = removeFrom(project.videoAssets);
  let audioAssets = removeFrom(project.audioAssets);
  let fontAssets = removeFrom(project.fontAssets || []);
  let subtitleAssets = removeFrom(project.subtitleAssets || []);

  if (asset.kind === 'image' || asset.kind === 'svg') {
    images = replaceOrPrepend(project.images, 200);
  } else if (asset.kind === 'video') {
    videoAssets = replaceOrPrepend(project.videoAssets, 100);
  } else if (asset.kind === 'audio') {
    audioAssets = replaceOrPrepend(project.audioAssets, 100);
  } else if (asset.kind === 'font') {
    fontAssets = replaceOrPrepend(project.fontAssets || [], 60);
  } else if (asset.kind === 'subtitle') {
    subtitleAssets = replaceOrPrepend(project.subtitleAssets || [], 60);
  }

  return {
    ...project,
    images,
    videoAssets,
    audioAssets,
    fontAssets,
    subtitleAssets
  };
}

export function listProjectAssetsForActor(
  actor: CallerActorContext,
  projectId: string
): {
  projectId: string;
  preferredStorageProvider: ProductionStorageProviderId;
  assets: ProductionAssetRef[];
  svgGraphics: ProductionSvgGraphic[];
  fonts: ProductionFontSpec[];
} {
  const project = getProductionProjectForActor(actor, projectId);
  return {
    projectId: project.projectId,
    preferredStorageProvider: project.preferredStorageProvider || 'local-fs',
    assets: getAllProjectAssetsFlat(project),
    svgGraphics: project.svgGraphics,
    fonts: project.fonts
  };
}

export async function saveProjectAssetForActor(
  actor: CallerActorContext,
  projectId: string,
  params: {
    buffer: Buffer;
    originalName: string;
    mimeType: string;
    replaceAssetId?: string;
    sourceOrigin?: ProductionAssetRef['sourceOrigin'];
    durationSec?: number;
    voicelabJobId?: string;
    voicelabVoiceName?: string;
    storageProviderId?: ProductionStorageProviderId;
  }
): Promise<{
  project: ProductionProject;
  asset: ProductionAssetRef;
  dataUri?: string;
  duplicateOf: { assetId: string; name: string; kind: ProductionAssetKind } | null;
}> {
  const detected = detectValidatedAssetFormat(
    params.buffer,
    String(params.mimeType || ''),
    String(params.originalName || '')
  );
  if (!detected) {
    throw new ProductionStudioError(
      400,
      'INVALID_ASSET_FORMAT',
      'Unsupported or invalid file format. Supported: PNG/JPG/WEBP/GIF/SVG, MP4/WEBM/MOV, WAV/MP3/OGG/M4A/FLAC, WOFF2/WOFF/TTF/OTF, SRT/VTT.'
    );
  }

  return enqueueStoreMutation(async () => {
    const existing = getProductionProjectForActor(actor, projectId);
    const activeProviderId =
      params.storageProviderId || existing.preferredStorageProvider || 'local-fs';

    let adapter;
    try {
      adapter = resolveStorageAdapter(activeProviderId);
    } catch (err) {
      if (err instanceof StorageAdapterUnavailableError) {
        throw new ProductionStudioError(err.statusCode, err.code, err.message);
      }
      throw err;
    }

    const sha256 = crypto.createHash('sha256').update(detected.cleanBuffer).digest('hex');
    const existingAll = getAllProjectAssetsFlat(existing);
    const dupMatch = existingAll.find(
      (a) => a.sha256 === sha256 && a.assetId !== params.replaceAssetId
    );
    const duplicateOf = dupMatch
      ? { assetId: dupMatch.assetId, name: dupMatch.name, kind: dupMatch.kind }
      : null;

    const prefix =
      detected.kind === 'audio'
        ? 'aud'
        : detected.kind === 'video'
        ? 'vid'
        : detected.kind === 'font'
        ? 'fnt'
        : detected.kind === 'subtitle'
        ? 'sub'
        : 'img';

    const targetAssetId =
      params.replaceAssetId && SAFE_ID_REGEX.test(params.replaceAssetId)
        ? params.replaceAssetId
        : `${prefix}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;

    const storageFilename = `${targetAssetId}${detected.ext}`;

    // Clean old file if replacing with a different extension
    const prevAsset = existingAll.find((a) => a.assetId === targetAssetId);
    if (prevAsset?.storagePath && prevAsset.storagePath !== storageFilename) {
      await getStorageAdapterForRead(prevAsset.storageProvider || 'local-fs')
        .deleteAsset(existing.projectId, prevAsset.storagePath)
        .catch(() => {});
    }

    const { storageKey } = await adapter.writeAsset(
      existing.projectId,
      storageFilename,
      detected.cleanBuffer
    );

    const safeName =
      path
        .basename(String(params.originalName || 'asset').trim())
        .replace(/[^a-zA-Z0-9._\-\u0980-\u09FF\u0900-\u097F ]+/g, '_')
        .slice(0, 90) || storageFilename;

    const nowIso = new Date().toISOString();
    const asset: ProductionAssetRef = {
      assetId: targetAssetId,
      kind: detected.kind,
      name: safeName,
      mimeType: detected.mimeType,
      sizeBytes: detected.cleanBuffer.length,
      width: detected.width,
      height: detected.height,
      durationSec: params.durationSec ?? detected.durationSec,
      sha256,
      storageProvider: adapter.id,
      ownerUid: existing.ownerUid,
      ownerSessionId: existing.ownerSessionId,
      voicelabJobId: params.voicelabJobId,
      voicelabVoiceName: params.voicelabVoiceName,
      sourceOrigin: params.sourceOrigin || 'uploaded',
      storagePath: storageKey,
      createdAt: prevAsset?.createdAt || nowIso,
      updatedAt: nowIso
    };

    let nextProject = setAssetInProjectArrays(existing, asset);

    // Auto-register custom font in project.fonts
    if (detected.kind === 'font') {
      const cleanFamily = safeName.replace(/\.(woff2|woff|ttf|otf)$/i, '').slice(0, 48) || targetAssetId;
      const fontSpec: ProductionFontSpec = {
        id: targetAssetId,
        family: cleanFamily,
        source: 'custom',
        weights: [400, 700],
        url: `/api/production-studio/projects/${existing.projectId}/assets/${targetAssetId}`
      };
      nextProject = {
        ...nextProject,
        fonts: [fontSpec, ...nextProject.fonts.filter((f) => f.id !== targetAssetId)].slice(0, 40)
      };
    }

    // Auto-parse SRT if uploaded as subtitle asset
    if (detected.kind === 'subtitle') {
      const srtRaw = detected.cleanBuffer.toString('utf8');
      const parsedCues = parseSrtContent(srtRaw);
      if (parsedCues.length > 0) {
        nextProject = {
          ...nextProject,
          subtitles: {
            ...nextProject.subtitles,
            enabled: true,
            sourceSrt: srtRaw,
            items: parsedCues
          }
        };
      }
    }

    // Update any scene layers referencing replaced assetId with updated name if replaced
    if (prevAsset) {
      nextProject = {
        ...nextProject,
        scenes: nextProject.scenes.map((sc) => ({
          ...sc,
          layers: sc.layers.map((ly) => {
            if (String(ly.props?.assetId || '') !== targetAssetId) return ly;
            return {
              ...ly,
              props: {
                ...ly.props,
                assetName: asset.name,
                mimeType: asset.mimeType
              }
            };
          })
        })),
        updatedAt: nowIso
      };
    } else {
      nextProject = { ...nextProject, updatedAt: nowIso };
    }

    const projFilePath = getProjectFilePath(existing.projectId)!;
    await writeJsonAtomic(projFilePath, nextProject);
    await upsertIndexRecord(nextProject);

    const dataUri =
      detected.cleanBuffer.length <= 6 * 1024 * 1024 &&
      (detected.kind === 'image' || detected.kind === 'svg' || detected.kind === 'audio')
        ? `data:${detected.mimeType};base64,${detected.cleanBuffer.toString('base64')}`
        : undefined;

    return { project: nextProject, asset, dataUri, duplicateOf };
  });
}

export async function saveProjectImageAsset(
  actor: CallerActorContext,
  projectId: string,
  params: {
    buffer: Buffer;
    originalName: string;
    mimeType: string;
    replaceAssetId?: string;
  }
): Promise<{ project: ProductionProject; asset: ProductionAssetRef; dataUri: string }> {
  const detected = detectValidatedImageFormat(params.buffer, String(params.mimeType || ''));
  if (!detected) {
    throw new ProductionStudioError(
      400,
      'INVALID_IMAGE_ASSET',
      'Only valid PNG, JPG, WEBP, GIF, or SVG images under 10 MB are supported.'
    );
  }
  const saved = await saveProjectAssetForActor(actor, projectId, {
    ...params,
    sourceOrigin: 'uploaded'
  });
  return {
    project: saved.project,
    asset: saved.asset,
    dataUri:
      saved.dataUri ||
      `data:${detected.mimeType};base64,${detected.cleanBuffer.toString('base64')}`
  };
}

export async function renameProjectAssetForActor(
  actor: CallerActorContext,
  projectId: string,
  assetId: string,
  rawName: string
): Promise<{ project: ProductionProject; asset: ProductionAssetRef }> {
  if (!SAFE_ID_REGEX.test(assetId)) {
    throw new ProductionStudioError(400, 'INVALID_ASSET_ID', 'Invalid asset identifier.');
  }
  const cleanName = path
    .basename(String(rawName || '').trim())
    .replace(/[^a-zA-Z0-9._\-\u0980-\u09FF\u0900-\u097F ]+/g, '_')
    .slice(0, 90);
  if (!cleanName) {
    throw new ProductionStudioError(400, 'INVALID_ASSET_NAME', 'Asset name cannot be empty.');
  }

  return enqueueStoreMutation(async () => {
    const existing = getProductionProjectForActor(actor, projectId);
    const all = getAllProjectAssetsFlat(existing);
    const target = all.find((a) => a.assetId === assetId);
    if (!target) {
      throw new ProductionStudioError(404, 'ASSET_NOT_FOUND', 'Asset not found in project.');
    }
    const updated: ProductionAssetRef = {
      ...target,
      name: cleanName,
      updatedAt: new Date().toISOString()
    };
    const nextProject = {
      ...setAssetInProjectArrays(existing, updated),
      updatedAt: new Date().toISOString()
    };
    const projFilePath = getProjectFilePath(existing.projectId)!;
    await writeJsonAtomic(projFilePath, nextProject);
    await upsertIndexRecord(nextProject);
    return { project: nextProject, asset: updated };
  });
}

export async function deleteProjectAssetForActor(
  actor: CallerActorContext,
  projectId: string,
  assetId: string
): Promise<{ project: ProductionProject; deletedAssetId: string }> {
  if (!SAFE_ID_REGEX.test(assetId)) {
    throw new ProductionStudioError(400, 'INVALID_ASSET_ID', 'Invalid asset identifier.');
  }
  return enqueueStoreMutation(async () => {
    const existing = getProductionProjectForActor(actor, projectId);
    const all = getAllProjectAssetsFlat(existing);
    const target = all.find((a) => a.assetId === assetId);
    if (!target) {
      throw new ProductionStudioError(404, 'ASSET_NOT_FOUND', 'Asset not found in project.');
    }

    if (target.storagePath) {
      await getStorageAdapterForRead(target.storageProvider || 'local-fs')
        .deleteAsset(existing.projectId, target.storagePath)
        .catch(() => {});
    }

    const filterOut = (arr: ProductionAssetRef[]) => arr.filter((a) => a.assetId !== assetId);
    const nextProject: ProductionProject = {
      ...existing,
      images: filterOut(existing.images),
      videoAssets: filterOut(existing.videoAssets),
      audioAssets: filterOut(existing.audioAssets),
      fontAssets: filterOut(existing.fontAssets || []),
      subtitleAssets: filterOut(existing.subtitleAssets || []),
      fonts: existing.fonts.filter((f) => f.id !== assetId),
      timeline: {
        ...existing.timeline,
        tracks: existing.timeline.tracks.map((tr) => ({
          ...tr,
          clips: tr.clips.filter((cl) => cl.assetId !== assetId)
        }))
      },
      updatedAt: new Date().toISOString()
    };

    const projFilePath = getProjectFilePath(existing.projectId)!;
    await writeJsonAtomic(projFilePath, nextProject);
    await upsertIndexRecord(nextProject);
    return { project: nextProject, deletedAssetId: assetId };
  });
}

export async function importVoiceLabTtsAudioIntoProject(
  actor: CallerActorContext,
  projectId: string,
  params: {
    sourceId: string;
    sourceType: 'voicelab-tts' | 'external-voice-studio';
    addToTimeline?: boolean;
    addToSceneId?: string;
  }
): Promise<{
  project: ProductionProject;
  asset: ProductionAssetRef;
  duplicateOf: { assetId: string; name: string; kind: ProductionAssetKind } | null;
}> {
  // Verify caller owns target project first
  getProductionProjectForActor(actor, projectId);

  let resolved;
  try {
    resolved = await resolveOwnedVoiceLabAudioBuffer(actor, {
      sourceId: params.sourceId,
      sourceType: params.sourceType
    });
  } catch (err) {
    if (err instanceof VoiceLabAdapterError) {
      throw new ProductionStudioError(err.statusCode, err.code, err.message);
    }
    throw err;
  }

  const cleanTitle =
    resolved.title
      .replace(/[^a-zA-Z0-9._\-\u0980-\u09FF\u0900-\u097F ]+/g, '_')
      .trim()
      .slice(0, 48) || resolved.voiceName;
  const filename = `${cleanTitle}_${params.sourceId}${resolved.ext}`;

  const saved = await saveProjectAssetForActor(actor, projectId, {
    buffer: resolved.buffer,
    originalName: filename,
    mimeType: resolved.mimeType,
    sourceOrigin: params.sourceType,
    durationSec: resolved.durationSec,
    voicelabJobId: params.sourceId,
    voicelabVoiceName: `${resolved.voiceName} (${resolved.engineLabel})`
  });

  if (!params.addToTimeline && !params.addToSceneId) {
    return {
      project: saved.project,
      asset: saved.asset,
      duplicateOf: saved.duplicateOf
    };
  }

  return enqueueStoreMutation(async () => {
    const current = getProductionProjectForActor(actor, projectId);
    const durMs = Math.max(1000, Math.round((saved.asset.durationSec || 4) * 1000));
    let nextTimeline = current.timeline;

    if (params.addToTimeline) {
      const audioTrackIdx = nextTimeline.tracks.findIndex((t) => t.kind === 'audio');
      const newClip = {
        clipId: `clip_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
        assetId: saved.asset.assetId,
        label: `${resolved.voiceName}: ${resolved.title.slice(0, 28)}`,
        startMs: 0,
        durationMs: durMs,
        trimStartMs: 0,
        trimEndMs: durMs,
        volume: 1,
        muted: false
      };
      if (audioTrackIdx >= 0) {
        const tracks = [...nextTimeline.tracks];
        tracks[audioTrackIdx] = {
          ...tracks[audioTrackIdx],
          clips: [...tracks[audioTrackIdx].clips, newClip]
        };
        nextTimeline = { ...nextTimeline, tracks };
      } else {
        nextTimeline = {
          ...nextTimeline,
          tracks: [
            ...nextTimeline.tracks,
            {
              trackId: `track_audio_${Date.now().toString(36)}`,
              name: 'VoiceLab TTS Audio',
              kind: 'audio',
              muted: false,
              locked: false,
              clips: [newClip]
            }
          ]
        };
      }
    }

    let nextScenes = current.scenes;
    if (params.addToSceneId) {
      nextScenes = current.scenes.map((sc) => {
        if (sc.sceneId !== params.addToSceneId) return sc;
        const maxZ = sc.layers.reduce((m, l) => Math.max(m, l.zIndex || 0), 0);
        return {
          ...sc,
          layers: [
            ...sc.layers,
            {
              layerId: `layer_aud_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
              type: 'audio',
              name: saved.asset.name,
              visible: true,
              locked: false,
              x: 80,
              y: Math.max(80, current.renderConfig.height - 200),
              width: 480,
              height: 110,
              rotationDeg: 0,
              opacity: 1,
              zIndex: maxZ + 1,
              startMs: 0,
              endMs: Math.min(sc.durationMs || durMs, durMs),
              props: {
                assetId: saved.asset.assetId,
                assetName: saved.asset.name,
                volume: 1,
                trimStartMs: 0,
                trimEndMs: durMs,
                voicelabVoiceName: saved.asset.voicelabVoiceName || ''
              }
            }
          ]
        };
      });
    }

    const updated: ProductionProject = {
      ...current,
      timeline: nextTimeline,
      scenes: nextScenes,
      updatedAt: new Date().toISOString()
    };
    await writeJsonAtomic(getProjectFilePath(projectId)!, updated);
    await upsertIndexRecord(updated);
    return {
      project: updated,
      asset: saved.asset,
      duplicateOf: saved.duplicateOf
    };
  });
}

export async function importSrtIntoProjectForActor(
  actor: CallerActorContext,
  projectId: string,
  params: {
    rawSrt: string;
    filename?: string;
    createTextLayersInSceneId?: string;
  }
): Promise<{
  project: ProductionProject;
  asset: ProductionAssetRef;
  cuesCount: number;
  createdLayersCount: number;
}> {
  const raw = String(params.rawSrt || '');
  const cues = parseSrtContent(raw);
  if (cues.length === 0) {
    throw new ProductionStudioError(
      400,
      'INVALID_SRT_CONTENT',
      'No valid subtitle cues found in SRT/VTT content.'
    );
  }

  const saved = await saveProjectAssetForActor(actor, projectId, {
    buffer: Buffer.from(raw, 'utf8'),
    originalName: params.filename || `subtitles_${Date.now()}.srt`,
    mimeType: 'application/x-subrip',
    sourceOrigin: 'uploaded'
  });

  if (!params.createTextLayersInSceneId) {
    return {
      project: saved.project,
      asset: saved.asset,
      cuesCount: cues.length,
      createdLayersCount: 0
    };
  }

  return enqueueStoreMutation(async () => {
    const current = getProductionProjectForActor(actor, projectId);
    let sceneOffsetMs = 0;
    let createdCount = 0;
    const nextScenes = current.scenes.map((sc) => {
      const scStart = sceneOffsetMs;
      const scDur = Math.max(500, sc.durationMs || 4000);
      sceneOffsetMs += scDur;
      if (sc.sceneId !== params.createTextLayersInSceneId) return sc;

      const generated = createSubtitleTextLayersFromCues({
        cues,
        subtitleConfig: current.subtitles,
        sceneStartGlobalMs: scStart,
        sceneDurationMs: scDur,
        existingLayers: sc.layers,
        compWidth: current.renderConfig.width || 1920,
        compHeight: current.renderConfig.height || 1080
      });
      createdCount = generated.length;
      return {
        ...sc,
        layers: [...sc.layers, ...generated]
      };
    });

    const updated: ProductionProject = {
      ...current,
      scenes: nextScenes,
      updatedAt: new Date().toISOString()
    };
    await writeJsonAtomic(getProjectFilePath(projectId)!, updated);
    await upsertIndexRecord(updated);
    return {
      project: updated,
      asset: saved.asset,
      cuesCount: cues.length,
      createdLayersCount: createdCount
    };
  });
}

export async function setProjectStorageProviderForActor(
  actor: CallerActorContext,
  projectId: string,
  providerId: ProductionStorageProviderId
): Promise<ProductionProject> {
  try {
    resolveStorageAdapter(providerId);
  } catch (err) {
    if (err instanceof StorageAdapterUnavailableError) {
      throw new ProductionStudioError(err.statusCode, err.code, err.message);
    }
    throw err;
  }

  return updateProductionProject(actor, projectId, {
    preferredStorageProvider: providerId
  });
}

export async function readProjectAssetForActor(
  actor: CallerActorContext,
  projectId: string,
  assetId: string
): Promise<{ buffer: Buffer; mimeType: string; filename: string }> {
  if (!SAFE_ID_REGEX.test(assetId)) {
    throw new ProductionStudioError(400, 'INVALID_ASSET_ID', 'Invalid asset identifier.');
  }
  const project = getProductionProjectForActor(actor, projectId);
  const allAssets = getAllProjectAssetsFlat(project);
  const asset = allAssets.find((a) => a.assetId === assetId);
  if (!asset || !asset.storagePath) {
    throw new ProductionStudioError(404, 'ASSET_NOT_FOUND', 'Asset not found in this project.');
  }
  try {
    const adapter = getStorageAdapterForRead(asset.storageProvider || 'local-fs');
    const buffer = await adapter.readAsset(project.projectId, asset.storagePath);
    return {
      buffer,
      mimeType: asset.mimeType || 'application/octet-stream',
      filename: asset.name || path.basename(asset.storagePath)
    };
  } catch (err) {
    if (err instanceof StorageAdapterUnavailableError) {
      throw new ProductionStudioError(err.statusCode, err.code, err.message);
    }
    throw new ProductionStudioError(404, 'ASSET_FILE_MISSING', 'Asset file not found in storage.');
  }
}

// ============================================================================
// PHASE 5: AI Bridge Interpreter, Safe Code Validation, Scene/Layer Patching & Revision Workflow
// ============================================================================

const MAX_REVISIONS_PER_PROJECT = 25;

function getProjectRevisionsFilePath(projectId: string): string | null {
  if (!SAFE_ID_REGEX.test(projectId)) return null;
  const paths = getProductionStudioPaths();
  return resolveSafeChild(paths.revisionsDir, `${projectId}.json`);
}

function readRevisionsListSafe(projectId: string): ProductionAiRevision[] {
  const filePath = getProjectRevisionsFilePath(projectId);
  if (!filePath) return [];
  const list = readJsonSafe<ProductionAiRevision[]>(filePath, []);
  return Array.isArray(list) ? list : [];
}

export function validateProjectCodeForActor(
  actor: CallerActorContext,
  projectId: string,
  overrideBody?: {
    entryMode?: ProductionEntryMode;
    reactCode?: string;
    htmlCode?: string;
    cssCode?: string;
    jsCode?: string;
    svgMarkup?: string;
    scenesJson?: string;
  }
): ProductionCodeValidationReport {
  const project = getProductionProjectForActor(actor, projectId);
  const body = overrideBody || {};
  return validateProductionCodeBundle({
    entryMode: body.entryMode || project.sourceCode.entryMode,
    reactCode: body.reactCode !== undefined ? body.reactCode : project.sourceCode.reactCode,
    htmlCode: body.htmlCode !== undefined ? body.htmlCode : project.sourceCode.htmlCode,
    cssCode: body.cssCode !== undefined ? body.cssCode : project.sourceCode.cssCode,
    jsCode: body.jsCode !== undefined ? body.jsCode : project.sourceCode.jsCode,
    svgMarkup:
      body.svgMarkup !== undefined ? body.svgMarkup : project.svgGraphics[0]?.svgMarkup || '',
    scenesJson:
      body.scenesJson !== undefined ? body.scenesJson : JSON.stringify(project.scenes),
    reactComponents: project.reactComponents
  });
}

export function interpretAiBundleForActor(
  actor: CallerActorContext,
  input: ProductionInterpreterInput & { providerId?: ProductionAiProviderId }
): ProductionInterpretedResult {
  if (!actor.uid && !actor.sessionId) {
    throw new ProductionStudioError(401, 'UNAUTHORIZED', 'Valid session required for AI Bridge.');
  }
  const adapter = resolveAiProviderAdapter(input.providerId);
  return adapter.interpretPayload(input);
}

export async function importAiProjectForActor(
  actor: CallerActorContext,
  input: ProductionInterpreterInput & { providerId?: ProductionAiProviderId }
): Promise<{ project: ProductionProject; interpreted: ProductionInterpretedResult }> {
  if (!actor.uid && !actor.sessionId) {
    throw new ProductionStudioError(401, 'UNAUTHORIZED', 'Valid session required to import AI project.');
  }
  const adapter = resolveAiProviderAdapter(input.providerId);
  const interpreted = adapter.interpretPayload(input);
  if (!interpreted.valid || !interpreted.projectPayload) {
    throw new ProductionStudioError(
      400,
      'AI_INTERPRET_FAILED',
      interpreted.errors.join(' | ') || 'AI Bridge could not interpret input into a valid project.'
    );
  }

  const project = await importProductionProjectFromManifest({
    actor,
    rawManifest: interpreted.projectPayload,
    overrideName: input.name?.trim() || interpreted.projectPayload.name,
    importedVia: 'ai-bridge'
  });

  return { project, interpreted };
}

export async function importOrUpdateSceneForActor(
  actor: CallerActorContext,
  projectId: string,
  params: {
    scene: Partial<ProductionScene>;
    replaceSceneId?: string;
    createVersionSnapshot?: boolean;
    versionMessage?: string;
  }
): Promise<ProductionProject> {
  return enqueueStoreMutation(async () => {
    const existing = getProductionProjectForActor(actor, projectId);
    const sc = params.scene;
    if (!sc || typeof sc !== 'object') {
      throw new ProductionStudioError(400, 'INVALID_SCENE_PAYLOAD', 'Valid scene object is required.');
    }
    const targetId = String(params.replaceSceneId || sc.sceneId || '').trim();
    if (!targetId) {
      throw new ProductionStudioError(400, 'SCENE_ID_REQUIRED', 'Scene requires a valid sceneId.');
    }
    if (sc.layers !== undefined && !Array.isArray(sc.layers)) {
      throw new ProductionStudioError(400, 'INVALID_SCENE_LAYERS', 'Scene layers must be an array.');
    }

    const patch: ProductionAiRevisionPatch = {
      mode: 'scene-patch',
      targetSceneId: targetId,
      scenePatch: {
        ...sc,
        sceneId: targetId
      }
    };
    const nextProject = applyRevisionPatchToProject(existing, patch);

    if (params.createVersionSnapshot) {
      const nextVerNum = (existing.currentVersionNumber || 1) + 1;
      const snapSummary = await saveVersionSnapshotFile(
        nextProject,
        nextVerNum,
        params.versionMessage || `Scene "${targetId}" updated`,
        actor.email
      );
      nextProject.versions = [snapSummary, ...existing.versions].slice(0, MAX_VERSIONS_PER_PROJECT);
      nextProject.currentVersionNumber = nextVerNum;
    }

    await writeJsonAtomic(getProjectFilePath(projectId)!, nextProject);
    await upsertIndexRecord(nextProject);
    return nextProject;
  });
}

export async function patchProjectLayerForActor(
  actor: CallerActorContext,
  projectId: string,
  sceneId: string,
  layerId: string,
  layerPatch: Partial<ProductionLayer> & { props?: Record<string, string | number | boolean | null> }
): Promise<ProductionProject> {
  return enqueueStoreMutation(async () => {
    const existing = getProductionProjectForActor(actor, projectId);
    const targetScene = existing.scenes.find((s) => s.sceneId === sceneId);
    if (!targetScene) {
      throw new ProductionStudioError(404, 'SCENE_NOT_FOUND', `Scene "${sceneId}" not found.`);
    }
    const targetLayer = targetScene.layers.find((l) => l.layerId === layerId);
    if (!targetLayer) {
      throw new ProductionStudioError(404, 'LAYER_NOT_FOUND', `Layer "${layerId}" not found in scene.`);
    }

    const nextProject = applyRevisionPatchToProject(existing, {
      mode: 'layer-patch',
      targetSceneId: sceneId,
      targetLayerId: layerId,
      layerPatch
    });

    await writeJsonAtomic(getProjectFilePath(projectId)!, nextProject);
    await upsertIndexRecord(nextProject);
    return nextProject;
  });
}

export function listProjectRevisionsForActor(
  actor: CallerActorContext,
  projectId: string
): ProductionAiRevision[] {
  getProductionProjectForActor(actor, projectId);
  return readRevisionsListSafe(projectId);
}

export async function createProjectRevisionProposalForActor(
  actor: CallerActorContext,
  projectId: string,
  params: {
    sourceLabel?: string;
    providerId?: ProductionAiProviderId;
    patch: ProductionAiRevisionPatch;
  }
): Promise<ProductionAiRevision> {
  return enqueueStoreMutation(async () => {
    const existing = getProductionProjectForActor(actor, projectId);
    if (!params.patch || typeof params.patch !== 'object' || !params.patch.mode) {
      throw new ProductionStudioError(
        400,
        'INVALID_REVISION_PATCH',
        'Revision patch must include a valid "mode".'
      );
    }

    const preview = buildRevisionProposalDiff(existing, params.patch);
    if (!preview.valid) {
      throw new ProductionStudioError(
        400,
        'REVISION_VALIDATION_FAILED',
        preview.errors.join(' | ') || 'Invalid AI revision patch.'
      );
    }

    const adapter = resolveAiProviderAdapter(params.providerId);
    const revision: ProductionAiRevision = {
      revisionId: `rev_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
      projectId: existing.projectId,
      createdAt: new Date().toISOString(),
      sourceLabel: String(params.sourceLabel || `${adapter.label} Revision`).slice(0, 120),
      providerId: adapter.id,
      providerLabel: adapter.label,
      mode: params.patch.mode,
      status: 'pending',
      summary: preview.summary,
      diffEntries: preview.diffEntries,
      warnings: preview.warnings,
      patch: params.patch
    };

    const revPath = getProjectRevisionsFilePath(existing.projectId)!;
    const prevList = readRevisionsListSafe(existing.projectId);
    const nextList = [revision, ...prevList].slice(0, MAX_REVISIONS_PER_PROJECT);
    await writeJsonAtomic(revPath, nextList);
    return revision;
  });
}

export async function acceptProjectRevisionForActor(
  actor: CallerActorContext,
  projectId: string,
  revisionId: string
): Promise<{ project: ProductionProject; revision: ProductionAiRevision }> {
  if (!SAFE_ID_REGEX.test(revisionId)) {
    throw new ProductionStudioError(400, 'INVALID_REVISION_ID', 'Invalid revision identifier.');
  }
  return enqueueStoreMutation(async () => {
    const existing = getProductionProjectForActor(actor, projectId);
    const revPath = getProjectRevisionsFilePath(existing.projectId)!;
    const list = readRevisionsListSafe(existing.projectId);
    const idx = list.findIndex((r) => r.revisionId === revisionId);
    if (idx === -1) {
      throw new ProductionStudioError(404, 'REVISION_NOT_FOUND', 'Revision proposal not found.');
    }
    const targetRev = list[idx];
    if (targetRev.status !== 'pending') {
      throw new ProductionStudioError(
        409,
        'REVISION_ALREADY_RESOLVED',
        `Revision has already been ${targetRev.status}.`
      );
    }

    const preview = buildRevisionProposalDiff(existing, targetRev.patch);
    if (!preview.valid) {
      throw new ProductionStudioError(400, 'REVISION_VALIDATION_FAILED', preview.errors.join(' | '));
    }

    // 1. Save automatic rollback backup snapshot of pre-revision state
    const backupVerNum = (existing.currentVersionNumber || 1) + 1;
    const backupSnap = await saveVersionSnapshotFile(
      existing,
      backupVerNum,
      `Auto-backup before AI revision (${targetRev.sourceLabel})`,
      actor.email
    );

    // 2. Apply targeted patch & save post-revision snapshot
    const patched = applyRevisionPatchToProject(existing, targetRev.patch);
    const appliedVerNum = backupVerNum + 1;
    const appliedSnap = await saveVersionSnapshotFile(
      patched,
      appliedVerNum,
      `Applied AI revision: ${targetRev.sourceLabel}`,
      actor.email
    );

    patched.versions = [appliedSnap, backupSnap, ...existing.versions].slice(
      0,
      MAX_VERSIONS_PER_PROJECT
    );
    patched.currentVersionNumber = appliedVerNum;

    const resolvedRevision: ProductionAiRevision = {
      ...targetRev,
      status: 'accepted',
      preApplyVersionNumber: backupVerNum,
      appliedVersionNumber: appliedVerNum,
      resolvedAt: new Date().toISOString()
    };

    const nextList = [...list];
    nextList[idx] = resolvedRevision;

    await writeJsonAtomic(getProjectFilePath(projectId)!, patched);
    await writeJsonAtomic(revPath, nextList);
    await upsertIndexRecord(patched, actor);

    return { project: patched, revision: resolvedRevision };
  });
}

export async function rejectProjectRevisionForActor(
  actor: CallerActorContext,
  projectId: string,
  revisionId: string
): Promise<{ project: ProductionProject; revision: ProductionAiRevision }> {
  if (!SAFE_ID_REGEX.test(revisionId)) {
    throw new ProductionStudioError(400, 'INVALID_REVISION_ID', 'Invalid revision identifier.');
  }
  return enqueueStoreMutation(async () => {
    const existing = getProductionProjectForActor(actor, projectId);
    const revPath = getProjectRevisionsFilePath(existing.projectId)!;
    const list = readRevisionsListSafe(existing.projectId);
    const idx = list.findIndex((r) => r.revisionId === revisionId);
    if (idx === -1) {
      throw new ProductionStudioError(404, 'REVISION_NOT_FOUND', 'Revision proposal not found.');
    }
    const targetRev = list[idx];
    if (targetRev.status !== 'pending') {
      throw new ProductionStudioError(
        409,
        'REVISION_ALREADY_RESOLVED',
        `Revision has already been ${targetRev.status}.`
      );
    }

    const rejectedRevision: ProductionAiRevision = {
      ...targetRev,
      status: 'rejected',
      resolvedAt: new Date().toISOString()
    };
    const nextList = [...list];
    nextList[idx] = rejectedRevision;
    await writeJsonAtomic(revPath, nextList);

    return { project: existing, revision: rejectedRevision };
  });
}

export function verifyProjectVersionIntegrityForActor(
  actor: CallerActorContext,
  projectId: string
): {
  projectId: string;
  projectName: string;
  currentVersionNumber: number;
  versionsCount: number;
  scenesCount: number;
  assetsCount: number;
  sha256Digest: string;
  integrityStatus: 'valid' | 'corrupted-recovered' | 'warning';
  issues: string[];
  checkedAt: string;
} {
  const project = getProductionProjectForActor(actor, projectId);
  const issues: string[] = [];

  if (!Array.isArray(project.scenes) || project.scenes.length === 0) {
    issues.push('Project has zero active scenes.');
  }
  if (!Array.isArray(project.versions) || project.versions.length === 0) {
    issues.push('No version snapshots recorded yet.');
  } else {
    const versionNums = project.versions.map((v) => v.versionNumber);
    const uniqueNums = new Set(versionNums);
    if (uniqueNums.size !== versionNums.length) {
      issues.push('Duplicate version numbers detected in snapshot history.');
    }
    if (!project.versions.some((v) => v.versionNumber === project.currentVersionNumber)) {
      issues.push(`Active version v${project.currentVersionNumber} does not have a matching snapshot entry.`);
    }
  }

  const assetsCount =
    (project.images?.length || 0) +
    (project.videoAssets?.length || 0) +
    (project.audioAssets?.length || 0) +
    (project.fontAssets?.length || 0) +
    (project.subtitleAssets?.length || 0);

  const canonicalPayload = JSON.stringify({
    projectId: project.projectId,
    currentVersionNumber: project.currentVersionNumber,
    scenes: project.scenes,
    sourceCode: project.sourceCode,
    timeline: project.timeline,
    subtitles: project.subtitles,
    renderConfig: project.renderConfig
  });
  const sha256Digest = crypto.createHash('sha256').update(canonicalPayload).digest('hex');

  return {
    projectId: project.projectId,
    projectName: project.name,
    currentVersionNumber: project.currentVersionNumber,
    versionsCount: project.versions.length,
    scenesCount: project.scenes.length,
    assetsCount,
    sha256Digest,
    integrityStatus: issues.length === 0 ? 'valid' : 'warning',
    issues,
    checkedAt: new Date().toISOString()
  };
}

export function compareProjectVersionForActor(
  actor: CallerActorContext,
  projectId: string,
  versionId: string
): ProductionVersionComparisonReport {
  if (!SAFE_ID_REGEX.test(versionId)) {
    throw new ProductionStudioError(400, 'INVALID_VERSION_ID', 'Invalid version identifier.');
  }
  const current = getProductionProjectForActor(actor, projectId);
  const verDir = getProjectVersionsDir(projectId);
  const snapPath = verDir ? resolveSafeChild(verDir, `${versionId}.json`) : null;
  if (!snapPath || !fs.existsSync(snapPath)) {
    throw new ProductionStudioError(404, 'VERSION_NOT_FOUND', 'Version snapshot not found.');
  }
  const snapRecord = readJsonSafe<ProductionVersionSnapshot | null>(snapPath, null);
  if (!snapRecord || snapRecord.projectId !== projectId) {
    throw new ProductionStudioError(404, 'VERSION_NOT_FOUND', 'Version snapshot is invalid.');
  }

  const snap = snapRecord.snapshot;
  const oldScenes = Array.isArray(snap.scenes) ? snap.scenes : [];
  const newScenes = Array.isArray(current.scenes) ? current.scenes : [];
  const oldMap = new Map(oldScenes.map((s) => [s.sceneId, s]));
  const newMap = new Map(newScenes.map((s) => [s.sceneId, s]));

  const addedScenes: Array<{ sceneId: string; title: string }> = [];
  const removedScenes: Array<{ sceneId: string; title: string }> = [];
  const modifiedScenes: Array<{
    sceneId: string;
    title: string;
    changes: string[];
    durationDeltaMs: number;
    layerDelta: number;
  }> = [];
  const preservedScenes: Array<{ sceneId: string; title: string }> = [];

  for (const sc of newScenes) {
    const prev = oldMap.get(sc.sceneId);
    if (!prev) {
      addedScenes.push({ sceneId: sc.sceneId, title: sc.title });
      continue;
    }
    const changes: string[] = [];
    if (prev.title !== sc.title) {
      changes.push(`Title changed ("${prev.title}" → "${sc.title}")`);
    }
    if (prev.durationMs !== sc.durationMs) {
      changes.push(`Duration changed (${prev.durationMs}ms → ${sc.durationMs}ms)`);
    }
    if (prev.backgroundColor !== sc.backgroundColor) {
      changes.push(`Background changed (${prev.backgroundColor} → ${sc.backgroundColor})`);
    }
    if (JSON.stringify(prev.layers) !== JSON.stringify(sc.layers)) {
      changes.push(`Layers updated (${prev.layers.length} → ${sc.layers.length} layers)`);
    }
    if (JSON.stringify(prev.transitionIn) !== JSON.stringify(sc.transitionIn)) {
      changes.push('Transition In updated');
    }
    if (changes.length > 0) {
      modifiedScenes.push({
        sceneId: sc.sceneId,
        title: sc.title,
        changes,
        durationDeltaMs: (sc.durationMs || 0) - (prev.durationMs || 0),
        layerDelta: (sc.layers?.length || 0) - (prev.layers?.length || 0)
      });
    } else {
      preservedScenes.push({ sceneId: sc.sceneId, title: sc.title });
    }
  }

  for (const prev of oldScenes) {
    if (!newMap.has(prev.sceneId)) {
      removedScenes.push({ sceneId: prev.sceneId, title: prev.title });
    }
  }

  const totalDurationDeltaMs =
    (current.timeline?.totalDurationMs || 0) - (snap.timeline?.totalDurationMs || 0);
  const subtitleCueDelta =
    (current.subtitles?.items?.length || 0) - (snap.subtitles?.items?.length || 0);
  const codeChanged =
    JSON.stringify(current.sourceCode) !== JSON.stringify(snap.sourceCode);

  return {
    projectId: current.projectId,
    fromVersionId: snapRecord.versionId,
    fromVersionNumber: snapRecord.versionNumber,
    fromMessage: snapRecord.message,
    toVersionNumber: current.currentVersionNumber,
    toMessage: `Current Active Workspace (v${current.currentVersionNumber})`,
    addedScenes,
    removedScenes,
    modifiedScenes,
    preservedScenes,
    totalDurationDeltaMs,
    subtitleCueDelta,
    codeChanged,
    summary: `Comparing v${snapRecord.versionNumber} → v${current.currentVersionNumber}: +${addedScenes.length} added, ~${modifiedScenes.length} modified, =${preservedScenes.length} preserved, -${removedScenes.length} removed scenes`
  };
}

export async function recordExportedVideoOnProjectForActor(
  actor: CallerActorContext,
  projectId: string,
  exportRecord: ProductionExportedVideoRecord,
  createFinalExportVersion = true
): Promise<ProductionProject> {
  return enqueueStoreMutation(async () => {
    const existing = getProductionProjectForActor(actor, projectId);
    const prevExports = Array.isArray(existing.exportedVideos) ? existing.exportedVideos : [];
    const filtered = prevExports.filter((e) => e.jobId !== exportRecord.jobId);
    const nextExports = [exportRecord, ...filtered].slice(0, 60);

    const nextProject: ProductionProject = {
      ...existing,
      exportedVideos: nextExports,
      updatedAt: new Date().toISOString()
    };

    if (createFinalExportVersion) {
      const nextVerNum = (existing.currentVersionNumber || 1) + 1;
      const snapSummary = await saveVersionSnapshotFile(
        nextProject,
        nextVerNum,
        `Final Export (${exportRecord.format.toUpperCase()} · ${exportRecord.width}x${exportRecord.height})`,
        actor.email,
        'final-export'
      );
      nextProject.versions = [snapSummary, ...existing.versions].slice(0, MAX_VERSIONS_PER_PROJECT);
      nextProject.currentVersionNumber = nextVerNum;
    }

    await writeJsonAtomic(getProjectFilePath(projectId)!, nextProject);
    await upsertIndexRecord(nextProject, actor);
    return nextProject;
  });
}

/**
 * Safe Project Data Migration:
 * Removes legacy deleted scenes (such as "scene_intro") from script, storyboard, and timeline clips
 * while strictly preserving all active scenes, attached narrations, subtitles, visual assets, and Backups v1–v14.
 * Takes a version snapshot before applying so changes are 100% reversible.
 */
export async function migrateAndCleanProjectLegacySceneReferences(
  actor: CallerActorContext,
  projectId: string
): Promise<{
  jobId: string;
  projectId: string;
  backupVersionNumber: number;
  newVersionNumber: number;
  removedScriptEntries: Array<{ segmentId: string; sceneId: string; title: string }>;
  removedStoryboardEntries: Array<{ frameId: string; sceneId: string; title: string }>;
  removedVideoClips: Array<{ clipId: string; sceneId?: string; label?: string }>;
  preservedScenes: Array<{ sceneId: string; title: string; durationMs: number }>;
  totalDurationMs: number;
  migrated: boolean;
  project: ProductionProject;
}> {
  const jobId = `mig_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
  const existing = getProductionProjectForActor(actor, projectId);

  const validSceneIds = new Set((existing.scenes || []).map((s) => s.sceneId).filter(Boolean));
  const removedScriptEntries: Array<{ segmentId: string; sceneId: string; title: string }> = [];
  const removedStoryboardEntries: Array<{ frameId: string; sceneId: string; title: string }> = [];
  const removedVideoClips: Array<{ clipId: string; sceneId?: string; label?: string }> = [];

  const cleanScript = (existing.script || []).filter((s) => {
    if (!validSceneIds.has(s.sceneId)) {
      removedScriptEntries.push({ segmentId: s.segmentId, sceneId: s.sceneId, title: s.title || '' });
      return false;
    }
    return true;
  });

  let cursor = 0;
  cleanScript.forEach((s, idx) => {
    s.order = idx;
    s.startMs = cursor;
    cursor += Math.max(500, s.durationMs || 1000);
  });

  const cleanStoryboard = (existing.storyboard || []).filter((sb) => {
    if (!validSceneIds.has(sb.sceneId)) {
      removedStoryboardEntries.push({ frameId: sb.frameId, sceneId: sb.sceneId, title: sb.title });
      return false;
    }
    return true;
  });
  cleanStoryboard.forEach((sb, idx) => {
    sb.order = idx;
  });

  const cleanTimeline: ProductionTimeline = {
    ...existing.timeline,
    tracks: (existing.timeline?.tracks || []).map((tr) => {
      if (tr.kind === 'video' && Array.isArray(tr.clips)) {
        const keptClips = tr.clips.filter((c) => {
          if (c.sceneId && !validSceneIds.has(c.sceneId)) {
            removedVideoClips.push({ clipId: c.clipId, sceneId: c.sceneId, label: c.label });
            return false;
          }
          return true;
        });
        return { ...tr, clips: keptClips };
      }
      return tr;
    })
  };

  const hasAnyCleanups =
    removedScriptEntries.length > 0 ||
    removedStoryboardEntries.length > 0 ||
    removedVideoClips.length > 0;

  if (!hasAnyCleanups) {
    return {
      jobId,
      projectId: existing.projectId,
      backupVersionNumber: existing.currentVersionNumber,
      newVersionNumber: existing.currentVersionNumber,
      removedScriptEntries: [],
      removedStoryboardEntries: [],
      removedVideoClips: [],
      preservedScenes: existing.scenes.map((s) => ({
        sceneId: s.sceneId,
        title: s.title || '',
        durationMs: s.durationMs
      })),
      totalDurationMs: existing.timeline.totalDurationMs,
      migrated: false,
      project: existing
    };
  }

  const updated = await updateProductionProject(actor, existing.projectId, {
    script: cleanScript,
    storyboard: cleanStoryboard,
    timeline: cleanTimeline,
    createVersionSnapshot: true,
    versionCategory: 'ai-revision',
    versionMessage: `Cleaned legacy orphaned scene references (${removedScriptEntries.map((e) => e.sceneId).join(', ')})`
  });

  return {
    jobId,
    projectId: updated.projectId,
    backupVersionNumber: existing.currentVersionNumber,
    newVersionNumber: updated.currentVersionNumber,
    removedScriptEntries,
    removedStoryboardEntries,
    removedVideoClips,
    preservedScenes: updated.scenes.map((s) => ({
      sceneId: s.sceneId,
      title: s.title || '',
      durationMs: s.durationMs
    })),
    totalDurationMs: updated.timeline.totalDurationMs,
    migrated: true,
    project: updated
  };
}

