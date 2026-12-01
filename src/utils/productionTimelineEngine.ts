import type {
  ProductionAnimationSettings,
  ProductionAspectRatio,
  ProductionLayer,
  ProductionProject,
  ProductionScene,
  ProductionSubtitleCue,
  ProductionTransition
} from '../types/productionStudio';

export type PreviewResolutionPreset = '360p' | '540p' | '720p' | '1080p';
export type PlaybackSpeedOption = 0.25 | 0.5 | 1 | 1.5 | 2;

export type BuiltInAnimationType =
  | 'none'
  | 'fade-in'
  | 'fade-out'
  | 'fade-in-out'
  | 'slide-in'
  | 'slide-out'
  | 'scale'
  | 'rotate'
  | 'translate'
  | 'opacity'
  | 'text-reveal'
  | 'typewriter'
  | 'kinetic-typography'
  | 'motion-graphics';

export interface ComputedTimelineScene {
  sceneId: string;
  title: string;
  order: number;
  startTimeMs: number;
  endTimeMs: number;
  durationMs: number;
  startFrame: number;
  endFrame: number;
  frameCount: number;
  backgroundColor: string;
  transitionIn?: ProductionTransition;
  transitionOut?: ProductionTransition;
  animationSummary: string;
  scene: ProductionScene;
}

export interface ComputedTimeline {
  fps: number;
  width: number;
  height: number;
  totalDurationMs: number;
  totalFrames: number;
  scenes: ComputedTimelineScene[];
}

export interface EvaluatedLayerFrame {
  layerId: string;
  visible: boolean;
  x: number;
  y: number;
  opacity: number;
  translateX: number;
  translateY: number;
  scale: number;
  rotateDeg: number;
  textRevealPct: number;
  visibleCharCount: number | null;
  kineticWordProgress: number[];
  motionPulse: number;
  motionOrbitDeg: number;
}

export interface ResolvedPlaybackFrame {
  timeMs: number;
  frame: number;
  totalFrames: number;
  totalDurationMs: number;
  progress: number;
  fps: number;
  activeScene: ComputedTimelineScene | null;
  sceneIndex: number;
  sceneLocalTimeMs: number;
  sceneLocalFrame: number;
  sceneProgress: number;
  transitionOpacity: number;
  transitionTransform: string;
  evaluatedLayers: Record<string, EvaluatedLayerFrame>;
  activeSubtitles: ProductionSubtitleCue[];
}

export interface PersistedPreviewState {
  timeMs: number;
  playbackSpeed: PlaybackSpeedOption;
  resolution: PreviewResolutionPreset;
  updatedAtMs: number;
}

const PREVIEW_STATE_STORAGE_PREFIX = 'voicelab_ps_preview_state_v1_';

export function clamp(val: number, min: number, max: number): number {
  if (!Number.isFinite(val)) return min;
  return Math.max(min, Math.min(max, val));
}

export function applyDeterministicEasing(
  tRaw: number,
  easing: 'linear' | 'ease-in' | 'ease-out' | 'ease-in-out' | 'spring' = 'ease-out',
  springDamping = 16,
  springStiffness = 180
): number {
  const t = clamp(tRaw, 0, 1);
  if (t <= 0) return 0;
  if (t >= 1) return 1;

  switch (easing) {
    case 'linear':
      return t;
    case 'ease-in':
      return t * t * t;
    case 'ease-out':
      return 1 - Math.pow(1 - t, 3);
    case 'ease-in-out':
      return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
    case 'spring': {
      // Deterministic underdamped spring response
      const zeta = clamp(springDamping / (2 * Math.sqrt(Math.max(1, springStiffness))), 0.25, 0.95);
      const omega = Math.sqrt(clamp(springStiffness, 40, 600)) * 0.65;
      const decay = Math.exp(-zeta * omega * t);
      const omegaD = omega * Math.sqrt(1 - zeta * zeta);
      const val =
        1 -
        decay *
          (Math.cos(omegaD * t) + (zeta / Math.sqrt(1 - zeta * zeta)) * Math.sin(omegaD * t));
      return clamp(val, 0, 1.15);
    }
    default:
      return t;
  }
}

export function getDimensionsForAspectChoice(
  ratio: ProductionAspectRatio | 'custom',
  customWidth?: number,
  customHeight?: number
): { width: number; height: number } {
  if (ratio === 'custom') {
    return {
      width: clamp(Math.round(Number(customWidth) || 1920), 240, 3840),
      height: clamp(Math.round(Number(customHeight) || 1080), 240, 3840)
    };
  }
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

export function getPreviewScaleDimensions(
  compositionWidth: number,
  compositionHeight: number,
  preset: PreviewResolutionPreset
): { renderWidth: number; renderHeight: number; scale: number } {
  const maxShortEdge =
    preset === '360p' ? 360 : preset === '540p' ? 540 : preset === '720p' ? 720 : 1080;
  const shortEdge = Math.min(compositionWidth, compositionHeight);
  const scale = shortEdge > 0 ? Math.min(1, maxShortEdge / shortEdge) : 1;
  return {
    renderWidth: Math.max(180, Math.round(compositionWidth * scale)),
    renderHeight: Math.max(180, Math.round(compositionHeight * scale)),
    scale
  };
}

export function buildComputedTimeline(project: ProductionProject): ComputedTimeline {
  const fps = clamp(Number(project.renderConfig?.fps || project.timeline?.fps || 30), 1, 120);
  const width = clamp(Number(project.renderConfig?.width || project.timeline?.width || 1920), 240, 3840);
  const height = clamp(Number(project.renderConfig?.height || project.timeline?.height || 1080), 240, 3840);

  const orderedScenes = [...(project.scenes || [])].sort(
    (a, b) => (a.order ?? 0) - (b.order ?? 0)
  );

  const scenes: ComputedTimelineScene[] = [];
  let cursorMs = 0;

  for (let i = 0; i < orderedScenes.length; i++) {
    const sc = orderedScenes[i];
    const durationMs = Math.max(200, Number(sc.durationMs) || 3000);
    const startTimeMs = cursorMs;
    const endTimeMs = cursorMs + durationMs;
    const startFrame = Math.round((startTimeMs / 1000) * fps);
    const frameCount = Math.max(1, Math.round((durationMs / 1000) * fps));
    const endFrame = startFrame + frameCount;

    const animTags = Array.from(
      new Set(
        (sc.layers || [])
          .map((l) => String(l.props?.animation || '').trim())
          .filter(Boolean)
      )
    );
    const animationSummary =
      animTags.length > 0
        ? animTags.join(', ')
        : sc.transitionIn?.type
          ? `${sc.transitionIn.type} transition`
          : 'linear';

    scenes.push({
      sceneId: sc.sceneId,
      title: sc.title || `Scene ${i + 1}`,
      order: i,
      startTimeMs,
      endTimeMs,
      durationMs,
      startFrame,
      endFrame,
      frameCount,
      backgroundColor: sc.backgroundColor || '#0B1512',
      transitionIn: sc.transitionIn,
      transitionOut: sc.transitionOut,
      animationSummary,
      scene: sc
    });

    cursorMs = endTimeMs;
  }

  const totalDurationMs = Math.max(1000, cursorMs || project.timeline?.totalDurationMs || 5000);
  const totalFrames = Math.max(1, Math.round((totalDurationMs / 1000) * fps));

  return {
    fps,
    width,
    height,
    totalDurationMs,
    totalFrames,
    scenes
  };
}

export function evaluateLayerAnimationAtTime(
  layer: ProductionLayer,
  sceneLocalTimeMs: number,
  sceneDurationMs: number,
  animSettings: ProductionAnimationSettings
): EvaluatedLayerFrame {
  const layerStart = clamp(Number(layer.startMs ?? 0), 0, sceneDurationMs);
  const layerEnd = clamp(
    Number(layer.endMs ?? sceneDurationMs),
    layerStart + 1,
    Math.max(layerStart + 1, sceneDurationMs)
  );
  const layerDur = Math.max(1, layerEnd - layerStart);

  if (!layer.visible || sceneLocalTimeMs < layerStart || sceneLocalTimeMs > layerEnd) {
    return {
      layerId: layer.layerId,
      visible: false,
      x: Number(layer.x ?? 0),
      y: Number(layer.y ?? 0),
      opacity: 0,
      translateX: 0,
      translateY: 0,
      scale: 1,
      rotateDeg: layer.rotationDeg || 0,
      textRevealPct: 0,
      visibleCharCount: 0,
      kineticWordProgress: [],
      motionPulse: 0,
      motionOrbitDeg: 0
    };
  }

  const localMs = sceneLocalTimeMs - layerStart;
  const localProgress = clamp(localMs / layerDur, 0, 1);
  const animDur = clamp(
    Number(layer.props?.animationDurationMs) || animSettings?.defaultMotionDurationMs || 600,
    100,
    layerDur
  );
  const enterT = clamp(localMs / animDur, 0, 1);
  const exitT = clamp((layerDur - localMs) / animDur, 0, 1);

  const easingType =
    (layer.props?.easing as 'linear' | 'ease-in' | 'ease-out' | 'ease-in-out' | 'spring') ||
    (animSettings?.easingPreset === 'snappy'
      ? 'ease-out'
      : animSettings?.easingPreset === 'linear'
        ? 'linear'
        : animSettings?.easingPreset === 'spring'
          ? 'spring'
          : 'ease-in-out');

  const easedEnter = applyDeterministicEasing(
    enterT,
    easingType,
    animSettings?.springDamping,
    animSettings?.springStiffness
  );
  const easedExit = applyDeterministicEasing(
    exitT,
    'ease-out',
    animSettings?.springDamping,
    animSettings?.springStiffness
  );

  const rawAnim = String(layer.props?.animation || '').toLowerCase() as BuiltInAnimationType | '';
  let resolvedX = Number(layer.x ?? 0);
  let resolvedY = Number(layer.y ?? 0);
  let baseOpacity = clamp(Number(layer.opacity ?? 1), 0, 1);
  let scale = Number(layer.props?.scale ?? 1);
  let rotateDeg = Number(layer.rotationDeg ?? 0);

  // Evaluate Phase 3 Keyframes deterministically if defined on this layer
  if (Array.isArray(layer.keyframes) && layer.keyframes.length > 0) {
    const sortedKf = [...layer.keyframes].sort((a, b) => a.timeMs - b.timeMs);
    const first = sortedKf[0];
    const last = sortedKf[sortedKf.length - 1];
    if (sceneLocalTimeMs <= first.timeMs) {
      if (typeof first.x === 'number') resolvedX = first.x;
      if (typeof first.y === 'number') resolvedY = first.y;
      if (typeof first.scale === 'number') scale = first.scale;
      if (typeof first.rotationDeg === 'number') rotateDeg = first.rotationDeg;
      if (typeof first.opacity === 'number') baseOpacity = clamp(first.opacity, 0, 1);
    } else if (sceneLocalTimeMs >= last.timeMs) {
      if (typeof last.x === 'number') resolvedX = last.x;
      if (typeof last.y === 'number') resolvedY = last.y;
      if (typeof last.scale === 'number') scale = last.scale;
      if (typeof last.rotationDeg === 'number') rotateDeg = last.rotationDeg;
      if (typeof last.opacity === 'number') baseOpacity = clamp(last.opacity, 0, 1);
    } else {
      let prev = first;
      let next = last;
      for (let i = 0; i < sortedKf.length - 1; i++) {
        if (sceneLocalTimeMs >= sortedKf[i].timeMs && sceneLocalTimeMs <= sortedKf[i + 1].timeMs) {
          prev = sortedKf[i];
          next = sortedKf[i + 1];
          break;
        }
      }
      const span = Math.max(1, next.timeMs - prev.timeMs);
      const rawT = clamp((sceneLocalTimeMs - prev.timeMs) / span, 0, 1);
      const easedT = applyDeterministicEasing(rawT, next.easing || 'linear');

      const lerpProp = (a: number | undefined, b: number | undefined, fallback: number): number => {
        const startV = typeof a === 'number' ? a : fallback;
        const endV = typeof b === 'number' ? b : startV;
        return startV + (endV - startV) * easedT;
      };

      resolvedX = lerpProp(prev.x, next.x, resolvedX);
      resolvedY = lerpProp(prev.y, next.y, resolvedY);
      scale = lerpProp(prev.scale, next.scale, scale);
      rotateDeg = lerpProp(prev.rotationDeg, next.rotationDeg, rotateDeg);
      baseOpacity = clamp(lerpProp(prev.opacity, next.opacity, baseOpacity), 0, 1);
    }
  }

  let opacity = baseOpacity;
  let translateX = Number(layer.props?.translateX || 0);
  let translateY = Number(layer.props?.translateY || 0);
  let textRevealPct = 100;
  let visibleCharCount: number | null = null;
  let kineticWordProgress: number[] = [];

  const textStr = typeof layer.props?.text === 'string' ? layer.props.text : '';
  const chars = Array.from(textStr);
  const words = textStr.trim() ? textStr.trim().split(/\s+/) : [];

  switch (rawAnim) {
    case 'fade-in':
      opacity = baseOpacity * clamp(easedEnter, 0, 1);
      break;
    case 'fade-out':
      opacity = baseOpacity * clamp(easedExit, 0, 1);
      break;
    case 'fade-in-out':
      opacity = baseOpacity * Math.min(clamp(easedEnter, 0, 1), clamp(easedExit, 0, 1));
      break;
    case 'slide-in': {
      const dir = String(layer.props?.slideDirection || 'up');
      const offset = (1 - easedEnter) * 110;
      if (dir === 'left') translateX += -offset;
      else if (dir === 'right') translateX += offset;
      else if (dir === 'down') translateY += -offset;
      else translateY += offset;
      opacity = baseOpacity * clamp(easedEnter * 1.15, 0, 1);
      break;
    }
    case 'slide-out': {
      const dir = String(layer.props?.slideDirection || 'down');
      const offset = (1 - easedExit) * 110;
      if (dir === 'left') translateX -= offset;
      else if (dir === 'right') translateX += offset;
      else if (dir === 'up') translateY -= offset;
      else translateY += offset;
      opacity = baseOpacity * clamp(easedExit, 0, 1);
      break;
    }
    case 'scale': {
      const fromScale = Number(layer.props?.scaleFrom ?? 0.65);
      const toScale = Number(layer.props?.scaleTo ?? 1);
      scale = fromScale + (toScale - fromScale) * easedEnter;
      opacity = baseOpacity * clamp(easedEnter * 1.2, 0, 1);
      break;
    }
    case 'rotate': {
      const fromDeg = Number(layer.props?.rotateFrom ?? -18);
      const toDeg = Number(layer.props?.rotateTo ?? 0);
      rotateDeg += fromDeg + (toDeg - fromDeg) * easedEnter;
      break;
    }
    case 'translate': {
      const fromX = Number(layer.props?.fromX ?? -80);
      const toX = Number(layer.props?.toX ?? 0);
      const fromY = Number(layer.props?.fromY ?? 0);
      const toY = Number(layer.props?.toY ?? 0);
      const p = applyDeterministicEasing(localProgress, easingType);
      translateX += fromX + (toX - fromX) * p;
      translateY += fromY + (toY - fromY) * p;
      break;
    }
    case 'opacity': {
      const fromOp = clamp(Number(layer.props?.opacityFrom ?? 0.15), 0, 1);
      const toOp = clamp(Number(layer.props?.opacityTo ?? 1), 0, 1);
      opacity = baseOpacity * (fromOp + (toOp - fromOp) * easedEnter);
      break;
    }
    case 'text-reveal': {
      textRevealPct = clamp(easedEnter * 100, 0, 100);
      translateY += (1 - clamp(easedEnter, 0, 1)) * 18;
      opacity = baseOpacity * clamp(easedEnter * 1.25, 0, 1);
      break;
    }
    case 'typewriter': {
      const revealSpan = clamp(localMs / Math.max(animDur * 1.6, layerDur * 0.72), 0, 1);
      visibleCharCount = Math.floor(revealSpan * chars.length);
      break;
    }
    case 'kinetic-typography': {
      const wordStep = words.length > 0 ? 1 / Math.max(1, words.length + 1) : 1;
      kineticWordProgress = words.map((_, idx) => {
        const wStart = idx * wordStep * 0.75;
        const wT = clamp((localProgress - wStart) / Math.max(0.18, wordStep * 1.6), 0, 1);
        return applyDeterministicEasing(
          wT,
          'spring',
          animSettings?.springDamping,
          animSettings?.springStiffness
        );
      });
      break;
    }
    case 'motion-graphics': {
      scale = 0.94 + 0.08 * Math.sin(localProgress * Math.PI * 2);
      rotateDeg += localProgress * 360;
      break;
    }
    default: {
      // Subtle gentle entrance if layer has no explicit animation key
      if (layer.type === 'text' && enterT < 1) {
        opacity = baseOpacity * clamp(easedEnter * 1.3, 0, 1);
      }
      break;
    }
  }

  return {
    layerId: layer.layerId,
    visible: true,
    x: resolvedX,
    y: resolvedY,
    opacity: clamp(opacity, 0, 1),
    translateX,
    translateY,
    scale: clamp(scale, 0.05, 4),
    rotateDeg,
    textRevealPct,
    visibleCharCount,
    kineticWordProgress,
    motionPulse: 0.5 + 0.5 * Math.sin(localProgress * Math.PI * 2),
    motionOrbitDeg: localProgress * 360
  };
}

export function resolvePlaybackFrame(
  project: ProductionProject,
  timeline: ComputedTimeline,
  rawTimeMs: number
): ResolvedPlaybackFrame {
  const timeMs = clamp(rawTimeMs, 0, timeline.totalDurationMs);
  const frame = Math.min(
    timeline.totalFrames,
    Math.max(0, Math.round((timeMs / 1000) * timeline.fps))
  );
  const progress = timeline.totalDurationMs > 0 ? clamp(timeMs / timeline.totalDurationMs, 0, 1) : 0;

  let sceneIndex = timeline.scenes.findIndex(
    (s) => timeMs >= s.startTimeMs && timeMs < s.endTimeMs
  );
  if (sceneIndex === -1 && timeline.scenes.length > 0) {
    sceneIndex = timeMs >= timeline.totalDurationMs ? timeline.scenes.length - 1 : 0;
  }

  const activeScene = sceneIndex >= 0 ? timeline.scenes[sceneIndex] : null;
  const sceneLocalTimeMs = activeScene
    ? clamp(timeMs - activeScene.startTimeMs, 0, activeScene.durationMs)
    : 0;
  const sceneLocalFrame = activeScene
    ? Math.round((sceneLocalTimeMs / 1000) * timeline.fps)
    : 0;
  const sceneProgress = activeScene
    ? clamp(sceneLocalTimeMs / Math.max(1, activeScene.durationMs), 0, 1)
    : 0;

  let transitionOpacity = 1;
  let transitionTransform = 'none';

  if (activeScene) {
    const trIn = activeScene.transitionIn;
    if (trIn && trIn.type !== 'cut' && trIn.durationMs > 0 && sceneLocalTimeMs < trIn.durationMs) {
      const p = applyDeterministicEasing(
        sceneLocalTimeMs / trIn.durationMs,
        trIn.easing,
        project.animationSettings?.springDamping,
        project.animationSettings?.springStiffness
      );
      if (trIn.type === 'fade' || trIn.type === 'dissolve') {
        transitionOpacity = clamp(p, 0, 1);
      } else if (trIn.type === 'slide-left') {
        transitionOpacity = clamp(p, 0, 1);
        transitionTransform = `translateX(${((1 - p) * 14).toFixed(2)}%)`;
      } else if (trIn.type === 'slide-up') {
        transitionOpacity = clamp(p, 0, 1);
        transitionTransform = `translateY(${((1 - p) * 14).toFixed(2)}%)`;
      } else if (trIn.type === 'zoom') {
        transitionOpacity = clamp(p, 0, 1);
        transitionTransform = `scale(${(0.9 + 0.1 * p).toFixed(4)})`;
      }
    }

    const trOut = activeScene.transitionOut;
    const remainingMs = activeScene.durationMs - sceneLocalTimeMs;
    if (trOut && trOut.type !== 'cut' && trOut.durationMs > 0 && remainingMs < trOut.durationMs) {
      const pOut = applyDeterministicEasing(remainingMs / trOut.durationMs, trOut.easing);
      transitionOpacity = Math.min(transitionOpacity, clamp(pOut, 0, 1));
    }
  }

  const evaluatedLayers: Record<string, EvaluatedLayerFrame> = {};
  if (activeScene) {
    for (const layer of activeScene.scene.layers || []) {
      evaluatedLayers[layer.layerId] = evaluateLayerAnimationAtTime(
        layer,
        sceneLocalTimeMs,
        activeScene.durationMs,
        project.animationSettings
      );
    }
  }

  const activeSubtitles =
    project.subtitles?.enabled && Array.isArray(project.subtitles.items)
      ? project.subtitles.items.filter(
          (cue) => timeMs >= cue.startTimeMs && timeMs <= cue.endTimeMs
        )
      : [];

  return {
    timeMs,
    frame,
    totalFrames: timeline.totalFrames,
    totalDurationMs: timeline.totalDurationMs,
    progress,
    fps: timeline.fps,
    activeScene,
    sceneIndex,
    sceneLocalTimeMs,
    sceneLocalFrame,
    sceneProgress,
    transitionOpacity,
    transitionTransform,
    evaluatedLayers,
    activeSubtitles
  };
}

export function formatTimecodeMs(ms: number): string {
  const safe = Math.max(0, Math.round(ms));
  const totalSec = Math.floor(safe / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  const tenths = Math.floor((safe % 1000) / 100);
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${tenths}`;
}

export function saveProjectPreviewState(projectId: string, state: PersistedPreviewState): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(
      `${PREVIEW_STATE_STORAGE_PREFIX}${projectId}`,
      JSON.stringify(state)
    );
  } catch {
    // Ignore quota / privacy mode errors
  }
}

export function loadProjectPreviewState(projectId: string): PersistedPreviewState | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    const raw = window.localStorage.getItem(`${PREVIEW_STATE_STORAGE_PREFIX}${projectId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedPreviewState>;
    const speed: PlaybackSpeedOption =
      parsed.playbackSpeed === 0.25 ||
      parsed.playbackSpeed === 0.5 ||
      parsed.playbackSpeed === 1 ||
      parsed.playbackSpeed === 1.5 ||
      parsed.playbackSpeed === 2
        ? parsed.playbackSpeed
        : 1;
    const resolution: PreviewResolutionPreset =
      parsed.resolution === '360p' ||
      parsed.resolution === '540p' ||
      parsed.resolution === '720p' ||
      parsed.resolution === '1080p'
        ? parsed.resolution
        : '540p';
    return {
      timeMs: Math.max(0, Number(parsed.timeMs) || 0),
      playbackSpeed: speed,
      resolution,
      updatedAtMs: Number(parsed.updatedAtMs) || Date.now()
    };
  } catch {
    return null;
  }
}
