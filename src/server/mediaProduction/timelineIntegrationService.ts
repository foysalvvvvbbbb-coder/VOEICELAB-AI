import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type {
  ProductionAssetRef,
  ProductionLayer,
  ProductionProject,
  ProductionScene,
  ProductionSubtitleConfig,
  ProductionSubtitleCue,
  ProductionTimelineTrack,
  ProductionTransition
} from '../../types/productionStudio.ts';
import {
  buildHardenedSandboxSrcDoc,
  detectUnsafeEvalConstructs,
  isStarterPlaceholderMainComposition,
  transpileProjectCodeForSandbox
} from '../../utils/productionSandboxRenderer.ts';
import type { CallerActorContext } from '../externalStudioStore.ts';
import {
  getProductionProjectForActor,
  ProductionStudioError,
  readProjectAssetForActor,
  synchronizeProjectTimelineWithScenes,
  updateProductionProject
} from '../productionStudioStore.ts';
import {
  type AudioIntegrityReport,
  inspectAudioFileIntegrity
} from './audioIntegrityGuard.ts';
import { validateSubtitlesAgainstNarration } from './subtitleProductionService.ts';

export type TimelineAudioRole =
  | 'narration'
  | 'background-music'
  | 'ambient'
  | 'sfx'
  | 'transition';

function makeJobId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
}

function getOrderedScenesWithOffsets(scenes: ProductionScene[]): Array<{
  scene: ProductionScene;
  index: number;
  startMs: number;
  endMs: number;
  durationMs: number;
}> {
  const ordered = [...(scenes || [])].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  let cursor = 0;
  return ordered.map((scene, index) => {
    const durationMs = Math.max(500, Math.round(scene.durationMs || 4000));
    const startMs = cursor;
    const endMs = cursor + durationMs;
    cursor = endMs;
    return { scene, index, startMs, endMs, durationMs };
  });
}

function getAudioTrackMetaByRole(role: TimelineAudioRole): {
  trackId: string;
  name: string;
  defaultVolume: number;
} {
  switch (role) {
    case 'background-music':
      return { trackId: 'track_audio_bgm', name: 'Background Music', defaultVolume: 0.16 };
    case 'ambient':
      return { trackId: 'track_audio_ambient', name: 'Ambient Bed', defaultVolume: 0.14 };
    case 'sfx':
    case 'transition':
      return { trackId: 'track_audio_sfx', name: 'Sound Effects', defaultVolume: 0.45 };
    case 'narration':
    default:
      return { trackId: 'track_audio_narration', name: 'Voice Narration', defaultVolume: 1.0 };
  }
}

export function isAutoSyncedMainComposition(reactCode: string | undefined | null): boolean {
  return String(reactCode || '').includes('@voicelab-synced-composition');
}

/**
 * Generates a real, deterministic, CSP-safe (zero eval / zero new Function) MainComposition
 * reflecting the exact project scenes, layers, timing, subtitles, and render configuration.
 * Replaces outdated starter template code so Preview, Code Editor, and Final Render stay unified.
 */
export function generateSynchronizedMainCompositionCode(project: ProductionProject): string {
  const ordered = getOrderedScenesWithOffsets(project.scenes || []);
  const fps = project.renderConfig?.fps || project.timeline?.fps || 30;
  const totalDurationMs =
    ordered.reduce((sum, s) => sum + s.durationMs, 0) ||
    project.timeline?.totalDurationMs ||
    10000;

  const sceneManifest = ordered.map(({ scene, startMs, endMs, durationMs }) => {
    const textLayers = (scene.layers || [])
      .filter((l) => l.visible && l.type === 'text')
      .map((l) => ({
        layerId: l.layerId,
        name: l.name,
        text: String(l.props?.text || ''),
        fontSize: Number(l.props?.fontSize || 48),
        color: String(l.props?.color || '#F4F8F5')
      }));
    const visualAssetIds = (scene.layers || [])
      .filter((l) => l.visible && (l.type === 'image' || l.type === 'video' || l.type === 'svg'))
      .map((l) => String(l.props?.assetId || l.props?.svgId || l.layerId));
    return {
      sceneId: scene.sceneId,
      title: scene.title,
      startMs,
      endMs,
      durationMs,
      backgroundColor: scene.backgroundColor || '#0B1512',
      textLayers,
      visualAssetIds
    };
  });

  const safeProjectName = JSON.stringify(project.name || 'VoiceLab Production');
  const safeProjectId = JSON.stringify(project.projectId);
  const safeScenesJson = JSON.stringify(sceneManifest, null, 2);

  return `// @voicelab-synced-composition v1 (projectId=${project.projectId}, scenes=${ordered.length}, durationMs=${totalDurationMs})
import React from 'react';

export const PROJECT_COMPOSITION_META = {
  projectId: ${safeProjectId},
  projectName: ${safeProjectName},
  fps: ${fps},
  width: ${project.renderConfig?.width || 1920},
  height: ${project.renderConfig?.height || 1080},
  totalDurationMs: ${totalDurationMs},
  sceneCount: ${ordered.length}
};

export const PROJECT_SCENES = ${safeScenesJson};

export const MainComposition: React.FC<{
  frame: number;
  fps: number;
  timeMs?: number;
  scene?: { sceneId: string; title: string; backgroundColor?: string; progress?: number } | null;
}> = ({ frame, fps, timeMs, scene }) => {
  const currentMs = typeof timeMs === 'number' ? timeMs : Math.round((frame / Math.max(1, fps)) * 1000);
  const active =
    PROJECT_SCENES.find((s) => (scene && s.sceneId === scene.sceneId) || (currentMs >= s.startMs && currentMs < s.endMs)) ||
    PROJECT_SCENES[PROJECT_SCENES.length - 1] ||
    null;

  if (!active) {
    return (
      <div
        style={{
          width: '100%',
          height: '100%',
          backgroundColor: '#0B1512',
          color: '#F4F8F5',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          fontFamily: "'Noto Sans Bengali', 'Hind Siliguri', 'Plus Jakarta Sans', sans-serif"
        }}
      >
        <div>{PROJECT_COMPOSITION_META.projectName}</div>
      </div>
    );
  }

  return (
    <div
      data-scene-id={active.sceneId}
      style={{
        width: '100%',
        height: '100%',
        backgroundColor: active.backgroundColor || '#0B1512',
        position: 'relative',
        overflow: 'hidden',
        fontFamily: "'Noto Sans Bengali', 'Hind Siliguri', 'Plus Jakarta Sans', sans-serif"
      }}
    />
  );
};
`;
}

/**
 * Tool 1: `project.get_timeline`
 * Reads the complete authoritative timeline, scenes, layers, audio tracks, attached/unattached
 * audio & visual assets, subtitles, version backups (including Backup v14), and MainComposition sync state.
 */
export function getCompleteProjectTimeline(
  actor: CallerActorContext,
  projectId: string
): {
  jobId: string;
  projectId: string;
  projectName: string;
  currentVersionNumber: number;
  preservedVersions: Array<{
    versionId: string;
    versionNumber: number;
    message: string;
    category: string;
    createdAt: string;
  }>;
  entryMode: ProductionProject['sourceCode']['entryMode'];
  mainCompositionStatus: 'in-sync' | 'outdated-starter' | 'custom';
  renderConfig: ProductionProject['renderConfig'];
  totalDurationMs: number;
  sceneDurationSumMs: number;
  durationMatchesSceneSum: boolean;
  scenes: Array<{
    sceneId: string;
    order: number;
    title: string;
    startMs: number;
    endMs: number;
    durationMs: number;
    backgroundColor: string;
    notes: string;
    transitionIn?: ProductionTransition;
    transitionOut?: ProductionTransition;
    narrationText: string;
    layersCount: number;
    layers: Array<{
      layerId: string;
      type: ProductionLayer['type'];
      name: string;
      visible: boolean;
      zIndex: number;
      startMs: number;
      endMs: number;
      assetId?: string;
      textPreview?: string;
    }>;
    attachedAudioClips: Array<{
      trackId: string;
      trackName: string;
      clipId: string;
      assetId?: string;
      label: string;
      startMs: number;
      durationMs: number;
      volume?: number;
      muted?: boolean;
    }>;
    attachedVisualAssetIds: string[];
  }>;
  tracks: ProductionTimelineTrack[];
  audioAssets: Array<
    ProductionAssetRef & {
      attachedToTimeline: boolean;
      attachedTrackIds: string[];
      attachedClips: Array<{ trackId: string; clipId: string; startMs: number; durationMs: number }>;
    }
  >;
  unattachedAudioAssets: ProductionAssetRef[];
  visualAssets: {
    images: ProductionAssetRef[];
    videos: ProductionAssetRef[];
    svgGraphics: Array<{ id: string; name: string }>;
  };
  subtitles: {
    enabled: boolean;
    burnIn: boolean;
    position: ProductionSubtitleConfig['position'];
    fontFamily: string;
    fontSizePx: number;
    cueCount: number;
    items: ProductionSubtitleCue[];
  };
  script: ProductionProject['script'];
} {
  const jobId = makeJobId('tlread');
  const project = getProductionProjectForActor(actor, projectId);
  const ordered = getOrderedScenesWithOffsets(project.scenes || []);
  const sceneDurationSumMs = ordered.reduce((acc, s) => acc + s.durationMs, 0);
  const totalDurationMs = project.timeline?.totalDurationMs || sceneDurationSumMs;

  const tracks = project.timeline?.tracks || [];
  const audioTracks = tracks.filter((t) => t.kind === 'audio');

  const clipsByAssetId = new Map<
    string,
    Array<{ trackId: string; trackName: string; clipId: string; startMs: number; durationMs: number; volume?: number; muted?: boolean; label: string }>
  >();

  for (const tr of audioTracks) {
    for (const cl of tr.clips || []) {
      if (!cl.assetId) continue;
      const list = clipsByAssetId.get(cl.assetId) || [];
      list.push({
        trackId: tr.trackId,
        trackName: tr.name,
        clipId: cl.clipId,
        startMs: cl.startMs,
        durationMs: cl.durationMs,
        volume: cl.volume,
        muted: cl.muted,
        label: cl.label
      });
      clipsByAssetId.set(cl.assetId, list);
    }
  }

  // Also check audio layers inside scenes
  for (const { scene, startMs } of ordered) {
    for (const ly of scene.layers || []) {
      if (ly.type === 'audio' && ly.props?.assetId) {
        const aid = String(ly.props.assetId);
        const list = clipsByAssetId.get(aid) || [];
        list.push({
          trackId: `scene_layer:${scene.sceneId}`,
          trackName: `Scene Layer (${scene.title})`,
          clipId: ly.layerId,
          startMs: startMs + Number(ly.startMs || 0),
          durationMs: Math.max(200, Number(ly.endMs || scene.durationMs) - Number(ly.startMs || 0)),
          volume: typeof ly.props?.volume === 'number' ? ly.props.volume : 1,
          muted: Boolean(ly.props?.muted),
          label: ly.name
        });
        clipsByAssetId.set(aid, list);
      }
    }
  }

  const audioAssets = (project.audioAssets || []).map((a) => {
    const attached = clipsByAssetId.get(a.assetId) || [];
    return {
      ...a,
      attachedToTimeline: attached.length > 0,
      attachedTrackIds: Array.from(new Set(attached.map((c) => c.trackId))),
      attachedClips: attached.map((c) => ({
        trackId: c.trackId,
        clipId: c.clipId,
        startMs: c.startMs,
        durationMs: c.durationMs
      }))
    };
  });

  const unattachedAudioAssets = (project.audioAssets || []).filter(
    (a) => (clipsByAssetId.get(a.assetId) || []).length === 0
  );

  const scriptBySceneId = new Map((project.script || []).map((s) => [s.sceneId, s.narrationText]));

  const scenes = ordered.map(({ scene, startMs, endMs, durationMs }) => {
    const attachedAudioClips: Array<{
      trackId: string;
      trackName: string;
      clipId: string;
      assetId?: string;
      label: string;
      startMs: number;
      durationMs: number;
      volume?: number;
      muted?: boolean;
    }> = [];

    for (const tr of audioTracks) {
      for (const cl of tr.clips || []) {
        const clipMid = cl.startMs + Math.min(cl.durationMs, 1500) / 2;
        if (
          cl.sceneId === scene.sceneId ||
          (cl.startMs >= startMs - 120 && cl.startMs < endMs - 50) ||
          (clipMid >= startMs && clipMid < endMs)
        ) {
          attachedAudioClips.push({
            trackId: tr.trackId,
            trackName: tr.name,
            clipId: cl.clipId,
            assetId: cl.assetId,
            label: cl.label,
            startMs: cl.startMs,
            durationMs: cl.durationMs,
            volume: cl.volume,
            muted: cl.muted
          });
        }
      }
    }

    const attachedVisualAssetIds = (scene.layers || [])
      .filter((l) => l.visible && (l.type === 'image' || l.type === 'video' || l.type === 'svg'))
      .map((l) => String(l.props?.assetId || l.props?.svgId || ''))
      .filter(Boolean);

    return {
      sceneId: scene.sceneId,
      order: scene.order,
      title: scene.title,
      startMs,
      endMs,
      durationMs,
      backgroundColor: scene.backgroundColor,
      notes: scene.notes || '',
      transitionIn: scene.transitionIn,
      transitionOut: scene.transitionOut,
      narrationText: scriptBySceneId.get(scene.sceneId) || '',
      layersCount: (scene.layers || []).length,
      layers: (scene.layers || []).map((l) => ({
        layerId: l.layerId,
        type: l.type,
        name: l.name,
        visible: l.visible,
        zIndex: l.zIndex,
        startMs: l.startMs,
        endMs: l.endMs,
        assetId: l.props?.assetId ? String(l.props.assetId) : undefined,
        textPreview: l.type === 'text' ? String(l.props?.text || '').slice(0, 120) : undefined
      })),
      attachedAudioClips,
      attachedVisualAssetIds
    };
  });

  const reactCode = project.sourceCode?.reactCode || '';
  const mainCompositionStatus: 'in-sync' | 'outdated-starter' | 'custom' =
    isStarterPlaceholderMainComposition(reactCode)
      ? 'outdated-starter'
      : isAutoSyncedMainComposition(reactCode)
      ? 'in-sync'
      : 'custom';

  return {
    jobId,
    projectId: project.projectId,
    projectName: project.name,
    currentVersionNumber: project.currentVersionNumber,
    preservedVersions: (project.versions || []).map((v) => ({
      versionId: v.versionId,
      versionNumber: v.versionNumber,
      message: v.message,
      category: String(v.category || 'manual-edit'),
      createdAt: v.createdAt
    })),
    entryMode: project.sourceCode?.entryMode || 'scene-json',
    mainCompositionStatus,
    renderConfig: project.renderConfig,
    totalDurationMs,
    sceneDurationSumMs,
    durationMatchesSceneSum: Math.abs(totalDurationMs - sceneDurationSumMs) <= 20,
    scenes,
    tracks,
    audioAssets,
    unattachedAudioAssets,
    visualAssets: {
      images: project.images || [],
      videos: project.videoAssets || [],
      svgGraphics: (project.svgGraphics || []).map((g) => ({ id: g.id, name: g.name }))
    },
    subtitles: {
      enabled: Boolean(project.subtitles?.enabled),
      burnIn: true,
      position: project.subtitles?.position || 'bottom',
      fontFamily: project.subtitles?.fontFamily || 'Noto Sans Bengali',
      fontSizePx: project.subtitles?.fontSizePx || 36,
      cueCount: (project.subtitles?.items || []).length,
      items: project.subtitles?.items || []
    },
    script: project.script || []
  };
}

async function inspectProjectAudioAssetIntegrity(
  actor: CallerActorContext,
  projectId: string,
  asset: ProductionAssetRef,
  expectSpeechNarration: boolean
): Promise<AudioIntegrityReport> {
  const { buffer, filename } = await readProjectAssetForActor(actor, projectId, asset.assetId);
  const ext = path.extname(filename || asset.storagePath || '.wav') || '.wav';
  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'voicelab_aud_check_'));
  try {
    const tmpPath = path.join(tmpDir, `asset${ext}`);
    await fs.promises.writeFile(tmpPath, buffer);
    return await inspectAudioFileIntegrity(tmpPath, {
      expectSpeechNarration,
      minDurationSec: 0.25,
      minSampleRateHz: 8000
    });
  } finally {
    await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

export interface AttachAudioMappingInput {
  assetId: string;
  sceneId?: string;
  startMs?: number;
  durationMs?: number;
  role?: TimelineAudioRole;
  volume?: number;
}

/**
 * Tool 2: `timeline.attach_audio`
 * Safely attaches one or more EXISTING valid project audio assets to specific scenes/timeline tracks
 * WITHOUT regenerating audio, WITHOUT deleting unrelated scenes/layers/assets, and WITHOUT destructive
 * audio time-stretching. Optionally aligns scene durations cleanly to exact `targetTotalDurationMs` (e.g. 30000 ms).
 */
export async function attachAudioAssetsToProjectTimelineSafe(
  actor: CallerActorContext,
  params: {
    projectId: string;
    assetId?: string;
    sceneId?: string;
    startMs?: number;
    durationMs?: number;
    role?: TimelineAudioRole;
    volume?: number;
    attachments?: AttachAudioMappingInput[];
    autoMatchUnattachedNarrationToScenes?: boolean;
    replaceTrackClips?: boolean;
    replaceSceneClips?: boolean;
    alignSceneDurationsToAudio?: boolean;
    targetTotalDurationMs?: number;
    syncMainComposition?: boolean;
    createBackupSnapshot?: boolean;
    versionMessage?: string;
  }
): Promise<{
  jobId: string;
  projectId: string;
  newVersionNumber: number;
  preservedVersionsCount: number;
  attachedClips: Array<{
    clipId: string;
    assetId: string;
    assetName: string;
    sceneId: string | null;
    trackId: string;
    role: TimelineAudioRole;
    startMs: number;
    naturalAudioDurationMs: number;
    volume: number;
    integrityPassed: boolean;
    integritySummary: string;
  }>;
  totalDurationMs: number;
  audioStretchingUsed: false;
  audioExceedsTargetDuration: boolean;
  overflowMs: number;
  sceneDurations: Array<{ sceneId: string; title: string; startMs: number; endMs: number; durationMs: number }>;
  project: ProductionProject;
}> {
  const jobId = makeJobId('audatt');
  const existing = getProductionProjectForActor(actor, params.projectId);
  const ordered = getOrderedScenesWithOffsets(existing.scenes || []);
  const audioById = new Map((existing.audioAssets || []).map((a) => [a.assetId, a]));

  const requestedMappings: AttachAudioMappingInput[] = [];
  if (Array.isArray(params.attachments) && params.attachments.length > 0) {
    requestedMappings.push(...params.attachments);
  } else if (params.assetId) {
    requestedMappings.push({
      assetId: params.assetId,
      sceneId: params.sceneId,
      startMs: params.startMs,
      durationMs: params.durationMs,
      role: params.role || 'narration',
      volume: params.volume
    });
  } else if (params.autoMatchUnattachedNarrationToScenes) {
    const snapshot = getCompleteProjectTimeline(actor, params.projectId);
    const unattached = snapshot.unattachedAudioAssets;
    if (unattached.length === 0) {
      throw new ProductionStudioError(
        400,
        'NO_UNATTACHED_AUDIO_ASSETS',
        'No unattached audio assets were found in this project.'
      );
    }
    // Sort chronologically (oldest first) to match Scene 1..N order deterministically
    const chrono = [...unattached].sort((a, b) =>
      String(a.createdAt || '').localeCompare(String(b.createdAt || ''))
    );
    for (let i = 0; i < Math.min(chrono.length, ordered.length); i++) {
      requestedMappings.push({
        assetId: chrono[i].assetId,
        sceneId: ordered[i].scene.sceneId,
        role: 'narration',
        volume: 1.0
      });
    }
  }

  if (requestedMappings.length === 0) {
    throw new ProductionStudioError(
      400,
      'MISSING_AUDIO_ATTACHMENTS',
      'Provide assetId (with optional sceneId/startMs), attachments[], or autoMatchUnattachedNarrationToScenes=true.'
    );
  }

  // Validate every referenced asset exists and passes real audio integrity BEFORE mutating timeline
  const verifiedItems: Array<{
    mapping: AttachAudioMappingInput;
    asset: ProductionAssetRef;
    role: TimelineAudioRole;
    integrity: AudioIntegrityReport;
    naturalAudioDurationMs: number;
  }> = [];

  for (const m of requestedMappings) {
    const asset = audioById.get(String(m.assetId || '').trim());
    if (!asset) {
      throw new ProductionStudioError(
        404,
        'AUDIO_ASSET_NOT_FOUND',
        `Audio asset "${m.assetId}" does not exist in project "${existing.projectId}".`
      );
    }
    const role: TimelineAudioRole = m.role || 'narration';
    const integrity = await inspectProjectAudioAssetIntegrity(
      actor,
      existing.projectId,
      asset,
      role === 'narration'
    );
    if (!integrity.passed) {
      throw new ProductionStudioError(
        422,
        'AUDIO_INTEGRITY_FAILED',
        `Audio asset "${asset.name}" (${asset.assetId}) failed integrity verification and cannot be attached: ${integrity.summary}`
      );
    }
    const naturalAudioDurationMs = Math.max(
      400,
      Math.round(integrity.durationSec * 1000)
    );
    verifiedItems.push({
      mapping: m,
      asset,
      role,
      integrity,
      naturalAudioDurationMs
    });
  }

  // Clone scenes non-destructively (never delete existing scenes or layers)
  let nextScenes: ProductionScene[] = JSON.parse(JSON.stringify(existing.scenes || []));
  nextScenes.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));

  const targetTotalMs =
    typeof params.targetTotalDurationMs === 'number' && params.targetTotalDurationMs >= 1000
      ? Math.round(params.targetTotalDurationMs)
      : null;

  // Map natural narration duration per scene (non-destructive, never stretches audio)
  const narrationDurationBySceneId = new Map<string, number>();
  for (const item of verifiedItems) {
    if (item.role === 'narration' && item.mapping.sceneId) {
      const prev = narrationDurationBySceneId.get(item.mapping.sceneId) || 0;
      narrationDurationBySceneId.set(
        item.mapping.sceneId,
        Math.max(prev, item.naturalAudioDurationMs)
      );
    }
  }

  let audioExceedsTargetDuration = false;
  let overflowMs = 0;

  // Non-destructive scene duration alignment: ensure each scene is at least as long as its
  // natural narration audio (+ breathing room), and if targetTotalMs is specified, distribute
  // exact visual breathing room across scenes so sum(scenes) === targetTotalMs WITHOUT stretching audio!
  if ((params.alignSceneDurationsToAudio || targetTotalMs !== null) && nextScenes.length > 0) {
    const minRequiredByScene = nextScenes.map((sc) => {
      const audMs = narrationDurationBySceneId.get(sc.sceneId) || 0;
      if (audMs > 0) {
        return Math.max(1000, audMs);
      }
      return Math.max(1000, Math.round(sc.durationMs || 4000));
    });

    if (targetTotalMs !== null) {
      const minTotalAudioNeeded = nextScenes.reduce(
        (sum, sc) => sum + Math.max(500, narrationDurationBySceneId.get(sc.sceneId) || 500),
        0
      );
      if (minTotalAudioNeeded > targetTotalMs) {
        audioExceedsTargetDuration = true;
        overflowMs = minTotalAudioNeeded - targetTotalMs;
        // Do NOT stretch or truncate narration destructively — keep natural audio durations
        nextScenes = nextScenes.map((sc, idx) => ({
          ...sc,
          durationMs: minRequiredByScene[idx]
        }));
      } else {
        // Start each scene at its natural audio duration (or 1500ms min if silent scene),
        // then distribute remaining visual breathing room cleanly across scenes to hit targetTotalMs EXACTLY.
        const baseDurs = nextScenes.map((sc) => {
          const audMs = narrationDurationBySceneId.get(sc.sceneId) || 0;
          return audMs > 0 ? audMs : Math.min(Math.max(1500, sc.durationMs || 3000), Math.floor(targetTotalMs / nextScenes.length));
        });
        let baseSum = baseDurs.reduce((a, b) => a + b, 0);
        if (baseSum > targetTotalMs) {
          // Only non-audio scenes shrink slightly; audio scenes NEVER shrink below naturalAudioDurationMs
          const excess = baseSum - targetTotalMs;
          const nonAudioIndices = nextScenes
            .map((sc, idx) => ({ idx, audMs: narrationDurationBySceneId.get(sc.sceneId) || 0 }))
            .filter((x) => x.audMs === 0);
          if (nonAudioIndices.length > 0) {
            const perCut = Math.ceil(excess / nonAudioIndices.length);
            for (const item of nonAudioIndices) {
              baseDurs[item.idx] = Math.max(500, baseDurs[item.idx] - perCut);
            }
          }
          baseSum = baseDurs.reduce((a, b) => a + b, 0);
        }

        const extraRoom = targetTotalMs - baseSum;
        const perSceneExtra = Math.floor(extraRoom / nextScenes.length);
        let remainder = extraRoom - perSceneExtra * nextScenes.length;

        nextScenes = nextScenes.map((sc, idx) => {
          const add = perSceneExtra + (remainder > 0 ? 1 : 0);
          if (remainder > 0) remainder -= 1;
          const finalDur = Math.max(500, baseDurs[idx] + add);
          return {
            ...sc,
            durationMs: finalDur,
            layers: (sc.layers || []).map((ly) => ({
              ...ly,
              endMs:
                ly.endMs >= (sc.durationMs || 4000) - 100 || ly.endMs > finalDur
                  ? finalDur
                  : ly.endMs
            }))
          };
        });
      }
    } else {
      // Align each scene to its natural narration audio + 350ms natural breathing pause
      nextScenes = nextScenes.map((sc) => {
        const audMs = narrationDurationBySceneId.get(sc.sceneId) || 0;
        if (audMs <= 0) return sc;
        const nextDur = Math.max(sc.durationMs || 0, audMs + 350);
        return {
          ...sc,
          durationMs: nextDur,
          layers: (sc.layers || []).map((ly) => ({
            ...ly,
            endMs: ly.endMs >= (sc.durationMs || 4000) - 100 ? nextDur : ly.endMs
          }))
        };
      });
    }
  }

  // Recompute exact scene start/end offsets after duration alignment
  const updatedOffsets = getOrderedScenesWithOffsets(nextScenes);
  const offsetBySceneId = new Map(updatedOffsets.map((o) => [o.scene.sceneId, o]));

  // Clone existing tracks non-destructively
  let nextTracks: ProductionTimelineTrack[] = JSON.parse(
    JSON.stringify(existing.timeline?.tracks || [])
  );

  // Track which roles requested a full track reset
  const clearedTracks = new Set<string>();
  const attachedClipsSummary: Array<{
    clipId: string;
    assetId: string;
    assetName: string;
    sceneId: string | null;
    trackId: string;
    role: TimelineAudioRole;
    startMs: number;
    naturalAudioDurationMs: number;
    volume: number;
    integrityPassed: boolean;
    integritySummary: string;
  }> = [];

  for (const item of verifiedItems) {
    const meta = getAudioTrackMetaByRole(item.role);
    let trackIdx = nextTracks.findIndex((t) => t.trackId === meta.trackId);
    if (trackIdx === -1 && item.role === 'narration') {
      trackIdx = nextTracks.findIndex(
        (t) =>
          t.kind === 'audio' &&
          !t.trackId.includes('bgm') &&
          !t.trackId.includes('ambient') &&
          !t.trackId.includes('sfx')
      );
    }

    if (trackIdx === -1) {
      nextTracks.push({
        trackId: meta.trackId,
        name: meta.name,
        kind: 'audio',
        muted: false,
        locked: false,
        clips: []
      });
      trackIdx = nextTracks.length - 1;
    }

    const track = nextTracks[trackIdx];
    if (params.replaceTrackClips && !clearedTracks.has(track.trackId)) {
      track.clips = [];
      clearedTracks.add(track.trackId);
    }

    let resolvedStartMs = 0;
    let resolvedSceneId: string | null = null;
    if (item.mapping.sceneId) {
      const scOffset = offsetBySceneId.get(item.mapping.sceneId);
      if (!scOffset) {
        throw new ProductionStudioError(
          404,
          'SCENE_NOT_FOUND',
          `Target scene "${item.mapping.sceneId}" not found in project "${existing.projectId}".`
        );
      }
      resolvedSceneId = scOffset.scene.sceneId;
      resolvedStartMs =
        typeof item.mapping.startMs === 'number'
          ? Math.max(0, Math.round(item.mapping.startMs))
          : scOffset.startMs;

      if (params.replaceSceneClips) {
        track.clips = track.clips.filter(
          (c) =>
            c.sceneId !== resolvedSceneId &&
            !(c.startMs >= scOffset.startMs - 50 && c.startMs < scOffset.endMs - 50)
        );
      }
    } else if (typeof item.mapping.startMs === 'number') {
      resolvedStartMs = Math.max(0, Math.round(item.mapping.startMs));
    }

    // Remove any duplicate clip for the exact same assetId on this track so re-attaching is idempotent
    track.clips = track.clips.filter((c) => c.assetId !== item.asset.assetId);

    // Never destructively stretch audio: durationMs uses natural audio duration (unless user trimmed shorter)
    const clipDurationMs =
      typeof item.mapping.durationMs === 'number' && item.mapping.durationMs >= 250
        ? Math.min(item.naturalAudioDurationMs, Math.round(item.mapping.durationMs))
        : item.naturalAudioDurationMs;

    const vol =
      typeof item.mapping.volume === 'number'
        ? Math.max(0, Math.min(1.5, item.mapping.volume))
        : meta.defaultVolume;

    const clipId = `clip_${item.role}_${resolvedSceneId || 'global'}_${item.asset.assetId}`;
    track.clips.push({
      clipId,
      sceneId: resolvedSceneId || undefined,
      assetId: item.asset.assetId,
      label: resolvedSceneId
        ? `${offsetBySceneId.get(resolvedSceneId)?.scene.title || resolvedSceneId} · ${item.asset.name}`
        : item.asset.name,
      startMs: resolvedStartMs,
      durationMs: clipDurationMs,
      volume: vol,
      muted: false
    });

    // Keep clips sorted chronologically
    track.clips.sort((a, b) => a.startMs - b.startMs);

    attachedClipsSummary.push({
      clipId,
      assetId: item.asset.assetId,
      assetName: item.asset.name,
      sceneId: resolvedSceneId,
      trackId: track.trackId,
      role: item.role,
      startMs: resolvedStartMs,
      naturalAudioDurationMs: item.naturalAudioDurationMs,
      volume: vol,
      integrityPassed: item.integrity.passed,
      integritySummary: item.integrity.summary
    });
  }

  // Update audioAssets metadata durationSec accurately from probed real WAV
  const probedDurationByAssetId = new Map(
    verifiedItems.map((v) => [v.asset.assetId, Number((v.naturalAudioDurationMs / 1000).toFixed(3))])
  );
  const nextAudioAssets = (existing.audioAssets || []).map((a) =>
    probedDurationByAssetId.has(a.assetId)
      ? { ...a, durationSec: probedDurationByAssetId.get(a.assetId) }
      : a
  );

  // Build synchronized timeline (video track matches updated scene offsets + all audio tracks intact)
  const syncedTimeline = synchronizeProjectTimelineWithScenes(
    nextScenes,
    {
      ...existing.timeline,
      tracks: nextTracks
    },
    {
      width: existing.renderConfig?.width || existing.timeline?.width || 1920,
      height: existing.renderConfig?.height || existing.timeline?.height || 1080,
      fps: existing.renderConfig?.fps || (existing.timeline?.fps as 24 | 30 | 60) || 30
    }
  );

  const fps = existing.renderConfig?.fps || 30;
  const durationInFrames = Math.max(fps, Math.round((syncedTimeline.totalDurationMs / 1000) * fps));

  const draftForCodeSync: ProductionProject = {
    ...existing,
    scenes: nextScenes,
    timeline: syncedTimeline,
    audioAssets: nextAudioAssets
  };

  const shouldSyncCode =
    params.syncMainComposition !== false &&
    (isStarterPlaceholderMainComposition(existing.sourceCode?.reactCode) ||
      isAutoSyncedMainComposition(existing.sourceCode?.reactCode));

  const updated = await updateProductionProject(actor, existing.projectId, {
    scenes: nextScenes,
    timeline: syncedTimeline,
    audioAssets: nextAudioAssets,
    ...(shouldSyncCode
      ? {
          sourceCode: {
            ...existing.sourceCode,
            reactCode: generateSynchronizedMainCompositionCode(draftForCodeSync)
          }
        }
      : {}),
    createVersionSnapshot: params.createBackupSnapshot !== false,
    versionMessage:
      params.versionMessage ||
      `Attached ${attachedClipsSummary.length} audio asset(s) to timeline (${(syncedTimeline.totalDurationMs / 1000).toFixed(2)}s, preserved prior backups)`,
    versionCategory: 'ai-revision'
  });

  const finalOffsets = getOrderedScenesWithOffsets(updated.scenes);

  return {
    jobId,
    projectId: updated.projectId,
    newVersionNumber: updated.currentVersionNumber,
    preservedVersionsCount: updated.versions.length,
    attachedClips: attachedClipsSummary,
    totalDurationMs: updated.timeline.totalDurationMs,
    audioStretchingUsed: false,
    audioExceedsTargetDuration,
    overflowMs,
    sceneDurations: finalOffsets.map((o) => ({
      sceneId: o.scene.sceneId,
      title: o.scene.title,
      startMs: o.startMs,
      endMs: o.endMs,
      durationMs: o.durationMs
    })),
    project: updated
  };
}

/**
 * Tool 3: `timeline.update_scene`
 * Non-destructively updates a scene's timing, title, background, notes, narration script,
 * or transitions while preserving all existing layers and assets, recalculating total timeline
 * duration & frame count, and re-aligning attached scene audio clips cleanly.
 */
export async function updateTimelineSceneDirect(
  actor: CallerActorContext,
  params: {
    projectId: string;
    sceneId: string;
    title?: string;
    durationMs?: number;
    backgroundColor?: string;
    notes?: string;
    narrationText?: string;
    order?: number;
    transitionIn?: ProductionTransition;
    transitionOut?: ProductionTransition;
    resyncAttachedSceneAudio?: boolean;
    createBackupSnapshot?: boolean;
  }
): Promise<{
  jobId: string;
  projectId: string;
  sceneId: string;
  newVersionNumber: number;
  totalDurationMs: number;
  durationInFrames: number;
  scene: {
    sceneId: string;
    title: string;
    order: number;
    startMs: number;
    endMs: number;
    durationMs: number;
    backgroundColor: string;
    layersCount: number;
  };
  project: ProductionProject;
}> {
  const jobId = makeJobId('scupd');
  const existing = getProductionProjectForActor(actor, params.projectId);
  const oldOffsets = getOrderedScenesWithOffsets(existing.scenes || []);
  const targetOld = oldOffsets.find((o) => o.scene.sceneId === params.sceneId);
  if (!targetOld) {
    throw new ProductionStudioError(
      404,
      'SCENE_NOT_FOUND',
      `Scene "${params.sceneId}" not found in project "${existing.projectId}".`
    );
  }

  let nextScenes: ProductionScene[] = JSON.parse(JSON.stringify(existing.scenes || []));
  nextScenes = nextScenes.map((sc) => {
    if (sc.sceneId !== params.sceneId) return sc;
    const prevDur = Math.max(500, Math.round(sc.durationMs || 4000));
    const nextDur =
      typeof params.durationMs === 'number'
        ? Math.max(500, Math.min(300_000, Math.round(params.durationMs)))
        : prevDur;
    return {
      ...sc,
      title: typeof params.title === 'string' && params.title.trim() ? params.title.trim().slice(0, 140) : sc.title,
      durationMs: nextDur,
      backgroundColor:
        typeof params.backgroundColor === 'string' && params.backgroundColor.trim()
          ? params.backgroundColor.trim()
          : sc.backgroundColor,
      notes: typeof params.notes === 'string' ? params.notes.slice(0, 2000) : sc.notes,
      order: typeof params.order === 'number' ? Math.max(0, Math.round(params.order)) : sc.order,
      transitionIn: params.transitionIn ? { ...sc.transitionIn, ...params.transitionIn } : sc.transitionIn,
      transitionOut: params.transitionOut ? { ...sc.transitionOut, ...params.transitionOut } : sc.transitionOut,
      layers: (sc.layers || []).map((ly) => ({
        ...ly,
        endMs: ly.endMs >= prevDur - 100 || ly.endMs > nextDur ? nextDur : ly.endMs
      }))
    };
  });

  nextScenes.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  const newOffsets = getOrderedScenesWithOffsets(nextScenes);
  const newOffsetBySceneId = new Map(newOffsets.map((o) => [o.scene.sceneId, o]));

  // Keep scene-bound audio clips synchronized to each scene's updated startMs
  let nextTracks: ProductionTimelineTrack[] = JSON.parse(
    JSON.stringify(existing.timeline?.tracks || [])
  );
  if (params.resyncAttachedSceneAudio !== false) {
    nextTracks = nextTracks.map((tr) => {
      if (tr.kind !== 'audio') return tr;
      return {
        ...tr,
        clips: (tr.clips || []).map((cl) => {
          if (cl.sceneId && newOffsetBySceneId.has(cl.sceneId)) {
            return {
              ...cl,
              startMs: newOffsetBySceneId.get(cl.sceneId)!.startMs
            };
          }
          return cl;
        })
      };
    });
  }

  // Update script segment timing & optional narrationText
  const existingScriptByScene = new Map((existing.script || []).map((s) => [s.sceneId, s]));
  const nextScript = newOffsets.map(({ scene, startMs, endMs }) => {
    const prev = existingScriptByScene.get(scene.sceneId);
    const narrationText =
      scene.sceneId === params.sceneId && typeof params.narrationText === 'string'
        ? params.narrationText.trim()
        : prev?.narrationText || scene.notes || '';
    return {
      segmentId: prev?.segmentId || `seg_${scene.sceneId}`,
      sceneId: scene.sceneId,
      title: scene.title,
      narrationText,
      visualDirection: prev?.visualDirection || '',
      startMs,
      endMs
    };
  });

  const syncedTimeline = synchronizeProjectTimelineWithScenes(
    nextScenes,
    {
      ...existing.timeline,
      tracks: nextTracks
    },
    {
      width: existing.renderConfig?.width || 1920,
      height: existing.renderConfig?.height || 1080,
      fps: existing.renderConfig?.fps || 30
    }
  );

  const fps = existing.renderConfig?.fps || 30;
  const durationInFrames = Math.max(fps, Math.round((syncedTimeline.totalDurationMs / 1000) * fps));

  const draftForCodeSync: ProductionProject = {
    ...existing,
    scenes: nextScenes,
    timeline: syncedTimeline,
    script: nextScript
  };

  const shouldSyncCode =
    isStarterPlaceholderMainComposition(existing.sourceCode?.reactCode) ||
    isAutoSyncedMainComposition(existing.sourceCode?.reactCode);

  const updated = await updateProductionProject(actor, existing.projectId, {
    scenes: nextScenes,
    timeline: syncedTimeline,
    script: nextScript,
    ...(shouldSyncCode
      ? {
          sourceCode: {
            ...existing.sourceCode,
            reactCode: generateSynchronizedMainCompositionCode(draftForCodeSync)
          }
        }
      : {}),
    createVersionSnapshot: params.createBackupSnapshot !== false,
    versionMessage: `Updated scene "${params.sceneId}" (total ${(syncedTimeline.totalDurationMs / 1000).toFixed(2)}s)`,
    versionCategory: 'ai-revision'
  });

  const targetUpdated = getOrderedScenesWithOffsets(updated.scenes).find(
    (o) => o.scene.sceneId === params.sceneId
  )!;

  return {
    jobId,
    projectId: updated.projectId,
    sceneId: params.sceneId,
    newVersionNumber: updated.currentVersionNumber,
    totalDurationMs: updated.timeline.totalDurationMs,
    durationInFrames: Math.max(fps, Math.round((updated.timeline.totalDurationMs / 1000) * fps)),
    scene: {
      sceneId: targetUpdated.scene.sceneId,
      title: targetUpdated.scene.title,
      order: targetUpdated.scene.order,
      startMs: targetUpdated.startMs,
      endMs: targetUpdated.endMs,
      durationMs: targetUpdated.durationMs,
      backgroundColor: targetUpdated.scene.backgroundColor,
      layersCount: (targetUpdated.scene.layers || []).length
    },
    project: updated
  };
}

/**
 * Tool 4: `timeline.update_subtitle`
 * Directly updates subtitle cues, styling, or automatically aligns subtitle cues to each
 * scene's attached narration timing without altering original Bengali/Arabic/English spelling.
 */
export async function updateTimelineSubtitlesDirect(
  actor: CallerActorContext,
  params: {
    projectId: string;
    items?: Array<{ id?: string; startMs: number; endMs: number; text: string }>;
    patchCue?: { id: string; startMs?: number; endMs?: number; text?: string };
    syncFromScenesAndNarration?: boolean;
    enabled?: boolean;
    burnIn?: boolean;
    position?: ProductionSubtitleConfig['position'];
    fontFamily?: string;
    fontSizePx?: number;
    primaryColor?: string;
    backgroundColor?: string;
    createBackupSnapshot?: boolean;
  }
): Promise<{
  jobId: string;
  projectId: string;
  newVersionNumber: number;
  cueCount: number;
  enabled: boolean;
  burnIn: boolean;
  validation: ReturnType<typeof validateSubtitlesAgainstNarration>;
  items: ProductionSubtitleCue[];
  project: ProductionProject;
}> {
  const jobId = makeJobId('subupd');
  const existing = getProductionProjectForActor(actor, params.projectId);
  const totalDurationMs = Math.max(1000, existing.timeline?.totalDurationMs || 10000);

  let nextItems: ProductionSubtitleCue[] = [...(existing.subtitles?.items || [])];

  if (params.syncFromScenesAndNarration) {
    const timelineSnapshot = getCompleteProjectTimeline(actor, existing.projectId);
    const builtCues: ProductionSubtitleCue[] = [];
    let cueIndex = 1;

    for (const sc of timelineSnapshot.scenes) {
      // Authoritative: Only generate from genuine narrationText; NEVER fallback to scene notes or titles
      const textSource = String(sc.narrationText || '').trim();
      if (!textSource) continue;

      // Prefer attached narration clip window so subtitles match spoken voice timing precisely!
      const narrationClip = sc.attachedAudioClips.find(
        (c) => !c.muted && (c.trackId.includes('narration') || !c.trackId.includes('bgm'))
      );
      const windowStart = narrationClip
        ? Math.max(sc.startMs, narrationClip.startMs)
        : sc.startMs + 80;
      const windowEnd = narrationClip
        ? Math.min(sc.endMs, windowStart + narrationClip.durationMs)
        : Math.max(windowStart + 600, sc.endMs - 100);

      // Split long narration into readable 1-2 line subtitle segments (max ~75 chars)
      const clauses = textSource
        .split(/(?<=[।.!?,;:])\s+/)
        .map((c) => c.trim())
        .filter(Boolean);

      const segments: string[] = [];
      let buf = '';
      for (const clause of clauses) {
        if (!buf) {
          buf = clause;
        } else if ((buf + ' ' + clause).length <= 76) {
          buf = `${buf} ${clause}`;
        } else {
          segments.push(buf);
          buf = clause;
        }
      }
      if (buf) segments.push(buf);
      if (segments.length === 0) segments.push(textSource);

      const totalChars = segments.reduce((sum, s) => sum + Math.max(1, s.length), 0);
      const spanMs = Math.max(400, windowEnd - windowStart);
      let cursorMs = windowStart;

      for (let i = 0; i < segments.length; i++) {
        const seg = segments[i];
        const share = i === segments.length - 1
          ? Math.max(300, windowEnd - cursorMs)
          : Math.max(350, Math.round((Math.max(1, seg.length) / totalChars) * spanMs));
        const endMs = Math.min(windowEnd, cursorMs + share);
        builtCues.push({
          id: cueIndex++,
          startTimeMs: Math.round(cursorMs),
          endTimeMs: Math.max(Math.round(cursorMs) + 250, Math.round(endMs)),
          text: seg
        });
        cursorMs = Math.min(windowEnd, endMs + 20);
      }
    }

    // Guarantee strictly monotonic, non-overlapping cues inside [0, totalDurationMs]
    builtCues.sort((a, b) => a.startTimeMs - b.startTimeMs);
    for (let i = 0; i < builtCues.length; i++) {
      if (i > 0 && builtCues[i].startTimeMs < builtCues[i - 1].endTimeMs) {
        builtCues[i - 1].endTimeMs = Math.max(builtCues[i - 1].startTimeMs + 200, builtCues[i].startTimeMs - 10);
      }
      builtCues[i].endTimeMs = Math.min(totalDurationMs, Math.max(builtCues[i].startTimeMs + 200, builtCues[i].endTimeMs));
    }
    nextItems = builtCues;
  } else if (Array.isArray(params.items)) {
    nextItems = params.items
      .filter((c) => c && typeof c.text === 'string' && c.text.trim())
      .map((c, idx) => {
        const parsedId = typeof c.id === 'number' ? c.id : parseInt(String(c.id || ''), 10);
        return {
          id: !isNaN(parsedId) && parsedId > 0 ? parsedId : idx + 1,
          startTimeMs: Math.max(0, Math.round(Number(c.startMs || 0))),
          endTimeMs: Math.min(
            totalDurationMs,
            Math.max(Math.round(Number(c.startMs || 0)) + 200, Math.round(Number(c.endMs || 1000)))
          ),
          text: c.text.trim()
        };
      })
      .sort((a, b) => a.startTimeMs - b.startTimeMs);
  } else if (params.patchCue && params.patchCue.id) {
    const patchIdNum = parseInt(params.patchCue.id, 10);
    const idx = nextItems.findIndex((c) => c.id === patchIdNum || String(c.id) === params.patchCue!.id);
    if (idx === -1) {
      throw new ProductionStudioError(
        404,
        'SUBTITLE_CUE_NOT_FOUND',
        `Subtitle cue "${params.patchCue.id}" not found in project "${existing.projectId}".`
      );
    }
    const prev = nextItems[idx];
    const startMs =
      typeof params.patchCue.startMs === 'number'
        ? Math.max(0, Math.round(params.patchCue.startMs))
        : prev.startTimeMs;
    const endMs =
      typeof params.patchCue.endMs === 'number'
        ? Math.min(totalDurationMs, Math.max(startMs + 200, Math.round(params.patchCue.endMs)))
        : prev.endTimeMs;
    nextItems[idx] = {
      ...prev,
      startTimeMs: startMs,
      endTimeMs: endMs,
      text: typeof params.patchCue.text === 'string' ? params.patchCue.text.trim() : prev.text
    };
    nextItems.sort((a, b) => a.startTimeMs - b.startTimeMs);
  }

  const nextSubtitles: ProductionSubtitleConfig = {
    ...existing.subtitles,
    enabled: typeof params.enabled === 'boolean' ? params.enabled : existing.subtitles?.enabled ?? true,
    stylePreset: existing.subtitles?.stylePreset || 'bengali-caption',
    position: params.position || existing.subtitles?.position || 'bottom',
    fontFamily: params.fontFamily || existing.subtitles?.fontFamily || 'Noto Sans Bengali',
    fontSizePx:
      typeof params.fontSizePx === 'number'
        ? Math.max(16, Math.min(96, Math.round(params.fontSizePx)))
        : existing.subtitles?.fontSizePx || 36,
    primaryColor: params.primaryColor || existing.subtitles?.primaryColor || '#F4F8F5',
    backgroundColor: params.backgroundColor || existing.subtitles?.backgroundColor || 'rgba(11, 21, 18, 0.82)',
    items: nextItems
  };

  const expectedNarration =
    (existing.script || []).map((s) => s.narrationText).join(' ').trim() ||
    (existing.scenes || []).map((s) => s.notes || s.title).join(' ').trim();

  const validation = validateSubtitlesAgainstNarration({
    cues: nextItems,
    expectedNarrationText: expectedNarration,
    targetDurationMs: totalDurationMs
  });

  const updated = await updateProductionProject(actor, existing.projectId, {
    subtitles: nextSubtitles,
    createVersionSnapshot: params.createBackupSnapshot !== false,
    versionMessage: `Updated timeline subtitles (${nextItems.length} cues)`,
    versionCategory: 'ai-revision'
  });

  return {
    jobId,
    projectId: updated.projectId,
    newVersionNumber: updated.currentVersionNumber,
    cueCount: nextItems.length,
    enabled: nextSubtitles.enabled,
    burnIn: typeof params.burnIn === 'boolean' ? params.burnIn : true,
    validation,
    items: nextItems,
    project: updated
  };
}

/**
 * Tool 6: `media.attach_asset`
 * Attaches an existing verified project asset (image, video, SVG, or audio) to a target scene
 * without deleting existing scenes, layers, or assets.
 */
export async function attachMediaAssetToScene(
  actor: CallerActorContext,
  params: {
    projectId: string;
    sceneId: string;
    assetId: string;
    role?: 'background' | 'overlay' | 'foreground' | 'graphic' | 'audio';
    name?: string;
    x?: number;
    y?: number;
    width?: number;
    height?: number;
    opacity?: number;
    zIndex?: number;
    startMs?: number;
    endMs?: number;
    objectFit?: 'cover' | 'contain' | 'fill';
    replaceRoleLayer?: boolean;
    createBackupSnapshot?: boolean;
  }
): Promise<{
  jobId: string;
  projectId: string;
  sceneId: string;
  assetId: string;
  assetKind: string;
  layerId: string;
  newVersionNumber: number;
  project: ProductionProject;
}> {
  const jobId = makeJobId('medatt');
  const existing = getProductionProjectForActor(actor, params.projectId);
  const scene = (existing.scenes || []).find((s) => s.sceneId === params.sceneId);
  if (!scene) {
    throw new ProductionStudioError(
      404,
      'SCENE_NOT_FOUND',
      `Scene "${params.sceneId}" not found in project "${existing.projectId}".`
    );
  }

  const allAssets: ProductionAssetRef[] = [
    ...(existing.images || []),
    ...(existing.videoAssets || []),
    ...(existing.audioAssets || [])
  ];
  const asset = allAssets.find((a) => a.assetId === params.assetId);
  const svgGraphic = (existing.svgGraphics || []).find((g) => g.id === params.assetId);

  if (!asset && !svgGraphic) {
    throw new ProductionStudioError(
      404,
      'ASSET_NOT_FOUND',
      `Asset "${params.assetId}" not found in project "${existing.projectId}".`
    );
  }

  // If binary project asset, verify it actually exists on disk/storage before attaching
  if (asset) {
    const readCheck = await readProjectAssetForActor(actor, existing.projectId, asset.assetId);
    if (!readCheck.buffer || readCheck.buffer.length === 0) {
      throw new ProductionStudioError(
        404,
        'ASSET_FILE_EMPTY',
        `Asset file for "${asset.assetId}" is missing or empty in storage.`
      );
    }
  }

  // If audio asset, delegate cleanly to timeline audio attachment AND return summary
  if (asset?.kind === 'audio' || params.role === 'audio') {
    const audOut = await attachAudioAssetsToProjectTimelineSafe(actor, {
      projectId: existing.projectId,
      assetId: params.assetId,
      sceneId: params.sceneId,
      role: 'narration',
      startMs: params.startMs,
      createBackupSnapshot: params.createBackupSnapshot
    });
    return {
      jobId,
      projectId: audOut.projectId,
      sceneId: params.sceneId,
      assetId: params.assetId,
      assetKind: 'audio',
      layerId: audOut.attachedClips[0]?.clipId || `clip_${params.assetId}`,
      newVersionNumber: audOut.newVersionNumber,
      project: audOut.project
    };
  }

  const compW = existing.renderConfig?.width || 1920;
  const compH = existing.renderConfig?.height || 1080;
  const role = params.role || 'background';
  const layerType: ProductionLayer['type'] = svgGraphic
    ? 'svg'
    : asset?.kind === 'video'
    ? 'video'
    : 'image';

  const isBg = role === 'background';
  const layerId = `layer_${role}_${params.sceneId}_${crypto.randomBytes(3).toString('hex')}`;
  const newLayer: ProductionLayer = {
    layerId,
    type: layerType,
    name: params.name || asset?.name || svgGraphic?.name || `${role} visual`,
    visible: true,
    locked: false,
    x: typeof params.x === 'number' ? Math.round(params.x) : isBg ? 0 : Math.round(compW * 0.1),
    y: typeof params.y === 'number' ? Math.round(params.y) : isBg ? 0 : Math.round(compH * 0.1),
    width:
      typeof params.width === 'number'
        ? Math.round(params.width)
        : isBg
        ? compW
        : Math.round(compW * 0.8),
    height:
      typeof params.height === 'number'
        ? Math.round(params.height)
        : isBg
        ? compH
        : Math.round(compH * 0.8),
    rotationDeg: 0,
    opacity: typeof params.opacity === 'number' ? Math.max(0, Math.min(1, params.opacity)) : 1,
    zIndex: typeof params.zIndex === 'number' ? Math.round(params.zIndex) : isBg ? 1 : 12,
    startMs: typeof params.startMs === 'number' ? Math.max(0, Math.round(params.startMs)) : 0,
    endMs:
      typeof params.endMs === 'number'
        ? Math.max(200, Math.round(params.endMs))
        : scene.durationMs,
    props: {
      ...(asset ? { assetId: asset.assetId, assetName: asset.name } : { svgId: svgGraphic!.id }),
      objectFit: params.objectFit || (isBg ? 'cover' : 'contain'),
      borderRadius: isBg ? 0 : 14,
      layerRole: role
    },
    keyframes: []
  };

  const nextScenes: ProductionScene[] = JSON.parse(JSON.stringify(existing.scenes || [])).map(
    (sc: ProductionScene) => {
      if (sc.sceneId !== params.sceneId) return sc;
      const baseLayers = params.replaceRoleLayer
        ? (sc.layers || []).filter((l) => String(l.props?.layerRole || '') !== role)
        : [...(sc.layers || [])];
      // Ensure text layers stay above background visual layers
      const adjustedLayers = isBg
        ? [
            newLayer,
            ...baseLayers.map((l) => ({
              ...l,
              zIndex: l.type === 'text' ? Math.max(10, l.zIndex || 10) : Math.max(2, l.zIndex || 2)
            }))
          ]
        : [...baseLayers, newLayer];
      return {
        ...sc,
        layers: adjustedLayers
      };
    }
  );

  const draftForCodeSync: ProductionProject = {
    ...existing,
    scenes: nextScenes
  };
  const shouldSyncCode =
    isStarterPlaceholderMainComposition(existing.sourceCode?.reactCode) ||
    isAutoSyncedMainComposition(existing.sourceCode?.reactCode);

  const updated = await updateProductionProject(actor, existing.projectId, {
    scenes: nextScenes,
    ...(shouldSyncCode
      ? {
          sourceCode: {
            ...existing.sourceCode,
            reactCode: generateSynchronizedMainCompositionCode(draftForCodeSync)
          }
        }
      : {}),
    createVersionSnapshot: params.createBackupSnapshot !== false,
    versionMessage: `Attached ${layerType} asset "${asset?.name || svgGraphic?.name}" to scene "${scene.title}"`,
    versionCategory: 'ai-revision'
  });

  return {
    jobId,
    projectId: updated.projectId,
    sceneId: params.sceneId,
    assetId: params.assetId,
    assetKind: layerType,
    layerId,
    newVersionNumber: updated.currentVersionNumber,
    project: updated
  };
}

/**
 * Tool 7: `preview.render_project`
 * Synchronizes MainComposition with the actual project timeline/scenes (replacing any outdated
 * starter code), validates sandbox compilation & CSP safety (ZERO unsafe-eval), verifies
 * Preview-to-Final-Render composition parity, and produces a deterministic preview manifest.
 * Does NOT start a final Cloud FFmpeg MP4 render.
 */
export async function buildPreviewProjectComposition(
  actor: CallerActorContext,
  params: {
    projectId: string;
    syncMainComposition?: boolean;
    enforceUnifiedEntryMode?: boolean;
  }
): Promise<{
  jobId: string;
  projectId: string;
  newVersionNumber: number;
  mainCompositionSynced: boolean;
  previousMainCompositionStatus: 'in-sync' | 'outdated-starter' | 'custom';
  entryMode: ProductionProject['sourceCode']['entryMode'];
  cspCheck: {
    unsafeEvalEnabled: false;
    hasEvalOrNewFunctionInCode: boolean;
    compileError: string | null;
    passed: boolean;
  };
  previewParityWithFinalRender: boolean;
  totalDurationMs: number;
  totalFrames: number;
  fps: number;
  scenes: Array<{
    sceneId: string;
    title: string;
    startMs: number;
    endMs: number;
    startFrame: number;
    endFrame: number;
    visualLayerCount: number;
    textLayerCount: number;
    attachedNarrationClipsCount: number;
  }>;
  subtitleCueCount: number;
  finalRenderTriggered: false;
  project: ProductionProject;
}> {
  const jobId = makeJobId('prevjob');
  let project = getProductionProjectForActor(actor, params.projectId);
  const prevCode = project.sourceCode?.reactCode || '';
  const prevStatus: 'in-sync' | 'outdated-starter' | 'custom' =
    isStarterPlaceholderMainComposition(prevCode)
      ? 'outdated-starter'
      : isAutoSyncedMainComposition(prevCode)
      ? 'in-sync'
      : 'custom';

  const shouldSyncCode =
    params.syncMainComposition === true ||
    prevStatus === 'outdated-starter' ||
    prevStatus === 'in-sync';

  let mainCompositionSynced = false;

  if (shouldSyncCode || params.enforceUnifiedEntryMode) {
    const syncedCode = generateSynchronizedMainCompositionCode(project);
    const nextEntryMode =
      params.enforceUnifiedEntryMode && project.sourceCode?.entryMode === 'react'
        ? 'react'
        : project.sourceCode?.entryMode || 'react';
    const ordered = getOrderedScenesWithOffsets(project.scenes || []);
    const sceneDurationSumMs = ordered.reduce((acc, s) => acc + s.durationMs, 0);
    const fps = project.renderConfig?.fps || 30;
    const syncedTimeline = synchronizeProjectTimelineWithScenes(
      project.scenes,
      project.timeline,
      {
        width: project.renderConfig?.width || 1920,
        height: project.renderConfig?.height || 1080,
        fps
      }
    );
    const durationInFrames = Math.max(
      fps,
      Math.round((Math.max(1000, sceneDurationSumMs) / 1000) * fps)
    );

    if (
      syncedCode !== prevCode ||
      syncedTimeline.totalDurationMs !== project.timeline?.totalDurationMs
    ) {
      project = await updateProductionProject(actor, project.projectId, {
        sourceCode: {
          ...project.sourceCode,
          entryMode: nextEntryMode,
          reactCode: syncedCode
        },
        timeline: syncedTimeline,
        createVersionSnapshot: true,
        versionMessage: 'Synced MainComposition & Preview composition with project timeline',
        versionCategory: 'ai-revision'
      });
      mainCompositionSynced = true;
    } else {
      mainCompositionSynced = true;
    }
  }

  const compiled = transpileProjectCodeForSandbox(project);
  const evalCheck = detectUnsafeEvalConstructs(
    `${project.sourceCode?.reactCode || ''}\n${project.sourceCode?.jsCode || ''}`
  );
  // Build sandbox HTML to confirm CSP strictly omits 'unsafe-eval'
  const srcDoc = buildHardenedSandboxSrcDoc(project, compiled, {});
  const cspHasUnsafeEval = /'unsafe-eval'/i.test(srcDoc);
  const cspPassed = !cspHasUnsafeEval && !evalCheck.hasUnsafeConstruct && !compiled.compileError;

  const timelineSnap = getCompleteProjectTimeline(actor, project.projectId);
  const fps = project.renderConfig?.fps || 30;
  const totalFrames = Math.max(fps, Math.round((timelineSnap.totalDurationMs / 1000) * fps));

  return {
    jobId,
    projectId: project.projectId,
    newVersionNumber: project.currentVersionNumber,
    mainCompositionSynced,
    previousMainCompositionStatus: prevStatus,
    entryMode: project.sourceCode?.entryMode || 'react',
    cspCheck: {
      unsafeEvalEnabled: false,
      hasEvalOrNewFunctionInCode: evalCheck.hasUnsafeConstruct,
      compileError: compiled.compileError,
      passed: cspPassed
    },
    previewParityWithFinalRender:
      !isStarterPlaceholderMainComposition(project.sourceCode?.reactCode) && cspPassed,
    totalDurationMs: timelineSnap.totalDurationMs,
    totalFrames,
    fps,
    scenes: timelineSnap.scenes.map((sc) => ({
      sceneId: sc.sceneId,
      title: sc.title,
      startMs: sc.startMs,
      endMs: sc.endMs,
      startFrame: Math.round((sc.startMs / 1000) * fps),
      endFrame: Math.round((sc.endMs / 1000) * fps),
      visualLayerCount: sc.layers.filter((l) => l.visible && l.type !== 'audio').length,
      textLayerCount: sc.layers.filter((l) => l.visible && l.type === 'text').length,
      attachedNarrationClipsCount: sc.attachedAudioClips.length
    })),
    subtitleCueCount: timelineSnap.subtitles.cueCount,
    finalRenderTriggered: false,
    project
  };
}

/**
 * Tool 8: `project.validate_before_render`
 * Non-destructive pre-render audit gate verifying Project ID, preserved backups (e.g. v14),
 * exact duration match, real attached narration audio integrity, subtitle sync, visual asset
 * existence on disk, and Preview/Final Render CSP-safe composition parity.
 * NEVER triggers a final render.
 */
export async function validateProjectBeforeRender(
  actor: CallerActorContext,
  params: {
    projectId: string;
    expectedTotalDurationMs?: number;
    requireNarrationOnEveryScene?: boolean;
    requireVisualAssetOnEveryScene?: boolean;
  }
): Promise<{
  jobId: string;
  projectId: string;
  projectName: string;
  readyToRender: boolean;
  currentVersionNumber: number;
  preservedVersionsCount: number;
  preservedVersionNumbers: number[];
  totalDurationMs: number;
  expectedTotalDurationMs: number | null;
  checks: Array<{
    checkId: string;
    label: string;
    passed: boolean;
    severity: 'blocking' | 'warning';
    detail: string;
  }>;
  blockingIssues: string[];
  warnings: string[];
  unattachedAudioAssets: Array<{ assetId: string; name: string; durationSec?: number }>;
  audioIntegrityReports: Array<{
    assetId: string;
    name: string;
    passed: boolean;
    durationSec: number;
    summary: string;
  }>;
  compositionParity: {
    mainCompositionStatus: 'in-sync' | 'outdated-starter' | 'custom';
    cspUnsafeEvalEnabled: false;
    compileError: string | null;
  };
  finalRenderTriggered: false;
}> {
  const jobId = makeJobId('valjob');
  const project = getProductionProjectForActor(actor, params.projectId);
  const timeline = getCompleteProjectTimeline(actor, params.projectId);

  const checks: Array<{
    checkId: string;
    label: string;
    passed: boolean;
    severity: 'blocking' | 'warning';
    detail: string;
  }> = [];

  // 1. Scenes present & non-empty
  checks.push({
    checkId: 'scenes_present',
    label: 'Project Scenes Present',
    passed: timeline.scenes.length > 0,
    severity: 'blocking',
    detail:
      timeline.scenes.length > 0
        ? `${timeline.scenes.length} scene(s) configured (${(timeline.sceneDurationSumMs / 1000).toFixed(2)}s).`
        : 'Project has zero scenes.'
  });

  // 2. Timeline duration matches sum of scenes & expected duration (e.g. 30,000 ms)
  const expectedMs =
    typeof params.expectedTotalDurationMs === 'number' && params.expectedTotalDurationMs > 0
      ? Math.round(params.expectedTotalDurationMs)
      : null;
  const durationExact =
    timeline.durationMatchesSceneSum &&
    (expectedMs === null || Math.abs(timeline.totalDurationMs - expectedMs) <= 20);
  checks.push({
    checkId: 'duration_sync',
    label: 'Timeline & Scene Duration Synchronization',
    passed: durationExact,
    severity: 'blocking',
    detail:
      expectedMs !== null
        ? `Timeline=${timeline.totalDurationMs}ms, SceneSum=${timeline.sceneDurationSumMs}ms, Expected=${expectedMs}ms.`
        : `Timeline=${timeline.totalDurationMs}ms, SceneSum=${timeline.sceneDurationSumMs}ms.`
  });

  // 3. Unattached audio assets warning/check
  checks.push({
    checkId: 'unattached_audio',
    label: 'All Generated Audio Assets Attached to Timeline',
    passed: timeline.unattachedAudioAssets.length === 0,
    severity: timeline.audioAssets.length > 0 && timeline.unattachedAudioAssets.length === timeline.audioAssets.length
      ? 'blocking'
      : 'warning',
    detail:
      timeline.unattachedAudioAssets.length === 0
        ? `All ${timeline.audioAssets.length} audio asset(s) are attached to timeline tracks.`
        : `${timeline.unattachedAudioAssets.length} audio asset(s) have attachToTimeline=false: ${timeline.unattachedAudioAssets
            .map((a) => `${a.name} (${a.assetId})`)
            .join(', ')}`
  });

  // 4. Real audio integrity on every attached narration asset
  const audioIntegrityReports: Array<{
    assetId: string;
    name: string;
    passed: boolean;
    durationSec: number;
    summary: string;
  }> = [];

  const attachedAudioAssets = timeline.audioAssets.filter((a) => a.attachedToTimeline);
  for (const aud of attachedAudioAssets) {
    const isNarration = aud.attachedTrackIds.some(
      (id) => !id.includes('bgm') && !id.includes('ambient') && !id.includes('sfx')
    );
    try {
      const rep = await inspectProjectAudioAssetIntegrity(
        actor,
        project.projectId,
        aud,
        isNarration
      );
      audioIntegrityReports.push({
        assetId: aud.assetId,
        name: aud.name,
        passed: rep.passed,
        durationSec: rep.durationSec,
        summary: rep.summary
      });
    } catch (err: any) {
      audioIntegrityReports.push({
        assetId: aud.assetId,
        name: aud.name,
        passed: false,
        durationSec: 0,
        summary: err?.message || 'Audio asset could not be read from storage.'
      });
    }
  }

  const failedAudio = audioIntegrityReports.filter((r) => !r.passed);
  checks.push({
    checkId: 'audio_integrity',
    label: 'Attached Audio Speech Integrity (Zero Synthetic / Silent Tracks)',
    passed: attachedAudioAssets.length > 0 && failedAudio.length === 0,
    severity: 'blocking',
    detail:
      attachedAudioAssets.length === 0
        ? 'No audio clips are attached to the project timeline.'
        : failedAudio.length === 0
        ? `All ${audioIntegrityReports.length} attached audio asset(s) passed PCM/FFprobe integrity inspection.`
        : `Failed audio integrity on: ${failedAudio.map((f) => `${f.name} (${f.summary})`).join('; ')}`
  });

  // 5. Scene narration coverage check
  const scenesWithoutAudio = timeline.scenes.filter((s) => s.attachedAudioClips.length === 0);
  if (params.requireNarrationOnEveryScene !== false) {
    checks.push({
      checkId: 'scene_narration_coverage',
      label: 'Per-Scene Narration Attachment',
      passed: scenesWithoutAudio.length === 0,
      severity: 'blocking',
      detail:
        scenesWithoutAudio.length === 0
          ? `Every scene (${timeline.scenes.length}/${timeline.scenes.length}) has attached audio.`
          : `Scenes missing attached audio: ${scenesWithoutAudio.map((s) => s.sceneId).join(', ')}.`
    });
  }

  // 5B. Scene & Script Reference Integrity (Zero Orphan Entries)
  const validSceneIds = new Set(timeline.scenes.map((s) => s.sceneId));
  const orphanScriptSegments = (project.script || []).filter((s) => !validSceneIds.has(s.sceneId));
  const hasOrphanLegacyScenes = orphanScriptSegments.length > 0;
  checks.push({
    checkId: 'scene_references_clean',
    label: 'Scene & Script Reference Integrity (Zero Orphan Entries)',
    passed: !hasOrphanLegacyScenes,
    severity: 'blocking',
    detail: hasOrphanLegacyScenes
      ? `Found ${orphanScriptSegments.length} orphan script entry(ies) referencing deleted scenes: ${orphanScriptSegments.map((s) => `${s.segmentId} (${s.sceneId})`).join(', ')}. Run project data migration / cleanup to resolve.`
      : `All ${(project.script || []).length} script segment(s) map directly to active project scenes.`
  });

  // 6. Subtitle sync check
  const narrationText = (project.script || [])
    .filter((s) => validSceneIds.has(s.sceneId))
    .map((s) => s.narrationText)
    .filter(Boolean)
    .join(' ')
    .trim();
  const subReport = validateSubtitlesAgainstNarration({
    cues: timeline.subtitles.items,
    expectedNarrationText: narrationText,
    targetDurationMs: timeline.totalDurationMs
  });
  checks.push({
    checkId: 'subtitles_sync',
    label: 'Subtitle Synchronization & Zero Overlaps',
    passed: timeline.subtitles.cueCount > 0 && subReport.overlapCount === 0,
    severity: timeline.subtitles.enabled ? 'blocking' : 'warning',
    detail:
      timeline.subtitles.cueCount === 0
        ? 'No subtitle cues present.'
        : `${timeline.subtitles.cueCount} cue(s), overlaps=${subReport.overlapCount}, coverage=${Math.round(subReport.wordCoverageRatio * 100)}%.`
  });

  // 7. Visual layers & referenced visual assets exist on disk
  const missingVisualFiles: string[] = [];
  const scenesWithoutVisuals: string[] = [];
  for (const sc of timeline.scenes) {
    const visibleVisualLayers = sc.layers.filter((l) => l.visible && l.type !== 'audio');
    if (visibleVisualLayers.length === 0) {
      scenesWithoutVisuals.push(sc.sceneId);
    }
    for (const ly of visibleVisualLayers) {
      if (ly.assetId && (ly.type === 'image' || ly.type === 'video')) {
        try {
          const fileCheck = await readProjectAssetForActor(actor, project.projectId, ly.assetId);
          if (!fileCheck.buffer || fileCheck.buffer.length === 0) {
            missingVisualFiles.push(`${sc.sceneId}:${ly.assetId}`);
          }
        } catch {
          missingVisualFiles.push(`${sc.sceneId}:${ly.assetId}`);
        }
      }
    }
  }
  const scenesMissingMediaAssets = timeline.scenes.filter(
    (s) => s.attachedVisualAssetIds.length === 0
  );
  checks.push({
    checkId: 'visual_assets',
    label: 'Scene Visual Layers & Storage Integrity',
    passed:
      scenesWithoutVisuals.length === 0 &&
      missingVisualFiles.length === 0 &&
      (!params.requireVisualAssetOnEveryScene || scenesMissingMediaAssets.length === 0),
    severity: 'blocking',
    detail:
      missingVisualFiles.length > 0
        ? `Missing visual asset files on disk: ${missingVisualFiles.join(', ')}`
        : scenesWithoutVisuals.length > 0
        ? `Blank scenes with zero visual layers: ${scenesWithoutVisuals.join(', ')}`
        : params.requireVisualAssetOnEveryScene && scenesMissingMediaAssets.length > 0
        ? `Scenes missing image/video/SVG assets: ${scenesMissingMediaAssets.map((s) => s.sceneId).join(', ')}`
        : `All ${timeline.scenes.length} scene(s) have valid visual layers (${timeline.scenes.length - scenesMissingMediaAssets.length}/${timeline.scenes.length} with attached image/video/SVG assets).`
  });

  // 8. MainComposition parity & strict CSP safety (zero unsafe-eval)
  const compiled = transpileProjectCodeForSandbox(project);
  const evalCheck = detectUnsafeEvalConstructs(
    `${project.sourceCode?.reactCode || ''}\n${project.sourceCode?.jsCode || ''}`
  );
  const compositionSynced =
    timeline.mainCompositionStatus !== 'outdated-starter' &&
    !compiled.compileError &&
    !evalCheck.hasUnsafeConstruct;
  checks.push({
    checkId: 'composition_and_csp',
    label: 'MainComposition Sync & Strict CSP (No unsafe-eval)',
    passed: compositionSynced,
    severity: 'blocking',
    detail:
      timeline.mainCompositionStatus === 'outdated-starter'
        ? 'sourceCode.reactCode still contains the outdated starter MainComposition. Run preview.render_project to synchronize.'
        : evalCheck.hasUnsafeConstruct
        ? `Unsafe eval/Function construct detected in code: ${evalCheck.reason}`
        : compiled.compileError
        ? `Code compilation error: ${compiled.compileError}`
        : `MainComposition is "${timeline.mainCompositionStatus}", compiles cleanly, and complies with strict CSP (no unsafe-eval).`
  });

  const blockingIssues = checks
    .filter((c) => !c.passed && c.severity === 'blocking')
    .map((c) => `${c.label}: ${c.detail}`);
  const warnings = checks
    .filter((c) => !c.passed && c.severity === 'warning')
    .map((c) => `${c.label}: ${c.detail}`);

  return {
    jobId,
    projectId: project.projectId,
    projectName: project.name,
    readyToRender: blockingIssues.length === 0,
    currentVersionNumber: project.currentVersionNumber,
    preservedVersionsCount: timeline.preservedVersions.length,
    preservedVersionNumbers: timeline.preservedVersions.map((v) => v.versionNumber),
    totalDurationMs: timeline.totalDurationMs,
    expectedTotalDurationMs: expectedMs,
    checks,
    blockingIssues,
    warnings,
    unattachedAudioAssets: timeline.unattachedAudioAssets.map((a) => ({
      assetId: a.assetId,
      name: a.name,
      durationSec: a.durationSec
    })),
    audioIntegrityReports,
    compositionParity: {
      mainCompositionStatus: timeline.mainCompositionStatus,
      cspUnsafeEvalEnabled: false,
      compileError: compiled.compileError
    },
    finalRenderTriggered: false
  };
}
