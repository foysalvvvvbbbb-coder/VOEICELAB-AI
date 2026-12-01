import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlignCenterHorizontal,
  AlignCenterVertical,
  AlignEndHorizontal,
  AlignEndVertical,
  AlignStartHorizontal,
  AlignStartVertical,
  ArrowDown,
  ArrowUp,
  Clapperboard,
  Copy,
  Eye,
  EyeOff,
  FileAudio,
  Film,
  FolderOpen,
  Grid,
  Image as ImageIcon,
  Layers,
  Lock,
  Magnet,
  Maximize,
  Pause,
  Play,
  Plus,
  Redo2,
  RotateCw,
  Save,
  Shapes,
  Sparkles,
  Trash2,
  Type,
  Undo2,
  Unlock,
  Upload,
  Volume2,
  ZoomIn,
  ZoomOut
} from 'lucide-react';
import type {
  ProductionAssetRef,
  ProductionLayer,
  ProductionLayerKeyframe,
  ProductionLayerType,
  ProductionProject,
  ProductionScene
} from '../types/productionStudio';
import { ensureSessionInitialized, resolveApiUrl, getCachedSessionTokenHeader } from '../utils/apiClient';
import { auth, IS_FIREBASE_CONFIGURED } from '../firebase';
import {
  addOrUpdateLayerKeyframe,
  alignLayerInComposition,
  type CanvasAlignmentKind,
  type CanvasHistoryState,
  cloneScenesSnapshot,
  computeDragWithGuides,
  createHistoryStack,
  createLayerForScene,
  createLayerFromAssetRef,
  deleteLayerKeyframe,
  duplicateLayerInScene,
  duplicateLayerKeyframe,
  pushHistorySnapshot,
  redoHistory,
  reorderLayerZIndex,
  sanitizeClientSvgMarkup,
  undoHistory
} from '../utils/productionCanvasEngine';
import { evaluateLayerAnimationAtTime, formatTimecodeMs } from '../utils/productionTimelineEngine';

export interface ProductionVisualEditorProps {
  project: ProductionProject;
  assetDataMap: Record<string, string>;
  autosaveEnabled: boolean;
  savingProject: boolean;
  onCommitScenesChange: (nextScenes: ProductionScene[], nextEntryMode?: 'scene-json') => void;
  onAssetUploaded: (assetId: string, dataUri: string, updatedImages: ProductionAssetRef[]) => void;
  onSaveProject: (createSnapshot: boolean) => Promise<void>;
  onSwitchToPreview: () => void;
}

type ResizeHandle = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w';

const RESIZE_HANDLES: Array<{
  id: ResizeHandle;
  cursor: string;
  style: React.CSSProperties;
}> = [
  { id: 'nw', cursor: 'nwse-resize', style: { left: -7, top: -7 } },
  { id: 'n', cursor: 'ns-resize', style: { left: '50%', top: -7, transform: 'translateX(-50%)' } },
  { id: 'ne', cursor: 'nesw-resize', style: { right: -7, top: -7 } },
  { id: 'e', cursor: 'ew-resize', style: { right: -7, top: '50%', transform: 'translateY(-50%)' } },
  { id: 'se', cursor: 'nwse-resize', style: { right: -7, bottom: -7 } },
  { id: 's', cursor: 'ns-resize', style: { left: '50%', bottom: -7, transform: 'translateX(-50%)' } },
  { id: 'sw', cursor: 'nesw-resize', style: { left: -7, bottom: -7 } },
  { id: 'w', cursor: 'ew-resize', style: { left: -7, top: '50%', transform: 'translateY(-50%)' } }
];

const FONT_FAMILY_OPTIONS = [
  'Hind Siliguri',
  'Noto Sans Bengali',
  'Noto Sans Devanagari',
  'Plus Jakarta Sans',
  'IBM Plex Mono',
  'Playfair Display',
  'system-ui'
];

const LAYER_CREATE_OPTIONS: Array<{ type: ProductionLayerType; label: string }> = [
  { type: 'text', label: 'Text' },
  { type: 'image', label: 'Image' },
  { type: 'svg', label: 'SVG' },
  { type: 'shape', label: 'Shape' },
  { type: 'background', label: 'Background' },
  { type: 'animation', label: 'Animation' },
  { type: 'custom-graphic', label: 'Graphic' },
  { type: 'video', label: 'Video' },
  { type: 'audio', label: 'Audio' }
];

export const ProductionVisualEditor: React.FC<ProductionVisualEditorProps> = ({
  project,
  assetDataMap,
  autosaveEnabled,
  savingProject,
  onCommitScenesChange,
  onAssetUploaded,
  onSaveProject,
  onSwitchToPreview
}) => {
  const compWidth = Math.max(240, project.renderConfig.width || 1920);
  const compHeight = Math.max(240, project.renderConfig.height || 1080);

  const [activeSceneId, setActiveSceneId] = useState<string>(
    () => project.scenes[0]?.sceneId || ''
  );
  const [selectedLayerId, setSelectedLayerId] = useState<string | null>(
    () => project.scenes[0]?.layers[0]?.layerId || null
  );
  const [rightTab, setRightTab] = useState<'layers' | 'edit' | 'keyframes'>('layers');
  const [mobilePanel, setMobilePanel] = useState<'canvas' | 'layers' | 'edit' | 'keyframes'>('canvas');
  const [showAssetDrawer, setShowAssetDrawer] = useState(false);

  // Visual Canvas View Controls
  const [showGrid, setShowGrid] = useState(true);
  const [snapToGrid, setSnapToGrid] = useState(true);
  const [zoomFactor, setZoomFactor] = useState(1);
  const [fitScale, setFitScale] = useState(0.4);
  const [activeGuides, setActiveGuides] = useState<{ x: boolean; y: boolean }>({
    x: false,
    y: false
  });

  // Scene Playhead for Keyframe Preview right on Canvas
  const [sceneTimeMs, setSceneTimeMs] = useState(0);
  const [isPlayingScene, setIsPlayingScene] = useState(false);

  // Undo/Redo History (reset cleanly when switching projects or restoring versions)
  const [history, setHistory] = useState<CanvasHistoryState>(() => createHistoryStack());
  const gestureStartScenesRef = useRef<ProductionScene[] | null>(null);

  // Layer list virtualization scroll state
  const [layerScrollTop, setLayerScrollTop] = useState(0);

  // Asset replacement upload states
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const replaceLayerTargetRef = useRef<string | null>(null);
  const [uploadingImage, setUploadingImage] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const textInputRef = useRef<HTMLTextAreaElement | null>(null);

  // Canvas Container Refs & Touch Pinch Tracking
  const viewportBoxRef = useRef<HTMLDivElement | null>(null);
  const activePointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const pinchBaseRef = useRef<{ dist: number; zoom: number } | null>(null);

  const activeInteractionRef = useRef<
    | {
        mode: 'drag';
        pointerId: number;
        layerId: string;
        startClientX: number;
        startClientY: number;
        origX: number;
        origY: number;
        width: number;
        height: number;
      }
    | {
        mode: 'resize';
        pointerId: number;
        layerId: string;
        handle: ResizeHandle;
        startClientX: number;
        startClientY: number;
        origX: number;
        origY: number;
        origW: number;
        origH: number;
      }
    | {
        mode: 'rotate';
        pointerId: number;
        layerId: string;
        centerClientX: number;
        centerClientY: number;
      }
    | null
  >(null);

  const dirtyForAutosaveRef = useRef(false);

  // Reset history & scene selection on project change or version restore
  useEffect(() => {
    dirtyForAutosaveRef.current = false;
    setHistory(createHistoryStack());
    setIsPlayingScene(false);
    setSceneTimeMs(0);
    setActiveSceneId((prev) =>
      project.scenes.some((s) => s.sceneId === prev)
        ? prev
        : project.scenes[0]?.sceneId || ''
    );
  }, [project.projectId, project.currentVersionNumber]);

  const activeScene = useMemo(() => {
    return project.scenes.find((s) => s.sceneId === activeSceneId) || project.scenes[0] || null;
  }, [project.scenes, activeSceneId]);

  const activeLayersSorted = useMemo(() => {
    if (!activeScene) return [];
    return [...activeScene.layers].sort((a, b) => (a.zIndex || 0) - (b.zIndex || 0));
  }, [activeScene]);

  const selectedLayer = useMemo(() => {
    if (!activeScene || !selectedLayerId) return null;
    return activeScene.layers.find((l) => l.layerId === selectedLayerId) || null;
  }, [activeScene, selectedLayerId]);

  const insertableProjectAssets = useMemo<ProductionAssetRef[]>(() => {
    return [...project.images, ...project.videoAssets, ...project.audioAssets];
  }, [project.images, project.videoAssets, project.audioAssets]);

  const fontOptions = useMemo(() => {
    const custom = (project.fonts || [])
      .filter((f) => f.source === 'custom' && f.family)
      .map((f) => f.family);
    return Array.from(new Set([...FONT_FAMILY_OPTIONS, ...custom]));
  }, [project.fonts]);

  // Keep selectedLayerId valid when switching scenes
  useEffect(() => {
    if (!activeScene) {
      setSelectedLayerId(null);
      return;
    }
    if (!selectedLayerId || !activeScene.layers.some((l) => l.layerId === selectedLayerId)) {
      setSelectedLayerId(activeScene.layers[0]?.layerId || null);
    }
  }, [activeScene, selectedLayerId]);

  // Compute responsive Fit-to-Screen scale whenever container or composition ratio resizes
  useEffect(() => {
    const el = viewportBoxRef.current;
    if (!el) return;
    const recalc = () => {
      const rect = el.getBoundingClientRect();
      const pad = 36;
      const availW = Math.max(200, rect.width - pad);
      const availH = Math.max(200, rect.height - pad);
      const next = Math.min(availW / compWidth, availH / compHeight);
      setFitScale(Math.max(0.12, Math.min(1.5, next)));
    };
    recalc();
    if (typeof ResizeObserver !== 'undefined') {
      const obs = new ResizeObserver(recalc);
      obs.observe(el);
      return () => obs.disconnect();
    }
    window.addEventListener('resize', recalc);
    return () => window.removeEventListener('resize', recalc);
  }, [compWidth, compHeight, mobilePanel]);

  const effectiveScale = fitScale * zoomFactor;

  // Mini Keyframe Playback Loop inside Visual Canvas
  useEffect(() => {
    if (!isPlayingScene || !activeScene) return;
    let rafId = 0;
    let last = performance.now();
    const maxDur = Math.max(500, activeScene.durationMs || 4000);
    const tick = (now: number) => {
      const dt = Math.min(80, Math.max(0, now - last));
      last = now;
      setSceneTimeMs((prev) => {
        const next = prev + dt;
        if (next >= maxDur) {
          setIsPlayingScene(false);
          return maxDur;
        }
        return next;
      });
      rafId = window.requestAnimationFrame(tick);
    };
    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [isPlayingScene, activeScene]);

  // Evaluated frame state for all layers at `sceneTimeMs` (Keyframe Interpolation!)
  const evaluatedLayerMap = useMemo(() => {
    const map: Record<string, ReturnType<typeof evaluateLayerAnimationAtTime>> = {};
    if (!activeScene) return map;
    for (const ly of activeScene.layers) {
      map[ly.layerId] = evaluateLayerAnimationAtTime(
        ly,
        sceneTimeMs,
        activeScene.durationMs || 4000,
        project.animationSettings
      );
    }
    return map;
  }, [activeScene, sceneTimeMs, project.animationSettings]);

  const mutateActiveSceneLayers = useCallback(
    (
      updater: (layers: ProductionLayer[]) => ProductionLayer[],
      recordHistory = true,
      switchToSceneMode = true
    ) => {
      if (!activeScene) return;
      if (recordHistory) {
        setHistory((h) => pushHistorySnapshot(h, project.scenes));
      }
      dirtyForAutosaveRef.current = true;
      const nextScenes = project.scenes.map((sc) =>
        sc.sceneId === activeScene.sceneId ? { ...sc, layers: updater(sc.layers) } : sc
      );
      onCommitScenesChange(nextScenes, switchToSceneMode ? 'scene-json' : undefined);
    },
    [activeScene, project.scenes, onCommitScenesChange]
  );

  const updateSelectedLayer = useCallback(
    (patch: Partial<ProductionLayer>, recordHistory = true) => {
      if (!selectedLayerId) return;
      mutateActiveSceneLayers(
        (layers) =>
          layers.map((l) => (l.layerId === selectedLayerId ? { ...l, ...patch } : l)),
        recordHistory
      );
    },
    [selectedLayerId, mutateActiveSceneLayers]
  );

  const updateSelectedLayerProps = useCallback(
    (propPatch: Record<string, string | number | boolean | null>, recordHistory = true) => {
      if (!selectedLayerId) return;
      mutateActiveSceneLayers(
        (layers) =>
          layers.map((l) =>
            l.layerId === selectedLayerId ? { ...l, props: { ...l.props, ...propPatch } } : l
          ),
        recordHistory
      );
    },
    [selectedLayerId, mutateActiveSceneLayers]
  );

  const handleUndo = useCallback(() => {
    const res = undoHistory(history, project.scenes);
    if (!res) return;
    dirtyForAutosaveRef.current = true;
    setHistory(res.history);
    onCommitScenesChange(res.scenes);
  }, [history, project.scenes, onCommitScenesChange]);

  const handleRedo = useCallback(() => {
    const res = redoHistory(history, project.scenes);
    if (!res) return;
    dirtyForAutosaveRef.current = true;
    setHistory(res.history);
    onCommitScenesChange(res.scenes);
  }, [history, project.scenes, onCommitScenesChange]);

  // Keyboard shortcuts: Ctrl/Cmd+Z, Ctrl/Cmd+Shift+Z, Delete
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const isEditingText =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        if (isEditingText) return;
        e.preventDefault();
        if (e.shiftKey) handleRedo();
        else handleUndo();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
        if (isEditingText) return;
        e.preventDefault();
        handleRedo();
      } else if ((e.key === 'Delete' || e.key === 'Backspace') && !isEditingText && selectedLayer) {
        if (!selectedLayer.locked) {
          e.preventDefault();
          mutateActiveSceneLayers(
            (layers) => layers.filter((l) => l.layerId !== selectedLayer.layerId),
            true
          );
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleUndo, handleRedo, selectedLayer, mutateActiveSceneLayers]);

  // Debounced Autosave when studioSettings.autosaveEnabled is enabled
  useEffect(() => {
    if (!dirtyForAutosaveRef.current || !autosaveEnabled || activeInteractionRef.current || savingProject) {
      return;
    }
    const timer = window.setTimeout(() => {
      if (dirtyForAutosaveRef.current && !activeInteractionRef.current && !savingProject) {
        dirtyForAutosaveRef.current = false;
        void onSaveProject(false);
      }
    }, 2200);
    return () => window.clearTimeout(timer);
  }, [project.scenes, autosaveEnabled, savingProject, onSaveProject]);

  // Pointer Gesture Completion (pushes exactly ONE coalesced Undo entry per drag/resize/rotate!)
  const finishActiveGesture = useCallback(() => {
    if (gestureStartScenesRef.current && activeInteractionRef.current) {
      const beforeJson = JSON.stringify(gestureStartScenesRef.current);
      const afterJson = JSON.stringify(project.scenes);
      if (beforeJson !== afterJson) {
        setHistory((h) => pushHistorySnapshot(h, gestureStartScenesRef.current!));
      }
    }
    gestureStartScenesRef.current = null;
    activeInteractionRef.current = null;
    setActiveGuides({ x: false, y: false });
  }, [project.scenes]);

  // Window pointer move & up listeners during Drag / Resize / Rotate
  useEffect(() => {
    const onPointerMove = (ev: PointerEvent) => {
      const op = activeInteractionRef.current;
      if (!op || op.pointerId !== ev.pointerId) return;

      if (op.mode === 'drag') {
        const dx = (ev.clientX - op.startClientX) / effectiveScale;
        const dy = (ev.clientY - op.startClientY) / effectiveScale;
        const guided = computeDragWithGuides({
          rawX: op.origX + dx,
          rawY: op.origY + dy,
          layerWidth: op.width,
          layerHeight: op.height,
          compWidth,
          compHeight,
          snapToGrid
        });
        setActiveGuides({ x: guided.snapCenterX, y: guided.snapCenterY });
        mutateActiveSceneLayers(
          (layers) =>
            layers.map((l) =>
              l.layerId === op.layerId ? { ...l, x: guided.x, y: guided.y } : l
            ),
          false
        );
      } else if (op.mode === 'resize') {
        const dx = (ev.clientX - op.startClientX) / effectiveScale;
        const dy = (ev.clientY - op.startClientY) / effectiveScale;
        let nextX = op.origX;
        let nextY = op.origY;
        let nextW = op.origW;
        let nextH = op.origH;
        const minSize = 24;

        if (op.handle.includes('e')) {
          nextW = Math.max(minSize, op.origW + dx);
        }
        if (op.handle.includes('s')) {
          nextH = Math.max(minSize, op.origH + dy);
        }
        if (op.handle.includes('w')) {
          const clampedW = Math.max(minSize, op.origW - dx);
          nextX = op.origX + (op.origW - clampedW);
          nextW = clampedW;
        }
        if (op.handle.includes('n')) {
          const clampedH = Math.max(minSize, op.origH - dy);
          nextY = op.origY + (op.origH - clampedH);
          nextH = clampedH;
        }

        mutateActiveSceneLayers(
          (layers) =>
            layers.map((l) =>
              l.layerId === op.layerId
                ? {
                    ...l,
                    x: Math.round(nextX),
                    y: Math.round(nextY),
                    width: Math.round(nextW),
                    height: Math.round(nextH)
                  }
                : l
            ),
          false
        );
      } else if (op.mode === 'rotate') {
        const angleRad = Math.atan2(
          ev.clientY - op.centerClientY,
          ev.clientX - op.centerClientX
        );
        let deg = Math.round((angleRad * 180) / Math.PI + 90);
        if (deg > 180) deg -= 360;
        if (deg < -180) deg += 360;
        if (snapToGrid && Math.abs(deg % 15) <= 3) {
          deg = Math.round(deg / 15) * 15;
        }
        mutateActiveSceneLayers(
          (layers) =>
            layers.map((l) =>
              l.layerId === op.layerId ? { ...l, rotationDeg: deg } : l
            ),
          false
        );
      }
    };

    const onPointerUp = (ev: PointerEvent) => {
      if (activeInteractionRef.current?.pointerId === ev.pointerId) {
        finishActiveGesture();
      }
    };

    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerUp);
    return () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerUp);
    };
  }, [
    effectiveScale,
    compWidth,
    compHeight,
    snapToGrid,
    mutateActiveSceneLayers,
    finishActiveGesture
  ]);

  // Add Layer Action
  const handleAddLayer = (type: ProductionLayerType) => {
    if (!activeScene) return;
    const newLayer = createLayerForScene({
      scene: activeScene,
      type,
      compWidth,
      compHeight,
      defaultSvgMarkup: project.svgGraphics[0]?.svgMarkup
    });
    mutateActiveSceneLayers((layers) => [...layers, newLayer], true);
    setSelectedLayerId(newLayer.layerId);
    setRightTab('edit');
  };

  const handleInsertProjectAsset = (
    asset: ProductionAssetRef,
    dropX?: number,
    dropY?: number
  ) => {
    if (!activeScene) return;
    const added = createLayerFromAssetRef({
      scene: activeScene,
      asset,
      compWidth,
      compHeight,
      assetDataUri: assetDataMap[asset.assetId] || '',
      dropX,
      dropY
    });
    mutateActiveSceneLayers((layers) => [...layers, added], true);
    setSelectedLayerId(added.layerId);
    setRightTab('edit');
    setMobilePanel('canvas');
  };

  // Duplicate Selected Layer
  const handleDuplicateSelected = () => {
    if (!activeScene || !selectedLayerId) return;
    const res = duplicateLayerInScene(activeScene.layers, selectedLayerId);
    if (!res.duplicated) return;
    mutateActiveSceneLayers(() => res.layers, true);
    setSelectedLayerId(res.duplicated.layerId);
  };

  // Delete Selected Layer
  const handleDeleteSelected = () => {
    if (!activeScene || !selectedLayer || selectedLayer.locked) return;
    mutateActiveSceneLayers(
      (layers) => layers.filter((l) => l.layerId !== selectedLayer.layerId),
      true
    );
    setSelectedLayerId(null);
  };

  // Replace / Upload Image Asset on Server (ownership-verified & magic-byte checked)
  const triggerImageReplaceUpload = (targetLayerId: string | null) => {
    replaceLayerTargetRef.current = targetLayerId;
    setUploadError(null);
    imageInputRef.current?.click();
  };

  const handleImageFileSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setUploadingImage(true);
    setUploadError(null);
    try {
      await ensureSessionInitialized(false);
      const headers = new Headers({ 'X-Requested-With': 'VoiceLab-Web-Client' });
      const tok = getCachedSessionTokenHeader();
      if (tok) headers.set('X-VoiceLab-Session', tok);
      if (IS_FIREBASE_CONFIGURED && auth?.currentUser) {
        try {
          const idTok = await auth.currentUser.getIdToken();
          if (idTok) headers.set('Authorization', `Bearer ${idTok}`);
        } catch {
          // Proceed with session token
        }
      }
      const targetLayer =
        activeScene?.layers.find((l) => l.layerId === replaceLayerTargetRef.current) ||
        selectedLayer;
      const formData = new FormData();
      formData.append('image', file);
      if (targetLayer?.props?.assetId) {
        formData.append('replaceAssetId', String(targetLayer.props.assetId));
      }

      const resp = await fetch(
        resolveApiUrl(
          `/api/production-studio/projects/${encodeURIComponent(project.projectId)}/assets/image`
        ),
        {
          method: 'POST',
          headers,
          body: formData,
          credentials: 'include'
        }
      );
      const json = await resp.json().catch(() => null);
      if (!resp.ok || !json?.asset) {
        throw new Error(json?.error || `Upload failed (HTTP ${resp.status}).`);
      }

      const asset: ProductionAssetRef = json.asset;
      const dataUri: string = json.dataUri || '';
      const updatedImages: ProductionAssetRef[] = json.project?.images || project.images;
      onAssetUploaded(asset.assetId, dataUri, updatedImages);

      if (targetLayer && targetLayer.type === 'image') {
        mutateActiveSceneLayers(
          (layers) =>
            layers.map((ly) =>
              ly.layerId === targetLayer.layerId
                ? {
                    ...ly,
                    name: asset.name || ly.name,
                    props: {
                      ...ly.props,
                      assetId: asset.assetId,
                      src: dataUri
                    }
                  }
                : ly
            ),
          true
        );
      } else if (activeScene) {
        const added = createLayerForScene({
          scene: activeScene,
          type: 'image',
          compWidth,
          compHeight,
          imageAsset: asset,
          imageSrcDataUri: dataUri
        });
        mutateActiveSceneLayers((layers) => [...layers, added], true);
        setSelectedLayerId(added.layerId);
      }
    } catch (err: any) {
      setUploadError(err?.message || 'Failed to upload image.');
    } finally {
      setUploadingImage(false);
    }
  };

  // Virtualized layer list slicing when > 40 layers
  const reversedLayers = useMemo(() => [...activeLayersSorted].reverse(), [activeLayersSorted]);
  const useVirtual = reversedLayers.length > 40;
  const ROW_H = 56;
  const startVirt = useVirtual ? Math.max(0, Math.floor(layerScrollTop / ROW_H) - 3) : 0;
  const endVirt = useVirtual ? Math.min(reversedLayers.length, startVirt + 14) : reversedLayers.length;
  const displayedLayers = useVirtual ? reversedLayers.slice(startVirt, endVirt) : reversedLayers;

  const activeSceneDuration = Math.max(500, activeScene?.durationMs || 4000);

  return (
    <div className="space-y-4">
      <input
        ref={imageInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif,image/svg+xml"
        onChange={(e) => void handleImageFileSelected(e)}
        className="hidden"
      />

      {/* Top Visual Canvas Editor Toolbar */}
      <div className="bg-[#12231D] border border-[#19352A] rounded-2xl p-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 flex-wrap">
          <select
            aria-label="Select Scene"
            value={activeScene?.sceneId || ''}
            onChange={(e) => {
              setIsPlayingScene(false);
              setSceneTimeMs(0);
              setActiveSceneId(e.target.value);
            }}
            className="min-h-[44px] px-3 rounded-xl bg-[#0B1512] border border-[#19352A] text-xs font-semibold text-[#F4F8F5]"
          >
            {project.scenes.map((sc, idx) => (
              <option key={sc.sceneId} value={sc.sceneId}>
                Scene {idx + 1}: {sc.title}
              </option>
            ))}
          </select>

          <button
            type="button"
            disabled={history.past.length === 0}
            onClick={handleUndo}
            title="Undo (Ctrl+Z)"
            aria-label="Undo"
            className="min-h-[44px] min-w-[44px] px-2.5 rounded-xl bg-[#0B1512] hover:bg-[#19352A] border border-[#19352A] text-xs text-[#F4F8F5] inline-flex items-center justify-center gap-1 disabled:opacity-40 cursor-pointer"
          >
            <Undo2 className="w-4 h-4 text-[#42D9A0]" />
            <span className="hidden sm:inline font-mono tabular-nums">{history.past.length}</span>
          </button>

          <button
            type="button"
            disabled={history.future.length === 0}
            onClick={handleRedo}
            title="Redo (Ctrl+Y)"
            aria-label="Redo"
            className="min-h-[44px] min-w-[44px] px-2.5 rounded-xl bg-[#0B1512] hover:bg-[#19352A] border border-[#19352A] text-xs text-[#F4F8F5] inline-flex items-center justify-center gap-1 disabled:opacity-40 cursor-pointer"
          >
            <Redo2 className="w-4 h-4 text-[#42D9A0]" />
            <span className="hidden sm:inline font-mono tabular-nums">{history.future.length}</span>
          </button>

          <button
            type="button"
            onClick={() => setShowGrid((v) => !v)}
            aria-label="Toggle Grid"
            title="Grid Overlay"
            className={`min-h-[44px] min-w-[44px] px-2.5 rounded-xl border text-xs inline-flex items-center justify-center gap-1 cursor-pointer ${
              showGrid
                ? 'bg-[#19352A] border-[#16A36A] text-[#42D9A0]'
                : 'bg-[#0B1512] border-[#19352A] text-[#A2B5AA]'
            }`}
          >
            <Grid className="w-4 h-4" />
            <span className="hidden md:inline">Grid</span>
          </button>

          <button
            type="button"
            onClick={() => setSnapToGrid((v) => !v)}
            aria-label="Toggle Snap to Grid"
            title="Snap to Grid & Center Guides"
            className={`min-h-[44px] min-w-[44px] px-2.5 rounded-xl border text-xs inline-flex items-center justify-center gap-1 cursor-pointer ${
              snapToGrid
                ? 'bg-[#19352A] border-[#16A36A] text-[#42D9A0]'
                : 'bg-[#0B1512] border-[#19352A] text-[#A2B5AA]'
            }`}
          >
            <Magnet className="w-4 h-4" />
            <span className="hidden md:inline">Snap</span>
          </button>

          <button
            type="button"
            onClick={() => setShowAssetDrawer((v) => !v)}
            aria-label="Toggle Asset Drawer"
            className={`min-h-[44px] px-2.5 rounded-xl border text-xs inline-flex items-center justify-center gap-1.5 cursor-pointer ${
              showAssetDrawer
                ? 'bg-[#19352A] border-[#16A36A] text-[#42D9A0]'
                : 'bg-[#0B1512] border-[#19352A] text-[#F4F8F5]'
            }`}
          >
            <FolderOpen className="w-4 h-4 text-[#42D9A0]" />
            <span>Assets ({insertableProjectAssets.length})</span>
          </button>
        </div>

        <div className="flex items-center gap-1.5 flex-wrap">
          <button
            type="button"
            onClick={() => setZoomFactor((z) => Math.max(0.25, Number((z - 0.15).toFixed(2))))}
            aria-label="Zoom Out"
            className="min-h-[44px] min-w-[44px] rounded-xl bg-[#0B1512] hover:bg-[#19352A] border border-[#19352A] text-[#F4F8F5] inline-flex items-center justify-center cursor-pointer"
          >
            <ZoomOut className="w-4 h-4" />
          </button>
          <span className="px-2 text-xs font-mono tabular-nums text-[#F4F8F5]">
            {Math.round(zoomFactor * 100)}%
          </span>
          <button
            type="button"
            onClick={() => setZoomFactor((z) => Math.min(2.2, Number((z + 0.15).toFixed(2))))}
            aria-label="Zoom In"
            className="min-h-[44px] min-w-[44px] rounded-xl bg-[#0B1512] hover:bg-[#19352A] border border-[#19352A] text-[#F4F8F5] inline-flex items-center justify-center cursor-pointer"
          >
            <ZoomIn className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={() => setZoomFactor(1)}
            aria-label="Fit to Screen"
            className="min-h-[44px] px-3 rounded-xl bg-[#0B1512] hover:bg-[#19352A] border border-[#19352A] text-xs text-[#F4F8F5] inline-flex items-center gap-1 whitespace-nowrap cursor-pointer"
          >
            <Maximize className="w-3.5 h-3.5 text-[#42D9A0]" />
            <span>Fit</span>
          </button>

          <button
            type="button"
            disabled={savingProject}
            onClick={() => void onSaveProject(false)}
            className="min-h-[44px] px-3 rounded-xl bg-[#19352A] hover:bg-[#16A36A] border border-[#16A36A]/50 text-xs font-semibold text-[#F4F8F5] inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer disabled:opacity-50"
          >
            <Save className="w-3.5 h-3.5 text-[#42D9A0]" />
            <span>{savingProject ? 'Saving...' : 'Save'}</span>
          </button>

          <button
            type="button"
            onClick={onSwitchToPreview}
            className="min-h-[44px] px-3 rounded-xl bg-[#16A36A] hover:bg-[#16A36A]/90 text-xs font-semibold text-[#F4F8F5] inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
          >
            <Clapperboard className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Preview Video</span>
          </button>
        </div>
      </div>

      {/* Mobile Drawer/Tab Switcher (Canvas vs Layers vs Properties vs Keyframes) */}
      <div className="grid grid-cols-4 gap-1 bg-[#12231D] border border-[#19352A] p-1 rounded-xl lg:hidden">
        {(
          [
            { id: 'canvas', label: 'Canvas' },
            { id: 'layers', label: 'Layers' },
            { id: 'edit', label: 'Properties' },
            { id: 'keyframes', label: 'Keyframes' }
          ] as const
        ).map((tab) => (
          <button
            key={tab.id}
            type="button"
            onClick={() => {
              setMobilePanel(tab.id);
              if (tab.id !== 'canvas') setRightTab(tab.id);
            }}
            className={`min-h-[44px] rounded-lg text-xs font-semibold cursor-pointer ${
              mobilePanel === tab.id
                ? 'bg-[#19352A] text-[#42D9A0]'
                : 'text-[#A2B5AA]'
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {uploadError && (
        <div className="rounded-xl px-4 py-2.5 text-xs bg-red-950/60 border border-red-700/60 text-red-200">
          {uploadError}
        </div>
      )}

      {/* Collapsible Asset Library Quick Drawer (Drag onto Canvas or Tap to Insert) */}
      {showAssetDrawer && (
        <div className="bg-[#12231D] border border-[#19352A] rounded-2xl p-3 space-y-2">
          <div className="flex items-center justify-between text-xs">
            <span className="font-semibold text-[#F4F8F5]">
              Project Media Assets — Drag onto Canvas or Tap to Add
            </span>
            <span className="text-[11px] text-[#A2B5AA]">
              {insertableProjectAssets.length} items
            </span>
          </div>
          {insertableProjectAssets.length === 0 ? (
            <div className="text-xs text-[#A2B5AA] py-2">
              No image, SVG, video, or audio assets uploaded yet. Upload in Asset Manager or drop directly.
            </div>
          ) : (
            <div className="flex items-stretch gap-2 overflow-x-auto pb-1">
              {insertableProjectAssets.map((asset) => {
                const src = assetDataMap[asset.assetId] || '';
                return (
                  <button
                    key={asset.assetId}
                    type="button"
                    draggable
                    onDragStart={(e) => {
                      e.dataTransfer.setData('application/x-voicelab-asset', JSON.stringify(asset));
                      e.dataTransfer.effectAllowed = 'copy';
                    }}
                    onClick={() => handleInsertProjectAsset(asset)}
                    className="min-w-[140px] max-w-[170px] shrink-0 rounded-xl bg-[#0B1512] hover:bg-[#19352A] border border-[#19352A] p-2 text-left space-y-1.5 cursor-pointer"
                  >
                    <div className="h-14 rounded-lg bg-[#060C0A] border border-[#19352A] overflow-hidden flex items-center justify-center">
                      {(asset.kind === 'image' || asset.kind === 'svg') && src ? (
                        <img src={src} alt={asset.name} className="w-full h-full object-contain" />
                      ) : asset.kind === 'video' ? (
                        <Film className="w-5 h-5 text-[#42D9A0]" />
                      ) : (
                        <FileAudio className="w-5 h-5 text-[#42D9A0]" />
                      )}
                    </div>
                    <div className="text-[11px] font-semibold text-[#F4F8F5] truncate">
                      {asset.name}
                    </div>
                    <div className="text-[10px] font-mono uppercase text-[#42D9A0]">
                      + {asset.kind}
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Main Split Editor: Left/Center Interactive Canvas + Bottom Timeline | Right Inspector */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
        {/* CANVAS + TIMELINE COLUMN */}
        <div
          className={`lg:col-span-8 space-y-3 min-w-0 ${
            mobilePanel === 'canvas' ? 'block' : 'hidden lg:block'
          }`}
        >
          {/* Interactive Composition Viewport (supports Pinch Zoom + Touch Drag + Snap Guides) */}
          <div
            ref={viewportBoxRef}
            onPointerDown={(e) => {
              activePointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
              if (activePointersRef.current.size === 2) {
                const pts = Array.from(activePointersRef.current.values());
                const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
                pinchBaseRef.current = { dist, zoom: zoomFactor };
              } else if (e.target === e.currentTarget) {
                setSelectedLayerId(null);
              }
            }}
            onPointerMove={(e) => {
              if (activePointersRef.current.has(e.pointerId)) {
                activePointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
              }
              if (activePointersRef.current.size === 2 && pinchBaseRef.current) {
                const pts = Array.from(activePointersRef.current.values());
                const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
                if (pinchBaseRef.current.dist > 10) {
                  const ratio = dist / pinchBaseRef.current.dist;
                  setZoomFactor(
                    Math.max(0.25, Math.min(2.2, Number((pinchBaseRef.current.zoom * ratio).toFixed(2))))
                  );
                }
              }
            }}
            onPointerUp={(e) => {
              activePointersRef.current.delete(e.pointerId);
              if (activePointersRef.current.size < 2) {
                pinchBaseRef.current = null;
              }
            }}
            onPointerCancel={(e) => {
              activePointersRef.current.delete(e.pointerId);
              pinchBaseRef.current = null;
            }}
            className="relative w-full h-[380px] sm:h-[460px] rounded-2xl bg-[#060C0A] border border-[#19352A] overflow-auto flex items-center justify-center touch-none select-none"
          >
            {/* Scaled Composition Stage Box */}
            <div
              style={{
                width: compWidth * effectiveScale,
                height: compHeight * effectiveScale
              }}
              className="relative shrink-0 shadow-2xl border border-[#19352A]"
            >
              {/* True 1:1 Composition Coordinate Space scaled smoothly */}
              <div
                onPointerDown={(e) => {
                  if (e.target === e.currentTarget) {
                    setSelectedLayerId(null);
                  }
                }}
                onDragOver={(e) => {
                  if (e.dataTransfer.types.includes('application/x-voicelab-asset')) {
                    e.preventDefault();
                    e.dataTransfer.dropEffect = 'copy';
                  }
                }}
                onDrop={(e) => {
                  const rawAsset = e.dataTransfer.getData('application/x-voicelab-asset');
                  if (!rawAsset) return;
                  e.preventDefault();
                  try {
                    const parsed = JSON.parse(rawAsset) as ProductionAssetRef;
                    const rect = e.currentTarget.getBoundingClientRect();
                    const dropX = (e.clientX - rect.left) / Math.max(0.05, effectiveScale);
                    const dropY = (e.clientY - rect.top) / Math.max(0.05, effectiveScale);
                    handleInsertProjectAsset(parsed, dropX, dropY);
                  } catch {
                    // Ignore malformed drag payload
                  }
                }}
                style={{
                  width: compWidth,
                  height: compHeight,
                  transform: `scale(${effectiveScale})`,
                  transformOrigin: 'top left',
                  backgroundColor: activeScene?.backgroundColor || '#0B1512'
                }}
                className="relative overflow-hidden"
              >
                {/* Optional Grid Overlay */}
                {showGrid && (
                  <div
                    aria-hidden="true"
                    style={{
                      backgroundImage:
                        'linear-gradient(to right, rgba(66,217,160,0.09) 1px, transparent 1px), linear-gradient(to bottom, rgba(66,217,160,0.09) 1px, transparent 1px)',
                      backgroundSize: '80px 80px'
                    }}
                    className="absolute inset-0 pointer-events-none z-0"
                  />
                )}

                {/* Snap Center Alignment Guides */}
                {activeGuides.x && (
                  <div
                    aria-hidden="true"
                    style={{ left: compWidth / 2 }}
                    className="absolute top-0 bottom-0 w-0.5 bg-[#42D9A0] pointer-events-none z-50"
                  />
                )}
                {activeGuides.y && (
                  <div
                    aria-hidden="true"
                    style={{ top: compHeight / 2 }}
                    className="absolute left-0 right-0 h-0.5 bg-[#42D9A0] pointer-events-none z-50"
                  />
                )}

                {/* Render Interactive Scene Layers */}
                {activeLayersSorted.map((layer) => {
                  if (!layer.visible) return null;
                  const evalState = evaluatedLayerMap[layer.layerId];
                  const isTimeVisible = evalState ? evalState.visible : true;
                  const isSelected = selectedLayerId === layer.layerId;
                  const displayX = evalState ? evalState.x : layer.x;
                  const displayY = evalState ? evalState.y : layer.y;
                  const displayScale = evalState ? evalState.scale : 1;
                  const displayRot = evalState ? evalState.rotateDeg : layer.rotationDeg;
                  const displayOpacity = evalState ? evalState.opacity : layer.opacity;
                  const lp = layer.props || {};

                  return (
                    <div
                      key={layer.layerId}
                      data-layer-id={layer.layerId}
                      onPointerDown={(e) => {
                        e.stopPropagation();
                        setSelectedLayerId(layer.layerId);
                        if (layer.locked) return;
                        gestureStartScenesRef.current = cloneScenesSnapshot(project.scenes);
                        activeInteractionRef.current = {
                          mode: 'drag',
                          pointerId: e.pointerId,
                          layerId: layer.layerId,
                          startClientX: e.clientX,
                          startClientY: e.clientY,
                          origX: layer.x,
                          origY: layer.y,
                          width: layer.width,
                          height: layer.height
                        };
                      }}
                      onDoubleClick={(e) => {
                        e.stopPropagation();
                        setSelectedLayerId(layer.layerId);
                        setRightTab('edit');
                        setMobilePanel('edit');
                        if (layer.type === 'text') {
                          window.setTimeout(() => textInputRef.current?.focus(), 40);
                        }
                      }}
                      style={{
                        position: 'absolute',
                        left: displayX,
                        top: displayY,
                        width: Math.max(24, layer.width),
                        height: Math.max(24, layer.height),
                        zIndex: layer.zIndex || 1,
                        opacity: isTimeVisible ? displayOpacity : 0.18,
                        transform: `scale(${displayScale}) rotate(${displayRot}deg)`,
                        transformOrigin: 'center center'
                      }}
                      className={`group touch-none ${
                        layer.locked ? 'cursor-not-allowed' : 'cursor-move'
                      }`}
                    >
                      {/* Layer Visual Content by Type */}
                      {layer.type === 'text' && (
                        <div
                          dir={String(lp.direction || 'auto')}
                          style={{
                            width: '100%',
                            height: '100%',
                            fontFamily: String(
                              lp.fontFamily ||
                                "'Hind Siliguri', 'Noto Sans Bengali', 'Noto Sans Devanagari', 'Plus Jakarta Sans', sans-serif"
                            ),
                            fontSize: `${Number(lp.fontSize) || 48}px`,
                            fontWeight: String(lp.fontWeight || 700),
                            color: String(lp.color || '#F4F8F5'),
                            backgroundColor: String(lp.backgroundColor || 'transparent'),
                            textAlign: (lp.textAlign as any) || 'left',
                            lineHeight: String(lp.lineHeight || 1.25),
                            letterSpacing: `${Number(lp.letterSpacing || 0)}px`,
                            textShadow: lp.textShadow ? String(lp.textShadow) : undefined,
                            WebkitTextStroke:
                              Number(lp.textStrokeWidth) > 0
                                ? `${Number(lp.textStrokeWidth)}px ${String(lp.textStrokeColor || '#000')}`
                                : undefined,
                            borderRadius: lp.backgroundColor && lp.backgroundColor !== 'transparent' ? '12px' : undefined,
                            padding: lp.backgroundColor && lp.backgroundColor !== 'transparent' ? '12px' : undefined,
                            whiteSpace: 'pre-wrap',
                            wordBreak: 'break-word'
                          }}
                        >
                          {String(lp.text || 'Text Layer')}
                        </div>
                      )}

                      {layer.type === 'image' && (() => {
                        const aid = String(lp.assetId || '');
                        const src = (aid && assetDataMap[aid]) || String(lp.src || '');
                        const cropZoom = Math.max(1, Number(lp.cropZoom ?? 1));
                        const cropX = Number(lp.cropX ?? 50);
                        const cropY = Number(lp.cropY ?? 50);
                        return (
                          <div
                            style={{
                              width: '100%',
                              height: '100%',
                              overflow: 'hidden',
                              borderRadius: `${Number(lp.borderRadius) || 12}px`,
                              border:
                                Number(lp.borderWidth) > 0
                                  ? `${Number(lp.borderWidth)}px solid ${String(lp.borderColor || '#42D9A0')}`
                                  : undefined,
                              boxShadow: lp.boxShadow ? String(lp.boxShadow) : undefined,
                              backgroundColor: '#12231D'
                            }}
                            className="flex items-center justify-center"
                          >
                            {src && (src.startsWith('data:') || src.startsWith('blob:')) ? (
                              <img
                                src={src}
                                alt={layer.name}
                                draggable={false}
                                style={{
                                  width: '100%',
                                  height: '100%',
                                  objectFit: (lp.objectFit as any) || 'cover',
                                  objectPosition: `${cropX}% ${cropY}%`,
                                  transform: `scale(${lp.flipX ? -cropZoom : cropZoom}, ${lp.flipY ? -cropZoom : cropZoom})`
                                }}
                              />
                            ) : (
                              <div className="text-center p-4 text-[#A2B5AA]">
                                <ImageIcon className="w-12 h-12 mx-auto mb-2 text-[#42D9A0]" />
                                <div style={{ fontSize: 22 }}>{layer.name}</div>
                              </div>
                            )}
                          </div>
                        );
                      })()}

                      {(layer.type === 'svg' || layer.type === 'custom-graphic') && (() => {
                        const svgAid = String(lp.assetId || '');
                        const svgAssetSrc = (svgAid && assetDataMap[svgAid]) || '';
                        const svgId = String(lp.svgId || '');
                        const raw =
                          (typeof lp.svgMarkup === 'string' && lp.svgMarkup) ||
                          project.svgGraphics.find((s) => s.id === svgId)?.svgMarkup ||
                          '';
                        const safe = sanitizeClientSvgMarkup(raw);
                        if (svgAssetSrc && (svgAssetSrc.startsWith('data:') || svgAssetSrc.startsWith('blob:'))) {
                          return (
                            <img
                              src={svgAssetSrc}
                              alt={layer.name}
                              draggable={false}
                              style={{
                                width: '100%',
                                height: '100%',
                                objectFit: (lp.objectFit as any) || 'contain'
                              }}
                            />
                          );
                        }
                        return safe ? (
                          <div
                            style={{
                              width: '100%',
                              height: '100%',
                              border:
                                Number(lp.borderWidth) > 0
                                  ? `${Number(lp.borderWidth)}px solid ${String(lp.borderColor || '#42D9A0')}`
                                  : undefined,
                              borderRadius: `${Number(lp.borderRadius) || 12}px`,
                              boxShadow: lp.boxShadow ? String(lp.boxShadow) : undefined
                            }}
                            // Sanitized by sanitizeClientSvgMarkup stripping script/foreignObject/on*
                            dangerouslySetInnerHTML={{ __html: safe }}
                          />
                        ) : (
                          <div
                            style={{
                              width: '100%',
                              height: '100%',
                              background: String(lp.backgroundColor || 'rgba(66,217,160,0.16)'),
                              borderRadius: `${Number(lp.borderRadius) || 16}px`,
                              fontSize: 28
                            }}
                            className="flex items-center justify-center font-semibold text-[#42D9A0]"
                          >
                            {String(lp.label || layer.name)}
                          </div>
                        );
                      })()}

                      {(layer.type === 'shape' || layer.type === 'background') && (
                        <div
                          style={{
                            width: '100%',
                            height: '100%',
                            background: String(
                              lp.backgroundGradient ||
                                lp.backgroundColor ||
                                (layer.type === 'background' ? '#0B1512' : 'rgba(22,163,106,0.24)')
                            ),
                            border:
                              Number(lp.borderWidth) > 0 || lp.borderColor
                                ? `${Number(lp.borderWidth) || 2}px solid ${String(lp.borderColor || '#42D9A0')}`
                                : undefined,
                            borderRadius:
                              lp.shapeKind === 'circle' || lp.shapeKind === 'pill'
                                ? '9999px'
                                : `${Number(lp.borderRadius) ?? (layer.type === 'background' ? 0 : 16)}px`,
                            boxShadow: lp.boxShadow ? String(lp.boxShadow) : undefined
                          }}
                        />
                      )}

                      {layer.type === 'video' && (() => {
                        const vAid = String(lp.assetId || '');
                        const vSrc = (vAid && assetDataMap[vAid]) || String(lp.src || '');
                        return (
                          <div
                            style={{
                              width: '100%',
                              height: '100%',
                              overflow: 'hidden',
                              borderRadius: `${Number(lp.borderRadius) || 14}px`,
                              border: `${Number(lp.borderWidth) || 2}px solid ${String(lp.borderColor || '#42D9A0')}`,
                              backgroundColor: '#060C0A'
                            }}
                            className="flex items-center justify-center"
                          >
                            {vSrc && (vSrc.startsWith('data:') || vSrc.startsWith('blob:')) ? (
                              <video
                                src={vSrc}
                                muted
                                playsInline
                                style={{
                                  width: '100%',
                                  height: '100%',
                                  objectFit: (lp.objectFit as any) || 'cover'
                                }}
                              />
                            ) : (
                              <div className="flex flex-col items-center gap-2 text-[#42D9A0] p-4">
                                <Film className="w-10 h-10" />
                                <span style={{ fontSize: 24 }}>{layer.name}</span>
                              </div>
                            )}
                          </div>
                        );
                      })()}

                      {layer.type === 'audio' && (
                        <div
                          style={{
                            width: '100%',
                            height: '100%',
                            fontSize: 24,
                            background: String(lp.backgroundColor || 'rgba(18, 35, 29, 0.88)'),
                            border: '2px solid rgba(66, 217, 160, 0.55)',
                            borderRadius: '16px'
                          }}
                          className="flex flex-col items-center justify-center text-[#42D9A0] font-semibold text-center p-3"
                        >
                          <div className="flex items-center gap-2">
                            <Volume2 className="w-7 h-7 shrink-0" />
                            <span>
                              AUDIO ({Math.round(Number(lp.volume ?? 1) * 100)}%) · {layer.name}
                            </span>
                          </div>
                          {lp.voicelabVoiceName && (
                            <span style={{ fontSize: 18 }} className="text-[#A2B5AA] mt-1">
                              {String(lp.voicelabVoiceName)}
                            </span>
                          )}
                        </div>
                      )}

                      {(layer.type === 'animation' ||
                        layer.type === 'react-component' ||
                        layer.type === 'subtitle') && (
                        <div
                          style={{
                            width: '100%',
                            height: '100%',
                            fontSize: 26,
                            background: String(lp.backgroundColor || 'rgba(22, 163, 106, 0.14)'),
                            border: '2px dashed rgba(66, 217, 160, 0.55)',
                            borderRadius: '16px'
                          }}
                          className="flex items-center justify-center text-[#42D9A0] font-semibold text-center p-4"
                        >
                          {layer.type.toUpperCase()} · {layer.name}
                        </div>
                      )}

                      {/* Active Selection Box + Touch-Friendly Resize & Rotate Handles */}
                      {isSelected && (
                        <div
                          style={{
                            outline: `${Math.max(2, Math.round(2 / effectiveScale))}px solid #42D9A0`,
                            outlineOffset: 1
                          }}
                          className="absolute inset-0 pointer-events-none"
                        >
                          {!layer.locked && (
                            <>
                              {/* Rotation Stem + Knob */}
                              <div
                                style={{
                                  left: '50%',
                                  top: -42 / effectiveScale,
                                  transform: `translateX(-50%) scale(${1 / effectiveScale})`,
                                  transformOrigin: 'center bottom'
                                }}
                                onPointerDown={(e) => {
                                  e.stopPropagation();
                                  const layerEl = e.currentTarget.parentElement?.parentElement;
                                  if (!layerEl) return;
                                  const rect = layerEl.getBoundingClientRect();
                                  gestureStartScenesRef.current = cloneScenesSnapshot(project.scenes);
                                  activeInteractionRef.current = {
                                    mode: 'rotate',
                                    pointerId: e.pointerId,
                                    layerId: layer.layerId,
                                    centerClientX: rect.left + rect.width / 2,
                                    centerClientY: rect.top + rect.height / 2
                                  };
                                }}
                                className="absolute pointer-events-auto w-9 h-9 rounded-full bg-[#16A36A] border-2 border-[#F4F8F5] flex items-center justify-center cursor-grab shadow-lg touch-none"
                                title="Drag to rotate"
                              >
                                <RotateCw className="w-4 h-4 text-[#F4F8F5]" />
                              </div>

                              {/* 8 Corner/Edge Resize Handles */}
                              {RESIZE_HANDLES.map((h) => (
                                <div
                                  key={h.id}
                                  style={{
                                    ...h.style,
                                    cursor: h.cursor,
                                    transform: `${h.style.transform || ''} scale(${1 / effectiveScale})`,
                                    transformOrigin: 'center center'
                                  }}
                                  onPointerDown={(e) => {
                                    e.stopPropagation();
                                    gestureStartScenesRef.current = cloneScenesSnapshot(project.scenes);
                                    activeInteractionRef.current = {
                                      mode: 'resize',
                                      pointerId: e.pointerId,
                                      layerId: layer.layerId,
                                      handle: h.id,
                                      startClientX: e.clientX,
                                      startClientY: e.clientY,
                                      origX: layer.x,
                                      origY: layer.y,
                                      origW: layer.width,
                                      origH: layer.height
                                    };
                                  }}
                                  className="absolute pointer-events-auto w-5 h-5 rounded-sm bg-[#F4F8F5] border-2 border-[#16A36A] shadow touch-none"
                                />
                              ))}
                            </>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          </div>

          {/* Interactive Timeline Layer Strip (2-way synced with Canvas Selection + Keyframes) */}
          <div className="bg-[#12231D] border border-[#19352A] rounded-2xl p-3 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    if (isPlayingScene) setIsPlayingScene(false);
                    else {
                      if (sceneTimeMs >= activeSceneDuration - 20) setSceneTimeMs(0);
                      setIsPlayingScene(true);
                    }
                  }}
                  aria-label={isPlayingScene ? 'Pause Keyframe Preview' : 'Play Keyframe Preview'}
                  className="min-h-[44px] min-w-[44px] px-3 rounded-xl bg-[#16A36A] hover:bg-[#16A36A]/90 text-[#F4F8F5] font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer"
                >
                  {isPlayingScene ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4 fill-current" />}
                  <span>{isPlayingScene ? 'Pause' : 'Play'}</span>
                </button>
                <span className="font-mono tabular-nums text-[#42D9A0]">
                  {formatTimecodeMs(sceneTimeMs)} / {formatTimecodeMs(activeSceneDuration)}
                </span>
              </div>

              <span className="text-[11px] text-[#A2B5AA]">
                {compWidth}×{compHeight} · Click layer bar to select on canvas
              </span>
            </div>

            <input
              type="range"
              aria-label="Scene Keyframe Playhead"
              min={0}
              max={activeSceneDuration}
              step={20}
              value={Math.round(sceneTimeMs)}
              onChange={(e) => {
                setIsPlayingScene(false);
                setSceneTimeMs(Number(e.target.value));
              }}
              className="w-full accent-[#16A36A] h-6 cursor-pointer"
            />

            {/* Synchronized Layer Timeline Bars */}
            <div className="space-y-1.5 max-h-40 overflow-y-auto pr-1">
              {reversedLayers.map((ly) => {
                const startPct = Math.max(0, Math.min(100, (ly.startMs / activeSceneDuration) * 100));
                const endPct = Math.max(startPct + 2, Math.min(100, (ly.endMs / activeSceneDuration) * 100));
                const isSel = selectedLayerId === ly.layerId;
                return (
                  <button
                    key={ly.layerId}
                    type="button"
                    onClick={() => {
                      setSelectedLayerId(ly.layerId);
                    }}
                    className={`w-full text-left rounded-lg p-1.5 border flex items-center gap-2 cursor-pointer transition-colors ${
                      isSel
                        ? 'bg-[#19352A] border-[#42D9A0]'
                        : 'bg-[#0B1512] border-[#19352A] hover:border-[#16A36A]/50'
                    }`}
                  >
                    <span className="w-28 sm:w-36 text-[11px] font-medium text-[#F4F8F5] truncate shrink-0">
                      {ly.name}
                    </span>
                    <div className="relative flex-1 h-5 rounded bg-[#060C0A] overflow-hidden">
                      <div
                        style={{
                          left: `${startPct}%`,
                          width: `${endPct - startPct}%`
                        }}
                        className={`absolute top-0.5 bottom-0.5 rounded ${
                          isSel ? 'bg-[#16A36A]' : 'bg-[#19352A]'
                        }`}
                      />
                      {(ly.keyframes || []).map((kf) => (
                        <span
                          key={kf.id}
                          style={{
                            left: `${Math.max(0, Math.min(98, (kf.timeMs / activeSceneDuration) * 100))}%`
                          }}
                          title={`Keyframe @ ${kf.timeMs}ms`}
                          className="absolute top-1/2 -translate-y-1/2 w-2.5 h-2.5 rotate-45 bg-[#42D9A0] border border-[#0B1512]"
                        />
                      ))}
                    </div>
                    <span className="text-[10px] font-mono tabular-nums text-[#A2B5AA] shrink-0">
                      {((ly.endMs - ly.startMs) / 1000).toFixed(1)}s
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        {/* RIGHT / MOBILE DRAWER: LAYERS, TEXT/IMAGE PROPERTIES, KEYFRAMES */}
        <div
          className={`lg:col-span-4 bg-[#12231D] border border-[#19352A] rounded-2xl p-3 space-y-3 ${
            mobilePanel === 'canvas' ? 'hidden lg:block' : 'block'
          }`}
        >
          {/* Desktop Tab Switcher */}
          <div className="hidden lg:grid grid-cols-3 gap-1 bg-[#0B1512] p-1 rounded-xl border border-[#19352A]">
            {(
              [
                { id: 'layers', label: 'Layers', icon: Layers },
                { id: 'edit', label: 'Properties', icon: Type },
                { id: 'keyframes', label: 'Keyframes', icon: Sparkles }
              ] as const
            ).map((t) => {
              const Icon = t.icon;
              return (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setRightTab(t.id)}
                  className={`py-2 px-2 rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer whitespace-nowrap ${
                    rightTab === t.id
                      ? 'bg-[#19352A] text-[#42D9A0]'
                      : 'text-[#A2B5AA] hover:text-[#F4F8F5]'
                  }`}
                >
                  <Icon className="w-3.5 h-3.5" />
                  <span>{t.label}</span>
                </button>
              );
            })}
          </div>

          {/* TAB 1: LAYER STACK & ALIGNMENT */}
          {(rightTab === 'layers' || mobilePanel === 'layers') && (
            <div className="space-y-3">
              {/* Add Layer Palette */}
              <div className="space-y-1.5">
                <div className="text-[11px] font-semibold text-[#A2B5AA]">Add Scene Layer</div>
                <div className="flex flex-wrap gap-1.5">
                  {LAYER_CREATE_OPTIONS.map((opt) => (
                    <button
                      key={opt.type}
                      type="button"
                      onClick={() => handleAddLayer(opt.type)}
                      className="min-h-[38px] px-2.5 py-1 rounded-lg bg-[#0B1512] hover:bg-[#19352A] border border-[#19352A] text-[11px] font-medium text-[#F4F8F5] inline-flex items-center gap-1 cursor-pointer"
                    >
                      <Plus className="w-3 h-3 text-[#42D9A0]" />
                      <span>{opt.label}</span>
                    </button>
                  ))}
                </div>
              </div>

              {/* Quick Layer Actions & Alignments */}
              {selectedLayer && (
                <div className="bg-[#0B1512] border border-[#19352A] rounded-xl p-2.5 space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-1">
                    <span className="text-[11px] font-semibold text-[#42D9A0] truncate max-w-[140px]">
                      {selectedLayer.name}
                    </span>
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() =>
                          mutateActiveSceneLayers(
                            (ls) => reorderLayerZIndex(ls, selectedLayer.layerId, 'up'),
                            true
                          )
                        }
                        title="Bring Forward"
                        aria-label="Bring Forward"
                        className="p-2 rounded-lg bg-[#12231D] hover:bg-[#19352A] text-[#F4F8F5] cursor-pointer"
                      >
                        <ArrowUp className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          mutateActiveSceneLayers(
                            (ls) => reorderLayerZIndex(ls, selectedLayer.layerId, 'down'),
                            true
                          )
                        }
                        title="Send Backward"
                        aria-label="Send Backward"
                        className="p-2 rounded-lg bg-[#12231D] hover:bg-[#19352A] text-[#F4F8F5] cursor-pointer"
                      >
                        <ArrowDown className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={handleDuplicateSelected}
                        title="Duplicate Layer"
                        aria-label="Duplicate Layer"
                        className="p-2 rounded-lg bg-[#12231D] hover:bg-[#19352A] text-[#F4F8F5] cursor-pointer"
                      >
                        <Copy className="w-3.5 h-3.5 text-[#42D9A0]" />
                      </button>
                      <button
                        type="button"
                        disabled={selectedLayer.locked}
                        onClick={handleDeleteSelected}
                        title="Delete Layer"
                        aria-label="Delete Layer"
                        className="p-2 rounded-lg bg-[#12231D] hover:bg-red-950/70 text-red-300 disabled:opacity-40 cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>

                  {/* Alignment Strip */}
                  <div className="grid grid-cols-6 gap-1 pt-1 border-t border-[#19352A]">
                    {(
                      [
                        { a: 'left', icon: AlignStartHorizontal, label: 'Align Left' },
                        { a: 'center', icon: AlignCenterHorizontal, label: 'Align Center' },
                        { a: 'right', icon: AlignEndHorizontal, label: 'Align Right' },
                        { a: 'top', icon: AlignStartVertical, label: 'Align Top' },
                        { a: 'middle', icon: AlignCenterVertical, label: 'Align Middle' },
                        { a: 'bottom', icon: AlignEndVertical, label: 'Align Bottom' }
                      ] as Array<{
                        a: CanvasAlignmentKind;
                        icon: React.ComponentType<{ className?: string }>;
                        label: string;
                      }>
                    ).map((btn) => {
                      const Icon = btn.icon;
                      return (
                        <button
                          key={btn.a}
                          type="button"
                          disabled={selectedLayer.locked}
                          onClick={() =>
                            mutateActiveSceneLayers(
                              (ls) =>
                                ls.map((ly) =>
                                  ly.layerId === selectedLayer.layerId
                                    ? alignLayerInComposition(ly, compWidth, compHeight, btn.a)
                                    : ly
                                ),
                              true
                            )
                          }
                          title={btn.label}
                          aria-label={btn.label}
                          className="min-h-[38px] rounded-lg bg-[#12231D] hover:bg-[#19352A] flex items-center justify-center text-[#A2B5AA] hover:text-[#42D9A0] disabled:opacity-40 cursor-pointer"
                        >
                          <Icon className="w-3.5 h-3.5" />
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Virtualized Scene Layer List */}
              <div
                onScroll={(e) => setLayerScrollTop(e.currentTarget.scrollTop)}
                className="max-h-[340px] overflow-y-auto space-y-1.5 pr-1"
              >
                {useVirtual && startVirt > 0 && <div style={{ height: startVirt * ROW_H }} />}
                {displayedLayers.map((ly) => {
                  const sel = selectedLayerId === ly.layerId;
                  return (
                    <div
                      key={ly.layerId}
                      onClick={() => setSelectedLayerId(ly.layerId)}
                      className={`p-2 rounded-xl border flex items-center justify-between gap-2 cursor-pointer ${
                        sel
                          ? 'bg-[#19352A]/80 border-[#42D9A0]'
                          : 'bg-[#0B1512] border-[#19352A] hover:border-[#16A36A]/50'
                      }`}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="text-xs font-semibold text-[#F4F8F5] truncate">
                          {ly.name}
                        </div>
                        <div className="text-[10px] font-mono tabular-nums text-[#A2B5AA] truncate">
                          {ly.type} · z{ly.zIndex} · {ly.x},{ly.y}
                        </div>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          onClick={(ev) => {
                            ev.stopPropagation();
                            mutateActiveSceneLayers(
                              (ls) =>
                                ls.map((x) =>
                                  x.layerId === ly.layerId ? { ...x, visible: !x.visible } : x
                                ),
                              true
                            );
                          }}
                          aria-label={ly.visible ? 'Hide Layer' : 'Show Layer'}
                          className="min-h-[38px] min-w-[38px] rounded-lg bg-[#12231D] hover:bg-[#19352A] flex items-center justify-center text-[#A2B5AA] cursor-pointer"
                        >
                          {ly.visible ? (
                            <Eye className="w-3.5 h-3.5 text-[#42D9A0]" />
                          ) : (
                            <EyeOff className="w-3.5 h-3.5" />
                          )}
                        </button>
                        <button
                          type="button"
                          onClick={(ev) => {
                            ev.stopPropagation();
                            mutateActiveSceneLayers(
                              (ls) =>
                                ls.map((x) =>
                                  x.layerId === ly.layerId ? { ...x, locked: !x.locked } : x
                                ),
                              true
                            );
                          }}
                          aria-label={ly.locked ? 'Unlock Layer' : 'Lock Layer'}
                          className="min-h-[38px] min-w-[38px] rounded-lg bg-[#12231D] hover:bg-[#19352A] flex items-center justify-center text-[#A2B5AA] cursor-pointer"
                        >
                          {ly.locked ? (
                            <Lock className="w-3.5 h-3.5 text-amber-400" />
                          ) : (
                            <Unlock className="w-3.5 h-3.5" />
                          )}
                        </button>
                      </div>
                    </div>
                  );
                })}
                {useVirtual && endVirt < reversedLayers.length && (
                  <div style={{ height: (reversedLayers.length - endVirt) * ROW_H }} />
                )}
              </div>
            </div>
          )}

          {/* TAB 2: PROPERTIES INSPECTOR (TRANSFORM, TIMING, TEXT EDITOR, IMAGE & GRAPHICS EDITOR) */}
          {(rightTab === 'edit' || mobilePanel === 'edit') && (
            <div className="space-y-3 max-h-[520px] overflow-y-auto pr-1 text-xs">
              {!selectedLayer ? (
                <div className="p-6 text-center text-[#A2B5AA]">
                  Canvas বা Layer List থেকে একটি Layer নির্বাচন করুন।
                </div>
              ) : (
                <>
                  {/* Name & Common Geometry */}
                  <div className="space-y-2 bg-[#0B1512] border border-[#19352A] rounded-xl p-3">
                    <div>
                      <label className="block text-[11px] text-[#A2B5AA] mb-1">Layer Name</label>
                      <input
                        type="text"
                        value={selectedLayer.name}
                        onChange={(e) => updateSelectedLayer({ name: e.target.value })}
                        className="w-full px-2.5 py-1.5 rounded-lg bg-[#12231D] border border-[#19352A] text-[#F4F8F5]"
                      />
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <div>
                        <label className="block text-[10px] text-[#A2B5AA]">X</label>
                        <input
                          type="number"
                          disabled={selectedLayer.locked}
                          value={Math.round(selectedLayer.x)}
                          onChange={(e) => updateSelectedLayer({ x: Number(e.target.value) })}
                          className="w-full px-2 py-1 rounded bg-[#12231D] border border-[#19352A] font-mono tabular-nums text-[#F4F8F5]"
                        />
                      </div>
                      <div>
                        <label className="block text-[10px] text-[#A2B5AA]">Y</label>
                        <input
                          type="number"
                          disabled={selectedLayer.locked}
                          value={Math.round(selectedLayer.y)}
                          onChange={(e) => updateSelectedLayer({ y: Number(e.target.value) })}
                          className="w-full px-2 py-1 rounded bg-[#12231D] border border-[#19352A] font-mono tabular-nums text-[#F4F8F5]"
                        />
                      </div>
                      <div>
                        <label className="block text-[10px] text-[#A2B5AA]">Width</label>
                        <input
                          type="number"
                          min={20}
                          disabled={selectedLayer.locked}
                          value={Math.round(selectedLayer.width)}
                          onChange={(e) =>
                            updateSelectedLayer({ width: Math.max(20, Number(e.target.value)) })
                          }
                          className="w-full px-2 py-1 rounded bg-[#12231D] border border-[#19352A] font-mono tabular-nums text-[#F4F8F5]"
                        />
                      </div>
                      <div>
                        <label className="block text-[10px] text-[#A2B5AA]">Height</label>
                        <input
                          type="number"
                          min={20}
                          disabled={selectedLayer.locked}
                          value={Math.round(selectedLayer.height)}
                          onChange={(e) =>
                            updateSelectedLayer({ height: Math.max(20, Number(e.target.value)) })
                          }
                          className="w-full px-2 py-1 rounded bg-[#12231D] border border-[#19352A] font-mono tabular-nums text-[#F4F8F5]"
                        />
                      </div>
                      <div>
                        <label className="block text-[10px] text-[#A2B5AA]">Rotation (°)</label>
                        <input
                          type="number"
                          disabled={selectedLayer.locked}
                          value={Math.round(selectedLayer.rotationDeg)}
                          onChange={(e) =>
                            updateSelectedLayer({ rotationDeg: Number(e.target.value) })
                          }
                          className="w-full px-2 py-1 rounded bg-[#12231D] border border-[#19352A] font-mono tabular-nums text-[#F4F8F5]"
                        />
                      </div>
                      <div>
                        <label className="block text-[10px] text-[#A2B5AA]">
                          Opacity ({Math.round(selectedLayer.opacity * 100)}%)
                        </label>
                        <input
                          type="range"
                          min={0}
                          max={1}
                          step={0.05}
                          value={selectedLayer.opacity}
                          onChange={(e) =>
                            updateSelectedLayer({ opacity: Number(e.target.value) })
                          }
                          className="w-full accent-[#16A36A] mt-1"
                        />
                      </div>
                    </div>

                    {/* Timeline Layer Timing Controls */}
                    <div className="grid grid-cols-3 gap-2 pt-2 border-t border-[#19352A]">
                      <div>
                        <label className="block text-[10px] text-[#A2B5AA]">Start (ms)</label>
                        <input
                          type="number"
                          min={0}
                          max={activeSceneDuration}
                          step={100}
                          value={selectedLayer.startMs}
                          onChange={(e) => {
                            const startMs = Math.max(0, Number(e.target.value));
                            updateSelectedLayer({
                              startMs,
                              endMs: Math.max(startMs + 200, selectedLayer.endMs)
                            });
                          }}
                          className="w-full px-2 py-1 rounded bg-[#12231D] border border-[#19352A] font-mono tabular-nums text-[#F4F8F5]"
                        />
                      </div>
                      <div>
                        <label className="block text-[10px] text-[#A2B5AA]">End (ms)</label>
                        <input
                          type="number"
                          min={200}
                          max={activeSceneDuration}
                          step={100}
                          value={selectedLayer.endMs}
                          onChange={(e) => {
                            const endMs = Math.max(selectedLayer.startMs + 200, Number(e.target.value));
                            updateSelectedLayer({ endMs });
                          }}
                          className="w-full px-2 py-1 rounded bg-[#12231D] border border-[#19352A] font-mono tabular-nums text-[#F4F8F5]"
                        />
                      </div>
                      <div>
                        <label className="block text-[10px] text-[#A2B5AA]">Duration (ms)</label>
                        <input
                          type="number"
                          min={200}
                          max={activeSceneDuration}
                          step={100}
                          value={Math.max(200, selectedLayer.endMs - selectedLayer.startMs)}
                          onChange={(e) => {
                            const dur = Math.max(200, Number(e.target.value));
                            updateSelectedLayer({
                              endMs: Math.min(activeSceneDuration, selectedLayer.startMs + dur)
                            });
                          }}
                          className="w-full px-2 py-1 rounded bg-[#12231D] border border-[#19352A] font-mono tabular-nums text-[#F4F8F5]"
                        />
                      </div>
                    </div>
                  </div>

                  {/* TEXT EDITOR */}
                  {selectedLayer.type === 'text' && (
                    <div className="space-y-2.5 bg-[#0B1512] border border-[#19352A] rounded-xl p-3">
                      <div className="font-semibold text-[#42D9A0]">Text Editor</div>
                      <textarea
                        ref={textInputRef}
                        rows={3}
                        dir="auto"
                        value={String(selectedLayer.props?.text || '')}
                        onChange={(e) => updateSelectedLayerProps({ text: e.target.value })}
                        placeholder="বাংলা / हिन्दी / English text..."
                        className="w-full p-2 rounded-lg bg-[#12231D] border border-[#19352A] text-[#F4F8F5]"
                      />
                      <div className="grid grid-cols-2 gap-2">
                        <div>
                          <label className="block text-[10px] text-[#A2B5AA]">Font Family</label>
                          <select
                            value={String(selectedLayer.props?.fontFamily || 'Hind Siliguri')}
                            onChange={(e) =>
                              updateSelectedLayerProps({ fontFamily: e.target.value })
                            }
                            className="w-full px-2 py-1.5 rounded bg-[#12231D] border border-[#19352A] text-[#F4F8F5]"
                          >
                            {fontOptions.map((f) => (
                              <option key={f} value={f}>
                                {f}
                              </option>
                            ))}
                          </select>
                        </div>
                        <div>
                          <label className="block text-[10px] text-[#A2B5AA]">Font Weight</label>
                          <select
                            value={String(selectedLayer.props?.fontWeight || 700)}
                            onChange={(e) =>
                              updateSelectedLayerProps({ fontWeight: Number(e.target.value) })
                            }
                            className="w-full px-2 py-1.5 rounded bg-[#12231D] border border-[#19352A] text-[#F4F8F5]"
                          >
                            <option value={400}>Regular 400</option>
                            <option value={500}>Medium 500</option>
                            <option value={600}>SemiBold 600</option>
                            <option value={700}>Bold 700</option>
                          </select>
                        </div>
                        <div>
                          <label className="block text-[10px] text-[#A2B5AA]">Font Size (px)</label>
                          <input
                            type="number"
                            min={12}
                            max={240}
                            value={Number(selectedLayer.props?.fontSize || 48)}
                            onChange={(e) =>
                              updateSelectedLayerProps({ fontSize: Number(e.target.value) })
                            }
                            className="w-full px-2 py-1 rounded bg-[#12231D] border border-[#19352A] font-mono text-[#F4F8F5]"
                          />
                        </div>
                        <div>
                          <label className="block text-[10px] text-[#A2B5AA]">Alignment</label>
                          <select
                            value={String(selectedLayer.props?.textAlign || 'left')}
                            onChange={(e) =>
                              updateSelectedLayerProps({ textAlign: e.target.value })
                            }
                            className="w-full px-2 py-1.5 rounded bg-[#12231D] border border-[#19352A] text-[#F4F8F5]"
                          >
                            <option value="left">Left</option>
                            <option value="center">Center</option>
                            <option value="right">Right</option>
                          </select>
                        </div>
                        <div>
                          <label className="block text-[10px] text-[#A2B5AA]">Text Color</label>
                          <input
                            type="color"
                            value={String(selectedLayer.props?.color || '#F4F8F5')}
                            onChange={(e) => updateSelectedLayerProps({ color: e.target.value })}
                            className="w-full h-8 rounded bg-[#12231D] border border-[#19352A] cursor-pointer"
                          />
                        </div>
                        <div>
                          <label className="block text-[10px] text-[#A2B5AA]">Box Background</label>
                          <div className="flex items-center gap-1">
                            <input
                              type="color"
                              value={
                                selectedLayer.props?.backgroundColor &&
                                selectedLayer.props.backgroundColor !== 'transparent'
                                  ? String(selectedLayer.props.backgroundColor)
                                  : '#12231D'
                              }
                              onChange={(e) =>
                                updateSelectedLayerProps({ backgroundColor: e.target.value })
                              }
                              className="w-full h-8 rounded bg-[#12231D] border border-[#19352A] cursor-pointer"
                            />
                            <button
                              type="button"
                              onClick={() =>
                                updateSelectedLayerProps({ backgroundColor: 'transparent' })
                              }
                              className="px-2 h-8 rounded bg-[#12231D] border border-[#19352A] text-[10px] text-[#A2B5AA] cursor-pointer"
                            >
                              None
                            </button>
                          </div>
                        </div>
                        <div>
                          <label className="block text-[10px] text-[#A2B5AA]">Line Height</label>
                          <input
                            type="number"
                            step={0.05}
                            min={0.8}
                            max={2.5}
                            value={Number(selectedLayer.props?.lineHeight || 1.25)}
                            onChange={(e) =>
                              updateSelectedLayerProps({ lineHeight: Number(e.target.value) })
                            }
                            className="w-full px-2 py-1 rounded bg-[#12231D] border border-[#19352A] font-mono text-[#F4F8F5]"
                          />
                        </div>
                        <div>
                          <label className="block text-[10px] text-[#A2B5AA]">
                            Letter Spacing (px)
                          </label>
                          <input
                            type="number"
                            min={-4}
                            max={30}
                            value={Number(selectedLayer.props?.letterSpacing || 0)}
                            onChange={(e) =>
                              updateSelectedLayerProps({ letterSpacing: Number(e.target.value) })
                            }
                            className="w-full px-2 py-1 rounded bg-[#12231D] border border-[#19352A] font-mono text-[#F4F8F5]"
                          />
                        </div>
                        <div>
                          <label className="block text-[10px] text-[#A2B5AA]">Stroke Width</label>
                          <input
                            type="number"
                            min={0}
                            max={12}
                            value={Number(selectedLayer.props?.textStrokeWidth || 0)}
                            onChange={(e) =>
                              updateSelectedLayerProps({ textStrokeWidth: Number(e.target.value) })
                            }
                            className="w-full px-2 py-1 rounded bg-[#12231D] border border-[#19352A] font-mono text-[#F4F8F5]"
                          />
                        </div>
                        <div>
                          <label className="block text-[10px] text-[#A2B5AA]">Stroke Color</label>
                          <input
                            type="color"
                            value={String(selectedLayer.props?.textStrokeColor || '#0B1512')}
                            onChange={(e) =>
                              updateSelectedLayerProps({ textStrokeColor: e.target.value })
                            }
                            className="w-full h-8 rounded bg-[#12231D] border border-[#19352A] cursor-pointer"
                          />
                        </div>
                      </div>

                      <div className="flex items-center justify-between pt-1">
                        <label className="flex items-center gap-2 text-[11px] text-[#F4F8F5] cursor-pointer">
                          <input
                            type="checkbox"
                            checked={Boolean(selectedLayer.props?.textShadow)}
                            onChange={(e) =>
                              updateSelectedLayerProps({
                                textShadow: e.target.checked
                                  ? '0 6px 22px rgba(0,0,0,0.65)'
                                  : ''
                              })
                            }
                          />
                          <span>Drop Shadow</span>
                        </label>
                        <select
                          aria-label="Text Direction"
                          value={String(selectedLayer.props?.direction || 'auto')}
                          onChange={(e) =>
                            updateSelectedLayerProps({ direction: e.target.value })
                          }
                          className="px-2 py-1 rounded bg-[#12231D] border border-[#19352A] font-mono text-[11px] text-[#F4F8F5]"
                        >
                          <option value="auto">DIR: Auto</option>
                          <option value="ltr">LTR</option>
                          <option value="rtl">RTL</option>
                        </select>
                      </div>
                    </div>
                  )}

                  {/* IMAGE & GRAPHICS EDITOR */}
                  {(selectedLayer.type === 'image' ||
                    selectedLayer.type === 'svg' ||
                    selectedLayer.type === 'custom-graphic' ||
                    selectedLayer.type === 'shape' ||
                    selectedLayer.type === 'background') && (
                    <div className="space-y-2.5 bg-[#0B1512] border border-[#19352A] rounded-xl p-3">
                      <div className="font-semibold text-[#42D9A0] flex items-center gap-1.5">
                        <Shapes className="w-3.5 h-3.5" />
                        <span>Image &amp; Graphics Styling</span>
                      </div>

                      {selectedLayer.type === 'image' && (
                        <div className="space-y-2">
                          <button
                            type="button"
                            disabled={uploadingImage}
                            onClick={() => triggerImageReplaceUpload(selectedLayer.layerId)}
                            className="w-full min-h-[44px] px-3 py-2 rounded-xl bg-[#16A36A] hover:bg-[#16A36A]/90 text-[#F4F8F5] font-semibold inline-flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50"
                          >
                            <Upload className="w-4 h-4" />
                            <span>{uploadingImage ? 'Uploading...' : 'Replace Image Asset'}</span>
                          </button>

                          <div className="grid grid-cols-3 gap-2">
                            <div>
                              <label className="block text-[10px] text-[#A2B5AA]">Crop Zoom</label>
                              <input
                                type="number"
                                min={1}
                                max={3}
                                step={0.1}
                                value={Number(selectedLayer.props?.cropZoom ?? 1)}
                                onChange={(e) =>
                                  updateSelectedLayerProps({
                                    cropZoom: Math.max(1, Number(e.target.value))
                                  })
                                }
                                className="w-full px-2 py-1 rounded bg-[#12231D] border border-[#19352A] font-mono text-[#F4F8F5]"
                              />
                            </div>
                            <div>
                              <label className="block text-[10px] text-[#A2B5AA]">Crop X%</label>
                              <input
                                type="number"
                                min={0}
                                max={100}
                                value={Number(selectedLayer.props?.cropX ?? 50)}
                                onChange={(e) =>
                                  updateSelectedLayerProps({ cropX: Number(e.target.value) })
                                }
                                className="w-full px-2 py-1 rounded bg-[#12231D] border border-[#19352A] font-mono text-[#F4F8F5]"
                              />
                            </div>
                            <div>
                              <label className="block text-[10px] text-[#A2B5AA]">Crop Y%</label>
                              <input
                                type="number"
                                min={0}
                                max={100}
                                value={Number(selectedLayer.props?.cropY ?? 50)}
                                onChange={(e) =>
                                  updateSelectedLayerProps({ cropY: Number(e.target.value) })
                                }
                                className="w-full px-2 py-1 rounded bg-[#12231D] border border-[#19352A] font-mono text-[#F4F8F5]"
                              />
                            </div>
                          </div>
                        </div>
                      )}

                      {(selectedLayer.type === 'shape' || selectedLayer.type === 'background') && (
                        <div className="grid grid-cols-2 gap-2">
                          <div>
                            <label className="block text-[10px] text-[#A2B5AA]">Fill Color</label>
                            <input
                              type="color"
                              value={String(selectedLayer.props?.backgroundColor || '#16A36A')}
                              onChange={(e) =>
                                updateSelectedLayerProps({
                                  backgroundColor: e.target.value,
                                  backgroundGradient: ''
                                })
                              }
                              className="w-full h-8 rounded bg-[#12231D] border border-[#19352A] cursor-pointer"
                            />
                          </div>
                          <div>
                            <label className="block text-[10px] text-[#A2B5AA]">Shape Style</label>
                            <select
                              value={String(selectedLayer.props?.shapeKind || 'rect')}
                              onChange={(e) =>
                                updateSelectedLayerProps({ shapeKind: e.target.value })
                              }
                              className="w-full px-2 py-1.5 rounded bg-[#12231D] border border-[#19352A] text-[#F4F8F5]"
                            >
                              <option value="rect">Rectangle</option>
                              <option value="circle">Circle / Oval</option>
                              <option value="pill">Capsule</option>
                            </select>
                          </div>
                        </div>
                      )}

                      {(selectedLayer.type === 'svg' || selectedLayer.type === 'custom-graphic') && (
                        <div>
                          <label className="block text-[10px] text-[#A2B5AA] mb-1">
                            Inline SVG Markup (Auto-Sanitized)
                          </label>
                          <textarea
                            rows={4}
                            spellCheck={false}
                            value={String(selectedLayer.props?.svgMarkup || '')}
                            onChange={(e) =>
                              updateSelectedLayerProps({
                                svgMarkup: sanitizeClientSvgMarkup(e.target.value)
                              })
                            }
                            className="w-full p-2 rounded bg-[#12231D] border border-[#19352A] font-mono text-[11px] text-[#F4F8F5]"
                          />
                        </div>
                      )}

                      <div className="grid grid-cols-3 gap-2">
                        <div>
                          <label className="block text-[10px] text-[#A2B5AA]">Border (px)</label>
                          <input
                            type="number"
                            min={0}
                            max={24}
                            value={Number(selectedLayer.props?.borderWidth ?? 0)}
                            onChange={(e) =>
                              updateSelectedLayerProps({ borderWidth: Number(e.target.value) })
                            }
                            className="w-full px-2 py-1 rounded bg-[#12231D] border border-[#19352A] font-mono text-[#F4F8F5]"
                          />
                        </div>
                        <div>
                          <label className="block text-[10px] text-[#A2B5AA]">Border Color</label>
                          <input
                            type="color"
                            value={String(selectedLayer.props?.borderColor || '#42D9A0')}
                            onChange={(e) =>
                              updateSelectedLayerProps({ borderColor: e.target.value })
                            }
                            className="w-full h-8 rounded bg-[#12231D] border border-[#19352A] cursor-pointer"
                          />
                        </div>
                        <div>
                          <label className="block text-[10px] text-[#A2B5AA]">Radius (px)</label>
                          <input
                            type="number"
                            min={0}
                            max={200}
                            value={Number(selectedLayer.props?.borderRadius ?? 12)}
                            onChange={(e) =>
                              updateSelectedLayerProps({ borderRadius: Number(e.target.value) })
                            }
                            className="w-full px-2 py-1 rounded bg-[#12231D] border border-[#19352A] font-mono text-[#F4F8F5]"
                          />
                        </div>
                      </div>

                      <div className="flex items-center justify-between pt-1">
                        <label className="flex items-center gap-2 text-[11px] text-[#F4F8F5] cursor-pointer">
                          <input
                            type="checkbox"
                            checked={Boolean(selectedLayer.props?.boxShadow)}
                            onChange={(e) =>
                              updateSelectedLayerProps({
                                boxShadow: e.target.checked
                                  ? '0 14px 36px rgba(0,0,0,0.55)'
                                  : ''
                              })
                            }
                          />
                          <span>Drop Shadow</span>
                        </label>
                        <button
                          type="button"
                          onClick={handleDuplicateSelected}
                          className="px-2.5 py-1 rounded-lg bg-[#19352A] hover:bg-[#16A36A] text-[11px] font-semibold text-[#F4F8F5] cursor-pointer"
                        >
                          Duplicate
                        </button>
                      </div>
                    </div>
                  )}

                  {/* AUDIO & VIDEO MEDIA CONTROLS (VOLUME, TRIM, PREVIEW) */}
                  {(selectedLayer.type === 'audio' || selectedLayer.type === 'video') && (() => {
                    const mediaAid = String(selectedLayer.props?.assetId || '');
                    const mediaUrl = mediaAid ? assetDataMap[mediaAid] : '';
                    return (
                      <div className="space-y-2.5 bg-[#0B1512] border border-[#19352A] rounded-xl p-3">
                        <div className="font-semibold text-[#42D9A0] flex items-center gap-1.5">
                          <Volume2 className="w-3.5 h-3.5" />
                          <span>
                            {selectedLayer.type === 'audio' ? 'Audio Mix & Trim' : 'Video Clip & Trim'}
                          </span>
                        </div>

                        {mediaUrl && selectedLayer.type === 'audio' && (
                          <audio src={mediaUrl} controls className="w-full h-9" />
                        )}
                        {mediaUrl && selectedLayer.type === 'video' && (
                          <video
                            src={mediaUrl}
                            controls
                            playsInline
                            className="w-full max-h-36 rounded-lg bg-black"
                          />
                        )}

                        <div className="space-y-1">
                          <label className="block text-[10px] text-[#A2B5AA]">
                            Volume ({Math.round(Number(selectedLayer.props?.volume ?? 1) * 100)}%)
                          </label>
                          <input
                            type="range"
                            min={0}
                            max={1.5}
                            step={0.05}
                            value={Number(selectedLayer.props?.volume ?? 1)}
                            onChange={(e) =>
                              updateSelectedLayerProps({ volume: Number(e.target.value) })
                            }
                            className="w-full accent-[#16A36A]"
                          />
                        </div>

                        <div className="grid grid-cols-2 gap-2">
                          <div>
                            <label className="block text-[10px] text-[#A2B5AA]">Trim Start (ms)</label>
                            <input
                              type="number"
                              min={0}
                              step={100}
                              value={Number(selectedLayer.props?.trimStartMs ?? 0)}
                              onChange={(e) =>
                                updateSelectedLayerProps({
                                  trimStartMs: Math.max(0, Number(e.target.value))
                                })
                              }
                              className="w-full px-2 py-1 rounded bg-[#12231D] border border-[#19352A] font-mono tabular-nums text-[#F4F8F5]"
                            />
                          </div>
                          <div>
                            <label className="block text-[10px] text-[#A2B5AA]">Trim End (ms)</label>
                            <input
                              type="number"
                              min={0}
                              step={100}
                              value={Number(
                                selectedLayer.props?.trimEndMs ??
                                  selectedLayer.endMs - selectedLayer.startMs
                              )}
                              onChange={(e) =>
                                updateSelectedLayerProps({
                                  trimEndMs: Math.max(0, Number(e.target.value))
                                })
                              }
                              className="w-full px-2 py-1 rounded bg-[#12231D] border border-[#19352A] font-mono tabular-nums text-[#F4F8F5]"
                            />
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-4 pt-1">
                          <label className="flex items-center gap-2 text-[11px] text-[#F4F8F5] cursor-pointer">
                            <input
                              type="checkbox"
                              checked={Boolean(selectedLayer.props?.muted)}
                              onChange={(e) =>
                                updateSelectedLayerProps({ muted: e.target.checked })
                              }
                            />
                            <span>Muted</span>
                          </label>

                          {selectedLayer.type === 'audio' && (
                            <label className="flex items-center gap-2 text-[11px] text-[#F4F8F5] cursor-pointer">
                              <input
                                type="checkbox"
                                checked={selectedLayer.props?.showBadge !== false}
                                onChange={(e) =>
                                  updateSelectedLayerProps({ showBadge: e.target.checked })
                                }
                              />
                              <span>Show Canvas Badge</span>
                            </label>
                          )}
                        </div>
                      </div>
                    );
                  })()}
                </>
              )}
            </div>
          )}

          {/* TAB 3: KEYFRAME ANIMATION EDITOR */}
          {(rightTab === 'keyframes' || mobilePanel === 'keyframes') && (
            <div className="space-y-3 max-h-[520px] overflow-y-auto pr-1 text-xs">
              {!selectedLayer ? (
                <div className="p-6 text-center text-[#A2B5AA]">
                  Keyframe যুক্ত করতে একটি Layer নির্বাচন করুন।
                </div>
              ) : (
                <>
                  <div className="bg-[#0B1512] border border-[#19352A] rounded-xl p-3 space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <div>
                        <div className="font-semibold text-[#F4F8F5]">{selectedLayer.name}</div>
                        <div className="text-[11px] font-mono text-[#A2B5AA]">
                          Playhead: {Math.round(sceneTimeMs)}ms
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          mutateActiveSceneLayers(
                            (ls) =>
                              ls.map((ly) =>
                                ly.layerId === selectedLayer.layerId
                                  ? addOrUpdateLayerKeyframe(ly, sceneTimeMs, 'ease-out')
                                  : ly
                              ),
                            true
                          );
                        }}
                        className="min-h-[44px] px-3 rounded-xl bg-[#16A36A] hover:bg-[#16A36A]/90 font-semibold text-[#F4F8F5] inline-flex items-center gap-1.5 cursor-pointer"
                      >
                        <Plus className="w-3.5 h-3.5" />
                        <span>Add Keyframe</span>
                      </button>
                    </div>
                  </div>

                  {(!selectedLayer.keyframes || selectedLayer.keyframes.length === 0) ? (
                    <div className="bg-[#0B1512] border border-[#19352A] rounded-xl p-4 text-center text-[11px] text-[#A2B5AA]">
                      এখনো কোনো Keyframe নেই। Playhead সরিয়ে &quot;Add Keyframe&quot; চাপুন (X/Y, Scale, Rotation, Opacity)।
                    </div>
                  ) : (
                    <div className="space-y-2">
                      {selectedLayer.keyframes.map((kf, idx) => (
                        <div
                          key={kf.id}
                          className="bg-[#0B1512] border border-[#19352A] rounded-xl p-2.5 space-y-2"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <button
                              type="button"
                              onClick={() => setSceneTimeMs(kf.timeMs)}
                              className="font-mono tabular-nums font-semibold text-[#42D9A0] hover:underline cursor-pointer"
                            >
                              KF #{idx + 1} · {kf.timeMs}ms
                            </button>
                            <div className="flex items-center gap-1">
                              <button
                                type="button"
                                onClick={() =>
                                  mutateActiveSceneLayers(
                                    (ls) =>
                                      ls.map((ly) =>
                                        ly.layerId === selectedLayer.layerId
                                          ? duplicateLayerKeyframe(ly, kf.id, activeSceneDuration)
                                          : ly
                                      ),
                                    true
                                  )
                                }
                                title="Duplicate Keyframe"
                                className="p-1.5 rounded bg-[#12231D] hover:bg-[#19352A] text-[#42D9A0] cursor-pointer"
                              >
                                <Copy className="w-3 h-3" />
                              </button>
                              <button
                                type="button"
                                onClick={() =>
                                  mutateActiveSceneLayers(
                                    (ls) =>
                                      ls.map((ly) =>
                                        ly.layerId === selectedLayer.layerId
                                          ? deleteLayerKeyframe(ly, kf.id)
                                          : ly
                                      ),
                                    true
                                  )
                                }
                                title="Delete Keyframe"
                                className="p-1.5 rounded bg-[#12231D] hover:bg-red-950/70 text-red-300 cursor-pointer"
                              >
                                <Trash2 className="w-3 h-3" />
                              </button>
                            </div>
                          </div>

                          <div className="grid grid-cols-3 gap-1.5">
                            <div>
                              <label className="block text-[10px] text-[#A2B5AA]">Time (ms)</label>
                              <input
                                type="number"
                                min={0}
                                max={activeSceneDuration}
                                step={50}
                                value={kf.timeMs}
                                onChange={(e) => {
                                  const nextT = Math.max(0, Number(e.target.value));
                                  mutateActiveSceneLayers(
                                    (ls) =>
                                      ls.map((ly) =>
                                        ly.layerId === selectedLayer.layerId
                                          ? {
                                              ...ly,
                                              keyframes: (ly.keyframes || [])
                                                .map((k) =>
                                                  k.id === kf.id ? { ...k, timeMs: nextT } : k
                                                )
                                                .sort((a, b) => a.timeMs - b.timeMs)
                                            }
                                          : ly
                                      ),
                                    true
                                  );
                                }}
                                className="w-full px-1.5 py-1 rounded bg-[#12231D] border border-[#19352A] font-mono text-[#F4F8F5]"
                              />
                            </div>
                            <div className="col-span-2">
                              <label className="block text-[10px] text-[#A2B5AA]">Easing</label>
                              <select
                                value={kf.easing}
                                onChange={(e) => {
                                  const nextE = e.target.value as ProductionLayerKeyframe['easing'];
                                  mutateActiveSceneLayers(
                                    (ls) =>
                                      ls.map((ly) =>
                                        ly.layerId === selectedLayer.layerId
                                          ? {
                                              ...ly,
                                              keyframes: (ly.keyframes || []).map((k) =>
                                                k.id === kf.id ? { ...k, easing: nextE } : k
                                              )
                                            }
                                          : ly
                                      ),
                                    true
                                  );
                                }}
                                className="w-full px-1.5 py-1 rounded bg-[#12231D] border border-[#19352A] text-[#F4F8F5]"
                              >
                                <option value="linear">Linear</option>
                                <option value="ease-in">Ease In</option>
                                <option value="ease-out">Ease Out</option>
                                <option value="ease-in-out">Ease In Out</option>
                              </select>
                            </div>
                            <div>
                              <label className="block text-[10px] text-[#A2B5AA]">X</label>
                              <input
                                type="number"
                                value={Math.round(kf.x ?? selectedLayer.x)}
                                onChange={(e) => {
                                  const v = Number(e.target.value);
                                  mutateActiveSceneLayers(
                                    (ls) =>
                                      ls.map((ly) =>
                                        ly.layerId === selectedLayer.layerId
                                          ? {
                                              ...ly,
                                              keyframes: (ly.keyframes || []).map((k) =>
                                                k.id === kf.id ? { ...k, x: v } : k
                                              )
                                            }
                                          : ly
                                      ),
                                    true
                                  );
                                }}
                                className="w-full px-1.5 py-1 rounded bg-[#12231D] border border-[#19352A] font-mono text-[#F4F8F5]"
                              />
                            </div>
                            <div>
                              <label className="block text-[10px] text-[#A2B5AA]">Y</label>
                              <input
                                type="number"
                                value={Math.round(kf.y ?? selectedLayer.y)}
                                onChange={(e) => {
                                  const v = Number(e.target.value);
                                  mutateActiveSceneLayers(
                                    (ls) =>
                                      ls.map((ly) =>
                                        ly.layerId === selectedLayer.layerId
                                          ? {
                                              ...ly,
                                              keyframes: (ly.keyframes || []).map((k) =>
                                                k.id === kf.id ? { ...k, y: v } : k
                                              )
                                            }
                                          : ly
                                      ),
                                    true
                                  );
                                }}
                                className="w-full px-1.5 py-1 rounded bg-[#12231D] border border-[#19352A] font-mono text-[#F4F8F5]"
                              />
                            </div>
                            <div>
                              <label className="block text-[10px] text-[#A2B5AA]">Scale</label>
                              <input
                                type="number"
                                step={0.1}
                                min={0.1}
                                max={4}
                                value={kf.scale ?? 1}
                                onChange={(e) => {
                                  const v = Number(e.target.value);
                                  mutateActiveSceneLayers(
                                    (ls) =>
                                      ls.map((ly) =>
                                        ly.layerId === selectedLayer.layerId
                                          ? {
                                              ...ly,
                                              keyframes: (ly.keyframes || []).map((k) =>
                                                k.id === kf.id ? { ...k, scale: v } : k
                                              )
                                            }
                                          : ly
                                      ),
                                    true
                                  );
                                }}
                                className="w-full px-1.5 py-1 rounded bg-[#12231D] border border-[#19352A] font-mono text-[#F4F8F5]"
                              />
                            </div>
                            <div>
                              <label className="block text-[10px] text-[#A2B5AA]">Rot (°)</label>
                              <input
                                type="number"
                                value={Math.round(kf.rotationDeg ?? 0)}
                                onChange={(e) => {
                                  const v = Number(e.target.value);
                                  mutateActiveSceneLayers(
                                    (ls) =>
                                      ls.map((ly) =>
                                        ly.layerId === selectedLayer.layerId
                                          ? {
                                              ...ly,
                                              keyframes: (ly.keyframes || []).map((k) =>
                                                k.id === kf.id ? { ...k, rotationDeg: v } : k
                                              )
                                            }
                                          : ly
                                      ),
                                    true
                                  );
                                }}
                                className="w-full px-1.5 py-1 rounded bg-[#12231D] border border-[#19352A] font-mono text-[#F4F8F5]"
                              />
                            </div>
                            <div>
                              <label className="block text-[10px] text-[#A2B5AA]">Opacity</label>
                              <input
                                type="number"
                                step={0.1}
                                min={0}
                                max={1}
                                value={kf.opacity ?? 1}
                                onChange={(e) => {
                                  const v = Math.max(0, Math.min(1, Number(e.target.value)));
                                  mutateActiveSceneLayers(
                                    (ls) =>
                                      ls.map((ly) =>
                                        ly.layerId === selectedLayer.layerId
                                          ? {
                                              ...ly,
                                              keyframes: (ly.keyframes || []).map((k) =>
                                                k.id === kf.id ? { ...k, opacity: v } : k
                                              )
                                            }
                                          : ly
                                      ),
                                    true
                                  );
                                }}
                                className="w-full px-1.5 py-1 rounded bg-[#12231D] border border-[#19352A] font-mono text-[#F4F8F5]"
                              />
                            </div>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
