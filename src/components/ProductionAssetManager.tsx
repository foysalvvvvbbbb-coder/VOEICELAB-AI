import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  AudioWaveform,
  Check,
  Captions,
  Clapperboard,
  FileAudio,
  FileCode2,
  Film,
  HardDrive,
  Image as ImageIcon,
  Layers,
  LayoutGrid,
  List,
  Loader2,
  Mic,
  Paintbrush,
  Pencil,
  Plus,
  RefreshCw,
  Replace,
  Search,
  Trash2,
  Type as TypeIcon,
  Upload,
  X,
  Sparkles,
  BookOpen
} from 'lucide-react';
import {
  PronunciationLexiconPanel,
  SharedStarterLibraryPanel
} from './ProductionStarterLibraryAndLexicon';
import { auth, IS_FIREBASE_CONFIGURED } from '../firebase';
import type {
  ProductionAssetKind,
  ProductionAssetRef,
  ProductionProject,
  ProductionStorageProviderId,
  ProductionStorageProviderInfo,
  ProductionSubtitleConfig,
  VoiceLabImportableAudioItem
} from '../types/productionStudio';
import {
  ensureSessionInitialized,
  fetchApiJson,
  getCachedSessionTokenHeader,
  resolveApiUrl
} from '../utils/apiClient';
import { parseSrtContent } from '../utils/productionSrtUtils';

export interface ProductionAssetManagerProps {
  project: ProductionProject;
  assetDataMap: Record<string, string>;
  onProjectUpdated: (
    nextProject: ProductionProject,
    assetPatch?: Record<string, string>
  ) => void;
  onUpdateSubtitleConfig: (nextSubtitles: ProductionSubtitleConfig) => void;
  onAddAssetToCanvas: (asset: ProductionAssetRef, switchToVisual?: boolean) => void;
  onAddAssetToTimeline: (asset: ProductionAssetRef, switchToPreview?: boolean) => void;
  onNotify: (type: 'ok' | 'error', text: string) => void;
}

type AssetFilterKind = 'all' | ProductionAssetKind;
type ManagerSubTab =
  | 'library'
  | 'starter-library'
  | 'pronunciation-lexicon'
  | 'voicelab-tts'
  | 'subtitles';

const ACCEPTED_ASSET_EXTENSIONS =
  '.png,.jpg,.jpeg,.webp,.gif,.svg,.mp4,.webm,.mov,.wav,.mp3,.ogg,.m4a,.flac,.woff2,.woff,.ttf,.otf,.srt,.vtt';

const KIND_TABS: Array<{ id: AssetFilterKind; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'image', label: 'Images' },
  { id: 'svg', label: 'SVG' },
  { id: 'video', label: 'Video' },
  { id: 'audio', label: 'Audio' },
  { id: 'font', label: 'Fonts' },
  { id: 'subtitle', label: 'Subtitles' }
];

function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatDurationSeconds(sec?: number): string {
  if (!sec || !Number.isFinite(sec) || sec <= 0) return '';
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

function renderAssetKindIcon(kind: ProductionAssetKind, className = 'w-4 h-4 text-[#42D9A0]') {
  switch (kind) {
    case 'image':
      return <ImageIcon className={className} />;
    case 'svg':
      return <FileCode2 className={className} />;
    case 'video':
      return <Film className={className} />;
    case 'audio':
      return <FileAudio className={className} />;
    case 'font':
      return <TypeIcon className={className} />;
    case 'subtitle':
      return <Captions className={className} />;
  }
}

const AudioWaveformVisualizer: React.FC<{
  srcUrl?: string;
  label: string;
}> = ({ srcUrl, label }) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [decodeNote, setDecodeNote] = useState<string>('');

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const drawBars = (peaks: number[]) => {
      const w = canvas.width;
      const h = canvas.height;
      ctx.clearRect(0, 0, w, h);
      ctx.fillStyle = '#060C0A';
      ctx.fillRect(0, 0, w, h);

      const barCount = peaks.length;
      const gap = 2;
      const barW = Math.max(2, (w - gap * (barCount - 1)) / barCount);
      for (let i = 0; i < barCount; i++) {
        const amp = Math.max(0.08, Math.min(1, peaks[i]));
        const barH = Math.max(4, amp * (h - 14));
        const x = i * (barW + gap);
        const y = (h - barH) / 2;
        ctx.fillStyle = amp > 0.68 ? '#42D9A0' : '#16A36A';
        ctx.fillRect(x, y, barW, barH);
      }
    };

    // Draw deterministic placeholder envelope first
    const fallbackPeaks = Array.from({ length: 56 }, (_, idx) => {
      const seed = Math.abs(Math.sin((idx + 1) * 0.42 + label.length * 0.3));
      return 0.18 + seed * 0.72;
    });
    drawBars(fallbackPeaks);

    if (!srcUrl || (!srcUrl.startsWith('blob:') && !srcUrl.startsWith('data:'))) {
      setDecodeNote('Loading waveform preview...');
      return;
    }

    let cancelled = false;
    const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
    if (!AudioCtx) {
      setDecodeNote('Waveform approximation');
      return;
    }

    const decode = async () => {
      let audioCtx: AudioContext | null = null;
      try {
        const resp = await fetch(srcUrl);
        const buf = await resp.arrayBuffer();
        if (cancelled) return;
        audioCtx = new AudioCtx();
        const decoded = await audioCtx.decodeAudioData(buf.slice(0));
        if (cancelled) return;
        const ch = decoded.getChannelData(0);
        const barCount = 64;
        const blockSize = Math.max(1, Math.floor(ch.length / barCount));
        const peaks: number[] = [];
        let maxPeak = 0.01;
        for (let i = 0; i < barCount; i++) {
          const start = i * blockSize;
          let peak = 0;
          const step = Math.max(1, Math.floor(blockSize / 64));
          for (let j = 0; j < blockSize && start + j < ch.length; j += step) {
            const v = Math.abs(ch[start + j]);
            if (v > peak) peak = v;
          }
          peaks.push(peak);
          if (peak > maxPeak) maxPeak = peak;
        }
        drawBars(peaks.map((p) => p / maxPeak));
        setDecodeNote(`${decoded.duration.toFixed(2)}s · ${decoded.sampleRate} Hz · ${decoded.numberOfChannels}ch`);
      } catch {
        if (!cancelled) {
          setDecodeNote('Waveform envelope');
        }
      } finally {
        if (audioCtx && audioCtx.state !== 'closed') {
          void audioCtx.close().catch(() => {});
        }
      }
    };

    void decode();
    return () => {
      cancelled = true;
    };
  }, [srcUrl, label]);

  return (
    <div className="space-y-1.5">
      <canvas
        ref={canvasRef}
        width={480}
        height={88}
        className="w-full h-[88px] rounded-xl border border-[#19352A] bg-[#060C0A] block"
      />
      {decodeNote && (
        <div className="text-[11px] font-mono tabular-nums text-[#A2B5AA] flex items-center gap-1.5">
          <AudioWaveform className="w-3.5 h-3.5 text-[#42D9A0]" />
          <span>{decodeNote}</span>
        </div>
      )}
    </div>
  );
};

export const ProductionAssetManager: React.FC<ProductionAssetManagerProps> = ({
  project,
  assetDataMap,
  onProjectUpdated,
  onUpdateSubtitleConfig,
  onAddAssetToCanvas,
  onAddAssetToTimeline,
  onNotify
}) => {
  const [subTab, setSubTab] = useState<ManagerSubTab>('library');
  const [kindFilter, setKindFilter] = useState<AssetFilterKind>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [viewMode, setViewMode] = useState<'grid' | 'list'>('grid');
  const [selectedAssetId, setSelectedAssetId] = useState<string | null>(null);
  const [mobileInspectorOpen, setMobileInspectorOpen] = useState(false);

  // Upload & Replace State
  const uploadInputRef = useRef<HTMLInputElement | null>(null);
  const replaceInputRef = useRef<HTMLInputElement | null>(null);
  const replaceTargetIdRef = useRef<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadProgressPct, setUploadProgressPct] = useState<number | null>(null);
  const [isDragOverUpload, setIsDragOverUpload] = useState(false);
  const [duplicateNotice, setDuplicateNotice] = useState<{
    assetId: string;
    name: string;
    kind: ProductionAssetKind;
  } | null>(null);

  // Rename & Delete
  const [renameDraft, setRenameDraft] = useState('');
  const [savingRename, setSavingRename] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  // Storage Providers
  const [storageProviders, setStorageProviders] = useState<ProductionStorageProviderInfo[]>([]);
  const [switchingStorage, setSwitchingStorage] = useState(false);

  // VoiceLab TTS Adapter
  const [voicelabItems, setVoicelabItems] = useState<VoiceLabImportableAudioItem[]>([]);
  const [loadingVoicelab, setLoadingVoicelab] = useState(false);
  const [importingVoicelabId, setImportingVoicelabId] = useState<string | null>(null);
  const [voicelabPreviewUrls, setVoicelabPreviewUrls] = useState<Record<string, string>>({});
  const [loadingPreviewId, setLoadingPreviewId] = useState<string | null>(null);
  const voicelabPreviewUrlsRef = useRef<string[]>([]);
  const [voicelabTargetSceneId, setVoicelabTargetSceneId] = useState<string>(
    () => project.scenes[0]?.sceneId || ''
  );

  // Subtitle / SRT Import & Text Layer Generation
  const srtFileInputRef = useRef<HTMLInputElement | null>(null);
  const [srtDraftText, setSrtDraftText] = useState<string>(
    () => project.subtitles.sourceSrt || ''
  );
  const [srtFilename, setSrtFilename] = useState<string>('subtitles.srt');
  const [srtTargetSceneId, setSrtTargetSceneId] = useState<string>(
    () => project.scenes[0]?.sceneId || ''
  );
  const [createSrtLayers, setCreateSrtLayers] = useState<boolean>(true);
  const [importingSrt, setImportingSrt] = useState(false);

  // Subtitle file text preview when a subtitle asset is selected
  const [selectedSrtPreviewText, setSelectedSrtPreviewText] = useState<string>('');

  // Keep target scene valid if project changes
  useEffect(() => {
    const firstSceneId = project.scenes[0]?.sceneId || '';
    setVoicelabTargetSceneId((prev) =>
      project.scenes.some((s) => s.sceneId === prev) ? prev : firstSceneId
    );
    setSrtTargetSceneId((prev) =>
      project.scenes.some((s) => s.sceneId === prev) ? prev : firstSceneId
    );
    if (project.subtitles.sourceSrt && !srtDraftText) {
      setSrtDraftText(project.subtitles.sourceSrt);
    }
  }, [project.projectId, project.scenes, project.subtitles.sourceSrt]);

  // Cleanup VoiceLab preview blob URLs on unmount
  useEffect(() => {
    return () => {
      for (const u of voicelabPreviewUrlsRef.current) {
        if (u.startsWith('blob:')) URL.revokeObjectURL(u);
      }
      voicelabPreviewUrlsRef.current = [];
    };
  }, []);

  // Load Storage Providers once
  useEffect(() => {
    let cancelled = false;
    fetchApiJson<{ providers: ProductionStorageProviderInfo[] }>(
      '/api/production-studio/storage-providers'
    )
      .then((res) => {
        if (!cancelled && Array.isArray(res?.providers)) {
          setStorageProviders(res.providers);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const allAssets = useMemo<ProductionAssetRef[]>(() => {
    return [
      ...project.images,
      ...project.videoAssets,
      ...project.audioAssets,
      ...(project.fontAssets || []),
      ...(project.subtitleAssets || [])
    ].sort((a, b) => {
      const ta = new Date(b.updatedAt || b.createdAt).getTime();
      const tb = new Date(a.updatedAt || a.createdAt).getTime();
      return ta - tb;
    });
  }, [
    project.images,
    project.videoAssets,
    project.audioAssets,
    project.fontAssets,
    project.subtitleAssets
  ]);

  const countsByKind = useMemo(() => {
    const counts: Record<AssetFilterKind, number> = {
      all: allAssets.length,
      image: 0,
      svg: 0,
      video: 0,
      audio: 0,
      font: 0,
      subtitle: 0
    };
    for (const a of allAssets) {
      counts[a.kind] = (counts[a.kind] || 0) + 1;
    }
    return counts;
  }, [allAssets]);

  const filteredAssets = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return allAssets.filter((a) => {
      if (kindFilter !== 'all' && a.kind !== kindFilter) return false;
      if (!q) return true;
      return (
        a.name.toLowerCase().includes(q) ||
        a.mimeType.toLowerCase().includes(q) ||
        a.kind.toLowerCase().includes(q) ||
        (a.voicelabVoiceName || '').toLowerCase().includes(q)
      );
    });
  }, [allAssets, kindFilter, searchQuery]);

  const selectedAsset = useMemo(() => {
    if (!selectedAssetId) return null;
    return allAssets.find((a) => a.assetId === selectedAssetId) || null;
  }, [allAssets, selectedAssetId]);

  useEffect(() => {
    if (selectedAsset) {
      setRenameDraft(selectedAsset.name);
      setConfirmDeleteId(null);
      if (selectedAsset.kind === 'subtitle') {
        const url = assetDataMap[selectedAsset.assetId];
        if (url && (url.startsWith('blob:') || url.startsWith('data:'))) {
          fetch(url)
            .then((r) => r.text())
            .then((t) => setSelectedSrtPreviewText(t))
            .catch(() => setSelectedSrtPreviewText(project.subtitles.sourceSrt || ''));
        } else {
          setSelectedSrtPreviewText(project.subtitles.sourceSrt || '');
        }
      } else {
        setSelectedSrtPreviewText('');
      }
    }
  }, [selectedAsset, assetDataMap, project.subtitles.sourceSrt]);

  const loadVoiceLabAudioList = useCallback(async () => {
    setLoadingVoicelab(true);
    try {
      const res = await fetchApiJson<{ items: VoiceLabImportableAudioItem[] }>(
        '/api/production-studio/voicelab-audio'
      );
      setVoicelabItems(Array.isArray(res?.items) ? res.items : []);
    } catch (err: any) {
      onNotify('error', err?.message || 'Unable to load VoiceLab TTS audio list.');
    } finally {
      setLoadingVoicelab(false);
    }
  }, [onNotify]);

  useEffect(() => {
    if (subTab === 'voicelab-tts') {
      void loadVoiceLabAudioList();
    }
  }, [subTab, loadVoiceLabAudioList]);

  const handleLoadVoicelabPreviewAudio = async (item: VoiceLabImportableAudioItem) => {
    if (voicelabPreviewUrls[item.id]) return;
    setLoadingPreviewId(item.id);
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
      const resp = await fetch(resolveApiUrl(item.previewUrl), {
        method: 'GET',
        headers,
        credentials: 'include',
        cache: 'no-store'
      });
      if (!resp.ok) {
        throw new Error(`Audio preview unavailable (HTTP ${resp.status}).`);
      }
      const blob = await resp.blob();
      const blobUrl = URL.createObjectURL(blob);
      voicelabPreviewUrlsRef.current.push(blobUrl);
      setVoicelabPreviewUrls((prev) => ({ ...prev, [item.id]: blobUrl }));
    } catch (err: any) {
      onNotify('error', err?.message || 'Failed to load audio preview.');
    } finally {
      setLoadingPreviewId(null);
    }
  };

  const handleUploadAssetFile = async (file: File, replaceAssetId?: string) => {
    setUploading(true);
    setUploadProgressPct(0);
    setDuplicateNotice(null);
    try {
      const formData = new FormData();
      formData.append('file', file);
      if (replaceAssetId) {
        formData.append('replaceAssetId', replaceAssetId);
      } else if (project.preferredStorageProvider) {
        formData.append('storageProviderId', project.preferredStorageProvider);
      }

      const url = replaceAssetId
        ? `/api/production-studio/projects/${encodeURIComponent(
            project.projectId
          )}/assets/${encodeURIComponent(replaceAssetId)}/replace`
        : `/api/production-studio/projects/${encodeURIComponent(project.projectId)}/assets/upload`;

      const res = await fetchApiJson<{
        project: ProductionProject;
        asset: ProductionAssetRef;
        dataUri?: string;
        duplicateOf: { assetId: string; name: string; kind: ProductionAssetKind } | null;
      }>(url, {
        method: 'POST',
        body: formData,
        onUploadProgress: (loaded, total) => {
          if (total > 0) {
            setUploadProgressPct(Math.round((loaded / total) * 100));
          }
        }
      });

      const localBlobUrl = URL.createObjectURL(file);
      const patch = {
        [res.asset.assetId]: res.dataUri || localBlobUrl
      };
      onProjectUpdated(res.project, patch);
      setSelectedAssetId(res.asset.assetId);
      setMobileInspectorOpen(true);

      if (res.duplicateOf) {
        setDuplicateNotice(res.duplicateOf);
      }
      onNotify(
        'ok',
        replaceAssetId
          ? `Replaced "${res.asset.name}" across all scenes.`
          : `Uploaded "${res.asset.name}" (${res.asset.kind}).`
      );
    } catch (err: any) {
      onNotify('error', err?.message || 'Failed to upload asset.');
    } finally {
      setUploading(false);
      setUploadProgressPct(null);
    }
  };

  const handleRenameAsset = async (assetId: string) => {
    const clean = renameDraft.trim();
    if (!clean) return;
    setSavingRename(true);
    try {
      const res = await fetchApiJson<{
        project: ProductionProject;
        asset: ProductionAssetRef;
      }>(
        `/api/production-studio/projects/${encodeURIComponent(
          project.projectId
        )}/assets/${encodeURIComponent(assetId)}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: clean })
        }
      );
      onProjectUpdated(res.project);
      onNotify('ok', `Renamed asset to "${res.asset.name}".`);
    } catch (err: any) {
      onNotify('error', err?.message || 'Failed to rename asset.');
    } finally {
      setSavingRename(false);
    }
  };

  const handleDeleteAsset = async (assetId: string) => {
    setDeletingId(assetId);
    try {
      const res = await fetchApiJson<{
        project: ProductionProject;
        deletedAssetId: string;
      }>(
        `/api/production-studio/projects/${encodeURIComponent(
          project.projectId
        )}/assets/${encodeURIComponent(assetId)}`,
        {
          method: 'DELETE'
        }
      );
      onProjectUpdated(res.project);
      if (selectedAssetId === assetId) {
        setSelectedAssetId(null);
        setMobileInspectorOpen(false);
      }
      setConfirmDeleteId(null);
      onNotify('ok', 'Asset removed from project library.');
    } catch (err: any) {
      onNotify('error', err?.message || 'Failed to delete asset.');
    } finally {
      setDeletingId(null);
    }
  };

  const handleSwitchStorageProvider = async (providerId: ProductionStorageProviderId) => {
    setSwitchingStorage(true);
    try {
      const res = await fetchApiJson<{ project: ProductionProject }>(
        `/api/production-studio/projects/${encodeURIComponent(
          project.projectId
        )}/storage-provider`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ providerId })
        }
      );
      onProjectUpdated(res.project);
      onNotify('ok', `Storage adapter updated to ${providerId}.`);
    } catch (err: any) {
      onNotify('error', err?.message || 'Storage provider unavailable.');
    } finally {
      setSwitchingStorage(false);
    }
  };

  const handleImportVoiceLabItem = async (
    item: VoiceLabImportableAudioItem,
    addToTimelineAndScene: boolean
  ) => {
    setImportingVoicelabId(item.id);
    try {
      const res = await fetchApiJson<{
        project: ProductionProject;
        asset: ProductionAssetRef;
        duplicateOf: { assetId: string; name: string; kind: ProductionAssetKind } | null;
      }>(
        `/api/production-studio/projects/${encodeURIComponent(
          project.projectId
        )}/assets/import-voicelab`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sourceId: item.id,
            sourceType: item.sourceType,
            addToTimeline: addToTimelineAndScene,
            addToSceneId: addToTimelineAndScene ? voicelabTargetSceneId : undefined
          })
        }
      );
      onProjectUpdated(res.project);
      setSelectedAssetId(res.asset.assetId);
      if (res.duplicateOf) {
        setDuplicateNotice(res.duplicateOf);
      }
      onNotify(
        'ok',
        addToTimelineAndScene
          ? `Imported "${item.voiceName}" audio into Assets, Scene & Timeline.`
          : `Imported "${item.voiceName}" audio into Project Assets.`
      );
    } catch (err: any) {
      onNotify('error', err?.message || 'Failed to import VoiceLab audio.');
    } finally {
      setImportingVoicelabId(null);
    }
  };

  const handleImportSrtSubtitles = async () => {
    if (!srtDraftText.trim()) {
      onNotify('error', 'Please paste SRT/VTT content or choose an SRT file first.');
      return;
    }
    setImportingSrt(true);
    try {
      const res = await fetchApiJson<{
        project: ProductionProject;
        asset: ProductionAssetRef;
        cuesCount: number;
        createdLayersCount: number;
      }>(
        `/api/production-studio/projects/${encodeURIComponent(
          project.projectId
        )}/subtitles/import-srt`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            rawSrt: srtDraftText,
            filename: srtFilename || 'subtitles.srt',
            createTextLayersInSceneId: createSrtLayers ? srtTargetSceneId : undefined
          })
        }
      );
      onProjectUpdated(res.project);
      setSelectedAssetId(res.asset.assetId);
      onNotify(
        'ok',
        `Imported ${res.cuesCount} subtitle cues${
          res.createdLayersCount > 0 ? ` and created ${res.createdLayersCount} synced Text Layers` : ''
        }.`
      );
    } catch (err: any) {
      onNotify('error', err?.message || 'Failed to import SRT subtitles.');
    } finally {
      setImportingSrt(false);
    }
  };

  const activeStorageProvider = project.preferredStorageProvider || 'local-fs';

  const renderAssetInspectorPanel = (asset: ProductionAssetRef) => {
    const srcUrl = assetDataMap[asset.assetId] || '';
    const isReusableInCanvas =
      asset.kind === 'image' ||
      asset.kind === 'svg' ||
      asset.kind === 'video' ||
      asset.kind === 'audio';
    const isReusableInTimeline = asset.kind === 'audio' || asset.kind === 'video';
    const usedInScenesCount = project.scenes.filter((sc) =>
      sc.layers.some((ly) => String(ly.props?.assetId || '') === asset.assetId)
    ).length;

    return (
      <div className="bg-[#0B1512] border border-[#19352A] rounded-2xl p-4 space-y-4">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              {renderAssetKindIcon(asset.kind)}
              <span className="text-xs font-mono uppercase text-[#42D9A0]">
                {asset.kind}
              </span>
              {asset.voicelabVoiceName && (
                <span className="text-[11px] text-[#A2B5AA] truncate">
                  · {asset.voicelabVoiceName}
                </span>
              )}
            </div>
            <h3 className="text-sm font-bold text-[#F4F8F5] truncate mt-1">
              {asset.name}
            </h3>
          </div>
          <button
            type="button"
            onClick={() => setMobileInspectorOpen(false)}
            aria-label="Close Inspector"
            className="lg:hidden min-h-[44px] min-w-[44px] rounded-xl bg-[#12231D] border border-[#19352A] flex items-center justify-center text-[#A2B5AA] cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Media Preview Area */}
        <div className="rounded-xl bg-[#060C0A] border border-[#19352A] p-3">
          {(asset.kind === 'image' || asset.kind === 'svg') && (
            <div className="flex items-center justify-center min-h-[160px] max-h-[260px] overflow-hidden">
              {srcUrl ? (
                <img
                  src={srcUrl}
                  alt={asset.name}
                  referrerPolicy="no-referrer"
                  className="max-h-[240px] max-w-full object-contain rounded-lg"
                />
              ) : (
                <div className="text-xs text-[#A2B5AA] py-8">Loading image preview...</div>
              )}
            </div>
          )}

          {asset.kind === 'video' && (
            <div className="space-y-2">
              {srcUrl ? (
                <video
                  src={srcUrl}
                  controls
                  playsInline
                  className="w-full max-h-[240px] rounded-lg bg-black"
                />
              ) : (
                <div className="text-xs text-[#A2B5AA] py-8 text-center">
                  Loading video preview...
                </div>
              )}
            </div>
          )}

          {asset.kind === 'audio' && (
            <div className="space-y-3">
              <AudioWaveformVisualizer srcUrl={srcUrl} label={asset.name} />
              {srcUrl ? (
                <audio src={srcUrl} controls className="w-full h-10" />
              ) : (
                <div className="text-xs text-[#A2B5AA] text-center py-2">
                  Loading audio stream...
                </div>
              )}
            </div>
          )}

          {asset.kind === 'font' && (() => {
            const matchedFont = project.fonts.find((f) => f.id === asset.assetId);
            const famName = matchedFont?.family || asset.name.replace(/\.(woff2|woff|ttf|otf)$/i, '');
            return (
              <div className="space-y-2 py-2">
                {srcUrl && (
                  <style>{`@font-face { font-family: '${famName.replace(/'/g, '')}'; src: url('${srcUrl}'); font-display: swap; }`}</style>
                )}
                <div className="text-[11px] font-mono text-[#A2B5AA]">
                  Font Family: <span className="text-[#42D9A0]">{famName}</span>
                </div>
                <div
                  style={{ fontFamily: `'${famName.replace(/'/g, '')}', sans-serif` }}
                  className="text-base text-[#F4F8F5] leading-relaxed p-3 rounded-lg bg-[#0B1512] border border-[#19352A]"
                >
                  আমার সোনার বাংলা · नमस्ते भारत · Quick Brown Fox 0123456789
                </div>
              </div>
            );
          })()}

          {asset.kind === 'subtitle' && (() => {
            const cues = parseSrtContent(selectedSrtPreviewText || '');
            return (
              <div className="space-y-2 max-h-[220px] overflow-y-auto text-xs">
                <div className="text-[11px] font-mono text-[#42D9A0]">
                  Parsed {cues.length} Subtitle Cues
                </div>
                {cues.slice(0, 8).map((c) => (
                  <div
                    key={c.id}
                    className="p-2 rounded-lg bg-[#0B1512] border border-[#19352A] flex items-start justify-between gap-2"
                  >
                    <span className="text-[#F4F8F5] break-words">{c.text}</span>
                    <span className="text-[10px] font-mono tabular-nums text-[#A2B5AA] shrink-0">
                      {(c.startTimeMs / 1000).toFixed(1)}s
                    </span>
                  </div>
                ))}
              </div>
            );
          })()}
        </div>

        {/* Metadata Table */}
        <div className="grid grid-cols-2 gap-2 text-[11px]">
          <div className="bg-[#12231D] border border-[#19352A] rounded-lg p-2">
            <div className="text-[#A2B5AA]">MIME &amp; Size</div>
            <div className="font-mono tabular-nums text-[#F4F8F5] truncate mt-0.5">
              {asset.mimeType} · {formatFileSize(asset.sizeBytes)}
            </div>
          </div>
          <div className="bg-[#12231D] border border-[#19352A] rounded-lg p-2">
            <div className="text-[#A2B5AA]">Dimensions / Duration</div>
            <div className="font-mono tabular-nums text-[#F4F8F5] truncate mt-0.5">
              {asset.width && asset.height ? `${asset.width}×${asset.height}` : '—'}
              {asset.durationSec ? ` · ${formatDurationSeconds(asset.durationSec)}` : ''}
            </div>
          </div>
          <div className="bg-[#12231D] border border-[#19352A] rounded-lg p-2">
            <div className="text-[#A2B5AA]">Usage Across Scenes</div>
            <div className="font-mono tabular-nums text-[#42D9A0] mt-0.5">
              {usedInScenesCount} scene{usedInScenesCount === 1 ? '' : 's'}
            </div>
          </div>
          <div className="bg-[#12231D] border border-[#19352A] rounded-lg p-2">
            <div className="text-[#A2B5AA]">Storage / Hash</div>
            <div className="font-mono tabular-nums text-[#F4F8F5] truncate mt-0.5">
              {asset.storageProvider || 'local-fs'} ·{' '}
              {asset.sha256 ? asset.sha256.slice(0, 8) : '—'}
            </div>
          </div>
        </div>

        {/* Canvas & Timeline Actions (Mobile Touch Friendly >= 44px) */}
        {(isReusableInCanvas || isReusableInTimeline) && (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            {isReusableInCanvas && (
              <button
                type="button"
                onClick={() => onAddAssetToCanvas(asset, true)}
                className="min-h-[44px] px-3 py-2 rounded-xl bg-[#16A36A] hover:bg-[#16A36A]/90 text-xs font-semibold text-[#F4F8F5] inline-flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <Paintbrush className="w-4 h-4" />
                <span>Add to Scene Canvas</span>
              </button>
            )}
            {isReusableInTimeline && (
              <button
                type="button"
                onClick={() => onAddAssetToTimeline(asset, true)}
                className="min-h-[44px] px-3 py-2 rounded-xl bg-[#19352A] hover:bg-[#16A36A]/30 border border-[#16A36A]/50 text-xs font-semibold text-[#F4F8F5] inline-flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <Clapperboard className="w-4 h-4 text-[#42D9A0]" />
                <span>Add to Timeline</span>
              </button>
            )}
          </div>
        )}

        {/* Rename, Replace & Delete Controls */}
        <div className="space-y-2 pt-2 border-t border-[#19352A]">
          <div className="flex items-center gap-2">
            <input
              type="text"
              aria-label="Asset Name"
              value={renameDraft}
              onChange={(e) => setRenameDraft(e.target.value)}
              className="flex-1 min-w-0 min-h-[44px] px-3 rounded-xl bg-[#12231D] border border-[#19352A] text-xs text-[#F4F8F5]"
            />
            <button
              type="button"
              disabled={savingRename || !renameDraft.trim() || renameDraft.trim() === asset.name}
              onClick={() => void handleRenameAsset(asset.assetId)}
              className="min-h-[44px] px-3 rounded-xl bg-[#12231D] hover:bg-[#19352A] border border-[#19352A] text-xs font-semibold text-[#F4F8F5] inline-flex items-center gap-1.5 disabled:opacity-40 cursor-pointer"
            >
              {savingRename ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Pencil className="w-3.5 h-3.5 text-[#42D9A0]" />}
              <span>Rename</span>
            </button>
          </div>

          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              disabled={uploading}
              onClick={() => {
                replaceTargetIdRef.current = asset.assetId;
                replaceInputRef.current?.click();
              }}
              className="min-h-[44px] px-3 rounded-xl bg-[#12231D] hover:bg-[#19352A] border border-[#19352A] text-xs font-semibold text-[#F4F8F5] inline-flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              <Replace className="w-4 h-4 text-[#42D9A0]" />
              <span>Replace File</span>
            </button>

            {confirmDeleteId === asset.assetId ? (
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={deletingId === asset.assetId}
                  onClick={() => void handleDeleteAsset(asset.assetId)}
                  className="flex-1 min-h-[44px] px-2.5 rounded-xl bg-red-700 hover:bg-red-600 text-xs font-semibold text-white cursor-pointer disabled:opacity-50"
                >
                  {deletingId === asset.assetId ? 'Deleting...' : 'Confirm'}
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmDeleteId(null)}
                  className="min-h-[44px] px-2.5 rounded-xl bg-[#12231D] border border-[#19352A] text-xs text-[#A2B5AA] cursor-pointer"
                >
                  Cancel
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmDeleteId(asset.assetId)}
                className="min-h-[44px] px-3 rounded-xl bg-[#12231D] hover:bg-red-950/70 border border-[#19352A] text-xs font-semibold text-red-300 inline-flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <Trash2 className="w-4 h-4" />
                <span>Delete</span>
              </button>
            )}
          </div>
        </div>
      </div>
    );
  };

  return (
    <div className="space-y-4">
      {/* Hidden File Inputs */}
      <input
        ref={uploadInputRef}
        type="file"
        accept={ACCEPTED_ASSET_EXTENSIONS}
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = '';
          if (f) void handleUploadAssetFile(f);
        }}
        className="hidden"
      />
      <input
        ref={replaceInputRef}
        type="file"
        accept={ACCEPTED_ASSET_EXTENSIONS}
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = '';
          const targetId = replaceTargetIdRef.current;
          replaceTargetIdRef.current = null;
          if (f && targetId) void handleUploadAssetFile(f, targetId);
        }}
        className="hidden"
      />
      <input
        ref={srtFileInputRef}
        type="file"
        accept=".srt,.vtt,text/vtt,application/x-subrip"
        onChange={async (e) => {
          const f = e.target.files?.[0];
          e.target.value = '';
          if (!f) return;
          const text = await f.text();
          setSrtDraftText(text);
          setSrtFilename(f.name);
        }}
        className="hidden"
      />

      {/* Top Header & Sub-Module Switcher */}
      <div className="bg-[#12231D] border border-[#19352A] rounded-2xl p-4 space-y-3">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-bold text-[#F4F8F5] flex items-center gap-2">
              <Layers className="w-4 h-4 text-[#42D9A0]" />
              <span>Asset Manager, Media Library &amp; VoiceLab TTS</span>
            </h2>
            <p className="text-xs text-[#A2B5AA] mt-0.5">
              Upload Image, SVG, Video, Audio, Fonts &amp; SRT files, or import caller-owned VoiceLab TTS directly to Scenes &amp; Timeline.
            </p>
          </div>

          {/* Storage Adapter Selector */}
          <div className="flex items-center gap-2 shrink-0">
            <HardDrive className="w-4 h-4 text-[#42D9A0]" />
            <select
              aria-label="Storage Provider"
              disabled={switchingStorage}
              value={activeStorageProvider}
              onChange={(e) =>
                void handleSwitchStorageProvider(e.target.value as ProductionStorageProviderId)
              }
              className="min-h-[40px] px-2.5 rounded-xl bg-[#0B1512] border border-[#19352A] text-xs text-[#F4F8F5]"
            >
              {(storageProviders.length > 0
                ? storageProviders
                : [
                    {
                      id: 'local-fs' as ProductionStorageProviderId,
                      label: 'Local Project Storage',
                      available: true,
                      isDefault: true,
                      description: ''
                    },
                    {
                      id: 'android-cloud-stub' as ProductionStorageProviderId,
                      label: 'Android Personal Cloud (Not Configured)',
                      available: false,
                      isDefault: false,
                      description: ''
                    }
                  ]
              ).map((sp) => (
                <option key={sp.id} value={sp.id}>
                  {sp.label}
                  {!sp.available ? ' (Unavailable)' : ''}
                </option>
              ))}
            </select>
          </div>
        </div>

        {/* Sub-Tabs: Project Media | Starter Library | Pronunciation Lexicon | VoiceLab TTS | Subtitles */}
        <div className="grid grid-cols-2 sm:grid-cols-5 gap-1.5 bg-[#0B1512] p-1 rounded-xl border border-[#19352A]">
          <button
            type="button"
            onClick={() => setSubTab('library')}
            className={`min-h-[42px] px-2.5 rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer ${
              subTab === 'library'
                ? 'bg-[#19352A] text-[#42D9A0]'
                : 'text-[#A2B5AA] hover:text-[#F4F8F5]'
            }`}
          >
            <ImageIcon className="w-4 h-4 shrink-0" />
            <span className="truncate">Project Media ({allAssets.length})</span>
          </button>
          <button
            type="button"
            onClick={() => setSubTab('starter-library')}
            className={`min-h-[42px] px-2.5 rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer ${
              subTab === 'starter-library'
                ? 'bg-[#19352A] text-[#42D9A0]'
                : 'text-[#A2B5AA] hover:text-[#F4F8F5]'
            }`}
          >
            <Sparkles className="w-4 h-4 shrink-0" />
            <span className="truncate">Starter Library</span>
          </button>
          <button
            type="button"
            onClick={() => setSubTab('pronunciation-lexicon')}
            className={`min-h-[42px] px-2.5 rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer ${
              subTab === 'pronunciation-lexicon'
                ? 'bg-[#19352A] text-[#42D9A0]'
                : 'text-[#A2B5AA] hover:text-[#F4F8F5]'
            }`}
          >
            <BookOpen className="w-4 h-4 shrink-0" />
            <span className="truncate">Lexicon</span>
          </button>
          <button
            type="button"
            onClick={() => setSubTab('voicelab-tts')}
            className={`min-h-[42px] px-2.5 rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer ${
              subTab === 'voicelab-tts'
                ? 'bg-[#19352A] text-[#42D9A0]'
                : 'text-[#A2B5AA] hover:text-[#F4F8F5]'
            }`}
          >
            <Mic className="w-4 h-4 shrink-0" />
            <span className="truncate">VoiceLab TTS</span>
          </button>
          <button
            type="button"
            onClick={() => setSubTab('subtitles')}
            className={`min-h-[42px] px-2.5 rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer ${
              subTab === 'subtitles'
                ? 'bg-[#19352A] text-[#42D9A0]'
                : 'text-[#A2B5AA] hover:text-[#F4F8F5]'
            }`}
          >
            <Captions className="w-4 h-4 shrink-0" />
            <span className="truncate">Subtitles ({project.subtitles.items.length})</span>
          </button>
        </div>
      </div>

      {/* Duplicate SHA-256 Warning Banner */}
      {duplicateNotice && (
        <div className="bg-amber-950/50 border border-amber-700/60 rounded-xl px-4 py-3 text-xs text-amber-200 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 min-w-0">
            <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
            <span className="truncate">
              Duplicate content detected (SHA-256 matches existing asset{' '}
              <strong>&quot;{duplicateNotice.name}&quot;</strong>). Both assets remain valid and safely stored.
            </span>
          </div>
          <button
            type="button"
            onClick={() => setDuplicateNotice(null)}
            className="p-1.5 rounded hover:bg-amber-900/50 shrink-0 cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* TAB 1: MEDIA LIBRARY */}
      {subTab === 'library' && (
        <div className="space-y-4">
          {/* Upload Dropzone + Search + View Switcher */}
          <div
            onDragOver={(e) => {
              e.preventDefault();
              setIsDragOverUpload(true);
            }}
            onDragLeave={() => setIsDragOverUpload(false)}
            onDrop={(e) => {
              e.preventDefault();
              setIsDragOverUpload(false);
              const file = e.dataTransfer.files?.[0];
              if (file) void handleUploadAssetFile(file);
            }}
            className={`bg-[#12231D] border-2 border-dashed rounded-2xl p-4 transition-colors ${
              isDragOverUpload ? 'border-[#42D9A0] bg-[#19352A]/60' : 'border-[#19352A]'
            }`}
          >
            <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
              <div className="flex items-center gap-3">
                <button
                  type="button"
                  disabled={uploading}
                  onClick={() => uploadInputRef.current?.click()}
                  className="min-h-[44px] px-4 rounded-xl bg-[#16A36A] hover:bg-[#16A36A]/90 text-xs font-semibold text-[#F4F8F5] inline-flex items-center gap-2 whitespace-nowrap cursor-pointer disabled:opacity-50"
                >
                  {uploading ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <Upload className="w-4 h-4" />
                  )}
                  <span>
                    {uploading
                      ? `Uploading${uploadProgressPct !== null ? ` (${uploadProgressPct}%)` : '...'}`
                      : 'Upload Media Asset'}
                  </span>
                </button>
                <div className="text-xs text-[#A2B5AA] hidden sm:block">
                  Drag &amp; drop PNG, SVG, MP4, WEBM, WAV, MP3, WOFF2, TTF, SRT (max 50 MB)
                </div>
              </div>

              <div className="flex items-center gap-2 flex-1 md:max-w-sm">
                <div className="relative flex-1">
                  <Search className="w-3.5 h-3.5 text-[#A2B5AA] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="text"
                    aria-label="Search assets"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Search assets, voice, MIME..."
                    className="w-full min-h-[44px] pl-9 pr-3 rounded-xl bg-[#0B1512] border border-[#19352A] text-xs text-[#F4F8F5]"
                  />
                </div>
                <button
                  type="button"
                  onClick={() => setViewMode('grid')}
                  aria-label="Grid View"
                  className={`min-h-[44px] min-w-[44px] rounded-xl border flex items-center justify-center cursor-pointer ${
                    viewMode === 'grid'
                      ? 'bg-[#19352A] border-[#16A36A] text-[#42D9A0]'
                      : 'bg-[#0B1512] border-[#19352A] text-[#A2B5AA]'
                  }`}
                >
                  <LayoutGrid className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  onClick={() => setViewMode('list')}
                  aria-label="List View"
                  className={`min-h-[44px] min-w-[44px] rounded-xl border flex items-center justify-center cursor-pointer ${
                    viewMode === 'list'
                      ? 'bg-[#19352A] border-[#16A36A] text-[#42D9A0]'
                      : 'bg-[#0B1512] border-[#19352A] text-[#A2B5AA]'
                  }`}
                >
                  <List className="w-4 h-4" />
                </button>
              </div>
            </div>

            {/* Kind Filter Strip */}
            <div className="flex items-center gap-1.5 overflow-x-auto pt-3 mt-3 border-t border-[#19352A]">
              {KIND_TABS.map((tab) => {
                const active = kindFilter === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setKindFilter(tab.id)}
                    className={`min-h-[38px] px-3 rounded-lg text-xs font-medium whitespace-nowrap cursor-pointer transition-colors ${
                      active
                        ? 'bg-[#16A36A] text-[#F4F8F5]'
                        : 'bg-[#0B1512] border border-[#19352A] text-[#A2B5AA] hover:text-[#F4F8F5]'
                    }`}
                  >
                    {tab.label} ({countsByKind[tab.id]})
                  </button>
                );
              })}
            </div>
          </div>

          {/* Grid/List + Inspector Split */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
            {/* Asset Cards List/Grid */}
            <div className="lg:col-span-7 bg-[#12231D] border border-[#19352A] rounded-2xl p-3 sm:p-4">
              {filteredAssets.length === 0 ? (
                <div className="py-12 text-center space-y-2">
                  <ImageIcon className="w-8 h-8 text-[#42D9A0] mx-auto opacity-80" />
                  <div className="text-xs font-semibold text-[#F4F8F5]">
                    No assets match your current filter
                  </div>
                  <p className="text-[11px] text-[#A2B5AA]">
                    Upload images, SVGs, videos, audio, custom fonts, or import VoiceLab TTS voices.
                  </p>
                </div>
              ) : viewMode === 'grid' ? (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  {filteredAssets.map((asset) => {
                    const isSelected = selectedAssetId === asset.assetId;
                    const thumbUrl = assetDataMap[asset.assetId] || '';
                    return (
                      <div
                        key={asset.assetId}
                        draggable
                        onDragStart={(e) => {
                          e.dataTransfer.setData(
                            'application/x-voicelab-asset',
                            JSON.stringify(asset)
                          );
                          e.dataTransfer.effectAllowed = 'copy';
                        }}
                        onClick={() => {
                          setSelectedAssetId(asset.assetId);
                          setMobileInspectorOpen(true);
                        }}
                        className={`rounded-xl border p-2.5 space-y-2 cursor-pointer transition-colors ${
                          isSelected
                            ? 'bg-[#19352A]/80 border-[#42D9A0]'
                            : 'bg-[#0B1512] border-[#19352A] hover:border-[#16A36A]/60'
                        }`}
                      >
                        <div className="h-28 rounded-lg bg-[#060C0A] border border-[#19352A] overflow-hidden flex items-center justify-center relative">
                          {(asset.kind === 'image' || asset.kind === 'svg') && thumbUrl ? (
                            <img
                              src={thumbUrl}
                              alt={asset.name}
                              referrerPolicy="no-referrer"
                              className="w-full h-full object-contain"
                            />
                          ) : asset.kind === 'video' && thumbUrl ? (
                            <video
                              src={thumbUrl}
                              muted
                              playsInline
                              className="w-full h-full object-cover"
                            />
                          ) : (
                            <div className="flex flex-col items-center gap-1 text-[#42D9A0]">
                              {renderAssetKindIcon(asset.kind, 'w-7 h-7')}
                              <span className="text-[10px] font-mono uppercase text-[#A2B5AA]">
                                {asset.kind}
                              </span>
                            </div>
                          )}
                          <span className="absolute top-1.5 left-1.5 px-1.5 py-0.5 rounded bg-[#0B1512]/90 border border-[#19352A] text-[10px] font-mono uppercase text-[#42D9A0]">
                            {asset.kind}
                          </span>
                        </div>

                        <div className="space-y-1">
                          <div className="text-xs font-semibold text-[#F4F8F5] truncate">
                            {asset.name}
                          </div>
                          <div className="text-[11px] font-mono tabular-nums text-[#A2B5AA] flex items-center justify-between gap-2">
                            <span>{formatFileSize(asset.sizeBytes)}</span>
                            <span>
                              {asset.durationSec
                                ? formatDurationSeconds(asset.durationSec)
                                : asset.width && asset.height
                                ? `${asset.width}×${asset.height}`
                                : asset.sourceOrigin}
                            </span>
                          </div>
                        </div>

                        {(asset.kind === 'image' ||
                          asset.kind === 'svg' ||
                          asset.kind === 'video' ||
                          asset.kind === 'audio') && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              onAddAssetToCanvas(asset, false);
                            }}
                            className="w-full min-h-[38px] rounded-lg bg-[#12231D] hover:bg-[#19352A] border border-[#19352A] text-[11px] font-semibold text-[#42D9A0] inline-flex items-center justify-center gap-1 cursor-pointer"
                          >
                            <Plus className="w-3.5 h-3.5" />
                            <span>Add to Scene</span>
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="space-y-2">
                  {filteredAssets.map((asset) => {
                    const isSelected = selectedAssetId === asset.assetId;
                    return (
                      <div
                        key={asset.assetId}
                        draggable
                        onDragStart={(e) => {
                          e.dataTransfer.setData(
                            'application/x-voicelab-asset',
                            JSON.stringify(asset)
                          );
                          e.dataTransfer.effectAllowed = 'copy';
                        }}
                        onClick={() => {
                          setSelectedAssetId(asset.assetId);
                          setMobileInspectorOpen(true);
                        }}
                        className={`rounded-xl border p-2.5 flex items-center justify-between gap-3 cursor-pointer ${
                          isSelected
                            ? 'bg-[#19352A]/80 border-[#42D9A0]'
                            : 'bg-[#0B1512] border-[#19352A] hover:border-[#16A36A]/60'
                        }`}
                      >
                        <div className="flex items-center gap-2.5 min-w-0">
                          <div className="w-9 h-9 rounded-lg bg-[#12231D] border border-[#19352A] flex items-center justify-center shrink-0">
                            {renderAssetKindIcon(asset.kind)}
                          </div>
                          <div className="min-w-0">
                            <div className="text-xs font-semibold text-[#F4F8F5] truncate">
                              {asset.name}
                            </div>
                            <div className="text-[11px] font-mono tabular-nums text-[#A2B5AA] truncate">
                              {asset.kind.toUpperCase()} · {formatFileSize(asset.sizeBytes)}
                              {asset.durationSec
                                ? ` · ${formatDurationSeconds(asset.durationSec)}`
                                : ''}
                            </div>
                          </div>
                        </div>

                        {(asset.kind === 'image' ||
                          asset.kind === 'svg' ||
                          asset.kind === 'video' ||
                          asset.kind === 'audio') && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              onAddAssetToCanvas(asset, false);
                            }}
                            className="min-h-[40px] px-3 rounded-lg bg-[#12231D] hover:bg-[#19352A] border border-[#19352A] text-[11px] font-semibold text-[#42D9A0] shrink-0 cursor-pointer"
                          >
                            + Scene
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Desktop Inspector & Mobile Drawer Inspector */}
            <div
              className={`lg:col-span-5 ${
                mobileInspectorOpen && selectedAsset
                  ? 'fixed inset-0 z-50 bg-black/75 p-3 overflow-y-auto flex items-center justify-center lg:static lg:bg-transparent lg:p-0 lg:block'
                  : 'hidden lg:block'
              }`}
            >
              <div className="w-full max-w-lg lg:max-w-none">
                {selectedAsset ? (
                  renderAssetInspectorPanel(selectedAsset)
                ) : (
                  <div className="bg-[#12231D] border border-[#19352A] rounded-2xl p-6 text-center space-y-2">
                    <AudioWaveform className="w-7 h-7 text-[#42D9A0] mx-auto opacity-80" />
                    <div className="text-xs font-semibold text-[#F4F8F5]">
                      Select an asset to inspect
                    </div>
                    <p className="text-[11px] text-[#A2B5AA]">
                      Preview Images, SVGs, Videos, Audio waveforms, Custom Fonts, or Subtitle cues, rename/replace assets, or insert them into Scenes &amp; Timeline.
                    </p>
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* TAB 2: VOICELAB TTS INTEGRATION ADAPTER */}
      {subTab === 'voicelab-tts' && (
        <div className="bg-[#12231D] border border-[#19352A] rounded-2xl p-4 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="text-sm font-bold text-[#F4F8F5]">
                VoiceLab &amp; External Studio Generated Audio
              </h3>
              <p className="text-xs text-[#A2B5AA]">
                Caller-owned outputs from CosyVoice3, FOYSAL BANGLA, OpenVoice V2, XTTS-v2 &amp; External Voice Studio.
              </p>
            </div>

            <div className="flex items-center gap-2 flex-wrap">
              <select
                aria-label="Target Scene for VoiceLab Audio"
                value={voicelabTargetSceneId}
                onChange={(e) => setVoicelabTargetSceneId(e.target.value)}
                className="min-h-[40px] px-2.5 rounded-xl bg-[#0B1512] border border-[#19352A] text-xs text-[#F4F8F5]"
              >
                {project.scenes.map((sc, idx) => (
                  <option key={sc.sceneId} value={sc.sceneId}>
                    Target: Scene {idx + 1} ({sc.title})
                  </option>
                ))}
              </select>

              <button
                type="button"
                disabled={loadingVoicelab}
                onClick={() => void loadVoiceLabAudioList()}
                className="min-h-[40px] px-3 rounded-xl bg-[#0B1512] hover:bg-[#19352A] border border-[#19352A] text-xs font-semibold text-[#F4F8F5] inline-flex items-center gap-1.5 cursor-pointer"
              >
                <RefreshCw className={`w-3.5 h-3.5 text-[#42D9A0] ${loadingVoicelab ? 'animate-spin' : ''}`} />
                <span>Refresh</span>
              </button>
            </div>
          </div>

          {loadingVoicelab ? (
            <div className="py-10 flex items-center justify-center gap-2 text-xs text-[#A2B5AA]">
              <Loader2 className="w-4 h-4 animate-spin text-[#42D9A0]" />
              <span>Loading your generated VoiceLab audio...</span>
            </div>
          ) : voicelabItems.length === 0 ? (
            <div className="bg-[#0B1512] border border-[#19352A] rounded-xl p-6 text-center space-y-1.5">
              <Mic className="w-7 h-7 text-[#42D9A0] mx-auto opacity-80" />
              <div className="text-xs font-semibold text-[#F4F8F5]">
                No generated VoiceLab audio found for this session yet
              </div>
              <p className="text-[11px] text-[#A2B5AA]">
                Generate speech using CosyVoice3, FOYSAL BANGLA, or External Voice Studio in the main tabs, then return here to import it into your video project.
              </p>
            </div>
          ) : (
            <div className="space-y-2.5">
              {voicelabItems.map((item) => {
                const previewBlob = voicelabPreviewUrls[item.id];
                const isImporting = importingVoicelabId === item.id;
                return (
                  <div
                    key={`${item.sourceType}:${item.id}`}
                    className="bg-[#0B1512] border border-[#19352A] rounded-xl p-3 space-y-2.5"
                  >
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                      <div className="min-w-0">
                        <div className="text-xs font-bold text-[#F4F8F5] truncate">
                          {item.title}
                        </div>
                        <div className="text-[11px] font-mono tabular-nums text-[#A2B5AA] flex flex-wrap gap-x-2 mt-0.5">
                          <span className="text-[#42D9A0]">{item.voiceName}</span>
                          <span>· {item.engineLabel}</span>
                          {item.language && <span>· {item.language}</span>}
                          {item.durationSec ? (
                            <span>· {formatDurationSeconds(item.durationSec)}</span>
                          ) : null}
                          {item.sizeBytes ? <span>· {formatFileSize(item.sizeBytes)}</span> : null}
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-2 shrink-0">
                        {!previewBlob && (
                          <button
                            type="button"
                            disabled={loadingPreviewId === item.id}
                            onClick={() => void handleLoadVoicelabPreviewAudio(item)}
                            className="min-h-[40px] px-3 rounded-xl bg-[#12231D] hover:bg-[#19352A] border border-[#19352A] text-xs text-[#F4F8F5] cursor-pointer"
                          >
                            {loadingPreviewId === item.id ? 'Loading...' : 'Load Preview'}
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={isImporting}
                          onClick={() => void handleImportVoiceLabItem(item, false)}
                          className="min-h-[40px] px-3 rounded-xl bg-[#19352A] hover:bg-[#16A36A]/30 border border-[#16A36A]/50 text-xs font-semibold text-[#F4F8F5] cursor-pointer disabled:opacity-50"
                        >
                          {isImporting ? 'Importing...' : 'Import to Assets'}
                        </button>
                        <button
                          type="button"
                          disabled={isImporting}
                          onClick={() => void handleImportVoiceLabItem(item, true)}
                          className="min-h-[40px] px-3 rounded-xl bg-[#16A36A] hover:bg-[#16A36A]/90 text-xs font-semibold text-[#F4F8F5] cursor-pointer disabled:opacity-50"
                        >
                          Import &amp; Add to Timeline
                        </button>
                      </div>
                    </div>

                    {previewBlob && (
                      <audio src={previewBlob} controls className="w-full h-9" />
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* TAB 3: SUBTITLE & SRT INTEGRATION */}
      {subTab === 'subtitles' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
          <div className="lg:col-span-7 bg-[#12231D] border border-[#19352A] rounded-2xl p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-bold text-[#F4F8F5]">
                  Import SRT / VTT Subtitles
                </h3>
                <p className="text-xs text-[#A2B5AA]">
                  Supports Bengali, Hindi &amp; English Unicode cues synchronized to timeline timestamps.
                </p>
              </div>
              <button
                type="button"
                onClick={() => srtFileInputRef.current?.click()}
                className="min-h-[40px] px-3 rounded-xl bg-[#0B1512] hover:bg-[#19352A] border border-[#19352A] text-xs font-semibold text-[#F4F8F5] inline-flex items-center gap-1.5 cursor-pointer"
              >
                <Upload className="w-3.5 h-3.5 text-[#42D9A0]" />
                <span>Choose .srt / .vtt</span>
              </button>
            </div>

            <textarea
              rows={8}
              dir="auto"
              value={srtDraftText}
              onChange={(e) => setSrtDraftText(e.target.value)}
              placeholder={`1\n00:00:00,000 --> 00:00:02,500\nস্বাগতম AI Production Studio-তে\n\n2\n00:00:02,600 --> 00:00:05,000\nSubtitles automatically sync with Timeline & Text Layers`}
              className="w-full p-3 rounded-xl bg-[#0B1512] border border-[#19352A] font-mono text-xs text-[#F4F8F5]"
            />

            <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
              <div className="flex flex-wrap items-center gap-3 text-xs">
                <label className="flex items-center gap-2 text-[#F4F8F5] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={createSrtLayers}
                    onChange={(e) => setCreateSrtLayers(e.target.checked)}
                  />
                  <span>Also create discrete Text Layers in Scene</span>
                </label>

                {createSrtLayers && (
                  <select
                    aria-label="Scene for Subtitle Text Layers"
                    value={srtTargetSceneId}
                    onChange={(e) => setSrtTargetSceneId(e.target.value)}
                    className="min-h-[38px] px-2.5 rounded-lg bg-[#0B1512] border border-[#19352A] text-xs text-[#F4F8F5]"
                  >
                    {project.scenes.map((sc, idx) => (
                      <option key={sc.sceneId} value={sc.sceneId}>
                        Scene {idx + 1}: {sc.title}
                      </option>
                    ))}
                  </select>
                )}
              </div>

              <button
                type="button"
                disabled={importingSrt || !srtDraftText.trim()}
                onClick={() => void handleImportSrtSubtitles()}
                className="min-h-[44px] px-4 rounded-xl bg-[#16A36A] hover:bg-[#16A36A]/90 text-xs font-semibold text-[#F4F8F5] inline-flex items-center gap-2 cursor-pointer disabled:opacity-50"
              >
                {importingSrt ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <Check className="w-4 h-4" />
                )}
                <span>Import &amp; Sync Subtitles</span>
              </button>
            </div>
          </div>

          {/* Subtitle Styling & Active Cues Inspector */}
          <div className="lg:col-span-5 bg-[#12231D] border border-[#19352A] rounded-2xl p-4 space-y-3 text-xs">
            <div className="flex items-center justify-between">
              <div className="font-bold text-[#F4F8F5]">Subtitle Overlay Styling</div>
              <label className="flex items-center gap-2 cursor-pointer text-[#42D9A0]">
                <input
                  type="checkbox"
                  checked={project.subtitles.enabled}
                  onChange={(e) =>
                    onUpdateSubtitleConfig({
                      ...project.subtitles,
                      enabled: e.target.checked
                    })
                  }
                />
                <span>Enabled</span>
              </label>
            </div>

            <div className="grid grid-cols-2 gap-2.5">
              <div>
                <label className="block text-[11px] text-[#A2B5AA] mb-1">Position</label>
                <select
                  value={project.subtitles.position}
                  onChange={(e) =>
                    onUpdateSubtitleConfig({
                      ...project.subtitles,
                      position: e.target.value as ProductionSubtitleConfig['position']
                    })
                  }
                  className="w-full min-h-[40px] px-2.5 rounded-lg bg-[#0B1512] border border-[#19352A] text-[#F4F8F5]"
                >
                  <option value="bottom">Bottom</option>
                  <option value="center">Center</option>
                  <option value="top">Top</option>
                </select>
              </div>
              <div>
                <label className="block text-[11px] text-[#A2B5AA] mb-1">Font Size (px)</label>
                <input
                  type="number"
                  min={16}
                  max={120}
                  value={project.subtitles.fontSizePx}
                  onChange={(e) =>
                    onUpdateSubtitleConfig({
                      ...project.subtitles,
                      fontSizePx: Math.max(16, Number(e.target.value) || 36)
                    })
                  }
                  className="w-full min-h-[40px] px-2.5 rounded-lg bg-[#0B1512] border border-[#19352A] font-mono tabular-nums text-[#F4F8F5]"
                />
              </div>
              <div>
                <label className="block text-[11px] text-[#A2B5AA] mb-1">Font Family</label>
                <select
                  value={project.subtitles.fontFamily}
                  onChange={(e) =>
                    onUpdateSubtitleConfig({
                      ...project.subtitles,
                      fontFamily: e.target.value
                    })
                  }
                  className="w-full min-h-[40px] px-2.5 rounded-lg bg-[#0B1512] border border-[#19352A] text-[#F4F8F5]"
                >
                  <option value="Hind Siliguri">Hind Siliguri (Bengali)</option>
                  <option value="Noto Sans Bengali">Noto Sans Bengali</option>
                  <option value="Noto Sans Devanagari">Noto Sans Devanagari</option>
                  <option value="Plus Jakarta Sans">Plus Jakarta Sans</option>
                  {project.fonts
                    .filter((f) => f.source === 'custom')
                    .map((f) => (
                      <option key={f.id} value={f.family}>
                        {f.family} (Custom)
                      </option>
                    ))}
                </select>
              </div>
              <div>
                <label className="block text-[11px] text-[#A2B5AA] mb-1">Text Color</label>
                <input
                  type="color"
                  value={project.subtitles.primaryColor}
                  onChange={(e) =>
                    onUpdateSubtitleConfig({
                      ...project.subtitles,
                      primaryColor: e.target.value
                    })
                  }
                  className="w-full h-[40px] rounded-lg bg-[#0B1512] border border-[#19352A] cursor-pointer"
                />
              </div>
            </div>

            <div className="pt-2 border-t border-[#19352A] space-y-1.5 max-h-52 overflow-y-auto">
              <div className="text-[11px] font-semibold text-[#A2B5AA]">
                Active Subtitle Cues ({project.subtitles.items.length})
              </div>
              {project.subtitles.items.length === 0 ? (
                <div className="text-[11px] text-[#A2B5AA] py-3">
                  No subtitle cues imported yet.
                </div>
              ) : (
                project.subtitles.items.map((cue) => (
                  <div
                    key={cue.id}
                    className="p-2 rounded-lg bg-[#0B1512] border border-[#19352A] flex items-start justify-between gap-2"
                  >
                    <span dir="auto" className="text-[#F4F8F5] break-words">
                      {cue.text}
                    </span>
                    <span className="text-[10px] font-mono tabular-nums text-[#42D9A0] shrink-0">
                      {(cue.startTimeMs / 1000).toFixed(1)}s–{(cue.endTimeMs / 1000).toFixed(1)}s
                    </span>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}
      {subTab === 'starter-library' && (
        <SharedStarterLibraryPanel
          project={project}
          onProjectUpdated={(nextProj) => onProjectUpdated(nextProj)}
          onNotify={onNotify}
        />
      )}

      {subTab === 'pronunciation-lexicon' && (
        <PronunciationLexiconPanel onNotify={onNotify} />
      )}
    </div>
  );
};
