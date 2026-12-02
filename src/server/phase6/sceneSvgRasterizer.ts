import fs from 'fs';
import path from 'path';
import type {
  ProductionLayer,
  ProductionProject,
  ProductionScene
} from '../../types/productionStudio.ts';
import { getStorageAdapterForRead } from '../productionStorageAdapter.ts';

export interface MissingVisualAssetRecord {
  sceneId: string;
  layerId: string;
  assetId: string;
  reason: string;
}

export interface MaterializedVideoOverlay {
  sceneIndex: number;
  sceneId: string;
  layerId: string;
  filePath: string;
  x: number;
  y: number;
  width: number;
  height: number;
  startMs: number;
  endMs: number;
  trimStartMs: number;
  opacity: number;
}

export interface RasterizedTimelineSegment {
  index: number;
  sceneId: string;
  sceneTitle: string;
  startMs: number;
  endMs: number;
  durationMs: number;
  pngPath: string;
  transitionInType: string;
  transitionInDurationMs: number;
}

export interface RasterizedProjectBundle {
  segments: RasterizedTimelineSegment[];
  assOverlayPath: string | null;
  fontsDir: string;
  missingAssets: MissingVisualAssetRecord[];
  videoOverlays: MaterializedVideoOverlay[];
  sceneTimings: Array<{ sceneId: string; startMs: number; endMs: number }>;
}

const BUNDLED_FONT_DIR = path.resolve(process.cwd(), 'src', 'server', 'assets', 'fonts');
const SYSTEM_FONT_FALLBACKS = [
  '/usr/share/fonts/truetype/noto/NotoSansBengali-Bold.ttf',
  '/usr/share/fonts/truetype/noto/NotoSansBengali-Regular.ttf',
  '/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf',
  '/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf',
  '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
  '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf'
];

export function getBundledFontsDir(): string {
  return BUNDLED_FONT_DIR;
}

export function resolveAvailableFontFiles(): string[] {
  const candidates = [
    path.join(BUNDLED_FONT_DIR, 'NotoSans-Bold.ttf'),
    path.join(BUNDLED_FONT_DIR, 'NotoSans-Regular.ttf'),
    path.join(BUNDLED_FONT_DIR, 'NotoSansBengali-Bold.ttf'),
    path.join(BUNDLED_FONT_DIR, 'NotoSansBengali-Regular.ttf'),
    ...SYSTEM_FONT_FALLBACKS
  ];
  const seen = new Set<string>();
  const existing: string[] = [];
  for (const file of candidates) {
    if (seen.has(file)) continue;
    try {
      if (fs.existsSync(file) && fs.statSync(file).size > 1024) {
        seen.add(file);
        existing.push(file);
      }
    } catch {
      // Ignore inaccessible paths
    }
  }
  return existing;
}

export function resolvePrimaryFfmpegFontPath(): string | null {
  const fonts = resolveAvailableFontFiles();
  return fonts[0] || null;
}

function escapeXml(text: string): string {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function sanitizeHexColor(input: unknown, fallback: string): string {
  const raw = String(input || '').trim();
  if (/^#[0-9a-fA-F]{6}$/.test(raw) || /^#[0-9a-fA-F]{3}$/.test(raw)) {
    return raw;
  }
  if (/^rgba?\(\s*\d+\s*,\s*\d+\s*,\s*\d+(?:\s*,\s*[\d.]+)?\s*\)$/i.test(raw)) {
    return raw;
  }
  return fallback;
}

function parseHexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace('#', '');
  if (clean.length === 3) {
    return [
      parseInt(clean[0] + clean[0], 16),
      parseInt(clean[1] + clean[1], 16),
      parseInt(clean[2] + clean[2], 16)
    ];
  }
  if (clean.length === 6) {
    return [
      parseInt(clean.slice(0, 2), 16),
      parseInt(clean.slice(2, 4), 16),
      parseInt(clean.slice(4, 6), 16)
    ];
  }
  return [11, 21, 18];
}

function cssColorToAssBgr(color: unknown, fallbackHex = '#F4F8F5', alphaByteHex = '00'): string {
  const raw = String(color || '').trim();
  let r = 244;
  let g = 248;
  let b = 245;
  let a = alphaByteHex;

  if (/^#[0-9a-fA-F]{3,6}$/.test(raw)) {
    [r, g, b] = parseHexToRgb(raw);
  } else {
    const rgbaMatch = raw.match(
      /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)$/i
    );
    if (rgbaMatch) {
      r = Math.max(0, Math.min(255, Number(rgbaMatch[1])));
      g = Math.max(0, Math.min(255, Number(rgbaMatch[2])));
      b = Math.max(0, Math.min(255, Number(rgbaMatch[3])));
      if (rgbaMatch[4] !== undefined) {
        const opacity = Math.max(0, Math.min(1, Number(rgbaMatch[4])));
        // ASS alpha: 00 = opaque, FF = fully transparent
        const assAlpha = Math.round((1 - opacity) * 255);
        a = assAlpha.toString(16).padStart(2, '0').toUpperCase();
      }
    } else {
      [r, g, b] = parseHexToRgb(fallbackHex);
    }
  }

  const hex = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0').toUpperCase();
  return `&H${a}${hex(b)}${hex(g)}${hex(r)}`;
}

function shiftHexLuminance(hex: string, delta: number): string {
  if (!/^#[0-9a-fA-F]{3,6}$/.test(hex)) return '#18362B';
  const [r, g, b] = parseHexToRgb(hex);
  const clamp = (v: number) => Math.max(0, Math.min(255, Math.round(v)));
  const nr = clamp(r + delta);
  const ng = clamp(g + delta);
  const nb = clamp(b + delta);
  return `#${nr.toString(16).padStart(2, '0')}${ng.toString(16).padStart(2, '0')}${nb.toString(16).padStart(2, '0')}`;
}

function msToAssTime(ms: number): string {
  const clamped = Math.max(0, Math.round(ms));
  const h = Math.floor(clamped / 3_600_000);
  const m = Math.floor((clamped % 3_600_000) / 60_000);
  const s = Math.floor((clamped % 60_000) / 1000);
  const cs = Math.floor((clamped % 1000) / 10);
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

function escapeAssText(text: string): string {
  return String(text || '')
    .replace(/\\/g, '\\\\')
    .replace(/\{/g, '\\{')
    .replace(/\}/g, '\\}')
    .replace(/\r?\n/g, '\\N');
}

function wrapTextLinesForAss(
  text: string,
  maxWidthPx: number,
  fontSizePx: number,
  maxLines: number
): string[] {
  const normalized = String(text || '')
    .replace(/\r\n/g, '\n')
    .trim();
  if (!normalized) return [];

  const avgCharPx = Math.max(8, fontSizePx * 0.56);
  const maxCharsPerLine = Math.max(10, Math.floor(maxWidthPx / avgCharPx));

  const lines: string[] = [];
  for (const para of normalized.split('\n')) {
    const words = para.trim().split(/\s+/).filter(Boolean);
    if (words.length === 0) continue;
    let current = '';
    for (const word of words) {
      const candidate = current ? `${current} ${word}` : word;
      if (candidate.length <= maxCharsPerLine) {
        current = candidate;
      } else {
        if (current) {
          lines.push(current);
          if (lines.length >= maxLines) break;
        }
        current = word;
      }
    }
    if (current && lines.length < maxLines) {
      lines.push(current);
    }
    if (lines.length >= maxLines) break;
  }
  return lines.slice(0, maxLines);
}

function extractSafeInnerSvg(rawSvg: string): { viewBox: string; inner: string } | null {
  const cleaned = String(rawSvg || '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<foreignObject[\s\S]*?<\/foreignObject>/gi, '')
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/(?:javascript|vbscript)\s*:/gi, '');

  const openMatch = cleaned.match(/<svg\b([^>]*)>([\s\S]*?)<\/svg>/i);
  if (!openMatch) return null;

  const attrs = openMatch[1] || '';
  const inner = openMatch[2] || '';
  const vbMatch = attrs.match(/viewBox\s*=\s*["']([^"']+)["']/i);
  const wMatch = attrs.match(/width\s*=\s*["'](\d+(?:\.\d+)?)["']/i);
  const hMatch = attrs.match(/height\s*=\s*["'](\d+(?:\.\d+)?)["']/i);
  const viewBox =
    vbMatch?.[1] || `0 0 ${wMatch ? wMatch[1] : '120'} ${hMatch ? hMatch[1] : '120'}`;
  return { viewBox, inner };
}

function getSceneAccentColor(scene: ProductionScene, sceneIndex: number): string {
  for (const layer of scene.layers || []) {
    if (layer.type === 'text' && layer.props?.color) {
      const c = String(layer.props.color).trim();
      if (
        /^#[0-9a-fA-F]{6}$/.test(c) &&
        c.toLowerCase() !== '#f4f8f5' &&
        c.toLowerCase() !== '#ffffff'
      ) {
        return c;
      }
    }
  }
  const palette = ['#42D9A0', '#38BDF8', '#F59E0B', '#A78BFA', '#34D399'];
  return palette[sceneIndex % palette.length];
}

async function resolveImageLayerDataUri(
  project: ProductionProject,
  layer: ProductionLayer
): Promise<{ dataUri: string | null; errorReason?: string; assetId: string }> {
  const props = layer.props || {};
  const rawSrc = typeof props.src === 'string' ? props.src.trim() : '';
  if (rawSrc.startsWith('data:image/')) return { dataUri: rawSrc, assetId: String(props.assetId || 'inline-data-uri') };

  const assetId = typeof props.assetId === 'string' ? props.assetId.trim() : '';
  if (!assetId) {
    return { dataUri: null, assetId: '', errorReason: 'Image layer is missing assetId and data URI.' };
  }
  const asset = (project.images || []).find((a) => a.assetId === assetId);
  if (!asset || !asset.storagePath) {
    return { dataUri: null, assetId, errorReason: 'Referenced image asset record not found in project.images.' };
  }

  try {
    const adapter = getStorageAdapterForRead(asset.storageProvider || 'local-fs');
    const buf = await adapter.readAsset(project.projectId, asset.storagePath);
    if (!buf || buf.length === 0) {
      return { dataUri: null, assetId, errorReason: 'Image asset file is empty or missing on storage.' };
    }
    if (buf.length > 12 * 1024 * 1024) {
      return { dataUri: null, assetId, errorReason: 'Image asset exceeds 12MB rasterization safety limit.' };
    }
    const mime =
      asset.mimeType && asset.mimeType.startsWith('image/') ? asset.mimeType : 'image/png';
    return { dataUri: `data:${mime};base64,${buf.toString('base64')}`, assetId };
  } catch (err: any) {
    return {
      dataUri: null,
      assetId,
      errorReason: `Failed reading image asset from storage: ${err?.message || 'IO error'}`
    };
  }
}

async function materializeVideoLayerFile(params: {
  project: ProductionProject;
  scene: ProductionScene;
  sceneIndex: number;
  layer: ProductionLayer;
  layerIdx: number;
  compWidth: number;
  compHeight: number;
  outputWidth: number;
  outputHeight: number;
  jobTempDir: string;
}): Promise<{ overlay: MaterializedVideoOverlay | null; errorReason?: string; assetId: string }> {
  const { project, scene, sceneIndex, layer, layerIdx, compWidth, compHeight, outputWidth, outputHeight, jobTempDir } = params;
  const props = layer.props || {};
  const assetId = typeof props.assetId === 'string' ? props.assetId.trim() : '';
  if (!assetId) {
    return { overlay: null, assetId: '', errorReason: 'Video layer is missing assetId.' };
  }
  const asset = (project.videoAssets || []).find((a) => a.assetId === assetId);
  if (!asset || !asset.storagePath) {
    return { overlay: null, assetId, errorReason: 'Referenced video asset record not found in project.videoAssets.' };
  }
  try {
    const adapter = getStorageAdapterForRead(asset.storageProvider || 'local-fs');
    const buf = await adapter.readAsset(project.projectId, asset.storagePath);
    if (!buf || buf.length === 0) {
      return { overlay: null, assetId, errorReason: 'Video asset file is empty or missing on storage.' };
    }
    const ext = path.extname(asset.name || '').replace(/[^a-zA-Z0-9.]/g, '') || '.mp4';
    const filePath = path.join(jobTempDir, `video_s${sceneIndex}_l${layerIdx}${ext}`);
    await fs.promises.writeFile(filePath, buf);

    const scaleX = outputWidth / Math.max(1, compWidth);
    const scaleY = outputHeight / Math.max(1, compHeight);
    const toEven = (n: number) => Math.max(2, Math.floor(n / 2) * 2);

    return {
      assetId,
      overlay: {
        sceneIndex,
        sceneId: scene.sceneId,
        layerId: layer.layerId,
        filePath,
        x: Math.round((Number.isFinite(layer.x) ? layer.x : 0) * scaleX),
        y: Math.round((Number.isFinite(layer.y) ? layer.y : 0) * scaleY),
        width: toEven(Math.max(40, (Number.isFinite(layer.width) ? layer.width : compWidth) * scaleX)),
        height: toEven(Math.max(40, (Number.isFinite(layer.height) ? layer.height : compHeight) * scaleY)),
        startMs: Math.max(0, Number(layer.startMs || 0)),
        endMs: Math.max(200, Number(layer.endMs || scene.durationMs || 3000)),
        trimStartMs: Math.max(0, Number(props.trimStartMs || 0)),
        opacity: Math.max(0.05, Math.min(1, Number.isFinite(layer.opacity) ? layer.opacity : 1))
      }
    };
  } catch (err: any) {
    return {
      overlay: null,
      assetId,
      errorReason: `Failed reading video asset from storage: ${err?.message || 'IO error'}`
    };
  }
}

/**
 * Builds the non-text visual plate (studio gradients, glows, border frame, shapes, SVG emblems,
 * images, text backdrop boxes, progress bar, and ASCII scene badge) for Resvg rasterization.
 * All Bengali/multilingual text layers & subtitles are rendered via FFmpeg libass (HarfBuzz)
 * so Indic conjuncts and matras are shaped with 100% typographic precision.
 */
async function buildSceneVisualPlateSvg(params: {
  project: ProductionProject;
  scene: ProductionScene;
  sceneIndex: number;
  totalScenes: number;
  compWidth: number;
  compHeight: number;
  outputWidth: number;
  outputHeight: number;
  progressRatio: number;
  jobTempDir: string;
  missingAssets: MissingVisualAssetRecord[];
  videoOverlays: MaterializedVideoOverlay[];
}): Promise<string> {
  const {
    project,
    scene,
    sceneIndex,
    totalScenes,
    compWidth,
    compHeight,
    outputWidth,
    outputHeight,
    progressRatio,
    jobTempDir,
    missingAssets,
    videoOverlays
  } = params;

  const baseBg = sanitizeHexColor(scene.backgroundColor, '#0B1512');
  const midBg = shiftHexLuminance(baseBg, 18);
  const brightBg = shiftHexLuminance(baseBg, 34);
  const accentColor = getSceneAccentColor(scene, sceneIndex);
  const svgById = new Map<string, string>();
  for (const g of project.svgGraphics || []) {
    if (g.id && g.svgMarkup) svgById.set(g.id, g.svgMarkup);
  }

  const layerElements: string[] = [];
  const defsExtra: string[] = [];

  const visibleLayers = [...(scene.layers || [])]
    .filter((l) => l.visible !== false && l.type !== 'audio' && l.type !== 'react-component')
    .sort((a, b) => (a.zIndex || 0) - (b.zIndex || 0));

  for (let i = 0; i < visibleLayers.length; i++) {
    const layer = visibleLayers[i];
    const x = Number.isFinite(layer.x) ? layer.x : 0;
    const y = Number.isFinite(layer.y) ? layer.y : 0;
    const w = Math.max(20, Number.isFinite(layer.width) ? layer.width : 300);
    const h = Math.max(20, Number.isFinite(layer.height) ? layer.height : 100);
    const opacity = Math.max(0, Math.min(1, Number.isFinite(layer.opacity) ? layer.opacity : 1));
    const rot = Number.isFinite(layer.rotationDeg) ? layer.rotationDeg : 0;
    const cx = x + w / 2;
    const cy = y + h / 2;
    const transformAttr =
      rot !== 0 ? ` transform="rotate(${rot.toFixed(2)} ${cx.toFixed(1)} ${cy.toFixed(1)})"` : '';
    const props = layer.props || {};

    if (layer.type === 'background' || layer.type === 'shape') {
      const fill = sanitizeHexColor(
        props.backgroundColor,
        layer.type === 'background' ? baseBg : 'rgba(66,217,160,0.22)'
      );
      const borderW = Math.max(0, Number(props.borderWidth) || (props.borderColor ? 2 : 0));
      const borderColor = sanitizeHexColor(props.borderColor, accentColor);
      const shapeKind = String(props.shapeKind || 'rect');
      const radius =
        shapeKind === 'circle' || shapeKind === 'pill'
          ? Math.min(w, h) / 2
          : Math.max(0, Number(props.borderRadius) || (layer.type === 'background' ? 0 : 18));

      layerElements.push(
        `<g opacity="${opacity.toFixed(3)}"${transformAttr}>` +
          `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${radius}" ry="${radius}" fill="${fill}"` +
          (borderW > 0 ? ` stroke="${borderColor}" stroke-width="${borderW}"` : '') +
          ` />` +
          `</g>`
      );
    } else if (layer.type === 'svg' || layer.type === 'custom-graphic') {
      const svgId = typeof props.svgId === 'string' ? props.svgId : '';
      const rawSvg =
        (typeof props.svgMarkup === 'string' && props.svgMarkup) || svgById.get(svgId) || '';
      const parsed = extractSafeInnerSvg(rawSvg);
      if (parsed) {
        layerElements.push(
          `<g opacity="${opacity.toFixed(3)}"${transformAttr}>` +
            `<svg x="${x}" y="${y}" width="${w}" height="${h}" viewBox="${escapeXml(parsed.viewBox)}" preserveAspectRatio="xMidYMid meet">` +
            parsed.inner +
            `</svg>` +
            `</g>`
        );
      }
    } else if (layer.type === 'image') {
      const resolved = await resolveImageLayerDataUri(project, layer);
      const radius = Math.max(0, Number(props.borderRadius ?? (w >= compWidth * 0.9 ? 0 : 14)));
      const clipId = `clip_img_${sceneIndex}_${i}`;
      if (resolved.dataUri) {
        const aspectRatioMode =
          String(props.objectFit || 'cover') === 'contain' ? 'xMidYMid meet' : 'xMidYMid slice';
        defsExtra.push(
          `<clipPath id="${clipId}"><rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${radius}" ry="${radius}" /></clipPath>`
        );
        layerElements.push(
          `<g opacity="${opacity.toFixed(3)}"${transformAttr}>` +
            `<image x="${x}" y="${y}" width="${w}" height="${h}" href="${escapeXml(resolved.dataUri)}" preserveAspectRatio="${aspectRatioMode}" clip-path="url(#${clipId})" />` +
            `</g>`
        );
        // Subtle directional readability scrim on full-bleed backdrop images so typography remains high-contrast
        const isFullBleedBackdrop = w >= compWidth * 0.65 && h >= compHeight * 0.65;
        if (isFullBleedBackdrop) {
          const scrimId = `scrim_img_${sceneIndex}_${i}`;
          defsExtra.push(
            `<linearGradient id="${scrimId}" x1="0%" y1="0%" x2="100%" y2="100%">` +
              `<stop offset="0%" stop-color="#040B09" stop-opacity="0.62" />` +
              `<stop offset="55%" stop-color="#040B09" stop-opacity="0.34" />` +
              `<stop offset="100%" stop-color="#040B09" stop-opacity="0.58" />` +
              `</linearGradient>`
          );
          layerElements.push(
            `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${radius}" ry="${radius}" fill="url(#${scrimId})" />`
          );
        }
      } else {
        // NEVER silently substitute a blank frame — record missing visual asset failure for QA gate
        missingAssets.push({
          sceneId: scene.sceneId,
          layerId: layer.layerId,
          assetId: resolved.assetId || 'unknown',
          reason: resolved.errorReason || 'Image asset could not be resolved.'
        });
      }
    } else if (layer.type === 'video') {
      const mat = await materializeVideoLayerFile({
        project,
        scene,
        sceneIndex,
        layer,
        layerIdx: i,
        compWidth,
        compHeight,
        outputWidth,
        outputHeight,
        jobTempDir
      });
      if (mat.overlay) {
        videoOverlays.push(mat.overlay);
      } else {
        missingAssets.push({
          sceneId: scene.sceneId,
          layerId: layer.layerId,
          assetId: mat.assetId || 'unknown',
          reason: mat.errorReason || 'Video asset could not be resolved.'
        });
      }
    } else if (layer.type === 'text') {
      // Draw optional background container box for text layers; text itself is rendered via libass HarfBuzz
      if (props.backgroundColor && String(props.backgroundColor) !== 'transparent') {
        const bgColor = sanitizeHexColor(props.backgroundColor, 'rgba(11,21,18,0.75)');
        const radius = Math.max(0, Number(props.borderRadius) || 14);
        layerElements.push(
          `<g opacity="${opacity.toFixed(3)}"${transformAttr}>` +
            `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${radius}" ry="${radius}" fill="${bgColor}" />` +
            `</g>`
        );
      }
    }
  }

  const badgeText = `SCENE ${sceneIndex + 1} / ${Math.max(1, totalScenes)}`;
  const badgeFontSize = Math.max(18, Math.round(compHeight * 0.02));
  const badgeW = Math.round(badgeFontSize * 9.5);
  const badgeH = Math.round(badgeFontSize * 2.1);
  const badgeX = Math.round(compWidth - badgeW - 60);
  const badgeY = 48;

  const barH = Math.max(6, Math.round(compHeight * 0.008));
  const barW = Math.round(compWidth * Math.max(0.04, Math.min(1, progressRatio)));

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${compWidth}" height="${compHeight}" viewBox="0 0 ${compWidth} ${compHeight}">
  <defs>
    <linearGradient id="studioBgGrad" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="${baseBg}" />
      <stop offset="55%" stop-color="${midBg}" />
      <stop offset="100%" stop-color="${brightBg}" />
    </linearGradient>
    <radialGradient id="studioGlowA" cx="18%" cy="20%" r="55%">
      <stop offset="0%" stop-color="${accentColor}" stop-opacity="0.22" />
      <stop offset="100%" stop-color="${accentColor}" stop-opacity="0" />
    </radialGradient>
    <radialGradient id="studioGlowB" cx="86%" cy="82%" r="50%">
      <stop offset="0%" stop-color="${accentColor}" stop-opacity="0.16" />
      <stop offset="100%" stop-color="${accentColor}" stop-opacity="0" />
    </radialGradient>
    ${defsExtra.join('\n    ')}
  </defs>
  <rect x="0" y="0" width="${compWidth}" height="${compHeight}" fill="url(#studioBgGrad)" />
  <rect x="0" y="0" width="${compWidth}" height="${compHeight}" fill="url(#studioGlowA)" />
  <rect x="0" y="0" width="${compWidth}" height="${compHeight}" fill="url(#studioGlowB)" />
  <rect x="36" y="36" width="${compWidth - 72}" height="${compHeight - 72}" rx="28" ry="28" fill="none" stroke="${accentColor}" stroke-opacity="0.24" stroke-width="2" />
  <rect x="80" y="54" width="120" height="6" rx="3" fill="${accentColor}" />
  <g>
    <rect x="${badgeX}" y="${badgeY}" width="${badgeW}" height="${badgeH}" rx="${Math.round(badgeH / 2)}" fill="rgba(6, 12, 10, 0.68)" stroke="${accentColor}" stroke-opacity="0.52" stroke-width="2" />
    <text x="${Math.round(badgeX + badgeW / 2)}" y="${Math.round(badgeY + badgeH * 0.67)}" text-anchor="middle" font-family="Noto Sans" font-size="${badgeFontSize}" font-weight="700" fill="${accentColor}">${escapeXml(badgeText)}</text>
  </g>
  ${layerElements.join('\n  ')}
  <rect x="0" y="${compHeight - barH}" width="${compWidth}" height="${barH}" fill="rgba(255,255,255,0.12)" />
  <rect x="0" y="${compHeight - barH}" width="${barW}" height="${barH}" fill="${accentColor}" />
</svg>`;
}

interface SceneSpan {
  scene: ProductionScene;
  sceneIndex: number;
  startMs: number;
  endMs: number;
}

function buildAssTypographyOverlay(params: {
  project: ProductionProject;
  sceneSpans: SceneSpan[];
  compWidth: number;
  compHeight: number;
  totalDurationMs: number;
}): string {
  const { project, sceneSpans, compWidth, compHeight, totalDurationMs } = params;
  const subCfg = project.subtitles;
  const subFontSize = Math.max(
    24,
    Math.min(54, Number(subCfg?.fontSizePx) || Math.round(compHeight * 0.036))
  );
  const subPrimaryAss = cssColorToAssBgr(subCfg?.primaryColor, '#F4F8F5', '00');
  const subBackAss = cssColorToAssBgr(subCfg?.backgroundColor, '#060C0A', '30');
  const subPos = subCfg?.position || 'bottom';
  const subAlign = subPos === 'top' ? 8 : subPos === 'center' ? 5 : 2;
  const subMarginV = Math.round(compHeight * 0.065);

  const lines: string[] = [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${compWidth}`,
    `PlayResY: ${compHeight}`,
    'WrapStyle: 0',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: SceneText,Noto Sans Bengali,64,&H00F5F8F4,&H000000FF,&H0008110E,&H90000000,-1,0,0,0,100,100,0,0,1,2.2,2.5,7,60,60,60,1`,
    `Style: SubtitleBar,Noto Sans Bengali,${subFontSize},${subPrimaryAss},&H000000FF,&H0012231D,${subBackAss},-1,0,0,0,100,100,0,0,3,10,0,${subAlign},90,90,${subMarginV},1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text'
  ];

  // 1. Add all visible text layers per scene
  for (const span of sceneSpans) {
    const textLayers = [...(span.scene.layers || [])]
      .filter(
        (l) =>
          l.visible !== false &&
          l.type === 'text' &&
          typeof l.props?.text === 'string' &&
          String(l.props.text).trim().length > 0
      )
      .sort((a, b) => (a.zIndex || 0) - (b.zIndex || 0));

    if (textLayers.length === 0) {
      // Fallback scene title if scene has no text layers
      const fallbackText = escapeAssText(
        span.scene.title || project.name || `Scene ${span.sceneIndex + 1}`
      );
      const startStr = msToAssTime(span.startMs);
      const endStr = msToAssTime(span.endMs);
      const fadTag = span.sceneIndex > 0 ? '\\fad(220,0)' : '';
      lines.push(
        `Dialogue: 1,${startStr},${endStr},SceneText,,0,0,0,,{\\an5\\pos(${Math.round(compWidth / 2)},${Math.round(compHeight * 0.48)})\\fs66\\b1${fadTag}}${fallbackText}`
      );
      continue;
    }

    for (let lIdx = 0; lIdx < textLayers.length; lIdx++) {
      const layer = textLayers[lIdx];
      const props = layer.props || {};
      const rawText = String(props.text || '').trim();
      const fontSize = Math.max(20, Math.min(130, Number(props.fontSize) || 56));
      const isBold =
        Number(props.fontWeight) >= 600 || String(props.fontWeight || '').toLowerCase() === 'bold';
      const primaryColor = cssColorToAssBgr(props.color, '#F4F8F5', '00');
      const align = String(props.textAlign || 'left');
      const x = Number.isFinite(layer.x) ? layer.x : 80;
      const y = Number.isFinite(layer.y) ? layer.y : 260;
      const w = Math.max(180, Number.isFinite(layer.width) ? layer.width : compWidth - 160);
      const hasBgBox = props.backgroundColor && String(props.backgroundColor) !== 'transparent';
      const pad = hasBgBox ? Math.max(10, Number(props.padding) || 14) : 0;

      const an = align === 'center' ? 8 : align === 'right' ? 9 : 7;
      const posX =
        align === 'center' ? Math.round(x + w / 2) : align === 'right' ? Math.round(x + w - pad) : Math.round(x + pad);
      const posY = Math.round(y + pad);

      const wrappedLines = wrapTextLinesForAss(rawText, Math.max(160, w - pad * 2), fontSize, 4);
      const assBody = wrappedLines.map(escapeAssText).join('\\N');

      // Keep Scene 0 visible immediately at t=0.00 so Frame 0 thumbnail is crisp & full brightness;
      // apply smooth ASS slide-up / fade-in motion on subsequent scenes
      const animKind = String(props.animation || 'fade-in').toLowerCase();
      const layerStartOffset =
        span.sceneIndex === 0 ? 0 : Math.min(Math.max(0, Number(layer.startMs || 0)), 350);
      const evStartMs = span.startMs + layerStartOffset;
      const evEndMs = span.endMs;
      const motionTag =
        span.sceneIndex > 0 && (animKind.includes('slide') || animKind.includes('rise') || animKind.includes('pop'))
          ? `\\move(${posX},${posY + 34},${posX},${posY},0,380)\\fad(240,0)`
          : span.sceneIndex > 0
            ? `\\pos(${posX},${posY})\\fad(240,0)`
            : `\\pos(${posX},${posY})`;
      const alphaTag =
        typeof layer.opacity === 'number' && layer.opacity < 0.99
          ? `\\alpha&H${Math.round((1 - Math.max(0.1, layer.opacity)) * 255)
              .toString(16)
              .padStart(2, '0')
              .toUpperCase()}&`
          : '';

      lines.push(
        `Dialogue: ${2 + lIdx},${msToAssTime(evStartMs)},${msToAssTime(evEndMs)},SceneText,,0,0,0,,{\\an${an}${motionTag}\\fs${fontSize}\\b${isBold ? 1 : 0}\\1c${primaryColor}${alphaTag}}${assBody}`
      );
    }
  }

  // 2. Add timed subtitle cues (starting cue 0 at t=0.00 if within 400ms so poster frame includes subtitle)
  const subEnabled = Boolean(subCfg?.enabled);
  const subItems = subEnabled && Array.isArray(subCfg?.items) ? subCfg.items : [];
  subItems.forEach((cue, idx) => {
    const clean = String(cue.text || '').trim();
    if (!clean) return;
    const rawStart = Math.max(0, Number(cue.startTimeMs) || 0);
    const startMs = idx === 0 && rawStart <= 400 ? 0 : rawStart;
    const rawEnd = Math.max(startMs + 250, Number(cue.endTimeMs) || startMs + 2000);
    const endMs =
      idx === subItems.length - 1 && totalDurationMs - rawEnd <= 400
        ? totalDurationMs
        : Math.min(totalDurationMs, rawEnd);
    const wrapped = wrapTextLinesForAss(clean, Math.round(compWidth * 0.8), subFontSize, 2);
    lines.push(
      `Dialogue: 20,${msToAssTime(startMs)},${msToAssTime(endMs)},SubtitleBar,,0,0,0,,${wrapped.map(escapeAssText).join('\\N')}`
    );
  });

  return lines.join('\n') + '\n';
}

export async function rasterizeProjectScenesToPngSegments(params: {
  project: ProductionProject;
  outputWidth: number;
  outputHeight: number;
  totalDurationMs: number;
  jobTempDir: string;
}): Promise<RasterizedProjectBundle | null> {
  let ResvgCtor: any = null;
  try {
    const mod = await import('@resvg/resvg-js');
    ResvgCtor = mod.Resvg;
  } catch {
    return null;
  }
  if (!ResvgCtor) return null;

  const { project, outputWidth, outputHeight, totalDurationMs, jobTempDir } = params;
  const compWidth = Math.max(320, Number(project.renderConfig?.width) || outputWidth || 1920);
  const compHeight = Math.max(240, Number(project.renderConfig?.height) || outputHeight || 1080);

  const orderedScenes: ProductionScene[] =
    Array.isArray(project.scenes) && project.scenes.length > 0
      ? [...project.scenes].sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
      : [
          {
            sceneId: 'scene_default',
            title: project.name || 'VoiceLab AI Production',
            order: 0,
            durationMs: totalDurationMs,
            backgroundColor: '#0B1512',
            layers: []
          }
        ];

  const rawSceneTotal = orderedScenes.reduce(
    (sum, s) => sum + Math.max(500, Number(s.durationMs) || 3000),
    0
  );
  const scaleFactor = rawSceneTotal > 0 ? totalDurationMs / rawSceneTotal : 1;

  const sceneSpans: SceneSpan[] = [];
  let cursor = 0;
  for (let i = 0; i < orderedScenes.length; i++) {
    const sc = orderedScenes[i];
    const dur =
      i === orderedScenes.length - 1
        ? Math.max(300, totalDurationMs - cursor)
        : Math.max(300, Math.round((Number(sc.durationMs) || 3000) * scaleFactor));
    const endMs = Math.min(totalDurationMs, cursor + dur);
    sceneSpans.push({ scene: sc, sceneIndex: i, startMs: cursor, endMs });
    cursor = endMs;
  }

  const fontFiles = resolveAvailableFontFiles();
  const segments: RasterizedTimelineSegment[] = [];
  const missingAssets: MissingVisualAssetRecord[] = [];
  const videoOverlays: MaterializedVideoOverlay[] = [];

  for (let i = 0; i < sceneSpans.length; i++) {
    const span = sceneSpans[i];
    const segDurationMs = Math.max(250, span.endMs - span.startMs);
    const progressRatio = Math.min(1, span.endMs / Math.max(1, totalDurationMs));

    const svgMarkup = await buildSceneVisualPlateSvg({
      project,
      scene: span.scene,
      sceneIndex: span.sceneIndex,
      totalScenes: orderedScenes.length,
      compWidth,
      compHeight,
      outputWidth,
      outputHeight,
      progressRatio,
      jobTempDir,
      missingAssets,
      videoOverlays
    });

    const resvg = new ResvgCtor(svgMarkup, {
      fitTo: {
        mode: 'width',
        value: outputWidth
      },
      font: {
        fontFiles,
        loadSystemFonts: false,
        defaultFontFamily: 'Noto Sans'
      }
    });
    const rendered = resvg.render();
    const pngBuffer = rendered.asPng();
    const pngPath = path.join(jobTempDir, `scene_${String(i).padStart(3, '0')}.png`);
    await fs.promises.writeFile(pngPath, pngBuffer);

    segments.push({
      index: i,
      sceneId: span.scene.sceneId,
      sceneTitle: span.scene.title,
      startMs: span.startMs,
      endMs: span.endMs,
      durationMs: segDurationMs,
      pngPath,
      transitionInType: String(span.scene.transitionIn?.type || 'fade'),
      transitionInDurationMs: Math.max(
        0,
        Math.min(1000, Number(span.scene.transitionIn?.durationMs ?? 380))
      )
    });
  }

  if (segments.length === 0) return null;

  const assContent = buildAssTypographyOverlay({
    project,
    sceneSpans,
    compWidth,
    compHeight,
    totalDurationMs
  });
  const assOverlayPath = path.join(jobTempDir, 'composition_overlay.ass');
  await fs.promises.writeFile(assOverlayPath, assContent, 'utf8');

  return {
    segments,
    assOverlayPath,
    fontsDir: BUNDLED_FONT_DIR,
    missingAssets,
    videoOverlays,
    sceneTimings: sceneSpans.map((sp) => ({
      sceneId: sp.scene.sceneId,
      startMs: sp.startMs,
      endMs: sp.endMs
    }))
  };
}
