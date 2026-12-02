import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Maximize2,
  Minimize2,
  Pause,
  Play,
  RotateCcw,
  Sliders,
  Sparkles,
  Trash2,
  Type,
  Volume2,
  VolumeX
} from 'lucide-react';
import type {
  ProductionAspectRatio,
  ProductionEntryMode,
  ProductionProject,
  ProductionRenderConfig
} from '../types/productionStudio';
import {
  buildHardenedSandboxSrcDoc,
  type SandboxFrameMessage,
  transpileProjectCodeForSandbox
} from '../utils/productionSandboxRenderer';
import {
  buildComputedTimeline,
  type BuiltInAnimationType,
  formatTimecodeMs,
  getDimensionsForAspectChoice,
  getPreviewScaleDimensions,
  loadProjectPreviewState,
  type PlaybackSpeedOption,
  type PreviewResolutionPreset,
  resolvePlaybackFrame,
  saveProjectPreviewState
} from '../utils/productionTimelineEngine';

export interface ProductionPreviewPlayerProps {
  project: ProductionProject;
  assetDataMap?: Record<string, string>;
  onUpdateProjectDraft: (patch: {
    renderConfig?: Partial<ProductionRenderConfig>;
    entryMode?: ProductionEntryMode;
    scenes?: ProductionProject['scenes'];
    timeline?: ProductionProject['timeline'];
    subtitles?: ProductionProject['subtitles'];
  }) => void;
  onOpenCodeEditor?: () => void;
}

const SPEED_OPTIONS: PlaybackSpeedOption[] = [0.25, 0.5, 1, 1.5, 2];
const RESOLUTION_OPTIONS: Array<{ value: PreviewResolutionPreset; label: string }> = [
  { value: '360p', label: '360p Fast' },
  { value: '540p', label: '540p Balanced' },
  { value: '720p', label: '720p HD' },
  { value: '1080p', label: '1080p Full' }
];

const ANIMATION_PRESETS: Array<{ value: BuiltInAnimationType; label: string }> = [
  { value: 'none', label: 'None' },
  { value: 'fade-in', label: 'Fade In' },
  { value: 'fade-out', label: 'Fade Out' },
  { value: 'fade-in-out', label: 'Fade In / Out' },
  { value: 'slide-in', label: 'Slide In' },
  { value: 'slide-out', label: 'Slide Out' },
  { value: 'scale', label: 'Scale' },
  { value: 'rotate', label: 'Rotate' },
  { value: 'translate', label: 'Translate' },
  { value: 'opacity', label: 'Opacity' },
  { value: 'text-reveal', label: 'Text Reveal' },
  { value: 'typewriter', label: 'Typewriter' },
  { value: 'kinetic-typography', label: 'Kinetic Typography' },
  { value: 'motion-graphics', label: 'Motion Graphics' }
];

function detectAspectChoice(
  ratio: ProductionAspectRatio,
  width: number,
  height: number
): '16:9' | '9:16' | '1:1' | 'custom' {
  if (ratio === '16:9' && width === 1920 && height === 1080) return '16:9';
  if (ratio === '9:16' && width === 1080 && height === 1920) return '9:16';
  if (ratio === '1:1' && width === 1080 && height === 1080) return '1:1';
  if (ratio === '16:9' || ratio === '9:16' || ratio === '1:1') {
    const expected = getDimensionsForAspectChoice(ratio);
    if (expected.width === width && expected.height === height) return ratio;
  }
  return 'custom';
}

export const ProductionPreviewPlayer: React.FC<ProductionPreviewPlayerProps> = ({
  project,
  assetDataMap,
  onUpdateProjectDraft,
  onOpenCodeEditor
}) => {
  const playerContainerRef = useRef<HTMLDivElement | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const timelineTrackRef = useRef<HTMLDivElement | null>(null);

  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTimeMs, setCurrentTimeMs] = useState<number>(() => {
    const saved = loadProjectPreviewState(project.projectId);
    return saved ? saved.timeMs : 0;
  });
  const [playbackSpeed, setPlaybackSpeed] = useState<PlaybackSpeedOption>(() => {
    const saved = loadProjectPreviewState(project.projectId);
    return saved ? saved.playbackSpeed : 1;
  });
  const [resolution, setResolution] = useState<PreviewResolutionPreset>(() => {
    const saved = loadProjectPreviewState(project.projectId);
    return saved ? saved.resolution : '540p';
  });
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [masterMuted, setMasterMuted] = useState(false);
  const [mobileSubTab, setMobileSubTab] = useState<'preview' | 'timeline' | 'style'>('preview');
  const [isTabHidden, setIsTabHidden] = useState<boolean>(
    typeof document !== 'undefined' ? document.hidden : false
  );
  const [customWidthDraft, setCustomWidthDraft] = useState(project.renderConfig.width);
  const [customHeightDraft, setCustomHeightDraft] = useState(project.renderConfig.height);
  const [isScrubbing, setIsScrubbing] = useState(false);

  const currentTimeRef = useRef(currentTimeMs);
  currentTimeRef.current = currentTimeMs;
  const frameCounterRef = useRef(0);
  const lastUiSyncRef = useRef(0);
  const audioPoolRef = useRef<Map<string, HTMLAudioElement>>(new Map());

  // Restore saved preview state whenever active project or version changes
  useEffect(() => {
    setIsPlaying(false);
    const saved = loadProjectPreviewState(project.projectId);
    const nextTime = saved ? Math.min(saved.timeMs, project.timeline.totalDurationMs || 10000) : 0;
    setCurrentTimeMs(nextTime);
    currentTimeRef.current = nextTime;
    if (saved) {
      setPlaybackSpeed(saved.playbackSpeed);
      setResolution(saved.resolution);
    }
    setCustomWidthDraft(project.renderConfig.width);
    setCustomHeightDraft(project.renderConfig.height);
  }, [project.projectId, project.currentVersionNumber]);

  // Persist preview state locally so Save/Reopen restores exact scrub & speed state
  useEffect(() => {
    const timer = window.setTimeout(() => {
      saveProjectPreviewState(project.projectId, {
        timeMs: currentTimeMs,
        playbackSpeed,
        resolution,
        updatedAtMs: Date.now()
      });
    }, 200);
    return () => window.clearTimeout(timer);
  }, [project.projectId, currentTimeMs, playbackSpeed, resolution]);

  // Background Tab Pause (Performance requirement #10)
  useEffect(() => {
    const onVisibility = () => {
      const hidden = document.hidden;
      setIsTabHidden(hidden);
      if (hidden) {
        setIsPlaying(false);
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);

  // Fullscreen state sync
  useEffect(() => {
    const onFsChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

  const computedTimeline = useMemo(() => buildComputedTimeline(project), [project]);

  const compiledBundle = useMemo(
    () => transpileProjectCodeForSandbox(project),
    [
      project.sourceCode.entryMode,
      project.sourceCode.reactCode,
      project.sourceCode.jsCode,
      project.reactComponents
    ]
  );

  const sandboxSrcDoc = useMemo(
    () => buildHardenedSandboxSrcDoc(project, compiledBundle, assetDataMap),
    [
      project.sourceCode.entryMode,
      project.sourceCode.reactCode,
      project.sourceCode.htmlCode,
      project.sourceCode.cssCode,
      project.scenes.length,
      project.svgGraphics,
      project.renderConfig.width,
      project.renderConfig.height,
      compiledBundle,
      assetDataMap
    ]
  );

  const previewScaleInfo = useMemo(
    () =>
      getPreviewScaleDimensions(
        computedTimeline.width,
        computedTimeline.height,
        resolution
      ),
    [computedTimeline.width, computedTimeline.height, resolution]
  );

  const resolvedFrame = useMemo(
    () => resolvePlaybackFrame(project, computedTimeline, currentTimeMs),
    [project, computedTimeline, currentTimeMs]
  );

  const audioSegments = useMemo(() => {
    const list: Array<{
      key: string;
      assetId: string;
      src: string;
      globalStartMs: number;
      globalEndMs: number;
      trimStartMs: number;
      volume: number;
      label: string;
    }> = [];
    const trackAssetIds = new Set<string>();
    const map = assetDataMap || {};

    for (const track of project.timeline.tracks || []) {
      if (track.kind !== 'audio' || track.muted) continue;
      for (const clip of track.clips || []) {
        if (clip.muted || !clip.assetId) continue;
        const src = map[clip.assetId];
        if (!src || (!src.startsWith('blob:') && !src.startsWith('data:'))) continue;
        trackAssetIds.add(clip.assetId);
        const start = Math.max(0, Number(clip.startMs || 0));
        const dur = Math.max(250, Number(clip.durationMs || 1000));
        list.push({
          key: `track:${track.trackId}:${clip.clipId}`,
          assetId: clip.assetId,
          src,
          globalStartMs: start,
          globalEndMs: start + dur,
          trimStartMs: Math.max(0, Number(clip.trimStartMs || 0)),
          volume: Math.max(0, Math.min(1, Number(clip.volume ?? 1))),
          label: clip.label || 'Audio Clip'
        });
      }
    }

    for (const sc of computedTimeline.scenes) {
      for (const ly of sc.scene.layers) {
        if (!ly.visible || (ly.type !== 'audio' && ly.type !== 'video')) continue;
        const aid = String(ly.props?.assetId || '');
        if (!aid || ly.props?.muted || trackAssetIds.has(aid)) continue;
        const src = map[aid];
        if (!src || (!src.startsWith('blob:') && !src.startsWith('data:'))) continue;
        const start = sc.startTimeMs + Math.max(0, Number(ly.startMs || 0));
        const end = Math.min(
          sc.endTimeMs,
          sc.startTimeMs + Math.max(Number(ly.startMs || 0) + 200, Number(ly.endMs || sc.durationMs))
        );
        list.push({
          key: `layer:${sc.sceneId}:${ly.layerId}`,
          assetId: aid,
          src,
          globalStartMs: start,
          globalEndMs: end,
          trimStartMs: Math.max(0, Number(ly.props?.trimStartMs || 0)),
          volume: Math.max(0, Math.min(1, Number(ly.props?.volume ?? 1))),
          label: ly.name || 'Scene Audio'
        });
      }
    }
    return list;
  }, [project.timeline.tracks, computedTimeline.scenes, assetDataMap]);

  const syncAudioElementsAtTime = useCallback(
    (timeMs: number, playing: boolean) => {
      const pool = audioPoolRef.current;
      const validKeys = new Set(audioSegments.map((s) => s.key));
      for (const [k, el] of pool.entries()) {
        if (!validKeys.has(k)) {
          el.pause();
          el.src = '';
          pool.delete(k);
        }
      }

      for (const seg of audioSegments) {
        let el = pool.get(seg.key);
        if (!el) {
          el = new Audio(seg.src);
          el.preload = 'auto';
          pool.set(seg.key, el);
        } else if (el.src !== seg.src) {
          el.src = seg.src;
        }

        const activeNow =
          playing &&
          !isTabHidden &&
          !masterMuted &&
          timeMs >= seg.globalStartMs &&
          timeMs < seg.globalEndMs;

        el.volume = masterMuted ? 0 : Math.max(0, Math.min(1, seg.volume));
        el.playbackRate = playbackSpeed;

        if (activeNow) {
          const targetSec = Math.max(0, (seg.trimStartMs + (timeMs - seg.globalStartMs)) / 1000);
          try {
            if (Math.abs((el.currentTime || 0) - targetSec) > 0.28) {
              el.currentTime = targetSec;
            }
          } catch {
            // Ignore seek before metadata ready
          }
          if (el.paused) {
            void el.play().catch(() => {});
          }
        } else if (!el.paused) {
          el.pause();
        }
      }
    },
    [audioSegments, isTabHidden, masterMuted, playbackSpeed]
  );

  useEffect(() => {
    syncAudioElementsAtTime(currentTimeMs, isPlaying);
  }, [currentTimeMs, isPlaying, syncAudioElementsAtTime]);

  useEffect(() => {
    return () => {
      for (const el of audioPoolRef.current.values()) {
        el.pause();
        el.src = '';
      }
      audioPoolRef.current.clear();
    };
  }, []);

  const sendFrameToSandbox = useCallback(
    (timeMs: number) => {
      const win = iframeRef.current?.contentWindow;
      if (!win) return;
      const snap = resolvePlaybackFrame(project, computedTimeline, timeMs);
      frameCounterRef.current += 1;
      const msg: SandboxFrameMessage = {
        type: 'STUDIO_RENDER_FRAME',
        frameId: frameCounterRef.current,
        payload: {
          entryMode: project.sourceCode.entryMode,
          frame: snap.frame,
          totalFrames: snap.totalFrames,
          fps: snap.fps,
          timeMs: snap.timeMs,
          timeSec: Number((snap.timeMs / 1000).toFixed(4)),
          progress: snap.progress,
          compositionWidth: computedTimeline.width,
          compositionHeight: computedTimeline.height,
          resolutionPreset: resolution,
          scene: snap.activeScene
            ? {
                sceneId: snap.activeScene.sceneId,
                title: snap.activeScene.title,
                backgroundColor: snap.activeScene.backgroundColor,
                localTimeMs: snap.sceneLocalTimeMs,
                localFrame: snap.sceneLocalFrame,
                progress: snap.sceneProgress,
                transitionOpacity: snap.transitionOpacity,
                transitionTransform: snap.transitionTransform,
                layers: snap.activeScene.scene.layers
              }
            : null,
          evaluatedLayers: snap.evaluatedLayers,
          activeSubtitles: snap.activeSubtitles,
          subtitleConfig: project.subtitles
        }
      };
      win.postMessage(msg, '*');
    },
    [project, computedTimeline, resolution]
  );

  // Sync frame immediately when sandbox reports ready or when project/time changes while paused
  useEffect(() => {
    const onMessage = (ev: MessageEvent) => {
      if (!iframeRef.current || ev.source !== iframeRef.current.contentWindow) return;
      if (ev.data?.type === 'STUDIO_SANDBOX_READY') {
        sendFrameToSandbox(currentTimeRef.current);
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [sendFrameToSandbox]);

  useEffect(() => {
    sendFrameToSandbox(currentTimeMs);
  }, [currentTimeMs, sendFrameToSandbox, sandboxSrcDoc]);

  // Frame-accurate deterministic rAF playback loop
  useEffect(() => {
    if (!isPlaying || isTabHidden) return;
    let rafId = 0;
    let lastTimestamp = performance.now();
    const frameIntervalMs = 1000 / Math.max(1, computedTimeline.fps);

    const tick = (now: number) => {
      const deltaMs = Math.min(100, Math.max(0, now - lastTimestamp));
      lastTimestamp = now;

      let nextTime = currentTimeRef.current + deltaMs * playbackSpeed;
      if (nextTime >= computedTimeline.totalDurationMs) {
        nextTime = computedTimeline.totalDurationMs;
        currentTimeRef.current = nextTime;
        setCurrentTimeMs(nextTime);
        sendFrameToSandbox(nextTime);
        setIsPlaying(false);
        return;
      }

      currentTimeRef.current = nextTime;
      sendFrameToSandbox(nextTime);
      syncAudioElementsAtTime(nextTime, true);

      // Update React timecode UI at most once per composition frame to reduce React re-renders
      if (now - lastUiSyncRef.current >= Math.max(16, frameIntervalMs * 0.85)) {
        lastUiSyncRef.current = now;
        setCurrentTimeMs(nextTime);
      }
      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [isPlaying, isTabHidden, playbackSpeed, computedTimeline.fps, computedTimeline.totalDurationMs, sendFrameToSandbox, syncAudioElementsAtTime]);

  const handleTogglePlay = () => {
    if (isPlaying) {
      setIsPlaying(false);
      return;
    }
    if (currentTimeRef.current >= computedTimeline.totalDurationMs - 10) {
      currentTimeRef.current = 0;
      setCurrentTimeMs(0);
    }
    setIsPlaying(true);
  };

  const handleRestart = () => {
    setIsPlaying(false);
    currentTimeRef.current = 0;
    setCurrentTimeMs(0);
    sendFrameToSandbox(0);
  };

  const seekToTimeMs = useCallback(
    (targetMs: number) => {
      const clamped = Math.max(0, Math.min(computedTimeline.totalDurationMs, targetMs));
      currentTimeRef.current = clamped;
      setCurrentTimeMs(clamped);
      sendFrameToSandbox(clamped);
    },
    [computedTimeline.totalDurationMs, sendFrameToSandbox]
  );

  // Touch & Mouse Pointer Scrubbing on Timeline Track
  const scrubFromClientX = useCallback(
    (clientX: number) => {
      const track = timelineTrackRef.current;
      if (!track) return;
      const rect = track.getBoundingClientRect();
      if (rect.width <= 0) return;
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      seekToTimeMs(ratio * computedTimeline.totalDurationMs);
    },
    [computedTimeline.totalDurationMs, seekToTimeMs]
  );

  const handleToggleFullscreen = async () => {
    const el = playerContainerRef.current;
    if (!el) return;
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else if (el.requestFullscreen) {
        await el.requestFullscreen();
      } else {
        setIsFullscreen((v) => !v);
      }
    } catch {
      setIsFullscreen((v) => !v);
    }
  };

  const aspectChoice = detectAspectChoice(
    project.renderConfig.aspectRatio,
    project.renderConfig.width,
    project.renderConfig.height
  );

  const handleSelectAspect = (choice: '16:9' | '9:16' | '1:1' | 'custom') => {
    const dims = getDimensionsForAspectChoice(
      choice,
      customWidthDraft,
      customHeightDraft
    );
    setCustomWidthDraft(dims.width);
    setCustomHeightDraft(dims.height);
    const mappedRatio: ProductionAspectRatio = choice === 'custom' ? '16:9' : choice;
    onUpdateProjectDraft({
      renderConfig: {
        aspectRatio: mappedRatio,
        width: dims.width,
        height: dims.height
      },
      timeline: {
        ...project.timeline,
        width: dims.width,
        height: dims.height
      }
    });
  };

  const applyCustomDimensions = () => {
    const dims = getDimensionsForAspectChoice('custom', customWidthDraft, customHeightDraft);
    setCustomWidthDraft(dims.width);
    setCustomHeightDraft(dims.height);
    onUpdateProjectDraft({
      renderConfig: {
        width: dims.width,
        height: dims.height
      },
      timeline: {
        ...project.timeline,
        width: dims.width,
        height: dims.height
      }
    });
  };

  // Active text layer for quick Multilingual & Animation editing in Phase 2
  const activeSceneRaw = resolvedFrame.activeScene?.scene || project.scenes[0] || null;
  const firstTextLayer = activeSceneRaw?.layers.find((l) => l.type === 'text') || null;

  const updateActiveTextLayerProp = (propPatch: Record<string, string | number | boolean>) => {
    if (!activeSceneRaw || !firstTextLayer) return;
    const nextScenes = project.scenes.map((sc) => {
      if (sc.sceneId !== activeSceneRaw.sceneId) return sc;
      return {
        ...sc,
        layers: sc.layers.map((ly) =>
          ly.layerId === firstTextLayer.layerId
            ? { ...ly, props: { ...ly.props, ...propPatch } }
            : ly
        )
      };
    });
    onUpdateProjectDraft({
      entryMode: 'scene-json',
      scenes: nextScenes
    });
  };

  const updateActiveSceneDuration = (nextDurationMs: number) => {
    if (!activeSceneRaw) return;
    const clampedDur = Math.max(500, Math.min(60000, Math.round(nextDurationMs)));
    const nextScenes = project.scenes.map((sc) =>
      sc.sceneId === activeSceneRaw.sceneId ? { ...sc, durationMs: clampedDur } : sc
    );
    const totalDurationMs = nextScenes.reduce((acc, s) => acc + s.durationMs, 0);
    onUpdateProjectDraft({
      scenes: nextScenes,
      timeline: {
        ...project.timeline,
        totalDurationMs
      }
    });
  };

  const aspectRatioCss = `${computedTimeline.width} / ${computedTimeline.height}`;

  return (
    <div
      ref={playerContainerRef}
      className={`bg-[#12231D] border border-[#19352A] rounded-2xl p-3 sm:p-5 space-y-4 ${
        isFullscreen ? 'fixed inset-0 z-50 rounded-none overflow-y-auto bg-[#0B1512]' : ''
      }`}
    >
      {/* Top Preview Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 flex-wrap">
          <span className="text-xs font-bold text-[#F4F8F5]">
            Live Preview Player
          </span>
          <span className="text-[11px] font-mono tabular-nums text-[#42D9A0]">
            {computedTimeline.width}×{computedTimeline.height} · {computedTimeline.fps} FPS
          </span>
          <span className="text-[11px] font-mono text-[#A2B5AA]">
            ({previewScaleInfo.renderWidth}×{previewScaleInfo.renderHeight} preview)
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <select
            aria-label="Preview Entry Mode"
            value={project.sourceCode.entryMode}
            onChange={(e) =>
              onUpdateProjectDraft({ entryMode: e.target.value as ProductionEntryMode })
            }
            className="px-2.5 py-1.5 rounded-lg bg-[#0B1512] border border-[#19352A] text-xs text-[#F4F8F5] min-h-[36px]"
          >
            <option value="react">Mode: React / TSX</option>
            <option value="html">Mode: HTML / CSS / JS</option>
            <option value="scene-json">Mode: Scene JSON</option>
          </select>

          <select
            aria-label="Preview Resolution"
            value={resolution}
            onChange={(e) => setResolution(e.target.value as PreviewResolutionPreset)}
            className="px-2.5 py-1.5 rounded-lg bg-[#0B1512] border border-[#19352A] text-xs font-mono text-[#F4F8F5] min-h-[36px]"
          >
            {RESOLUTION_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>

          {onOpenCodeEditor && (
            <button
              type="button"
              onClick={onOpenCodeEditor}
              className="px-2.5 py-1.5 rounded-lg bg-[#0B1512] hover:bg-[#19352A] border border-[#19352A] text-xs text-[#F4F8F5] whitespace-nowrap min-h-[36px] cursor-pointer"
            >
              Code Panel
            </button>
          )}
        </div>
      </div>

      {/* Mobile Sub-Tabs for Preview vs Timeline vs Typography/Ratio */}
      <div className="grid grid-cols-3 gap-1 bg-[#0B1512] p-1 rounded-xl border border-[#19352A] sm:hidden">
        <button
          type="button"
          onClick={() => setMobileSubTab('preview')}
          className={`py-2 rounded-lg text-xs font-semibold cursor-pointer ${
            mobileSubTab === 'preview' ? 'bg-[#19352A] text-[#42D9A0]' : 'text-[#A2B5AA]'
          }`}
        >
          Preview
        </button>
        <button
          type="button"
          onClick={() => setMobileSubTab('timeline')}
          className={`py-2 rounded-lg text-xs font-semibold cursor-pointer ${
            mobileSubTab === 'timeline' ? 'bg-[#19352A] text-[#42D9A0]' : 'text-[#A2B5AA]'
          }`}
        >
          Timeline
        </button>
        <button
          type="button"
          onClick={() => setMobileSubTab('style')}
          className={`py-2 rounded-lg text-xs font-semibold cursor-pointer ${
            mobileSubTab === 'style' ? 'bg-[#19352A] text-[#42D9A0]' : 'text-[#A2B5AA]'
          }`}
        >
          Ratio &amp; Font
        </button>
      </div>

      {/* Sandboxed Video Stage Viewport */}
      <div className={mobileSubTab !== 'preview' ? 'hidden sm:block' : 'block'}>
        <div className="w-full rounded-xl bg-[#060C0A] border border-[#19352A] p-2 sm:p-3 flex items-center justify-center min-h-[240px] sm:min-h-[320px] max-h-[62vh] overflow-hidden">
          <div
            style={{ aspectRatio: aspectRatioCss }}
            className="relative max-w-full max-h-[56vh] w-auto h-full min-h-[200px] rounded-lg overflow-hidden border border-[#19352A] bg-[#0B1512]"
          >
            <iframe
              ref={iframeRef}
              title="Sandboxed Code-to-Video Stage"
              sandbox="allow-scripts"
              srcDoc={sandboxSrcDoc}
              onLoad={() => sendFrameToSandbox(currentTimeRef.current)}
              className="w-full h-full border-0 block"
            />
          </div>
        </div>
      </div>

      {/* Primary Player Controls Bar (Thumb-friendly >= 44px touch targets on mobile) */}
      <div className="bg-[#0B1512] border border-[#19352A] rounded-xl p-2.5 sm:p-3 space-y-3">
        {/* Precision Seek Range Slider */}
        <div className="flex items-center gap-3">
          <span className="text-xs font-mono tabular-nums text-[#42D9A0] shrink-0">
            {formatTimecodeMs(resolvedFrame.timeMs)}
          </span>
          <input
            type="range"
            aria-label="Timeline Seek"
            min={0}
            max={computedTimeline.totalDurationMs}
            step={Math.max(10, Math.round(1000 / computedTimeline.fps))}
            value={Math.round(resolvedFrame.timeMs)}
            onChange={(e) => {
              setIsPlaying(false);
              seekToTimeMs(Number(e.target.value));
            }}
            className="flex-1 accent-[#16A36A] h-6 cursor-pointer"
          />
          <span className="text-xs font-mono tabular-nums text-[#A2B5AA] shrink-0">
            {formatTimecodeMs(computedTimeline.totalDurationMs)}
          </span>
        </div>

        {/* Transport & Speed Controls */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleTogglePlay}
              aria-label={isPlaying ? 'Pause' : 'Play'}
              className="min-h-[44px] px-4 rounded-xl bg-[#16A36A] hover:bg-[#16A36A]/90 text-xs font-semibold text-[#F4F8F5] inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
            >
              {isPlaying ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4 fill-current" />}
              <span>{isPlaying ? 'Pause' : 'Play'}</span>
            </button>

            <button
              type="button"
              onClick={handleRestart}
              aria-label="Restart"
              className="min-h-[44px] min-w-[44px] px-3 rounded-xl bg-[#12231D] hover:bg-[#19352A] border border-[#19352A] text-xs font-medium text-[#F4F8F5] inline-flex items-center justify-center gap-1.5 whitespace-nowrap cursor-pointer"
            >
              <RotateCcw className="w-4 h-4 text-[#42D9A0]" />
              <span className="hidden sm:inline">Restart</span>
            </button>

            <div className="px-2.5 py-2 rounded-xl bg-[#12231D] border border-[#19352A] text-[11px] font-mono tabular-nums text-[#F4F8F5] whitespace-nowrap">
              Frame {String(resolvedFrame.frame).padStart(3, '0')} /{' '}
              {String(resolvedFrame.totalFrames).padStart(3, '0')}
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setMasterMuted((m) => !m)}
              aria-label={masterMuted ? 'Unmute Audio' : 'Mute Audio'}
              title={masterMuted ? 'Unmute Audio' : 'Mute Audio'}
              className={`min-h-[44px] min-w-[44px] px-2.5 rounded-xl border text-xs inline-flex items-center justify-center cursor-pointer ${
                masterMuted
                  ? 'bg-red-950/60 border-red-700/50 text-red-300'
                  : 'bg-[#12231D] hover:bg-[#19352A] border-[#19352A] text-[#42D9A0]'
              }`}
            >
              {masterMuted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
            </button>

            <select
              aria-label="Playback Speed"
              value={playbackSpeed}
              onChange={(e) => setPlaybackSpeed(Number(e.target.value) as PlaybackSpeedOption)}
              className="min-h-[44px] px-2.5 rounded-xl bg-[#12231D] border border-[#19352A] text-xs font-mono tabular-nums text-[#F4F8F5]"
            >
              {SPEED_OPTIONS.map((sp) => (
                <option key={sp} value={sp}>
                  {sp}x
                </option>
              ))}
            </select>

            <button
              type="button"
              onClick={() => void handleToggleFullscreen()}
              aria-label={isFullscreen ? 'Exit Fullscreen' : 'Fullscreen'}
              className="min-h-[44px] min-w-[44px] px-3 rounded-xl bg-[#12231D] hover:bg-[#19352A] border border-[#19352A] text-xs font-medium text-[#F4F8F5] inline-flex items-center justify-center gap-1.5 whitespace-nowrap cursor-pointer"
            >
              {isFullscreen ? (
                <Minimize2 className="w-4 h-4 text-[#42D9A0]" />
              ) : (
                <Maximize2 className="w-4 h-4 text-[#42D9A0]" />
              )}
              <span className="hidden md:inline">
                {isFullscreen ? 'Exit Fullscreen' : 'Fullscreen'}
              </span>
            </button>
          </div>
        </div>
      </div>

      {/* Touch-Friendly Horizontal Timeline Engine Scrubber & Scene Track */}
      <div
        className={`bg-[#0B1512] border border-[#19352A] rounded-xl p-3 space-y-3 ${
          mobileSubTab === 'timeline' ? 'block' : 'hidden sm:block'
        }`}
      >
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="font-semibold text-[#F4F8F5] flex items-center gap-2">
            <span>Timeline Track ({computedTimeline.scenes.length} Scenes)</span>
            {resolvedFrame.activeScene && (
              <span className="font-mono text-[11px] text-[#42D9A0]">
                Active: {resolvedFrame.activeScene.sceneId} · Frame{' '}
                {resolvedFrame.sceneLocalFrame}/{resolvedFrame.activeScene.frameCount}
              </span>
            )}
          </div>
          <span className="text-[11px] text-[#A2B5AA]">
            Drag horizontally to scrub frame-by-frame
          </span>
        </div>

        {/* Horizontal Touch-Scrubbing Multi-Scene Bar */}
        <div
          ref={timelineTrackRef}
          role="slider"
          aria-label="Touch Timeline Scrubber"
          aria-valuemin={0}
          aria-valuemax={computedTimeline.totalDurationMs}
          aria-valuenow={Math.round(resolvedFrame.timeMs)}
          tabIndex={0}
          onPointerDown={(e) => {
            setIsPlaying(false);
            setIsScrubbing(true);
            (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
            scrubFromClientX(e.clientX);
          }}
          onPointerMove={(e) => {
            if (!isScrubbing) return;
            scrubFromClientX(e.clientX);
          }}
          onPointerUp={() => setIsScrubbing(false)}
          onPointerCancel={() => setIsScrubbing(false)}
          className="relative w-full min-h-[56px] rounded-xl bg-[#12231D] border border-[#19352A] flex overflow-hidden select-none touch-none cursor-ew-resize"
        >
          {computedTimeline.scenes.map((sc) => {
            const widthPct = (sc.durationMs / computedTimeline.totalDurationMs) * 100;
            const isCurrent = resolvedFrame.activeScene?.sceneId === sc.sceneId;
            return (
              <div
                key={sc.sceneId}
                style={{ width: `${widthPct}%` }}
                className={`h-full p-2 border-r border-[#19352A] last:border-r-0 flex flex-col justify-between overflow-hidden ${
                  isCurrent ? 'bg-[#19352A]/85' : 'bg-[#12231D]/80'
                }`}
              >
                <div className="text-[11px] font-semibold text-[#F4F8F5] truncate">
                  {sc.title}
                </div>
                <div className="text-[10px] font-mono tabular-nums text-[#A2B5AA] truncate">
                  {formatTimecodeMs(sc.startTimeMs)}–{formatTimecodeMs(sc.endTimeMs)} ·{' '}
                  {sc.frameCount}f
                </div>
              </div>
            );
          })}

          {/* Playhead Needle */}
          <div
            style={{
              left: `${(resolvedFrame.progress * 100).toFixed(3)}%`
            }}
            className="absolute top-0 bottom-0 w-0.5 bg-[#42D9A0] pointer-events-none"
          >
            <div className="w-3 h-3 -ml-[5px] bg-[#42D9A0] rounded-b-sm" />
          </div>
        </div>

        {/* Scene Metadata List (Start/End/Duration/Frames/Transition/Animation Data) */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          {computedTimeline.scenes.map((sc) => {
            const active = resolvedFrame.activeScene?.sceneId === sc.sceneId;
            return (
              <button
                key={sc.sceneId}
                type="button"
                onClick={() => {
                  setIsPlaying(false);
                  seekToTimeMs(sc.startTimeMs);
                }}
                className={`text-left p-2.5 rounded-xl border transition-colors cursor-pointer ${
                  active
                    ? 'bg-[#19352A]/70 border-[#16A36A]'
                    : 'bg-[#12231D] border-[#19352A] hover:border-[#16A36A]/50'
                }`}
              >
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="font-semibold text-[#F4F8F5] truncate">{sc.title}</span>
                  <span className="font-mono tabular-nums text-[11px] text-[#42D9A0] shrink-0">
                    {sc.sceneId}
                  </span>
                </div>
                <div className="text-[11px] font-mono tabular-nums text-[#A2B5AA] mt-1 flex flex-wrap gap-x-2">
                  <span>
                    {formatTimecodeMs(sc.startTimeMs)}→{formatTimecodeMs(sc.endTimeMs)}
                  </span>
                  <span>· {(sc.durationMs / 1000).toFixed(1)}s</span>
                  <span>· {sc.frameCount} frames</span>
                  <span>· {sc.transitionIn?.type || 'cut'}</span>
                  <span>· {sc.animationSummary}</span>
                </div>
              </button>
            );
          })}
        </div>

        {/* Synchronized Audio Track Clips (VoiceLab TTS & Uploaded Audio) */}
        {project.timeline.tracks.some((t) => t.kind === 'audio' && t.clips.length > 0) && (
          <div className="pt-2 border-t border-[#19352A] space-y-2">
            <div className="text-[11px] font-semibold text-[#42D9A0] flex items-center gap-1.5">
              <Volume2 className="w-3.5 h-3.5" />
              <span>Audio Timeline Clips</span>
            </div>
            <div className="space-y-1.5">
              {project.timeline.tracks
                .filter((t) => t.kind === 'audio')
                .flatMap((tr) =>
                  tr.clips.map((cl) => ({ trackId: tr.trackId, clip: cl }))
                )
                .map(({ trackId, clip }) => (
                  <div
                    key={clip.clipId}
                    className="p-2 rounded-xl bg-[#12231D] border border-[#19352A] flex flex-wrap items-center justify-between gap-2 text-xs"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="font-semibold text-[#F4F8F5] truncate">{clip.label}</div>
                      <div className="text-[10px] font-mono tabular-nums text-[#A2B5AA]">
                        {formatTimecodeMs(clip.startMs)} →{' '}
                        {formatTimecodeMs(clip.startMs + clip.durationMs)} · Vol{' '}
                        {Math.round(Number(clip.volume ?? 1) * 100)}%
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        onClick={() => {
                          const nextTracks = project.timeline.tracks.map((tr) =>
                            tr.trackId === trackId
                              ? {
                                  ...tr,
                                  clips: tr.clips.map((c) =>
                                    c.clipId === clip.clipId ? { ...c, muted: !c.muted } : c
                                  )
                                }
                              : tr
                          );
                          onUpdateProjectDraft({
                            timeline: { ...project.timeline, tracks: nextTracks }
                          });
                        }}
                        className="px-2.5 py-1.5 rounded-lg bg-[#0B1512] border border-[#19352A] text-[11px] text-[#F4F8F5] cursor-pointer"
                      >
                        {clip.muted ? 'Unmute' : 'Mute'}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          const nextTracks = project.timeline.tracks.map((tr) =>
                            tr.trackId === trackId
                              ? {
                                  ...tr,
                                  clips: tr.clips.filter((c) => c.clipId !== clip.clipId)
                                }
                              : tr
                          );
                          onUpdateProjectDraft({
                            timeline: { ...project.timeline, tracks: nextTracks }
                          });
                        }}
                        aria-label="Remove Audio Clip"
                        className="p-1.5 rounded-lg bg-[#0B1512] hover:bg-red-950/70 border border-[#19352A] text-red-300 cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                ))}
            </div>
          </div>
        )}
      </div>

      {/* Aspect Ratio, Animation & Multilingual Text Inspector */}
      <div
        className={`bg-[#0B1512] border border-[#19352A] rounded-xl p-3 space-y-3 ${
          mobileSubTab === 'style' ? 'block' : 'hidden sm:block'
        }`}
      >
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
          {/* Aspect Ratio & Custom Dimensions */}
          <div className="space-y-2">
            <div className="font-semibold text-[#F4F8F5] flex items-center gap-1.5">
              <Sliders className="w-3.5 h-3.5 text-[#42D9A0]" />
              <span>Aspect Ratio &amp; FPS</span>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {(['16:9', '9:16', '1:1', 'custom'] as const).map((ratioOpt) => (
                <button
                  key={ratioOpt}
                  type="button"
                  onClick={() => handleSelectAspect(ratioOpt)}
                  className={`px-3 py-1.5 rounded-lg text-xs font-mono cursor-pointer min-h-[36px] ${
                    aspectChoice === ratioOpt
                      ? 'bg-[#16A36A] text-[#F4F8F5] font-semibold'
                      : 'bg-[#12231D] border border-[#19352A] text-[#A2B5AA] hover:text-[#F4F8F5]'
                  }`}
                >
                  {ratioOpt === 'custom' ? 'Custom' : ratioOpt}
                </button>
              ))}
              <select
                aria-label="Composition FPS"
                value={computedTimeline.fps}
                onChange={(e) =>
                  onUpdateProjectDraft({
                    renderConfig: { fps: Number(e.target.value) as 24 | 30 | 60 },
                    timeline: { ...project.timeline, fps: Number(e.target.value) }
                  })
                }
                className="px-2.5 py-1.5 rounded-lg bg-[#12231D] border border-[#19352A] font-mono text-[#F4F8F5] min-h-[36px]"
              >
                <option value={24}>24 FPS</option>
                <option value={30}>30 FPS</option>
                <option value={60}>60 FPS</option>
              </select>
            </div>

            {aspectChoice === 'custom' && (
              <div className="flex items-center gap-2 pt-1">
                <input
                  type="number"
                  min={240}
                  max={3840}
                  value={customWidthDraft}
                  onChange={(e) => setCustomWidthDraft(Number(e.target.value))}
                  aria-label="Custom Width"
                  className="w-24 px-2.5 py-1.5 rounded-lg bg-[#12231D] border border-[#19352A] font-mono text-[#F4F8F5]"
                />
                <span className="text-[#A2B5AA]">×</span>
                <input
                  type="number"
                  min={240}
                  max={3840}
                  value={customHeightDraft}
                  onChange={(e) => setCustomHeightDraft(Number(e.target.value))}
                  aria-label="Custom Height"
                  className="w-24 px-2.5 py-1.5 rounded-lg bg-[#12231D] border border-[#19352A] font-mono text-[#F4F8F5]"
                />
                <button
                  type="button"
                  onClick={applyCustomDimensions}
                  className="px-3 py-1.5 rounded-lg bg-[#19352A] hover:bg-[#16A36A] text-[#F4F8F5] font-semibold cursor-pointer"
                >
                  Apply
                </button>
              </div>
            )}
          </div>

          {/* Active Scene Duration, Animation Preset & Multilingual Text Tester */}
          <div className="space-y-2">
            <div className="font-semibold text-[#F4F8F5] flex items-center gap-1.5">
              <Sparkles className="w-3.5 h-3.5 text-[#42D9A0]" />
              <span>Scene Animation &amp; Multilingual Typography</span>
            </div>

            {activeSceneRaw && firstTextLayer ? (
              <div className="grid grid-cols-2 gap-2">
                <select
                  aria-label="Layer Animation Preset"
                  value={String(firstTextLayer.props?.animation || 'none')}
                  onChange={(e) =>
                    updateActiveTextLayerProp({ animation: e.target.value })
                  }
                  className="px-2.5 py-1.5 rounded-lg bg-[#12231D] border border-[#19352A] text-[#F4F8F5] min-h-[36px]"
                >
                  {ANIMATION_PRESETS.map((an) => (
                    <option key={an.value} value={an.value}>
                      Anim: {an.label}
                    </option>
                  ))}
                </select>

                <div className="flex items-center gap-1.5">
                  <span className="text-[11px] text-[#A2B5AA] shrink-0">Scene (s):</span>
                  <input
                    type="number"
                    min={0.5}
                    max={60}
                    step={0.5}
                    value={Number((activeSceneRaw.durationMs / 1000).toFixed(1))}
                    onChange={(e) =>
                      updateActiveSceneDuration(Number(e.target.value) * 1000)
                    }
                    className="w-full px-2 py-1.5 rounded-lg bg-[#12231D] border border-[#19352A] font-mono tabular-nums text-[#F4F8F5]"
                  />
                </div>

                <div className="col-span-2 flex items-center gap-2">
                  <Type className="w-3.5 h-3.5 text-[#42D9A0] shrink-0" />
                  <input
                    type="text"
                    aria-label="Preview Headline Text"
                    value={String(firstTextLayer.props?.text || '')}
                    onChange={(e) => updateActiveTextLayerProp({ text: e.target.value })}
                    placeholder="বাংলা / हिन्दी / English text..."
                    className="flex-1 min-w-0 px-2.5 py-1.5 rounded-lg bg-[#12231D] border border-[#19352A] text-[#F4F8F5]"
                  />
                  <select
                    aria-label="Text Direction"
                    value={String(firstTextLayer.props?.direction || 'auto')}
                    onChange={(e) =>
                      updateActiveTextLayerProp({ direction: e.target.value })
                    }
                    className="px-2 py-1.5 rounded-lg bg-[#12231D] border border-[#19352A] text-[11px] font-mono text-[#F4F8F5]"
                  >
                    <option value="auto">DIR: Auto</option>
                    <option value="ltr">LTR</option>
                    <option value="rtl">RTL</option>
                  </select>
                </div>
              </div>
            ) : (
              <p className="text-[11px] text-[#A2B5AA]">
                Active scene uses code composition ({project.sourceCode.entryMode}). Switch to Scene JSON or open Code Editor to customize text animations.
              </p>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
