export type ProductionModuleSection =
  | 'dashboard'
  | 'my-projects'
  | 'video-studio'
  | 'code-editor'
  | 'visual-editor'
  | 'asset-manager'
  | 'render-center'
  | 'ai-bridge'
  | 'developer-mode'
  | 'render-history'
  | 'studio-settings';

export type ProductionEntryMode = 'react' | 'html' | 'scene-json';

export type ProductionAspectRatio = '16:9' | '9:16' | '1:1' | '4:5';

export type ProductionRenderTarget = 'browser' | 'cloud' | 'android' | 'computer';

export type ProductionAssetKind = 'image' | 'video' | 'audio' | 'svg' | 'font' | 'subtitle';

export interface ProductionReactComponentFile {
  id: string;
  name: string;
  filePath: string;
  code: string;
  updatedAt: string;
}

export interface ProductionSvgGraphic {
  id: string;
  name: string;
  svgMarkup: string;
  width?: number;
  height?: number;
  updatedAt: string;
}

export type ProductionStorageProviderId = 'local-fs' | 'android-cloud-stub';

export interface ProductionStorageProviderInfo {
  id: ProductionStorageProviderId;
  label: string;
  description: string;
  available: boolean;
  isDefault: boolean;
  reasonIfUnavailable?: string;
}

export interface ProductionAssetRef {
  assetId: string;
  kind: ProductionAssetKind;
  name: string;
  mimeType: string;
  sizeBytes: number;
  durationSec?: number;
  width?: number;
  height?: number;
  sha256?: string;
  storageProvider?: ProductionStorageProviderId;
  ownerUid?: string | null;
  ownerSessionId?: string | null;
  voicelabJobId?: string;
  voicelabVoiceName?: string;
  sourceOrigin: 'uploaded' | 'external-url' | 'voicelab-tts' | 'external-voice-studio' | 'embedded';
  storagePath?: string;
  externalUrl?: string;
  createdAt: string;
  updatedAt?: string;
}

export interface VoiceLabImportableAudioItem {
  id: string;
  sourceType: 'voicelab-tts' | 'external-voice-studio';
  title: string;
  voiceName: string;
  engineLabel: string;
  language: string;
  mimeType: string;
  durationSec?: number;
  sizeBytes?: number;
  createdAt: string;
  previewUrl: string;
}

export interface ProductionFontSpec {
  id: string;
  family: string;
  source: 'google' | 'system' | 'custom';
  weights: number[];
  url?: string;
}

export interface ProductionLayerKeyframe {
  id: string;
  timeMs: number;
  easing: 'linear' | 'ease-in' | 'ease-out' | 'ease-in-out';
  x?: number;
  y?: number;
  scale?: number;
  rotationDeg?: number;
  opacity?: number;
}

export type ProductionLayerType =
  | 'text'
  | 'shape'
  | 'svg'
  | 'image'
  | 'video'
  | 'audio'
  | 'react-component'
  | 'subtitle'
  | 'background'
  | 'animation'
  | 'custom-graphic';

export interface ProductionLayer {
  layerId: string;
  type: ProductionLayerType;
  name: string;
  visible: boolean;
  locked: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
  rotationDeg: number;
  opacity: number;
  zIndex: number;
  startMs: number;
  endMs: number;
  keyframes?: ProductionLayerKeyframe[];
  props: Record<string, string | number | boolean | null>;
}

export interface ProductionTransition {
  transitionId: string;
  type: 'cut' | 'fade' | 'slide-left' | 'slide-up' | 'zoom' | 'dissolve';
  durationMs: number;
  easing: 'linear' | 'ease-in' | 'ease-out' | 'ease-in-out' | 'spring';
}

export interface ProductionScene {
  sceneId: string;
  title: string;
  order: number;
  durationMs: number;
  backgroundColor: string;
  layers: ProductionLayer[];
  transitionIn?: ProductionTransition;
  transitionOut?: ProductionTransition;
  notes?: string;
}

export interface ProductionTimelineClip {
  clipId: string;
  sceneId?: string;
  assetId?: string;
  label: string;
  startMs: number;
  durationMs: number;
  trimStartMs?: number;
  trimEndMs?: number;
  volume?: number;
  muted?: boolean;
}

export interface ProductionTimelineTrack {
  trackId: string;
  name: string;
  kind: 'video' | 'overlay' | 'audio' | 'subtitle';
  muted: boolean;
  locked: boolean;
  clips: ProductionTimelineClip[];
}

export interface ProductionTimeline {
  fps: number;
  width: number;
  height: number;
  totalDurationMs: number;
  tracks: ProductionTimelineTrack[];
}

export interface ProductionSubtitleCue {
  id: number;
  startTimeMs: number;
  endTimeMs: number;
  text: string;
}

export interface ProductionSubtitleConfig {
  enabled: boolean;
  stylePreset: 'clean-bottom' | 'bengali-caption' | 'bold-reel' | 'minimal-outline';
  fontFamily: string;
  fontSizePx: number;
  primaryColor: string;
  backgroundColor: string;
  position: 'bottom' | 'center' | 'top';
  sourceSrt?: string;
  items: ProductionSubtitleCue[];
}

export interface ProductionAnimationSettings {
  easingPreset: 'smooth' | 'snappy' | 'spring' | 'linear';
  defaultMotionDurationMs: number;
  springDamping: number;
  springStiffness: number;
  enableMotionBlur: boolean;
}

export interface ProductionRenderConfig {
  aspectRatio: ProductionAspectRatio;
  width: number;
  height: number;
  fps: 24 | 30 | 60;
  format: 'mp4' | 'webm' | 'mov';
  quality: 'draft' | 'standard' | 'high';
  targetExecutor: ProductionRenderTarget;
  codec: 'h264' | 'vp9' | 'av1';
  audioBitrateKbps: number;
}

export interface ProductionAiMetadata {
  provider?: string;
  model?: string;
  promptSummary?: string;
  sourceConversationNote?: string;
  generatedAt?: string;
  importedVia: 'manual' | 'ai-bridge' | 'json-import' | 'zip-import' | 'template';
}

export interface ProductionSourceCode {
  entryMode: ProductionEntryMode;
  reactCode: string;
  htmlCode: string;
  cssCode: string;
  jsCode: string;
}

export interface ProductionVersionSummary {
  versionId: string;
  versionNumber: number;
  message: string;
  createdAt: string;
  createdByEmail?: string | null;
}

export interface ProductionProject {
  projectId: string;
  name: string;
  description: string;
  tags: string[];
  visibility: 'PRIVATE';
  ownerUid: string | null;
  ownerSessionId: string | null;
  ownerEmail: string | null;
  sourceCode: ProductionSourceCode;
  reactComponents: ProductionReactComponentFile[];
  svgGraphics: ProductionSvgGraphic[];
  images: ProductionAssetRef[];
  videoAssets: ProductionAssetRef[];
  audioAssets: ProductionAssetRef[];
  fontAssets?: ProductionAssetRef[];
  subtitleAssets?: ProductionAssetRef[];
  fonts: ProductionFontSpec[];
  preferredStorageProvider?: ProductionStorageProviderId;
  scenes: ProductionScene[];
  timeline: ProductionTimeline;
  transitions: ProductionTransition[];
  subtitles: ProductionSubtitleConfig;
  animationSettings: ProductionAnimationSettings;
  renderConfig: ProductionRenderConfig;
  aiMetadata: ProductionAiMetadata;
  versions: ProductionVersionSummary[];
  currentVersionNumber: number;
  createdAt: string;
  updatedAt: string;
}

export interface ProductionProjectSummary {
  projectId: string;
  name: string;
  description: string;
  tags: string[];
  entryMode: ProductionEntryMode;
  aspectRatio: ProductionAspectRatio;
  fps: number;
  totalDurationMs: number;
  sceneCount: number;
  assetCount: number;
  currentVersionNumber: number;
  targetExecutor: ProductionRenderTarget;
  importedVia: ProductionAiMetadata['importedVia'];
  createdAt: string;
  updatedAt: string;
}

export interface ProductionVersionSnapshot {
  versionId: string;
  projectId: string;
  versionNumber: number;
  message: string;
  createdAt: string;
  createdByEmail?: string | null;
  snapshot: Omit<ProductionProject, 'versions'>;
}

export interface ProductionManifestV1 {
  schemaVersion: 'voicelab-production-manifest-v1';
  exportedAt: string;
  project: {
    name: string;
    description: string;
    tags: string[];
    sourceCode: ProductionSourceCode;
    reactComponents: ProductionReactComponentFile[];
    svgGraphics: ProductionSvgGraphic[];
    images: ProductionAssetRef[];
    videoAssets: ProductionAssetRef[];
    audioAssets: ProductionAssetRef[];
    fontAssets?: ProductionAssetRef[];
    subtitleAssets?: ProductionAssetRef[];
    fonts: ProductionFontSpec[];
    preferredStorageProvider?: ProductionStorageProviderId;
    scenes: ProductionScene[];
    timeline: ProductionTimeline;
    transitions: ProductionTransition[];
    subtitles: ProductionSubtitleConfig;
    animationSettings: ProductionAnimationSettings;
    renderConfig: ProductionRenderConfig;
    aiMetadata: ProductionAiMetadata;
  };
}

export interface ProductionProjectTemplate {
  templateId: 'blank' | 'kinetic-typography' | 'bengali-explainer' | 'shorts-vertical';
  name: string;
  description: string;
  aspectRatio: ProductionAspectRatio;
  entryMode: ProductionEntryMode;
}

export interface ProductionStudioUserSettings {
  defaultAspectRatio: ProductionAspectRatio;
  defaultFps: 24 | 30 | 60;
  defaultRenderTarget: ProductionRenderTarget;
  autosaveEnabled: boolean;
  autosaveIntervalSeconds: number;
  preferredLanguage: 'bn' | 'en' | 'hi';
}

export type ProductionAiSourceFormat =
  | 'auto'
  | 'manifest-json'
  | 'bundle-zip'
  | 'html-css-js'
  | 'react-tsx'
  | 'svg-graphic'
  | 'srt-subtitle'
  | 'scene-json'
  | 'ai-patch';

export type ProductionAiProviderId =
  | 'manual-bridge'
  | 'chatgpt-byok'
  | 'claude-byok'
  | 'gemini-byok'
  | 'mcp-adapter';

export interface ProductionAiProviderAdapterInfo {
  id: ProductionAiProviderId;
  label: string;
  description: string;
  requiresUserKey: boolean;
  configured: boolean;
  supportedFormats: ProductionAiSourceFormat[];
  notes: string;
}

export interface ProductionMcpToolSpec {
  toolName: string;
  description: string;
  endpoint: string;
  method: 'GET' | 'POST' | 'PATCH';
  inputFields: string[];
}

export interface ProductionSecurityFinding {
  severity: 'error' | 'warning';
  code: string;
  message: string;
  file?: string;
  line?: number;
}

export interface ProductionCodeValidationIssue {
  file: string;
  severity: 'error' | 'warning';
  message: string;
  line?: number;
  column?: number;
  code?: string;
}

export interface ProductionCodeValidationReport {
  valid: boolean;
  entryMode: ProductionEntryMode;
  compiledJsLength: number;
  issues: ProductionCodeValidationIssue[];
  securityFindings: ProductionSecurityFinding[];
  checkedAt: string;
}

export interface ProductionInterpretedSceneSummary {
  sceneId: string;
  title: string;
  durationMs: number;
  layerCount: number;
  layerTypes: string[];
}

export interface ProductionInterpreterInput {
  format?: ProductionAiSourceFormat;
  name?: string;
  description?: string;
  rawInput?: string;
  htmlCode?: string;
  cssCode?: string;
  jsCode?: string;
  reactCode?: string;
  svgMarkup?: string;
  srtContent?: string;
  manifest?: unknown;
  scenes?: ProductionScene[];
  entryMode?: ProductionEntryMode;
  aspectRatio?: ProductionAspectRatio;
  fps?: 24 | 30 | 60;
  providerLabel?: string;
  modelLabel?: string;
  promptSummary?: string;
}

export interface ProductionInterpretedResult {
  valid: boolean;
  detectedFormat: Exclude<ProductionAiSourceFormat, 'auto'>;
  entryMode: ProductionEntryMode;
  projectPayload?: ProductionManifestV1['project'];
  sceneSummaries: ProductionInterpretedSceneSummary[];
  extractedLayerCount: number;
  errors: string[];
  warnings: string[];
  securityFindings: ProductionSecurityFinding[];
}

export type ProductionAiRevisionMode =
  | 'full-import'
  | 'scene-patch'
  | 'scene-delete'
  | 'layer-patch'
  | 'layer-delete'
  | 'asset-replace'
  | 'animation-update'
  | 'text-update'
  | 'code-update'
  | 'subtitle-update'
  | 'timeline-update'
  | 'render-settings-update';

export interface ProductionRevisionDiffEntry {
  targetType: 'project' | 'scene' | 'layer' | 'code' | 'asset' | 'subtitle' | 'timeline' | 'render-config';
  targetId: string;
  label: string;
  action: 'add' | 'update' | 'replace' | 'remove';
  beforeSummary: string;
  afterSummary: string;
}

export interface ProductionAiRevisionPatch {
  mode: ProductionAiRevisionMode;
  targetSceneId?: string;
  targetLayerId?: string;
  targetAssetId?: string;
  scenePatch?: Partial<ProductionScene>;
  layerPatch?: Partial<ProductionLayer> & {
    props?: Record<string, string | number | boolean | null>;
  };
  animationPatch?: {
    animation?: string;
    durationMs?: number;
    easing?: ProductionLayerKeyframe['easing'];
    keyframes?: ProductionLayerKeyframe[];
  };
  textPatch?: {
    text: string;
    fontSize?: number;
    color?: string;
    fontFamily?: string;
  };
  codePatch?: Partial<ProductionSourceCode> & {
    svgMarkup?: string;
  };
  subtitlePatch?: Partial<ProductionSubtitleConfig>;
  timelinePatch?: Partial<ProductionTimeline>;
  renderConfigPatch?: Partial<ProductionRenderConfig>;
  fullProjectManifest?: Partial<ProductionManifestV1['project']>;
}

export interface ProductionAiRevision {
  revisionId: string;
  projectId: string;
  createdAt: string;
  sourceLabel: string;
  providerId: ProductionAiProviderId;
  providerLabel: string;
  mode: ProductionAiRevisionMode;
  status: 'pending' | 'accepted' | 'rejected';
  summary: string;
  diffEntries: ProductionRevisionDiffEntry[];
  warnings: string[];
  patch: ProductionAiRevisionPatch;
  preApplyVersionNumber?: number;
  appliedVersionNumber?: number;
  resolvedAt?: string;
}

