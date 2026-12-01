import type {
  ProductionAssetRef,
  ProductionLayer,
  ProductionLayerKeyframe,
  ProductionLayerType,
  ProductionScene
} from '../types/productionStudio';

export type CanvasAlignmentKind = 'left' | 'center' | 'right' | 'top' | 'middle' | 'bottom';
export type LayerReorderDirection = 'up' | 'down' | 'front' | 'back';

export interface DragGuideResult {
  x: number;
  y: number;
  snapCenterX: boolean;
  snapCenterY: boolean;
}

export interface CanvasHistoryState {
  past: ProductionScene[][];
  future: ProductionScene[][];
}

const MAX_HISTORY_ENTRIES = 50;

export function cloneScenesSnapshot(scenes: ProductionScene[]): ProductionScene[] {
  return JSON.parse(JSON.stringify(scenes)) as ProductionScene[];
}

export function createHistoryStack(): CanvasHistoryState {
  return { past: [], future: [] };
}

export function pushHistorySnapshot(
  history: CanvasHistoryState,
  previousScenes: ProductionScene[]
): CanvasHistoryState {
  const nextPast = [...history.past, cloneScenesSnapshot(previousScenes)];
  if (nextPast.length > MAX_HISTORY_ENTRIES) {
    nextPast.shift();
  }
  return {
    past: nextPast,
    future: []
  };
}

export function undoHistory(
  history: CanvasHistoryState,
  currentScenes: ProductionScene[]
): { history: CanvasHistoryState; scenes: ProductionScene[] } | null {
  if (history.past.length === 0) return null;
  const target = history.past[history.past.length - 1];
  const nextPast = history.past.slice(0, -1);
  return {
    scenes: cloneScenesSnapshot(target),
    history: {
      past: nextPast,
      future: [cloneScenesSnapshot(currentScenes), ...history.future].slice(0, MAX_HISTORY_ENTRIES)
    }
  };
}

export function redoHistory(
  history: CanvasHistoryState,
  currentScenes: ProductionScene[]
): { history: CanvasHistoryState; scenes: ProductionScene[] } | null {
  if (history.future.length === 0) return null;
  const target = history.future[0];
  const nextFuture = history.future.slice(1);
  return {
    scenes: cloneScenesSnapshot(target),
    history: {
      past: [...history.past, cloneScenesSnapshot(currentScenes)].slice(-MAX_HISTORY_ENTRIES),
      future: nextFuture
    }
  };
}

export function snapValueToGrid(value: number, gridSize = 40): number {
  const step = Math.max(4, gridSize);
  return Math.round(value / step) * step;
}

export function computeDragWithGuides(params: {
  rawX: number;
  rawY: number;
  layerWidth: number;
  layerHeight: number;
  compWidth: number;
  compHeight: number;
  snapToGrid: boolean;
  gridSize?: number;
  centerThresholdPx?: number;
}): DragGuideResult {
  const {
    rawX,
    rawY,
    layerWidth,
    layerHeight,
    compWidth,
    compHeight,
    snapToGrid,
    gridSize = 40,
    centerThresholdPx = 16
  } = params;

  let nextX = snapToGrid ? snapValueToGrid(rawX, gridSize) : Math.round(rawX);
  let nextY = snapToGrid ? snapValueToGrid(rawY, gridSize) : Math.round(rawY);

  const layerCenterX = rawX + layerWidth / 2;
  const layerCenterY = rawY + layerHeight / 2;
  const canvasCenterX = compWidth / 2;
  const canvasCenterY = compHeight / 2;

  let snapCenterX = false;
  let snapCenterY = false;

  if (Math.abs(layerCenterX - canvasCenterX) <= centerThresholdPx) {
    nextX = Math.round(canvasCenterX - layerWidth / 2);
    snapCenterX = true;
  }
  if (Math.abs(layerCenterY - canvasCenterY) <= centerThresholdPx) {
    nextY = Math.round(canvasCenterY - layerHeight / 2);
    snapCenterY = true;
  }

  return { x: nextX, y: nextY, snapCenterX, snapCenterY };
}

export function alignLayerInComposition(
  layer: ProductionLayer,
  compWidth: number,
  compHeight: number,
  align: CanvasAlignmentKind
): ProductionLayer {
  let x = layer.x;
  let y = layer.y;
  const w = Math.max(10, layer.width);
  const h = Math.max(10, layer.height);

  switch (align) {
    case 'left':
      x = 40;
      break;
    case 'center':
      x = Math.round((compWidth - w) / 2);
      break;
    case 'right':
      x = Math.round(compWidth - w - 40);
      break;
    case 'top':
      y = 40;
      break;
    case 'middle':
      y = Math.round((compHeight - h) / 2);
      break;
    case 'bottom':
      y = Math.round(compHeight - h - 40);
      break;
  }
  return { ...layer, x, y };
}

export function normalizeLayerZIndices(layers: ProductionLayer[]): ProductionLayer[] {
  const sorted = [...layers].sort((a, b) => a.zIndex - b.zIndex);
  return sorted.map((ly, idx) => ({ ...ly, zIndex: idx + 1 }));
}

export function reorderLayerZIndex(
  layers: ProductionLayer[],
  layerId: string,
  direction: LayerReorderDirection
): ProductionLayer[] {
  const ordered = normalizeLayerZIndices(layers);
  const idx = ordered.findIndex((l) => l.layerId === layerId);
  if (idx === -1) return ordered;

  const target = ordered[idx];
  const rest = ordered.filter((_, i) => i !== idx);

  let nextIdx = idx;
  if (direction === 'up') nextIdx = Math.min(ordered.length - 1, idx + 1);
  else if (direction === 'down') nextIdx = Math.max(0, idx - 1);
  else if (direction === 'front') nextIdx = ordered.length - 1;
  else if (direction === 'back') nextIdx = 0;

  rest.splice(nextIdx, 0, target);
  return rest.map((ly, i) => ({ ...ly, zIndex: i + 1 }));
}

export function duplicateLayerInScene(
  layers: ProductionLayer[],
  sourceLayerId: string
): { layers: ProductionLayer[]; duplicated: ProductionLayer | null } {
  const source = layers.find((l) => l.layerId === sourceLayerId);
  if (!source) return { layers, duplicated: null };

  const copyId = `layer_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const maxZ = layers.reduce((m, l) => Math.max(m, l.zIndex || 0), 0);
  const duplicated: ProductionLayer = {
    ...(JSON.parse(JSON.stringify(source)) as ProductionLayer),
    layerId: copyId,
    name: `${source.name} (Copy)`,
    x: source.x + 32,
    y: source.y + 32,
    locked: false,
    zIndex: maxZ + 1
  };
  return {
    layers: [...layers, duplicated],
    duplicated
  };
}

export function createLayerForScene(params: {
  scene: ProductionScene;
  type: ProductionLayerType;
  compWidth: number;
  compHeight: number;
  defaultSvgMarkup?: string;
  imageAsset?: ProductionAssetRef;
  imageSrcDataUri?: string;
}): ProductionLayer {
  const { scene, type, compWidth, compHeight, defaultSvgMarkup, imageAsset, imageSrcDataUri } = params;
  const maxZ = scene.layers.reduce((m, l) => Math.max(m, l.zIndex || 0), 0);
  const id = `layer_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const dur = Math.max(500, scene.durationMs || 4000);
  const isVertical = compHeight > compWidth;

  if (type === 'background') {
    return {
      layerId: id,
      type: 'background',
      name: 'Backdrop Layer',
      visible: true,
      locked: false,
      x: 0,
      y: 0,
      width: compWidth,
      height: compHeight,
      rotationDeg: 0,
      opacity: 1,
      zIndex: 0,
      startMs: 0,
      endMs: dur,
      props: {
        backgroundColor: '#0B1512',
        backgroundGradient: 'linear-gradient(135deg, #0B1512 0%, #12231D 55%, #19352A 100%)',
        borderRadius: 0
      }
    };
  }

  if (type === 'text') {
    const w = Math.min(compWidth - 120, isVertical ? 880 : 960);
    return {
      layerId: id,
      type: 'text',
      name: 'Headline Text',
      visible: true,
      locked: false,
      x: Math.round((compWidth - w) / 2),
      y: Math.round(compHeight * 0.36),
      width: w,
      height: 180,
      rotationDeg: 0,
      opacity: 1,
      zIndex: maxZ + 1,
      startMs: 0,
      endMs: dur,
      props: {
        text: 'বাংলা ও ইংরেজি টেক্সট এডিট করুন',
        fontFamily: 'Hind Siliguri',
        fontSize: isVertical ? 54 : 64,
        fontWeight: 700,
        color: '#F4F8F5',
        backgroundColor: 'transparent',
        textAlign: 'center',
        lineHeight: 1.25,
        letterSpacing: 0,
        textShadow: '0 4px 18px rgba(0,0,0,0.45)',
        textStrokeWidth: 0,
        textStrokeColor: '#0B1512',
        direction: 'auto',
        animation: 'fade-in'
      }
    };
  }

  if (type === 'image') {
    const size = Math.round(Math.min(compWidth, compHeight) * 0.42);
    return {
      layerId: id,
      type: 'image',
      name: imageAsset?.name || 'Image Layer',
      visible: true,
      locked: false,
      x: Math.round((compWidth - size) / 2),
      y: Math.round((compHeight - size) / 2),
      width: size,
      height: Math.round(size * 0.72),
      rotationDeg: 0,
      opacity: 1,
      zIndex: maxZ + 1,
      startMs: 0,
      endMs: dur,
      props: {
        assetId: imageAsset?.assetId || '',
        src: imageSrcDataUri || '',
        objectFit: 'cover',
        cropX: 50,
        cropY: 50,
        cropZoom: 1,
        borderWidth: 2,
        borderColor: '#42D9A0',
        borderRadius: 18,
        boxShadow: '0 12px 32px rgba(0,0,0,0.45)',
        flipX: false,
        flipY: false
      }
    };
  }

  if (type === 'svg' || type === 'custom-graphic') {
    const svg =
      defaultSvgMarkup ||
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120" width="120" height="120"><rect x="10" y="10" width="100" height="100" rx="22" fill="#12231D" stroke="#42D9A0" stroke-width="4"/><polygon points="48,38 84,60 48,82" fill="#42D9A0"/></svg>`;
    return {
      layerId: id,
      type,
      name: type === 'svg' ? 'Vector SVG Graphic' : 'Custom Graphic',
      visible: true,
      locked: false,
      x: Math.round(compWidth / 2 - 90),
      y: Math.round(compHeight / 2 - 90),
      width: 180,
      height: 180,
      rotationDeg: 0,
      opacity: 1,
      zIndex: maxZ + 1,
      startMs: 0,
      endMs: dur,
      props: {
        svgMarkup: svg,
        label: type === 'custom-graphic' ? 'Custom Badge' : '',
        borderWidth: 0,
        borderColor: '#42D9A0',
        borderRadius: 16
      }
    };
  }

  if (type === 'shape') {
    return {
      layerId: id,
      type: 'shape',
      name: 'Accent Shape',
      visible: true,
      locked: false,
      x: Math.round(compWidth / 2 - 220),
      y: Math.round(compHeight / 2 - 80),
      width: 440,
      height: 160,
      rotationDeg: 0,
      opacity: 1,
      zIndex: maxZ + 1,
      startMs: 0,
      endMs: dur,
      props: {
        shapeKind: 'rect',
        backgroundColor: 'rgba(22, 163, 106, 0.24)',
        borderColor: '#42D9A0',
        borderWidth: 2,
        borderRadius: 20,
        boxShadow: '0 8px 24px rgba(0,0,0,0.3)'
      }
    };
  }

  return {
    layerId: id,
    type,
    name: `${type.charAt(0).toUpperCase() + type.slice(1)} Layer`,
    visible: true,
    locked: false,
    x: 120,
    y: 120,
    width: 360,
    height: 140,
    rotationDeg: 0,
    opacity: 1,
    zIndex: maxZ + 1,
    startMs: 0,
    endMs: dur,
    props: {
      label: `${type.toUpperCase()} Track Cue`,
      animation: type === 'animation' ? 'motion-graphics' : 'none',
      backgroundColor: 'rgba(22, 163, 106, 0.18)'
    }
  };
}

export function addOrUpdateLayerKeyframe(
  layer: ProductionLayer,
  timeMs: number,
  easing: ProductionLayerKeyframe['easing'] = 'ease-out'
): ProductionLayer {
  const existing = Array.isArray(layer.keyframes) ? [...layer.keyframes] : [];
  const safeTime = Math.max(0, Math.round(timeMs));
  const matchIdx = existing.findIndex((kf) => Math.abs(kf.timeMs - safeTime) <= 35);

  const payload: ProductionLayerKeyframe = {
    id:
      matchIdx >= 0
        ? existing[matchIdx].id
        : `kf_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    timeMs: safeTime,
    easing,
    x: Math.round(layer.x),
    y: Math.round(layer.y),
    scale: Number(layer.props?.scale ?? 1),
    rotationDeg: Math.round(layer.rotationDeg || 0),
    opacity: Number(Number(layer.opacity ?? 1).toFixed(2))
  };

  if (matchIdx >= 0) {
    existing[matchIdx] = payload;
  } else {
    existing.push(payload);
  }
  existing.sort((a, b) => a.timeMs - b.timeMs);
  return { ...layer, keyframes: existing };
}

export function deleteLayerKeyframe(
  layer: ProductionLayer,
  keyframeId: string
): ProductionLayer {
  const next = (layer.keyframes || []).filter((kf) => kf.id !== keyframeId);
  return { ...layer, keyframes: next };
}

export function duplicateLayerKeyframe(
  layer: ProductionLayer,
  keyframeId: string,
  maxDurationMs: number
): ProductionLayer {
  const list = [...(layer.keyframes || [])];
  const src = list.find((kf) => kf.id === keyframeId);
  if (!src) return layer;
  const nextTime = Math.min(Math.max(500, maxDurationMs), src.timeMs + 450);
  const copy: ProductionLayerKeyframe = {
    ...src,
    id: `kf_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    timeMs: nextTime
  };
  list.push(copy);
  list.sort((a, b) => a.timeMs - b.timeMs);
  return { ...layer, keyframes: list };
}

export function sanitizeClientSvgMarkup(rawSvg: string): string {
  if (!rawSvg || typeof rawSvg !== 'string') return '';
  return rawSvg
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<foreignObject[\s\S]*?<\/foreignObject>/gi, '')
    .replace(/<iframe[\s\S]*?<\/iframe>/gi, '')
    .replace(/\son[a-z]+\s*=\s*(['"])[\s\S]*?\1/gi, '')
    .replace(/\son[a-z]+\s*=\s*[^\s>]+/gi, '')
    .replace(/javascript:/gi, '');
}

export function createLayerFromAssetRef(params: {
  scene: ProductionScene;
  asset: ProductionAssetRef;
  compWidth: number;
  compHeight: number;
  assetDataUri?: string;
  svgMarkup?: string;
  dropX?: number;
  dropY?: number;
}): ProductionLayer {
  const { scene, asset, compWidth, compHeight, assetDataUri, svgMarkup, dropX, dropY } = params;
  const maxZ = scene.layers.reduce((m, l) => Math.max(m, l.zIndex || 0), 0);
  const id = `layer_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const sceneDur = Math.max(500, scene.durationMs || 4000);

  if (asset.kind === 'audio') {
    const w = Math.min(540, Math.round(compWidth * 0.45));
    const h = 110;
    const x =
      typeof dropX === 'number'
        ? Math.max(0, Math.min(compWidth - w, Math.round(dropX - w / 2)))
        : 80;
    const y =
      typeof dropY === 'number'
        ? Math.max(0, Math.min(compHeight - h, Math.round(dropY - h / 2)))
        : Math.max(60, compHeight - h - 70);
    const durMs = asset.durationSec
      ? Math.max(500, Math.min(sceneDur, Math.round(asset.durationSec * 1000)))
      : sceneDur;
    return {
      layerId: id,
      type: 'audio',
      name: asset.name || 'Audio Track',
      visible: true,
      locked: false,
      x,
      y,
      width: w,
      height: h,
      rotationDeg: 0,
      opacity: 1,
      zIndex: maxZ + 1,
      startMs: 0,
      endMs: durMs,
      props: {
        assetId: asset.assetId,
        assetName: asset.name,
        mimeType: asset.mimeType,
        volume: 1,
        trimStartMs: 0,
        trimEndMs: asset.durationSec ? Math.round(asset.durationSec * 1000) : durMs,
        voicelabVoiceName: asset.voicelabVoiceName || '',
        showBadge: true
      }
    };
  }

  if (asset.kind === 'video') {
    const natW = asset.width && asset.width > 0 ? asset.width : 1280;
    const natH = asset.height && asset.height > 0 ? asset.height : 720;
    const maxW = Math.round(compWidth * 0.58);
    const maxH = Math.round(compHeight * 0.58);
    const scale = Math.min(maxW / natW, maxH / natH);
    const w = Math.max(160, Math.round(natW * scale));
    const h = Math.max(120, Math.round(natH * scale));
    const x =
      typeof dropX === 'number'
        ? Math.max(0, Math.min(compWidth - w, Math.round(dropX - w / 2)))
        : Math.round((compWidth - w) / 2);
    const y =
      typeof dropY === 'number'
        ? Math.max(0, Math.min(compHeight - h, Math.round(dropY - h / 2)))
        : Math.round((compHeight - h) / 2);
    const durMs = asset.durationSec
      ? Math.max(500, Math.min(sceneDur, Math.round(asset.durationSec * 1000)))
      : sceneDur;
    return {
      layerId: id,
      type: 'video',
      name: asset.name || 'Video Layer',
      visible: true,
      locked: false,
      x,
      y,
      width: w,
      height: h,
      rotationDeg: 0,
      opacity: 1,
      zIndex: maxZ + 1,
      startMs: 0,
      endMs: durMs,
      props: {
        assetId: asset.assetId,
        assetName: asset.name,
        mimeType: asset.mimeType,
        src: assetDataUri || '',
        objectFit: 'cover',
        volume: 1,
        muted: false,
        trimStartMs: 0,
        trimEndMs: asset.durationSec ? Math.round(asset.durationSec * 1000) : durMs,
        borderWidth: 2,
        borderColor: '#42D9A0',
        borderRadius: 14
      }
    };
  }

  if (asset.kind === 'svg') {
    const size = Math.round(Math.min(compWidth, compHeight) * 0.28);
    const x =
      typeof dropX === 'number'
        ? Math.max(0, Math.min(compWidth - size, Math.round(dropX - size / 2)))
        : Math.round((compWidth - size) / 2);
    const y =
      typeof dropY === 'number'
        ? Math.max(0, Math.min(compHeight - size, Math.round(dropY - size / 2)))
        : Math.round((compHeight - size) / 2);
    return {
      layerId: id,
      type: 'svg',
      name: asset.name || 'SVG Graphic',
      visible: true,
      locked: false,
      x,
      y,
      width: size,
      height: size,
      rotationDeg: 0,
      opacity: 1,
      zIndex: maxZ + 1,
      startMs: 0,
      endMs: sceneDur,
      props: {
        assetId: asset.assetId,
        assetName: asset.name,
        mimeType: asset.mimeType,
        svgMarkup: svgMarkup ? sanitizeClientSvgMarkup(svgMarkup) : '',
        objectFit: 'contain',
        borderWidth: 0,
        borderColor: '#42D9A0',
        borderRadius: 12
      }
    };
  }

  // Image asset
  const natW = asset.width && asset.width > 0 ? asset.width : 800;
  const natH = asset.height && asset.height > 0 ? asset.height : 600;
  const maxW = Math.round(compWidth * 0.48);
  const maxH = Math.round(compHeight * 0.48);
  const scale = Math.min(maxW / natW, maxH / natH);
  const w = Math.max(120, Math.round(natW * scale));
  const h = Math.max(90, Math.round(natH * scale));
  const x =
    typeof dropX === 'number'
      ? Math.max(0, Math.min(compWidth - w, Math.round(dropX - w / 2)))
      : Math.round((compWidth - w) / 2);
  const y =
    typeof dropY === 'number'
      ? Math.max(0, Math.min(compHeight - h, Math.round(dropY - h / 2)))
      : Math.round((compHeight - h) / 2);
  return {
    layerId: id,
    type: 'image',
    name: asset.name || 'Image Layer',
    visible: true,
    locked: false,
    x,
    y,
    width: w,
    height: h,
    rotationDeg: 0,
    opacity: 1,
    zIndex: maxZ + 1,
    startMs: 0,
    endMs: sceneDur,
    props: {
      assetId: asset.assetId,
      assetName: asset.name,
      mimeType: asset.mimeType,
      src: assetDataUri || '',
      objectFit: 'cover',
      cropX: 50,
      cropY: 50,
      cropZoom: 1,
      borderWidth: 2,
      borderColor: '#42D9A0',
      borderRadius: 16,
      boxShadow: '0 12px 32px rgba(0,0,0,0.45)',
      flipX: false,
      flipY: false
    }
  };
}
