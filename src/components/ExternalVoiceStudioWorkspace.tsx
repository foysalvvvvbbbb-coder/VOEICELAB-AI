import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Captions,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  ClipboardPaste,
  Copy,
  Download,
  Eye,
  EyeOff,
  FileAudio,
  KeyRound,
  Layers,
  Loader2,
  Lock,
  Mic2,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Shield,
  Sliders,
  Square,
  Trash2,
  Upload,
  Volume2,
  Zap
} from 'lucide-react';
import { useFirebaseAuth } from '../contexts/FirebaseAuthContext';
import type {
  ExternalApiKeySummary,
  ExternalCredentialScope,
  ExternalKeySelectionStrategy,
  ExternalPoolExecutionMeta,
  ExternalProviderDescriptor,
  ExternalProviderId,
  ExternalProviderModelDescriptor,
  ExternalProviderPoolConfig,
  ExternalSrtGenerationResult,
  ExternalTtsGenerationRecord,
  ExternalUsageSummaryPayload,
  ExternalVoiceItem
} from '../types/externalStudio';
import type { SrtSegment } from '../types/voicelab';
import {
  buildAuthenticatedMediaUrl,
  downloadAuthenticatedAudioBlob,
  fetchApiJson
} from '../utils/apiClient';
import {
  formatSegmentsToPlainText,
  formatSegmentsToSrtString,
  formatSegmentsToVttString
} from '../utils/voiceToSrt';

type StudioTab = 'tts' | 'voices' | 'cloning' | 'srt' | 'keys' | 'usage';

const LANGUAGE_OPTIONS = [
  { code: 'auto', label: 'Auto-Detect' },
  { code: 'bn', label: 'Bengali (বাংলা)' },
  { code: 'bn-BD', label: 'Bengali (Bangladesh)' },
  { code: 'hi', label: 'Hindi (हिन्दी)' },
  { code: 'en', label: 'English' },
  { code: 'ar', label: 'Arabic (العربية)' },
  { code: 'ur', label: 'Urdu (اردو)' },
  { code: 'es', label: 'Spanish' },
  { code: 'fr', label: 'French' }
];

const WORKFLOW_STEPS: Array<{ step: number; label: string; tab: StudioTab }> = [
  { step: 1, label: 'Provider', tab: 'tts' },
  { step: 2, label: 'API Key', tab: 'keys' },
  { step: 3, label: 'Voice', tab: 'voices' },
  { step: 4, label: 'Text & Params', tab: 'tts' },
  { step: 5, label: 'Audio Output', tab: 'tts' },
  { step: 6, label: 'Generate SRT', tab: 'srt' },
  { step: 7, label: 'Edit Subtitles', tab: 'srt' },
  { step: 8, label: 'Download', tab: 'srt' }
];

function formatDuration(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '0.0s';
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const mins = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return `${mins}m ${String(rem).padStart(2, '0')}s`;
}

function formatShortTimestamp(iso?: string | null): string {
  if (!iso) return 'Never';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'Never';
  return d.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  });
}

function getKeyHealthBadgeInfo(k: ExternalApiKeySummary): {
  label: string;
  badgeClass: string;
} {
  if (k.isRevoked || k.healthState === 'revoked') {
    return { label: 'Revoked', badgeClass: 'bg-red-950/60 text-red-300 border-red-800/50' };
  }
  if (!k.isActive || k.healthState === 'disabled') {
    return { label: 'Disabled', badgeClass: 'bg-zinc-900 text-[#A2B5AA] border-[#19352A]' };
  }
  switch (k.healthState) {
    case 'quota_exhausted':
      return {
        label: 'Quota Exhausted',
        badgeClass: 'bg-amber-950/60 text-amber-300 border-amber-700/50'
      };
    case 'rate_limited':
      return {
        label: 'Rate Limited',
        badgeClass: 'bg-amber-950/50 text-amber-200 border-amber-700/40'
      };
    case 'invalid':
      return { label: 'Invalid Key', badgeClass: 'bg-red-950/60 text-red-300 border-red-800/50' };
    case 'restricted':
      return { label: 'Restricted', badgeClass: 'bg-red-950/60 text-red-300 border-red-800/50' };
    default:
      return {
        label: k.lastTestOk === false ? 'Unverified' : 'Healthy',
        badgeClass:
          k.lastTestOk === false
            ? 'bg-amber-950/40 text-amber-200 border-amber-700/40'
            : 'bg-[#19352A] text-[#42D9A0] border-[#16A36A]/50'
      };
  }
}

function pickDefaultVoiceForProvider(
  providerId: ExternalProviderId,
  voiceList: ExternalVoiceItem[]
): string {
  if (voiceList.length === 0) return '';
  if (providerId === 'elevenlabs') {
    const matchers: RegExp[] = [
      /bunty.*punch|punch.*bunty|বান্টি.*পাঞ্চ/i,
      /\bbunty\b|bunty|বান্টি/i,
      /\bpunch\b|punch|পাঞ্চ/i,
      /subhajit|subhojit|shubhajit|shubhojit|shuvojeet|subhajeet|শুভজিৎ|শুভজিত/i
    ];
    for (const rx of matchers) {
      const byName = voiceList.find((v) => rx.test(v.name));
      if (byName) return byName.voiceId;
    }
    for (const rx of matchers) {
      const byMeta = voiceList.find((v) =>
        rx.test(`${v.description || ''} ${Object.values(v.labels || {}).join(' ')}`)
      );
      if (byMeta) return byMeta.voiceId;
    }
    const bengaliVoice = voiceList.find((v) =>
      /\bbn\b|bengali|bangla|বাংলা/i.test(
        `${v.languageCode} ${v.languageLabel} ${v.description || ''}`
      )
    );
    if (bengaliVoice) return bengaliVoice.voiceId;
  }
  return voiceList[0]?.voiceId || '';
}

export const ExternalVoiceStudioWorkspace: React.FC = () => {
  const { user, isOwner } = useFirebaseAuth();

  // Catalog & Auth State
  const [providers, setProviders] = useState<ExternalProviderDescriptor[]>([]);
  const [keys, setKeys] = useState<ExternalApiKeySummary[]>([]);
  const [poolConfigs, setPoolConfigs] = useState<Record<string, ExternalProviderPoolConfig>>({});
  const [loadingCatalog, setLoadingCatalog] = useState(true);
  const [catalogError, setCatalogError] = useState<string | null>(null);

  // Active Navigation
  const [activeProviderId, setActiveProviderId] = useState<ExternalProviderId>('elevenlabs');
  const [activeTab, setActiveTab] = useState<StudioTab>('tts');
  const [selectedKeyId, setSelectedKeyId] = useState<string>('auto');

  // Voice Library & Models
  const [voices, setVoices] = useState<ExternalVoiceItem[]>([]);
  const [liveModels, setLiveModels] = useState<ExternalProviderModelDescriptor[]>([]);
  const [voicesLoading, setVoicesLoading] = useState(false);
  const [voicesError, setVoicesError] = useState<string | null>(null);
  const [voiceSearch, setVoiceSearch] = useState('');
  const [voiceCategoryFilter, setVoiceCategoryFilter] = useState<'all' | 'cloned' | 'premade'>('all');
  const [previewPlayingVoiceId, setPreviewPlayingVoiceId] = useState<string | null>(null);
  const previewAudioRef = useRef<HTMLAudioElement | null>(null);

  // TTS Form & Parameters
  const [selectedVoiceId, setSelectedVoiceId] = useState<string>('');
  const userManuallyPickedVoiceRef = useRef<boolean>(false);
  const [selectedModelId, setSelectedModelId] = useState<string>('');
  const [languageCode, setLanguageCode] = useState<string>('bn');
  const [ttsText, setTtsText] = useState<string>(
    'নমস্কার! ভয়েসল্যাব এক্সটার্নাল স্টুডিও থেকে আপনার নির্বাচিত প্রোভাইডারের মাধ্যমে প্রাকৃতিক বাংলা কণ্ঠে কথা বলছি।'
  );
  const [stability, setStability] = useState<number>(0.5);
  const [similarityBoost, setSimilarityBoost] = useState<number>(0.75);
  const [styleValue, setStyleValue] = useState<number>(0.0);
  const [useSpeakerBoost, setUseSpeakerBoost] = useState<boolean>(true);
  const [speedValue, setSpeedValue] = useState<number>(1.0);
  const [pitchValue, setPitchValue] = useState<number>(0);
  const [instructionsText, setInstructionsText] = useState<string>('');
  const [voiceStyleTag, setVoiceStyleTag] = useState<string>('');
  const [emotionTag, setEmotionTag] = useState<string>('');

  // TTS Output
  const [isGeneratingTts, setIsGeneratingTts] = useState(false);
  const [ttsError, setTtsError] = useState<string | null>(null);
  const [latestGeneration, setLatestGeneration] = useState<ExternalTtsGenerationRecord | null>(null);
  const [lastPoolExecution, setLastPoolExecution] = useState<ExternalPoolExecutionMeta | null>(null);

  // Voice Cloning Form
  const [cloneName, setCloneName] = useState('');
  const [cloneDescription, setCloneDescription] = useState('');
  const [cloneLanguage, setCloneLanguage] = useState('bn');
  const [cloneFile, setCloneFile] = useState<File | null>(null);
  const [cloneConsent, setCloneConsent] = useState(false);
  const [isCloning, setIsCloning] = useState(false);
  const [cloneError, setCloneError] = useState<string | null>(null);
  const [cloneSuccessMsg, setCloneSuccessMsg] = useState<string | null>(null);
  const [deletingVoiceId, setDeletingVoiceId] = useState<string | null>(null);

  // Audio-to-SRT & Editor State
  const [srtSourceMode, setSrtSourceMode] = useState<'generated' | 'upload'>('generated');
  const [srtUploadFile, setSrtUploadFile] = useState<File | null>(null);
  const [srtLanguage, setSrtLanguage] = useState<string>('auto');
  const [srtPreference, setSrtPreference] = useState<'auto' | 'native' | 'voicelab'>('auto');
  const [isGeneratingSrt, setIsGeneratingSrt] = useState(false);
  const [srtError, setSrtError] = useState<string | null>(null);
  const [srtResult, setSrtResult] = useState<ExternalSrtGenerationResult | null>(null);
  const [editableSegments, setEditableSegments] = useState<SrtSegment[]>([]);
  const [copiedSrt, setCopiedSrt] = useState(false);

  // API Key Creation & Pool Management State
  const [newKeyScope, setNewKeyScope] = useState<ExternalCredentialScope>('personal');
  const [newKeyLabel, setNewKeyLabel] = useState('');
  const [newKeyPriority, setNewKeyPriority] = useState('');
  const [newKeyCreds, setNewKeyCreds] = useState<Record<string, string>>({});
  const [newKeyAllowCloning, setNewKeyAllowCloning] = useState(false);
  const [newKeyAllowStt, setNewKeyAllowStt] = useState(true);
  const [newKeyDailyChars, setNewKeyDailyChars] = useState('50000');
  const [newKeyMonthlyChars, setNewKeyMonthlyChars] = useState('300000');
  const [newKeyDailyReqs, setNewKeyDailyReqs] = useState('100');
  const [newKeyAllowedEmails, setNewKeyAllowedEmails] = useState('');
  const [newKeyCustomDailyChars, setNewKeyCustomDailyChars] = useState('0');
  const [newKeyCustomMonthlyChars, setNewKeyCustomMonthlyChars] = useState('0');
  const [newKeyCustomDailyReqs, setNewKeyCustomDailyReqs] = useState('0');
  const [revealedCredFields, setRevealedCredFields] = useState<Record<string, boolean>>({});
  const credInputRefs = useRef<Record<string, HTMLInputElement | null>>({});
  const [isSavingKey, setIsSavingKey] = useState(false);
  const [keyActionMsg, setKeyActionMsg] = useState<string | null>(null);
  const [keyActionErr, setKeyActionErr] = useState<string | null>(null);
  const [testingKeyId, setTestingKeyId] = useState<string | null>(null);
  const [editingKeyId, setEditingKeyId] = useState<string | null>(null);
  const [editKeyLabel, setEditKeyLabel] = useState('');
  const [editKeyPriority, setEditKeyPriority] = useState('1');
  const [editKeyDailyChars, setEditKeyDailyChars] = useState('0');
  const [editKeyMonthlyChars, setEditKeyMonthlyChars] = useState('0');
  const [editKeyDailyReqs, setEditKeyDailyReqs] = useState('0');
  const [expandedErrorKeyId, setExpandedErrorKeyId] = useState<string | null>(null);
  const [isSavingPoolConfig, setIsSavingPoolConfig] = useState(false);

  // History & Usage
  const [history, setHistory] = useState<ExternalTtsGenerationRecord[]>([]);
  const [usageSummary, setUsageSummary] = useState<ExternalUsageSummaryPayload | null>(null);
  const [loadingUsage, setLoadingUsage] = useState(false);

  const loadCatalogAndKeys = useCallback(async () => {
    setLoadingCatalog(true);
    setCatalogError(null);
    try {
      const data = await fetchApiJson<{
        providers: ExternalProviderDescriptor[];
        keys: ExternalApiKeySummary[];
        poolConfigs?: Record<string, ExternalProviderPoolConfig>;
      }>('/api/external-studio/providers');
      setProviders(Array.isArray(data.providers) ? data.providers : []);
      setKeys(Array.isArray(data.keys) ? data.keys : []);
      if (data.poolConfigs) {
        setPoolConfigs(data.poolConfigs);
      }
    } catch (err: any) {
      setCatalogError(err?.message || 'Unable to load External Voice Studio catalog.');
    } finally {
      setLoadingCatalog(false);
    }
  }, []);

  const loadHistoryAndUsage = useCallback(async () => {
    setLoadingUsage(true);
    try {
      const [histRes, usageRes] = await Promise.all([
        fetchApiJson<{ history: ExternalTtsGenerationRecord[] }>('/api/external-studio/history'),
        fetchApiJson<ExternalUsageSummaryPayload>('/api/external-studio/usage')
      ]);
      setHistory(Array.isArray(histRes.history) ? histRes.history : []);
      setUsageSummary(usageRes);
    } catch {
      // Keep silent if session not yet active
    } finally {
      setLoadingUsage(false);
    }
  }, []);

  useEffect(() => {
    void loadCatalogAndKeys();
    void loadHistoryAndUsage();
  }, [loadCatalogAndKeys, loadHistoryAndUsage, user?.uid]);

  const activeProvider = useMemo(
    () => providers.find((p) => p.id === activeProviderId) || providers[0] || null,
    [providers, activeProviderId]
  );

  const activePoolConfig = useMemo<ExternalProviderPoolConfig>(() => {
    return (
      poolConfigs[activeProviderId] || {
        providerId: activeProviderId,
        strategy: 'priority',
        autoFailoverEnabled: true,
        updatedAt: ''
      }
    );
  }, [poolConfigs, activeProviderId]);

  const providerKeys = useMemo(
    () => keys.filter((k) => k.providerId === activeProviderId),
    [keys, activeProviderId]
  );

  const activeKey = useMemo(() => {
    const validKeys = providerKeys.filter((k) => k.isActive && !k.isRevoked);
    if (selectedKeyId && selectedKeyId !== 'auto') {
      const explicit = validKeys.find((k) => k.keyId === selectedKeyId);
      if (explicit) return explicit;
    }
    const healthyKeys = validKeys.filter(
      (k) => k.healthState === 'healthy' || k.healthState === 'rate_limited'
    );
    const pool = healthyKeys.length > 0 ? healthyKeys : validKeys;
    return pool[0] || null;
  }, [providerKeys, selectedKeyId]);

  const effectiveModels = useMemo(() => {
    if (liveModels.length > 0) return liveModels;
    return activeProvider?.defaultModels || [];
  }, [liveModels, activeProvider]);

  const selectedModel = useMemo(
    () => effectiveModels.find((m) => m.modelId === selectedModelId) || effectiveModels[0] || null,
    [effectiveModels, selectedModelId]
  );

  const selectedVoice = useMemo(
    () => voices.find((v) => v.voiceId === selectedVoiceId) || null,
    [voices, selectedVoiceId]
  );

  // Sync defaults when provider changes
  useEffect(() => {
    if (!activeProvider) return;
    userManuallyPickedVoiceRef.current = false;
    setSelectedModelId(activeProvider.defaultModels[0]?.modelId || '');
    if (activeProvider.id === 'elevenlabs') {
      setLanguageCode('bn');
    }
    setSelectedKeyId('auto');
    setVoices([]);
    setLiveModels([]);
    setSelectedVoiceId('');
    setVoicesError(null);
    setTtsError(null);
    setCloneError(null);
    setCloneSuccessMsg(null);
    setNewKeyCreds({});
    setEditingKeyId(null);
    setExpandedErrorKeyId(null);
    if (activeTab === 'cloning' && !activeProvider.supportsVoiceCloning) {
      setActiveTab('tts');
    }
  }, [activeProviderId, activeProvider?.id]);

  const fetchVoicesForActiveProvider = useCallback(
    async (forceRefresh = false) => {
      if (!activeProvider || !activeKey) {
        setVoices([]);
        return;
      }
      setVoicesLoading(true);
      setVoicesError(null);
      try {
        const qs = new URLSearchParams({ keyId: selectedKeyId || 'auto' });
        if (forceRefresh) qs.set('refresh', '1');
        const res = await fetchApiJson<{
          voices: ExternalVoiceItem[];
          models?: ExternalProviderModelDescriptor[];
        }>(`/api/external-studio/${encodeURIComponent(activeProvider.id)}/voices?${qs.toString()}`);

        const fetchedVoices = Array.isArray(res.voices) ? res.voices : [];
        setVoices(fetchedVoices);
        if (Array.isArray(res.models) && res.models.length > 0) {
          setLiveModels(res.models);
          setSelectedModelId((prev) => {
            if (prev && res.models!.some((m) => m.modelId === prev)) return prev;
            if (activeProvider.id === 'elevenlabs') {
              const preferredModel =
                res.models!.find((m) => m.modelId === 'eleven_multilingual_v2') ||
                res.models!.find((m) => m.supportsBengali);
              if (preferredModel) return preferredModel.modelId;
            }
            return res.models![0].modelId;
          });
        }
        setSelectedVoiceId((prev) => {
          if (
            userManuallyPickedVoiceRef.current &&
            prev &&
            fetchedVoices.some((v) => v.voiceId === prev)
          ) {
            return prev;
          }
          return pickDefaultVoiceForProvider(activeProvider.id, fetchedVoices);
        });
      } catch (err: any) {
        setVoicesError(err?.message || `Failed to load voices from ${activeProvider.name}.`);
      } finally {
        setVoicesLoading(false);
      }
    },
    [activeProvider, activeKey, selectedKeyId]
  );

  useEffect(() => {
    userManuallyPickedVoiceRef.current = false;
    if (activeKey) {
      void fetchVoicesForActiveProvider(false);
    } else {
      setVoices([]);
      setSelectedVoiceId('');
    }
  }, [activeKey?.keyId, activeProviderId, fetchVoicesForActiveProvider]);

  const filteredVoices = useMemo(() => {
    const q = voiceSearch.trim().toLowerCase();
    return voices.filter((v) => {
      if (voiceCategoryFilter === 'cloned' && !v.isCustomClone) return false;
      if (voiceCategoryFilter === 'premade' && v.isCustomClone) return false;
      if (!q) return true;
      return (
        v.name.toLowerCase().includes(q) ||
        v.voiceId.toLowerCase().includes(q) ||
        v.description.toLowerCase().includes(q) ||
        v.languageLabel.toLowerCase().includes(q)
      );
    });
  }, [voices, voiceSearch, voiceCategoryFilter]);

  // Determine current guided workflow step (1..8)
  const currentWorkflowStep = useMemo(() => {
    if (!activeKey) return 2;
    if (!selectedVoiceId) return 3;
    if (srtResult && editableSegments.length > 0) return 7;
    if (latestGeneration) return 5;
    return 4;
  }, [activeKey, selectedVoiceId, latestGeneration, srtResult, editableSegments.length]);

  const handlePreviewVoice = async (voice: ExternalVoiceItem) => {
    if (!activeKey || !activeProvider) return;
    if (previewPlayingVoiceId === voice.voiceId && previewAudioRef.current) {
      previewAudioRef.current.pause();
      previewAudioRef.current = null;
      setPreviewPlayingVoiceId(null);
      return;
    }

    if (previewAudioRef.current) {
      previewAudioRef.current.pause();
      previewAudioRef.current = null;
    }

    setPreviewPlayingVoiceId(voice.voiceId);
    try {
      const url = buildAuthenticatedMediaUrl(
        `/api/external-studio/${encodeURIComponent(activeProvider.id)}/voices/${encodeURIComponent(
          voice.voiceId
        )}/preview?keyId=${encodeURIComponent(selectedKeyId || activeKey.keyId)}`
      );
      const audio = new Audio(url);
      previewAudioRef.current = audio;
      audio.onended = () => {
        setPreviewPlayingVoiceId(null);
        previewAudioRef.current = null;
      };
      audio.onerror = () => {
        setPreviewPlayingVoiceId(null);
        previewAudioRef.current = null;
      };
      await audio.play();
    } catch {
      setPreviewPlayingVoiceId(null);
    }
  };

  const handleGenerateTts = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeProvider || !activeKey) {
      setTtsError('Configure and select an active API key first.');
      return;
    }
    if (!selectedVoiceId) {
      setTtsError('Select a voice from the Voice Library before generating speech.');
      return;
    }
    const cleanText = ttsText.trim();
    if (!cleanText) {
      setTtsError('Enter text to synthesize.');
      return;
    }

    setIsGeneratingTts(true);
    setTtsError(null);
    setLastPoolExecution(null);
    try {
      const p = selectedModel?.parameters;
      const clientRequestId = `req_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
      const payload: Record<string, any> = {
        keyId: selectedKeyId || 'auto',
        clientRequestId,
        voiceId: selectedVoiceId,
        voiceName: selectedVoice?.name || selectedVoiceId,
        modelId: selectedModel?.modelId || activeProvider.defaultModels[0]?.modelId,
        text: cleanText,
        languageCode
      };
      if (p?.stability) payload.stability = stability;
      if (p?.similarityBoost) payload.similarityBoost = similarityBoost;
      if (p?.style) payload.style = styleValue;
      if (p?.useSpeakerBoost) payload.useSpeakerBoost = useSpeakerBoost;
      if (p?.speed) payload.speed = speedValue;
      if (p?.pitch) payload.pitch = pitchValue;
      if (p?.instructions && instructionsText.trim()) payload.instructions = instructionsText.trim();
      if (p?.voiceStyleTag && voiceStyleTag.trim()) payload.voiceStyleTag = voiceStyleTag.trim();
      if (p?.emotion && emotionTag.trim()) payload.emotion = emotionTag.trim();

      const res = await fetchApiJson<{
        generation: ExternalTtsGenerationRecord;
        poolExecution?: ExternalPoolExecutionMeta;
      }>(
        `/api/external-studio/${encodeURIComponent(activeProvider.id)}/tts`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        }
      );

      setLatestGeneration(res.generation);
      setLastPoolExecution(res.poolExecution || null);
      setSrtSourceMode('generated');
      await Promise.all([loadHistoryAndUsage(), loadCatalogAndKeys()]);
    } catch (err: any) {
      setTtsError(err?.message || 'Speech synthesis failed.');
      await loadCatalogAndKeys();
    } finally {
      setIsGeneratingTts(false);
    }
  };

  const handleGenerateSrtFromTarget = async (
    targetGen?: ExternalTtsGenerationRecord | null,
    useUploadedFile = false
  ) => {
    const providerToUse = targetGen?.providerId || activeProviderId;
    setIsGeneratingSrt(true);
    setSrtError(null);
    try {
      let res: { srtResult: ExternalSrtGenerationResult };
      if (useUploadedFile) {
        if (!srtUploadFile) {
          throw new Error('Select an audio file to transcribe into SRT subtitles.');
        }
        const fd = new FormData();
        fd.append('audio', srtUploadFile);
        fd.append('languageCode', srtLanguage);
        fd.append('sttPreference', srtPreference);
        if (activeKey?.keyId) fd.append('keyId', activeKey.keyId);
        res = await fetchApiJson<{ srtResult: ExternalSrtGenerationResult }>(
          `/api/external-studio/${encodeURIComponent(providerToUse)}/srt`,
          { method: 'POST', body: fd }
        );
      } else {
        const gen = targetGen || latestGeneration;
        if (!gen) {
          throw new Error('Generate speech first or upload an audio file for SRT creation.');
        }
        res = await fetchApiJson<{ srtResult: ExternalSrtGenerationResult }>(
          `/api/external-studio/${encodeURIComponent(gen.providerId)}/srt`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              generationId: gen.generationId,
              keyId: gen.keyId,
              languageCode: srtLanguage === 'auto' ? gen.languageCode || 'auto' : srtLanguage,
              sttPreference: srtPreference
            })
          }
        );
      }

      setSrtResult(res.srtResult);
      setEditableSegments(res.srtResult.segments || []);
      setActiveTab('srt');
      await loadHistoryAndUsage();
    } catch (err: any) {
      setSrtError(err?.message || 'SRT generation failed.');
    } finally {
      setIsGeneratingSrt(false);
    }
  };

  const handleCloneVoice = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeProvider || !activeKey) {
      setCloneError('Configure an active API key first.');
      return;
    }
    if (!cloneFile) {
      setCloneError('Upload a clear reference audio clip (10–60 seconds recommended).');
      return;
    }
    if (!cloneName.trim()) {
      setCloneError('Enter a name for the cloned voice.');
      return;
    }
    if (!cloneConsent) {
      setCloneError('Confirm explicit speaker consent before cloning.');
      return;
    }

    setIsCloning(true);
    setCloneError(null);
    setCloneSuccessMsg(null);
    try {
      const fd = new FormData();
      fd.append('keyId', activeKey.keyId);
      fd.append('name', cloneName.trim());
      fd.append('description', cloneDescription.trim());
      fd.append('languageCode', cloneLanguage);
      fd.append('consentConfirmed', 'true');
      fd.append('referenceAudio', cloneFile);

      const res = await fetchApiJson<{ voice: ExternalVoiceItem }>(
        `/api/external-studio/${encodeURIComponent(activeProvider.id)}/clone`,
        { method: 'POST', body: fd }
      );

      setCloneSuccessMsg(`Cloned voice "${res.voice.name}" created on ${activeProvider.name}.`);
      setCloneName('');
      setCloneDescription('');
      setCloneFile(null);
      setCloneConsent(false);
      setSelectedVoiceId(res.voice.voiceId);
      await fetchVoicesForActiveProvider(true);
      await loadHistoryAndUsage();
    } catch (err: any) {
      setCloneError(err?.message || 'Voice cloning failed.');
    } finally {
      setIsCloning(false);
    }
  };

  const handleDeleteClonedVoice = async (voice: ExternalVoiceItem) => {
    if (!activeProvider || !activeKey) return;
    setDeletingVoiceId(voice.voiceId);
    setVoicesError(null);
    try {
      await fetchApiJson(
        `/api/external-studio/${encodeURIComponent(activeProvider.id)}/voices/${encodeURIComponent(
          voice.voiceId
        )}?keyId=${encodeURIComponent(activeKey.keyId)}`,
        { method: 'DELETE' }
      );
      if (selectedVoiceId === voice.voiceId) {
        setSelectedVoiceId('');
      }
      await fetchVoicesForActiveProvider(true);
    } catch (err: any) {
      setVoicesError(err?.message || 'Failed to delete cloned voice.');
    } finally {
      setDeletingVoiceId(null);
    }
  };

  const handlePasteCredentialField = async (fieldKey: string) => {
    setKeyActionErr(null);
    setKeyActionMsg(null);
    try {
      if (navigator.clipboard && typeof navigator.clipboard.readText === 'function') {
        const clipText = await navigator.clipboard.readText();
        const cleaned = clipText.trim();
        if (cleaned) {
          setNewKeyCreds((prev) => ({ ...prev, [fieldKey]: cleaned }));
          setKeyActionMsg('Clipboard থেকে Key পেস্ট করা হয়েছে। এখন Save & Test Connection চাপুন।');
          return;
        }
        setKeyActionErr('আপনার Clipboard খালি আছে। আগে Key-টি Copy করে আবার Paste চাপুন।');
        return;
      }
    } catch {
      // Browser/iframe denied direct clipboard read -> switch field to plain text and focus
    }
    setRevealedCredFields((prev) => ({ ...prev, [fieldKey]: true }));
    setTimeout(() => {
      const el = credInputRefs.current[fieldKey];
      el?.focus();
      el?.select();
    }, 30);
    setKeyActionMsg(
      'ব্রাউজার অটো-পেস্ট ব্লক করেছে। এখন বক্সটি ভিজিবল মোডে আছে — বক্সে ট্যাপ করে ধরে রেখে Paste করুন বা Ctrl+V / Cmd+V চাপুন, অথবা .txt/.json ফাইল লোড করুন।'
    );
  };

  const handleLoadCredentialFile = async (fieldKey: string, file: File | null) => {
    if (!file) return;
    setKeyActionErr(null);
    try {
      const content = (await file.text()).trim();
      if (!content) {
        setKeyActionErr('সিলেক্ট করা ফাইলটি খালি।');
        return;
      }
      setNewKeyCreds((prev) => ({ ...prev, [fieldKey]: content }));
      setKeyActionMsg(`${file.name} থেকে Credential লোড হয়েছে।`);
    } catch {
      setKeyActionErr('ফাইলটি পড়া যায়নি।');
    }
  };

  const handleSaveApiKey = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeProvider) return;
    setIsSavingKey(true);
    setKeyActionMsg(null);
    setKeyActionErr(null);

    try {
      const credentialsPayload: Record<string, string> = {};
      for (const f of activeProvider.credentialFields) {
        const val = (newKeyCreds[f.key] || '').trim();
        if (val) credentialsPayload[f.key] = val;
      }

      const payload: Record<string, any> = {
        providerId: activeProvider.id,
        scope: isOwner ? newKeyScope : 'personal',
        label: newKeyLabel.trim() || `${activeProvider.name} (${newKeyScope})`,
        priority: Number(newKeyPriority) >= 1 ? Math.round(Number(newKeyPriority)) : undefined,
        credentials: credentialsPayload,
        permissions: {
          allowTts: true,
          allowVoiceList: true,
          allowVoiceCloning:
            activeProvider.supportsVoiceCloning &&
            (newKeyScope === 'personal' ? true : newKeyAllowCloning),
          allowNativeStt: activeProvider.supportsNativeStt && newKeyAllowStt
        },
        customLimits: {
          dailyCharLimit: Math.max(0, Number(newKeyCustomDailyChars) || 0),
          monthlyCharLimit: Math.max(0, Number(newKeyCustomMonthlyChars) || 0),
          dailyRequestLimit: Math.max(0, Number(newKeyCustomDailyReqs) || 0)
        }
      };

      if (isOwner && newKeyScope === 'shared') {
        payload.sharedLimits = {
          perUserDailyCharLimit: Math.max(0, Number(newKeyDailyChars) || 0),
          perUserMonthlyCharLimit: Math.max(0, Number(newKeyMonthlyChars) || 0),
          perUserDailyRequestLimit: Math.max(0, Number(newKeyDailyReqs) || 0),
          allowedUserEmails: newKeyAllowedEmails
            .split(',')
            .map((s) => s.trim().toLowerCase())
            .filter(Boolean)
        };
      }

      const created = await fetchApiJson<{ key: ExternalApiKeySummary }>(
        '/api/external-studio/keys',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        }
      );

      setNewKeyLabel('');
      setNewKeyPriority('');
      setNewKeyCreds({});
      setRevealedCredFields({});
      setSelectedKeyId('auto');
      setKeyActionMsg(`API key encrypted & saved for ${activeProvider.name}. Testing connection...`);
      await loadCatalogAndKeys();

      // Auto-test connection immediately after saving
      setTestingKeyId(created.key.keyId);
      try {
        const testRes = await fetchApiJson<{
          testResult: { ok: boolean; message: string };
          key?: ExternalApiKeySummary;
        }>(`/api/external-studio/keys/${encodeURIComponent(created.key.keyId)}/test`, {
          method: 'POST'
        });
        setKeyActionMsg(testRes.testResult.message);
        await loadCatalogAndKeys();
      } catch (testErr: any) {
        setKeyActionErr(
          `Key saved, but live connection check returned: ${testErr?.message || 'Verification failed'}`
        );
      } finally {
        setTestingKeyId(null);
      }
    } catch (err: any) {
      setKeyActionErr(err?.message || 'Failed to save API key.');
    } finally {
      setIsSavingKey(false);
    }
  };

  const handleTestKey = async (keyId: string) => {
    setTestingKeyId(keyId);
    setKeyActionMsg(null);
    setKeyActionErr(null);
    try {
      const res = await fetchApiJson<{ testResult: { ok: boolean; message: string } }>(
        `/api/external-studio/keys/${encodeURIComponent(keyId)}/test`,
        { method: 'POST' }
      );
      setKeyActionMsg(res.testResult.message);
      await loadCatalogAndKeys();
    } catch (err: any) {
      setKeyActionErr(err?.message || 'Connection test failed.');
      await loadCatalogAndKeys();
    } finally {
      setTestingKeyId(null);
    }
  };

  const handleRevokeOrDeleteKey = async (keyId: string, hardDelete: boolean) => {
    setKeyActionMsg(null);
    setKeyActionErr(null);
    try {
      await fetchApiJson(
        `/api/external-studio/keys/${encodeURIComponent(keyId)}${hardDelete ? '?hard=1' : ''}`,
        { method: 'DELETE' }
      );
      if (selectedKeyId === keyId) {
        setSelectedKeyId('auto');
      }
      if (editingKeyId === keyId) {
        setEditingKeyId(null);
      }
      setKeyActionMsg(hardDelete ? 'API key permanently removed.' : 'API key revoked immediately.');
      await loadCatalogAndKeys();
    } catch (err: any) {
      setKeyActionErr(err?.message || 'Failed to revoke key.');
    }
  };

  const handleToggleKeyActive = async (k: ExternalApiKeySummary) => {
    try {
      await fetchApiJson(`/api/external-studio/keys/${encodeURIComponent(k.keyId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ isActive: !k.isActive, isRevoked: false })
      });
      await loadCatalogAndKeys();
    } catch (err: any) {
      setKeyActionErr(err?.message || 'Failed to update key state.');
    }
  };

  const handleResetKeyHealth = async (k: ExternalApiKeySummary) => {
    setKeyActionMsg(null);
    setKeyActionErr(null);
    try {
      await fetchApiJson(`/api/external-studio/keys/${encodeURIComponent(k.keyId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ healthState: 'healthy', isActive: true, isRevoked: false })
      });
      setKeyActionMsg(`Key "${k.label}" pool health restored.`);
      await loadCatalogAndKeys();
    } catch (err: any) {
      setKeyActionErr(err?.message || 'Failed to restore key health.');
    }
  };

  const startEditingKey = (k: ExternalApiKeySummary) => {
    setEditingKeyId(k.keyId);
    setEditKeyLabel(k.label);
    setEditKeyPriority(String(k.priority || 1));
    setEditKeyDailyChars(String(k.customLimits?.dailyCharLimit || 0));
    setEditKeyMonthlyChars(String(k.customLimits?.monthlyCharLimit || 0));
    setEditKeyDailyReqs(String(k.customLimits?.dailyRequestLimit || 0));
  };

  const handleSaveKeyEdits = async (keyId: string) => {
    setKeyActionMsg(null);
    setKeyActionErr(null);
    try {
      await fetchApiJson(`/api/external-studio/keys/${encodeURIComponent(keyId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          label: editKeyLabel.trim(),
          priority: Math.max(1, Math.round(Number(editKeyPriority) || 1)),
          customLimits: {
            dailyCharLimit: Math.max(0, Math.round(Number(editKeyDailyChars) || 0)),
            monthlyCharLimit: Math.max(0, Math.round(Number(editKeyMonthlyChars) || 0)),
            dailyRequestLimit: Math.max(0, Math.round(Number(editKeyDailyReqs) || 0))
          }
        })
      });
      setEditingKeyId(null);
      setKeyActionMsg('Key settings & priority updated.');
      await loadCatalogAndKeys();
    } catch (err: any) {
      setKeyActionErr(err?.message || 'Failed to update key.');
    }
  };

  const handleUpdatePoolConfig = async (patch: {
    strategy?: ExternalKeySelectionStrategy;
    autoFailoverEnabled?: boolean;
  }) => {
    if (!activeProvider) return;
    setIsSavingPoolConfig(true);
    setKeyActionErr(null);
    setKeyActionMsg(null);
    try {
      const res = await fetchApiJson<{ poolConfig: ExternalProviderPoolConfig }>(
        `/api/external-studio/${encodeURIComponent(activeProvider.id)}/pool-config`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(patch)
        }
      );
      setPoolConfigs((prev) => ({ ...prev, [activeProvider.id]: res.poolConfig }));
      setKeyActionMsg(
        `Pool strategy updated: ${res.poolConfig.strategy.replace('_', ' ')}${
          res.poolConfig.autoFailoverEnabled ? ' · Auto Failover ON' : ' · Auto Failover OFF'
        }`
      );
    } catch (err: any) {
      setKeyActionErr(err?.message || 'Failed to update pool strategy.');
    } finally {
      setIsSavingPoolConfig(false);
    }
  };

  const handleDeleteHistoryItem = async (generationId: string) => {
    try {
      await fetchApiJson(`/api/external-studio/history/${encodeURIComponent(generationId)}`, {
        method: 'DELETE'
      });
      if (latestGeneration?.generationId === generationId) {
        setLatestGeneration(null);
      }
      await loadHistoryAndUsage();
    } catch {
      // Ignore error
    }
  };

  const handleDownloadTextFile = (content: string, filename: string, withBom = true) => {
    const payload = withBom ? `\uFEFF${content}` : content;
    const blob = new Blob([payload], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
  };

  const currentSrtText = useMemo(
    () => (editableSegments.length > 0 ? formatSegmentsToSrtString(editableSegments) : ''),
    [editableSegments]
  );

  if (loadingCatalog && providers.length === 0) {
    return (
      <div className="bg-[#12231D] border border-[#19352A] rounded-2xl p-8 flex items-center justify-center gap-3 text-sm text-[#A2B5AA]">
        <Loader2 className="w-5 h-5 text-[#42D9A0] animate-spin" />
        <span>Loading External Voice Studio providers...</span>
      </div>
    );
  }

  return (
    <div className="space-y-5">
      {/* Studio Header & Isolation Notice */}
      <section className="rounded-2xl bg-[#12231D] border border-[#19352A] p-4 sm:p-6 space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="space-y-1">
            <div className="flex items-center gap-2.5">
              <Layers className="w-5 h-5 text-[#42D9A0] shrink-0" />
              <h1 className="text-lg sm:text-xl font-bold text-[#F4F8F5] tracking-tight">
                External Voice Studio
              </h1>
            </div>
            <p className="text-xs sm:text-sm text-[#A2B5AA]">
              Connect your own or admin-shared API credentials across 10 external voice providers. Strictly isolated from VoiceLab AI built-in engines (CosyVoice3, IndicF5, FOYSAL BANGLA, and VoiceLab SRT).
            </p>
          </div>

          <div className="flex items-center gap-2.5 flex-wrap shrink-0">
            <button
              type="button"
              onClick={() => setActiveTab('keys')}
              className="px-3.5 py-2 rounded-xl bg-[#0B1512] hover:bg-[#19352A] border border-[#19352A] text-xs font-semibold text-[#F4F8F5] flex items-center gap-2 whitespace-nowrap cursor-pointer"
            >
              <KeyRound className="w-3.5 h-3.5 text-[#42D9A0]" />
              <span>
                {(() => {
                  const activeCount = providerKeys.filter((k) => k.isActive && !k.isRevoked).length;
                  if (activeCount === 0) {
                    return `Add ${activeProvider?.shortName || 'Provider'} Key`;
                  }
                  if (selectedKeyId === 'auto' && activeCount > 1) {
                    return `${activeProvider?.shortName} Pool (${activeCount} Keys)`;
                  }
                  return `${activeProvider?.shortName}: ${activeKey?.label || 'Active'}`;
                })()}
              </span>
            </button>
            <button
              type="button"
              onClick={() => void loadHistoryAndUsage()}
              className="px-3 py-2 rounded-xl bg-[#0B1512] hover:bg-[#19352A] border border-[#19352A] text-xs font-medium text-[#A2B5AA] hover:text-[#F4F8F5] flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span>Sync Usage</span>
            </button>
          </div>
        </div>

        {catalogError && (
          <div className="rounded-xl bg-red-950/50 border border-red-700/50 px-4 py-2.5 text-xs text-red-200 flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 text-red-400 shrink-0" />
            <span>{catalogError}</span>
          </div>
        )}

        {/* 10 External Provider Selector Grid */}
        <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
          {providers.map((prov) => {
            const pKeys = keys.filter((k) => k.providerId === prov.id && k.isActive && !k.isRevoked);
            const isSelected = prov.id === activeProviderId;
            return (
              <button
                key={prov.id}
                type="button"
                onClick={() => setActiveProviderId(prov.id)}
                className={`text-left px-3 py-2.5 rounded-xl border transition-colors cursor-pointer ${
                  isSelected
                    ? 'bg-[#19352A] border-[#16A36A] text-[#F4F8F5]'
                    : 'bg-[#0B1512] border-[#19352A] text-[#A2B5AA] hover:border-[#16A36A]/50 hover:text-[#F4F8F5]'
                }`}
              >
                <div className="flex items-center justify-between gap-1.5">
                  <span className="text-xs font-semibold truncate">{prov.shortName}</span>
                  <span
                    className={`w-2 h-2 rounded-full shrink-0 ${
                      pKeys.length > 0 ? 'bg-[#42D9A0]' : 'bg-[#A2B5AA]/30'
                    }`}
                    title={pKeys.length > 0 ? `${pKeys.length} active key(s)` : 'No active key'}
                  />
                </div>
                <div className="mt-1 text-[10px] text-[#A2B5AA] truncate">
                  {prov.supportsVoiceCloning ? 'TTS · Library · Clone' : 'TTS · Voice Library'}
                </div>
              </button>
            );
          })}
        </div>

        {/* 8-Step Guided Workflow Stepper */}
        <div className="pt-2 border-t border-[#19352A] overflow-x-auto no-scrollbar">
          <div className="flex items-center gap-1.5 min-w-max">
            {WORKFLOW_STEPS.map((item) => {
              const isDone = item.step < currentWorkflowStep;
              const isCurrent = item.step === currentWorkflowStep;
              return (
                <button
                  key={item.step}
                  type="button"
                  onClick={() => setActiveTab(item.tab)}
                  className={`px-2.5 py-1.5 rounded-lg text-[11px] font-medium flex items-center gap-1.5 whitespace-nowrap cursor-pointer transition-colors ${
                    isCurrent
                      ? 'bg-[#16A36A]/20 border border-[#16A36A]/60 text-[#42D9A0]'
                      : isDone
                      ? 'bg-[#0B1512] border border-[#19352A] text-[#F4F8F5]'
                      : 'bg-[#0B1512]/60 border border-[#19352A]/60 text-[#A2B5AA] hover:text-[#F4F8F5]'
                  }`}
                >
                  <span className="font-mono tabular-nums text-[10px] opacity-80">
                    {isDone ? '✓' : `${item.step}.`}
                  </span>
                  <span>{item.label}</span>
                </button>
              );
            })}
          </div>
        </div>
      </section>

      {/* Active Provider Sub-Navigation */}
      {activeProvider && (
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-[#19352A] pb-2">
          <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar">
            <button
              type="button"
              onClick={() => setActiveTab('tts')}
              className={`px-3.5 py-2 rounded-xl text-xs font-semibold flex items-center gap-2 whitespace-nowrap cursor-pointer transition-colors ${
                activeTab === 'tts'
                  ? 'bg-[#19352A] text-[#42D9A0] border border-[#16A36A]/50'
                  : 'text-[#A2B5AA] hover:bg-[#12231D] hover:text-[#F4F8F5]'
              }`}
            >
              <Volume2 className="w-3.5 h-3.5" />
              <span>Text to Speech</span>
            </button>

            <button
              type="button"
              onClick={() => setActiveTab('voices')}
              className={`px-3.5 py-2 rounded-xl text-xs font-semibold flex items-center gap-2 whitespace-nowrap cursor-pointer transition-colors ${
                activeTab === 'voices'
                  ? 'bg-[#19352A] text-[#42D9A0] border border-[#16A36A]/50'
                  : 'text-[#A2B5AA] hover:bg-[#12231D] hover:text-[#F4F8F5]'
              }`}
            >
              <Search className="w-3.5 h-3.5" />
              <span>Voice Library ({voices.length})</span>
            </button>

            {activeProvider.supportsVoiceCloning && (
              <button
                type="button"
                onClick={() => setActiveTab('cloning')}
                className={`px-3.5 py-2 rounded-xl text-xs font-semibold flex items-center gap-2 whitespace-nowrap cursor-pointer transition-colors ${
                  activeTab === 'cloning'
                    ? 'bg-[#19352A] text-[#42D9A0] border border-[#16A36A]/50'
                    : 'text-[#A2B5AA] hover:bg-[#12231D] hover:text-[#F4F8F5]'
                }`}
              >
                <Mic2 className="w-3.5 h-3.5" />
                <span>Voice Cloning</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => setActiveTab('srt')}
              className={`px-3.5 py-2 rounded-xl text-xs font-semibold flex items-center gap-2 whitespace-nowrap cursor-pointer transition-colors ${
                activeTab === 'srt'
                  ? 'bg-[#19352A] text-[#42D9A0] border border-[#16A36A]/50'
                  : 'text-[#A2B5AA] hover:bg-[#12231D] hover:text-[#F4F8F5]'
              }`}
            >
              <Captions className="w-3.5 h-3.5" />
              <span>Audio to SRT</span>
            </button>

            <button
              type="button"
              onClick={() => setActiveTab('keys')}
              className={`px-3.5 py-2 rounded-xl text-xs font-semibold flex items-center gap-2 whitespace-nowrap cursor-pointer transition-colors ${
                activeTab === 'keys'
                  ? 'bg-[#19352A] text-[#42D9A0] border border-[#16A36A]/50'
                  : 'text-[#A2B5AA] hover:bg-[#12231D] hover:text-[#F4F8F5]'
              }`}
            >
              <KeyRound className="w-3.5 h-3.5" />
              <span>API Keys ({providerKeys.length})</span>
            </button>

            <button
              type="button"
              onClick={() => setActiveTab('usage')}
              className={`px-3.5 py-2 rounded-xl text-xs font-semibold flex items-center gap-2 whitespace-nowrap cursor-pointer transition-colors ${
                activeTab === 'usage'
                  ? 'bg-[#19352A] text-[#42D9A0] border border-[#16A36A]/50'
                  : 'text-[#A2B5AA] hover:bg-[#12231D] hover:text-[#F4F8F5]'
              }`}
            >
              <Activity className="w-3.5 h-3.5" />
              <span>History &amp; Usage</span>
            </button>
          </div>

          <div className="text-[11px] text-[#A2B5AA] whitespace-nowrap">
            {activeProvider.name} ·{' '}
            <span className="text-[#42D9A0]">
              {activeProvider.supportsNativeStt ? activeProvider.nativeSttLabel : 'VoiceLab ASR Fallback'}
            </span>
          </div>
        </div>
      )}

      {/* Missing API Key Prompt */}
      {activeProvider && !activeKey && activeTab !== 'keys' && activeTab !== 'usage' && (
        <div className="rounded-2xl bg-[#12231D] border border-amber-600/40 p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="space-y-1">
            <div className="text-sm font-semibold text-[#F4F8F5] flex items-center gap-2">
              <Lock className="w-4 h-4 text-amber-400" />
              <span>Connect {activeProvider.name} API Key to Begin</span>
            </div>
            <p className="text-xs text-[#A2B5AA]">
              Add your personal {activeProvider.name} credentials (encrypted with AES-256-GCM on our server) or use an admin-assigned shared key.
            </p>
          </div>
          <button
            type="button"
            onClick={() => setActiveTab('keys')}
            className="px-4 py-2.5 rounded-xl bg-[#16A36A] hover:bg-[#16A36A]/90 text-[#F4F8F5] text-xs font-semibold flex items-center gap-2 whitespace-nowrap cursor-pointer self-start sm:self-center"
          >
            <Plus className="w-4 h-4" />
            <span>Configure {activeProvider.shortName} Key</span>
          </button>
        </div>
      )}

      {/* TAB 1: TEXT TO SPEECH & GUIDED WORKFLOW */}
      {activeProvider && activeTab === 'tts' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
          {/* Left Form Column */}
          <form
            onSubmit={handleGenerateTts}
            className="lg:col-span-7 bg-[#12231D] border border-[#19352A] rounded-2xl p-5 space-y-4"
          >
            <div className="flex items-center justify-between gap-2 pb-2 border-b border-[#19352A]">
              <div>
                <h2 className="text-sm sm:text-base font-bold text-[#F4F8F5]">
                  {activeProvider.name} Speech Synthesis
                </h2>
                <p className="text-[11px] text-[#A2B5AA] mt-0.5">{activeProvider.bengaliSupportNote}</p>
              </div>
              {providerKeys.some((k) => k.isActive && !k.isRevoked) && (
                <div className="flex flex-col items-end gap-1">
                  <select
                    value={selectedKeyId}
                    onChange={(e) => setSelectedKeyId(e.target.value)}
                    aria-label="Key Selection Mode"
                    className="bg-[#0B1512] border border-[#19352A] rounded-lg px-2.5 py-1.5 text-xs text-[#F4F8F5] max-w-[235px]"
                  >
                    <option value="auto">
                      Auto Pool ({activePoolConfig.strategy.replace('_', ' ')})
                      {activePoolConfig.autoFailoverEnabled ? ' · Failover ON' : ''}
                    </option>
                    {providerKeys
                      .filter((k) => k.isActive && !k.isRevoked)
                      .map((k) => (
                        <option key={k.keyId} value={k.keyId}>
                          #{k.priority} · {k.label} ({k.scope}) [{getKeyHealthBadgeInfo(k).label}]
                        </option>
                      ))}
                  </select>
                </div>
              )}
            </div>

            {/* Voice & Model Selectors */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <label className="text-xs font-medium text-[#A2B5AA]">Voice</label>
                  <button
                    type="button"
                    onClick={() => void fetchVoicesForActiveProvider(true)}
                    disabled={!activeKey || voicesLoading}
                    className="text-[11px] text-[#42D9A0] hover:underline disabled:opacity-40 flex items-center gap-1 cursor-pointer"
                  >
                    <RefreshCw className={`w-3 h-3 ${voicesLoading ? 'animate-spin' : ''}`} />
                    <span>Refresh</span>
                  </button>
                </div>
                <select
                  value={selectedVoiceId}
                  onChange={(e) => {
                    userManuallyPickedVoiceRef.current = true;
                    setSelectedVoiceId(e.target.value);
                  }}
                  disabled={!activeKey || voicesLoading}
                  className="w-full bg-[#0B1512] border border-[#19352A] rounded-xl px-3 py-2.5 text-xs text-[#F4F8F5]"
                >
                  {voices.length === 0 ? (
                    <option value="">
                      {voicesLoading ? 'Loading voices...' : 'No voices loaded yet'}
                    </option>
                  ) : (
                    voices.map((v) => (
                      <option key={v.voiceId} value={v.voiceId}>
                        {v.isCustomClone ? '[Clone] ' : ''}
                        {v.name} · {v.languageLabel}
                      </option>
                    ))
                  )}
                </select>
              </div>

              <div className="space-y-1.5">
                <label className="text-xs font-medium text-[#A2B5AA]">Model</label>
                <select
                  value={selectedModel?.modelId || ''}
                  onChange={(e) => setSelectedModelId(e.target.value)}
                  className="w-full bg-[#0B1512] border border-[#19352A] rounded-xl px-3 py-2.5 text-xs text-[#F4F8F5]"
                >
                  {effectiveModels.map((m) => (
                    <option key={m.modelId} value={m.modelId}>
                      {m.name} ({m.languagesLabel})
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {voicesError && (
              <div className="rounded-xl bg-red-950/40 border border-red-700/40 px-3 py-2 text-xs text-red-200">
                {voicesError}
              </div>
            )}

            {/* Target Language Hint */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <label className="text-xs font-medium text-[#A2B5AA]">Target Language Hint</label>
                <select
                  value={languageCode}
                  onChange={(e) => setLanguageCode(e.target.value)}
                  className="w-full bg-[#0B1512] border border-[#19352A] rounded-xl px-3 py-2 text-xs text-[#F4F8F5]"
                >
                  {LANGUAGE_OPTIONS.map((opt) => (
                    <option key={opt.code} value={opt.code}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>

              {selectedModel && (
                <div className="bg-[#0B1512] border border-[#19352A] rounded-xl px-3 py-2 flex flex-col justify-center">
                  <div className="text-[11px] font-medium text-[#F4F8F5] truncate">
                    {selectedModel.name}
                  </div>
                  <div className="text-[11px] text-[#A2B5AA] truncate">
                    Max {selectedModel.maxCharsPerRequest.toLocaleString()} chars / request
                  </div>
                </div>
              )}
            </div>

            {/* Text Script Input */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-xs">
                <label className="font-medium text-[#A2B5AA]">Speech Script</label>
                <span className="font-mono tabular-nums text-[11px] text-[#A2B5AA]">
                  {ttsText.length.toLocaleString()} /{' '}
                  {(selectedModel?.maxCharsPerRequest || 5000).toLocaleString()} chars
                </span>
              </div>
              <textarea
                rows={5}
                value={ttsText}
                onChange={(e) => setTtsText(e.target.value)}
                placeholder="Write Bengali, Hindi, English, or multilingual text to synthesize via the selected external provider..."
                className="w-full bg-[#0B1512] border border-[#19352A] focus:border-[#16A36A] focus:outline-none rounded-xl p-3 text-sm text-[#F4F8F5] leading-relaxed"
              />
            </div>

            {/* Model-Capability-Gated Parameter Controls */}
            {selectedModel && (
              <div className="rounded-xl bg-[#0B1512] border border-[#19352A] p-3.5 space-y-3">
                <div className="flex items-center gap-2 text-xs font-semibold text-[#F4F8F5]">
                  <Sliders className="w-3.5 h-3.5 text-[#42D9A0]" />
                  <span>Supported Parameters for {selectedModel.name}</span>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                  {selectedModel.parameters.stability && (
                    <label className="space-y-1 block">
                      <div className="flex justify-between text-[#A2B5AA]">
                        <span>Stability</span>
                        <span className="font-mono tabular-nums text-[#F4F8F5]">
                          {stability.toFixed(2)}
                        </span>
                      </div>
                      <input
                        type="range"
                        min={0}
                        max={1}
                        step={0.05}
                        value={stability}
                        onChange={(e) => setStability(Number(e.target.value))}
                        className="w-full accent-[#16A36A]"
                      />
                    </label>
                  )}

                  {selectedModel.parameters.similarityBoost && (
                    <label className="space-y-1 block">
                      <div className="flex justify-between text-[#A2B5AA]">
                        <span>Similarity Boost</span>
                        <span className="font-mono tabular-nums text-[#F4F8F5]">
                          {similarityBoost.toFixed(2)}
                        </span>
                      </div>
                      <input
                        type="range"
                        min={0}
                        max={1}
                        step={0.05}
                        value={similarityBoost}
                        onChange={(e) => setSimilarityBoost(Number(e.target.value))}
                        className="w-full accent-[#16A36A]"
                      />
                    </label>
                  )}

                  {selectedModel.parameters.style && (
                    <label className="space-y-1 block">
                      <div className="flex justify-between text-[#A2B5AA]">
                        <span>Style Exaggeration</span>
                        <span className="font-mono tabular-nums text-[#F4F8F5]">
                          {styleValue.toFixed(2)}
                        </span>
                      </div>
                      <input
                        type="range"
                        min={0}
                        max={1}
                        step={0.05}
                        value={styleValue}
                        onChange={(e) => setStyleValue(Number(e.target.value))}
                        className="w-full accent-[#16A36A]"
                      />
                    </label>
                  )}

                  {selectedModel.parameters.speed && (
                    <label className="space-y-1 block">
                      <div className="flex justify-between text-[#A2B5AA]">
                        <span>Speaking Speed</span>
                        <span className="font-mono tabular-nums text-[#F4F8F5]">
                          {speedValue.toFixed(2)}x
                        </span>
                      </div>
                      <input
                        type="range"
                        min={selectedModel.parameters.speedMin ?? 0.5}
                        max={selectedModel.parameters.speedMax ?? 2.0}
                        step={0.05}
                        value={speedValue}
                        onChange={(e) => setSpeedValue(Number(e.target.value))}
                        className="w-full accent-[#16A36A]"
                      />
                    </label>
                  )}

                  {selectedModel.parameters.pitch && (
                    <label className="space-y-1 block">
                      <div className="flex justify-between text-[#A2B5AA]">
                        <span>Pitch Shift</span>
                        <span className="font-mono tabular-nums text-[#F4F8F5]">{pitchValue}</span>
                      </div>
                      <input
                        type="range"
                        min={selectedModel.parameters.pitchMin ?? -12}
                        max={selectedModel.parameters.pitchMax ?? 12}
                        step={1}
                        value={pitchValue}
                        onChange={(e) => setPitchValue(Number(e.target.value))}
                        className="w-full accent-[#16A36A]"
                      />
                    </label>
                  )}

                  {selectedModel.parameters.useSpeakerBoost && (
                    <label className="flex items-center gap-2 text-[#F4F8F5] pt-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={useSpeakerBoost}
                        onChange={(e) => setUseSpeakerBoost(e.target.checked)}
                        className="accent-[#16A36A]"
                      />
                      <span>Use Speaker Boost</span>
                    </label>
                  )}
                </div>

                {selectedModel.parameters.instructions && (
                  <label className="block space-y-1 text-xs">
                    <span className="text-[#A2B5AA]">Delivery Instructions</span>
                    <input
                      type="text"
                      value={instructionsText}
                      onChange={(e) => setInstructionsText(e.target.value)}
                      placeholder="e.g. Speak warmly like a Bangladeshi documentary narrator"
                      className="w-full bg-[#12231D] border border-[#19352A] rounded-lg px-3 py-1.5 text-xs text-[#F4F8F5]"
                    />
                  </label>
                )}

                {selectedModel.parameters.voiceStyleTag && (
                  <label className="block space-y-1 text-xs">
                    <span className="text-[#A2B5AA]">Voice Style Tag (if supported by selected voice)</span>
                    <input
                      type="text"
                      value={voiceStyleTag}
                      onChange={(e) => setVoiceStyleTag(e.target.value)}
                      placeholder="e.g. Conversational, Newscast, Cheerful"
                      className="w-full bg-[#12231D] border border-[#19352A] rounded-lg px-3 py-1.5 text-xs text-[#F4F8F5]"
                    />
                  </label>
                )}

                {selectedModel.parameters.emotion && (
                  <label className="block space-y-1 text-xs">
                    <span className="text-[#A2B5AA]">Emotion Tag (Cartesia)</span>
                    <input
                      type="text"
                      value={emotionTag}
                      onChange={(e) => setEmotionTag(e.target.value)}
                      placeholder="e.g. positivity:high"
                      className="w-full bg-[#12231D] border border-[#19352A] rounded-lg px-3 py-1.5 text-xs text-[#F4F8F5]"
                    />
                  </label>
                )}
              </div>
            )}

            {ttsError && (
              <div className="rounded-xl bg-red-950/50 border border-red-700/50 px-3.5 py-2.5 text-xs text-red-200">
                {ttsError}
              </div>
            )}

            <button
              type="submit"
              disabled={!activeKey || !selectedVoiceId || isGeneratingTts}
              className="w-full py-3 px-5 rounded-xl bg-[#16A36A] hover:bg-[#16A36A]/90 disabled:opacity-50 text-[#F4F8F5] text-sm font-semibold flex items-center justify-center gap-2 cursor-pointer transition-colors"
            >
              {isGeneratingTts ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  <span>Synthesizing via {activeProvider.shortName}...</span>
                </>
              ) : (
                <>
                  <Play className="w-4 h-4 fill-current" />
                  <span>Generate Speech with {activeProvider.shortName}</span>
                </>
              )}
            </button>
          </form>

          {/* Right Result Column: Single Primary Generated Player + Direct Audio-to-SRT */}
          <div className="lg:col-span-5 space-y-4">
            <div className="bg-[#12231D] border border-[#19352A] rounded-2xl p-5 space-y-4">
              <div className="flex items-center justify-between gap-2 pb-2 border-b border-[#19352A]">
                <h3 className="text-sm font-bold text-[#F4F8F5]">Generated Audio Output</h3>
                {latestGeneration && (
                  <span className="text-[11px] font-mono tabular-nums text-[#42D9A0]">
                    {formatDuration(latestGeneration.durationSeconds)} · {latestGeneration.sampleRateHz}Hz
                  </span>
                )}
              </div>

              {latestGeneration ? (
                <div className="space-y-4">
                  <div className="text-xs space-y-1.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="font-semibold text-[#F4F8F5]">
                        {latestGeneration.providerName} · {latestGeneration.voiceName}
                      </div>
                      <span className="px-2 py-0.5 rounded-md bg-[#0B1512] border border-[#19352A] text-[10px] font-mono text-[#A2B5AA]">
                        Key: {latestGeneration.keyLabel}
                      </span>
                    </div>
                    {lastPoolExecution && lastPoolExecution.failoverCount > 0 && (
                      <div className="rounded-lg bg-amber-950/40 border border-amber-700/40 px-2.5 py-1.5 text-[11px] text-amber-200 flex items-center gap-1.5">
                        <Zap className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                        <span>
                          Auto Failover: {lastPoolExecution.failoverCount} failed key(s) skipped cleanly → Served by{' '}
                          <strong className="text-[#F4F8F5]">{lastPoolExecution.selectedKeyLabel}</strong>
                        </span>
                      </div>
                    )}
                    <div className="text-[#A2B5AA] line-clamp-2">{latestGeneration.textPreview}</div>
                  </div>

                  {/* Single Primary Audio Player */}
                  <audio
                    key={latestGeneration.generationId}
                    controls
                    preload="metadata"
                    src={buildAuthenticatedMediaUrl(latestGeneration.mp3Url)}
                    className="w-full h-10"
                  />

                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() =>
                        void downloadAuthenticatedAudioBlob(
                          latestGeneration.wavUrl,
                          `${latestGeneration.providerId}_${latestGeneration.generationId}.wav`
                        )
                      }
                      className="py-2 px-3 rounded-xl bg-[#0B1512] hover:bg-[#19352A] border border-[#19352A] text-xs font-semibold text-[#F4F8F5] flex items-center justify-center gap-1.5 cursor-pointer whitespace-nowrap"
                    >
                      <Download className="w-3.5 h-3.5 text-[#42D9A0]" />
                      <span>Download WAV</span>
                    </button>

                    <button
                      type="button"
                      onClick={() =>
                        void downloadAuthenticatedAudioBlob(
                          latestGeneration.mp3Url,
                          `${latestGeneration.providerId}_${latestGeneration.generationId}.mp3`
                        )
                      }
                      className="py-2 px-3 rounded-xl bg-[#0B1512] hover:bg-[#19352A] border border-[#19352A] text-xs font-semibold text-[#F4F8F5] flex items-center justify-center gap-1.5 cursor-pointer whitespace-nowrap"
                    >
                      <Download className="w-3.5 h-3.5 text-[#42D9A0]" />
                      <span>Download MP3</span>
                    </button>
                  </div>

                  {/* Step 6 Direct Trigger: Generate SRT from this exact generated audio */}
                  <button
                    type="button"
                    onClick={() => void handleGenerateSrtFromTarget(latestGeneration, false)}
                    disabled={isGeneratingSrt}
                    className="w-full py-2.5 px-4 rounded-xl bg-[#19352A] hover:bg-[#16A36A]/25 border border-[#16A36A]/50 text-xs font-semibold text-[#42D9A0] flex items-center justify-center gap-2 cursor-pointer"
                  >
                    {isGeneratingSrt ? (
                      <>
                        <Loader2 className="w-4 h-4 animate-spin" />
                        <span>Transcribing &amp; Aligning SRT...</span>
                      </>
                    ) : (
                      <>
                        <Captions className="w-4 h-4" />
                        <span>Generate SRT from This Audio</span>
                      </>
                    )}
                  </button>
                </div>
              ) : (
                <div className="py-8 text-center space-y-2">
                  <FileAudio className="w-8 h-8 text-[#A2B5AA]/40 mx-auto" />
                  <p className="text-xs text-[#A2B5AA]">
                    Synthesize speech on the left to play, download WAV/MP3, or convert directly to timed SRT subtitles.
                  </p>
                </div>
              )}
            </div>

            {/* Active Shared Key Quota Card if applicable */}
            {activeKey && activeKey.scope === 'shared' && (
              <div className="bg-[#12231D] border border-[#19352A] rounded-2xl p-4 space-y-2 text-xs">
                <div className="font-semibold text-[#F4F8F5] flex items-center justify-between">
                  <span>Shared Key Quota ({activeKey.label})</span>
                  <span className="text-[#42D9A0] font-mono tabular-nums">
                    {activeKey.sharedLimits.perUserDailyCharLimit > 0
                      ? `${activeKey.callerUsageTodayChars.toLocaleString()} / ${activeKey.sharedLimits.perUserDailyCharLimit.toLocaleString()}`
                      : `${activeKey.callerUsageTodayChars.toLocaleString()} chars`}
                  </span>
                </div>
                <div className="text-[11px] text-[#A2B5AA]">
                  Daily requests: <span className="font-mono tabular-nums">{activeKey.callerUsageTodayRequests}</span>
                  {activeKey.sharedLimits.perUserDailyRequestLimit > 0
                    ? ` / ${activeKey.sharedLimits.perUserDailyRequestLimit}`
                    : ' (unlimited)'}
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB 2: VOICE LIBRARY */}
      {activeProvider && activeTab === 'voices' && (
        <section className="bg-[#12231D] border border-[#19352A] rounded-2xl p-5 space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <h2 className="text-base font-bold text-[#F4F8F5]">{activeProvider.name} Voice Library</h2>
              <p className="text-xs text-[#A2B5AA]">
                Fetched securely for your selected API key. Custom cloned voices stay isolated to that key’s account.
              </p>
            </div>
            <button
              type="button"
              onClick={() => void fetchVoicesForActiveProvider(true)}
              disabled={!activeKey || voicesLoading}
              className="px-3.5 py-2 rounded-xl bg-[#0B1512] hover:bg-[#19352A] border border-[#19352A] text-xs font-semibold text-[#F4F8F5] flex items-center gap-2 whitespace-nowrap cursor-pointer disabled:opacity-40 self-start"
            >
              <RefreshCw className={`w-3.5 h-3.5 text-[#42D9A0] ${voicesLoading ? 'animate-spin' : ''}`} />
              <span>Refresh Live Voices</span>
            </button>
          </div>

          <div className="flex flex-col sm:flex-row gap-3">
            <div className="relative flex-1">
              <Search className="w-4 h-4 text-[#A2B5AA] absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={voiceSearch}
                onChange={(e) => setVoiceSearch(e.target.value)}
                placeholder="Search voices by name, ID, language, or description..."
                className="w-full bg-[#0B1512] border border-[#19352A] rounded-xl pl-9 pr-3 py-2 text-xs text-[#F4F8F5]"
              />
            </div>

            <div className="flex items-center gap-1.5">
              {(['all', 'cloned', 'premade'] as const).map((cat) => (
                <button
                  key={cat}
                  type="button"
                  onClick={() => setVoiceCategoryFilter(cat)}
                  className={`px-3 py-2 rounded-xl text-xs font-medium capitalize cursor-pointer whitespace-nowrap ${
                    voiceCategoryFilter === cat
                      ? 'bg-[#19352A] text-[#42D9A0] border border-[#16A36A]/50'
                      : 'bg-[#0B1512] text-[#A2B5AA] border border-[#19352A]'
                  }`}
                >
                  {cat === 'all' ? 'All Voices' : cat === 'cloned' ? 'Custom Cloned' : 'Stock / Premade'}
                </button>
              ))}
            </div>
          </div>

          {voicesError && (
            <div className="rounded-xl bg-red-950/40 border border-red-700/40 px-4 py-2.5 text-xs text-red-200">
              {voicesError}
            </div>
          )}

          {voicesLoading ? (
            <div className="py-10 flex items-center justify-center gap-2 text-xs text-[#A2B5AA]">
              <Loader2 className="w-4 h-4 text-[#42D9A0] animate-spin" />
              <span>Fetching live voice library from {activeProvider.name}...</span>
            </div>
          ) : filteredVoices.length === 0 ? (
            <div className="py-10 text-center text-xs text-[#A2B5AA]">
              No matching voices found. Check your API key connection or filter criteria.
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
              {filteredVoices.slice(0, 90).map((voice) => {
                const isSelected = voice.voiceId === selectedVoiceId;
                const isPreviewing = previewPlayingVoiceId === voice.voiceId;
                return (
                  <div
                    key={voice.voiceId}
                    className={`rounded-xl p-4 border flex flex-col justify-between gap-3 transition-colors ${
                      isSelected
                        ? 'bg-[#19352A]/70 border-[#16A36A]'
                        : 'bg-[#0B1512] border-[#19352A] hover:border-[#16A36A]/50'
                    }`}
                  >
                    <div className="space-y-1.5 min-w-0">
                      <div className="flex items-start justify-between gap-2">
                        <div className="font-semibold text-xs text-[#F4F8F5] truncate">
                          {voice.name}
                        </div>
                        <span className="text-[10px] font-mono text-[#42D9A0] shrink-0">
                          {voice.isCustomClone ? 'Cloned' : voice.category}
                        </span>
                      </div>
                      <div className="text-[11px] text-[#A2B5AA] truncate">
                        {voice.languageLabel}
                        {voice.gender ? ` · ${voice.gender}` : ''}
                      </div>
                      {voice.description && (
                        <p className="text-[11px] text-[#A2B5AA]/90 line-clamp-2 leading-relaxed">
                          {voice.description}
                        </p>
                      )}
                      <div className="text-[10px] font-mono text-[#A2B5AA]/70 truncate">
                        ID: {voice.voiceId}
                      </div>
                    </div>

                    <div className="flex items-center gap-2 pt-2 border-t border-[#19352A]">
                      <button
                        type="button"
                        onClick={() => void handlePreviewVoice(voice)}
                        className="px-2.5 py-1.5 rounded-lg bg-[#12231D] hover:bg-[#19352A] border border-[#19352A] text-[11px] font-medium text-[#F4F8F5] flex items-center gap-1 cursor-pointer whitespace-nowrap"
                      >
                        {isPreviewing ? (
                          <>
                            <Square className="w-3 h-3 text-[#42D9A0]" />
                            <span>Stop</span>
                          </>
                        ) : (
                          <>
                            <Play className="w-3 h-3 text-[#42D9A0]" />
                            <span>Preview</span>
                          </>
                        )}
                      </button>

                      <button
                        type="button"
                        onClick={() => {
                          userManuallyPickedVoiceRef.current = true;
                          setSelectedVoiceId(voice.voiceId);
                          setActiveTab('tts');
                        }}
                        className="flex-1 py-1.5 px-2.5 rounded-lg bg-[#16A36A] hover:bg-[#16A36A]/90 text-[11px] font-semibold text-[#F4F8F5] text-center cursor-pointer whitespace-nowrap"
                      >
                        {isSelected ? 'Selected' : 'Use Voice'}
                      </button>

                      {voice.isCustomClone &&
                        voice.isDeletable &&
                        activeKey?.permissions.allowVoiceCloning && (
                          <button
                            type="button"
                            onClick={() => void handleDeleteClonedVoice(voice)}
                            disabled={deletingVoiceId === voice.voiceId}
                            title="Delete custom cloned voice"
                            className="p-1.5 rounded-lg bg-red-950/50 hover:bg-red-900/70 border border-red-800/40 text-red-300 cursor-pointer disabled:opacity-40"
                          >
                            {deletingVoiceId === voice.voiceId ? (
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            ) : (
                              <Trash2 className="w-3.5 h-3.5" />
                            )}
                          </button>
                        )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      )}

      {/* TAB 3: EXTERNAL VOICE CLONING (ONLY WHERE SUPPORTED BY PROVIDER) */}
      {activeProvider && activeTab === 'cloning' && activeProvider.supportsVoiceCloning && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
          <form
            onSubmit={handleCloneVoice}
            className="lg:col-span-6 bg-[#12231D] border border-[#19352A] rounded-2xl p-5 space-y-4"
          >
            <div>
              <h2 className="text-base font-bold text-[#F4F8F5]">
                {activeProvider.name} Instant Voice Cloning
              </h2>
              <p className="text-xs text-[#A2B5AA] mt-0.5">{activeProvider.cloningSupportNote}</p>
            </div>

            {activeKey && !activeKey.permissions.allowVoiceCloning && (
              <div className="rounded-xl bg-amber-950/40 border border-amber-700/50 px-3.5 py-2.5 text-xs text-amber-200">
                Voice cloning is disabled on this shared API key. Connect a personal key or ask an admin to enable cloning permission.
              </div>
            )}

            <div className="space-y-1.5">
              <label className="text-xs font-medium text-[#A2B5AA]">Voice Name</label>
              <input
                type="text"
                value={cloneName}
                onChange={(e) => setCloneName(e.target.value)}
                placeholder="e.g. Studio Narrator Bangla"
                className="w-full bg-[#0B1512] border border-[#19352A] rounded-xl px-3 py-2 text-xs text-[#F4F8F5]"
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <label className="text-xs font-medium text-[#A2B5AA]">Primary Language</label>
                <select
                  value={cloneLanguage}
                  onChange={(e) => setCloneLanguage(e.target.value)}
                  className="w-full bg-[#0B1512] border border-[#19352A] rounded-xl px-3 py-2 text-xs text-[#F4F8F5]"
                >
                  {LANGUAGE_OPTIONS.map((o) => (
                    <option key={o.code} value={o.code}>
                      {o.label}
                    </option>
                  ))}
                </select>
              </div>
              <div className="space-y-1.5">
                <label className="text-xs font-medium text-[#A2B5AA]">Description (Optional)</label>
                <input
                  type="text"
                  value={cloneDescription}
                  onChange={(e) => setCloneDescription(e.target.value)}
                  placeholder="Warm conversational tone"
                  className="w-full bg-[#0B1512] border border-[#19352A] rounded-xl px-3 py-2 text-xs text-[#F4F8F5]"
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-medium text-[#A2B5AA]">
                Reference Audio File (WAV / MP3 / M4A)
              </label>
              <label className="flex items-center justify-between gap-3 bg-[#0B1512] border border-dashed border-[#19352A] hover:border-[#16A36A] rounded-xl p-3.5 cursor-pointer">
                <span className="text-xs text-[#F4F8F5] truncate">
                  {cloneFile ? cloneFile.name : 'Choose clean reference audio sample...'}
                </span>
                <Upload className="w-4 h-4 text-[#42D9A0] shrink-0" />
                <input
                  type="file"
                  accept="audio/*"
                  className="hidden"
                  onChange={(e) => setCloneFile(e.target.files?.[0] || null)}
                />
              </label>
            </div>

            <label className="flex items-start gap-2.5 text-xs text-[#A2B5AA] cursor-pointer">
              <input
                type="checkbox"
                checked={cloneConsent}
                onChange={(e) => setCloneConsent(e.target.checked)}
                className="mt-0.5 accent-[#16A36A]"
              />
              <span>
                I confirm I have explicit authorization from the speaker to clone this voice on {activeProvider.name}.
              </span>
            </label>

            {cloneError && (
              <div className="rounded-xl bg-red-950/50 border border-red-700/50 px-3 py-2 text-xs text-red-200">
                {cloneError}
              </div>
            )}
            {cloneSuccessMsg && (
              <div className="rounded-xl bg-[#19352A] border border-[#16A36A]/50 px-3 py-2 text-xs text-[#42D9A0]">
                {cloneSuccessMsg}
              </div>
            )}

            <button
              type="submit"
              disabled={!activeKey || !activeKey.permissions.allowVoiceCloning || isCloning}
              className="w-full py-2.5 px-4 rounded-xl bg-[#16A36A] hover:bg-[#16A36A]/90 disabled:opacity-50 text-xs font-semibold text-[#F4F8F5] flex items-center justify-center gap-2 cursor-pointer"
            >
              {isCloning ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  <span>Uploading &amp; Cloning on {activeProvider.shortName}...</span>
                </>
              ) : (
                <>
                  <Mic2 className="w-4 h-4" />
                  <span>Create Cloned Voice</span>
                </>
              )}
            </button>
          </form>

          {/* Cloned Voices List */}
          <div className="lg:col-span-6 bg-[#12231D] border border-[#19352A] rounded-2xl p-5 space-y-3">
            <h3 className="text-sm font-bold text-[#F4F8F5]">
              Your Custom Cloned Voices ({voices.filter((v) => v.isCustomClone).length})
            </h3>
            {voices.filter((v) => v.isCustomClone).length === 0 ? (
              <p className="text-xs text-[#A2B5AA] py-6 text-center">
                No custom cloned voices found on this {activeProvider.name} credential yet.
              </p>
            ) : (
              <div className="divide-y divide-[#19352A]">
                {voices
                  .filter((v) => v.isCustomClone)
                  .map((v) => (
                    <div key={v.voiceId} className="py-3 flex items-center justify-between gap-3">
                      <div className="min-w-0">
                        <div className="text-xs font-semibold text-[#F4F8F5] truncate">{v.name}</div>
                        <div className="text-[11px] font-mono text-[#A2B5AA] truncate">{v.voiceId}</div>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        <button
                          type="button"
                          onClick={() => void handlePreviewVoice(v)}
                          className="px-2.5 py-1.5 rounded-lg bg-[#0B1512] border border-[#19352A] text-[11px] text-[#F4F8F5] cursor-pointer"
                        >
                          {previewPlayingVoiceId === v.voiceId ? 'Stop' : 'Preview'}
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            userManuallyPickedVoiceRef.current = true;
                            setSelectedVoiceId(v.voiceId);
                            setActiveTab('tts');
                          }}
                          className="px-2.5 py-1.5 rounded-lg bg-[#16A36A] text-[11px] font-semibold text-[#F4F8F5] cursor-pointer"
                        >
                          Use
                        </button>
                        {v.isDeletable && activeKey?.permissions.allowVoiceCloning && (
                          <button
                            type="button"
                            onClick={() => void handleDeleteClonedVoice(v)}
                            disabled={deletingVoiceId === v.voiceId}
                            className="p-1.5 rounded-lg bg-red-950/50 text-red-300 border border-red-800/40 cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB 4: AUDIO TO SRT & SUBTITLE EDITOR */}
      {activeProvider && activeTab === 'srt' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
          <div className="lg:col-span-5 bg-[#12231D] border border-[#19352A] rounded-2xl p-5 space-y-4">
            <div>
              <h2 className="text-base font-bold text-[#F4F8F5]">External Audio to SRT</h2>
              <p className="text-xs text-[#A2B5AA] mt-0.5">
                Transcribe speech generated in External Studio or upload audio. Uses {activeProvider.supportsNativeStt ? `${activeProvider.nativeSttLabel} with VoiceLab ASR fallback.` : 'VoiceLab Multilingual ASR.'}
              </p>
            </div>

            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => setSrtSourceMode('generated')}
                className={`flex-1 py-2 rounded-xl text-xs font-semibold cursor-pointer ${
                  srtSourceMode === 'generated'
                    ? 'bg-[#19352A] text-[#42D9A0] border border-[#16A36A]/50'
                    : 'bg-[#0B1512] text-[#A2B5AA] border border-[#19352A]'
                }`}
              >
                Generated Audio
              </button>
              <button
                type="button"
                onClick={() => setSrtSourceMode('upload')}
                className={`flex-1 py-2 rounded-xl text-xs font-semibold cursor-pointer ${
                  srtSourceMode === 'upload'
                    ? 'bg-[#19352A] text-[#42D9A0] border border-[#16A36A]/50'
                    : 'bg-[#0B1512] text-[#A2B5AA] border border-[#19352A]'
                }`}
              >
                Upload External Audio
              </button>
            </div>

            {srtSourceMode === 'generated' ? (
              <div className="rounded-xl bg-[#0B1512] border border-[#19352A] p-3.5 space-y-2 text-xs">
                {latestGeneration ? (
                  <>
                    <div className="font-semibold text-[#F4F8F5]">
                      {latestGeneration.providerName} · {latestGeneration.voiceName}
                    </div>
                    <div className="text-[#A2B5AA] line-clamp-2">{latestGeneration.textPreview}</div>
                    <audio
                      controls
                      preload="metadata"
                      src={buildAuthenticatedMediaUrl(latestGeneration.mp3Url)}
                      className="w-full h-9 mt-1"
                    />
                  </>
                ) : (
                  <div className="text-[#A2B5AA]">
                    No active TTS output yet. Generate speech in TTS or pick a past item from History.
                  </div>
                )}
              </div>
            ) : (
              <label className="flex items-center justify-between gap-3 bg-[#0B1512] border border-dashed border-[#19352A] hover:border-[#16A36A] rounded-xl p-3.5 cursor-pointer text-xs">
                <span className="text-[#F4F8F5] truncate">
                  {srtUploadFile ? srtUploadFile.name : 'Choose WAV / MP3 / M4A / FLAC file...'}
                </span>
                <Upload className="w-4 h-4 text-[#42D9A0] shrink-0" />
                <input
                  type="file"
                  accept="audio/*"
                  className="hidden"
                  onChange={(e) => setSrtUploadFile(e.target.files?.[0] || null)}
                />
              </label>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
              <div className="space-y-1">
                <label className="text-[#A2B5AA]">Language</label>
                <select
                  value={srtLanguage}
                  onChange={(e) => setSrtLanguage(e.target.value)}
                  className="w-full bg-[#0B1512] border border-[#19352A] rounded-xl px-3 py-2 text-[#F4F8F5]"
                >
                  {LANGUAGE_OPTIONS.map((o) => (
                    <option key={o.code} value={o.code}>
                      {o.label}
                    </option>
                  ))}
                </select>
              </div>
              <div className="space-y-1">
                <label className="text-[#A2B5AA]">STT Engine</label>
                <select
                  value={srtPreference}
                  onChange={(e) => setSrtPreference(e.target.value as 'auto' | 'native' | 'voicelab')}
                  className="w-full bg-[#0B1512] border border-[#19352A] rounded-xl px-3 py-2 text-[#F4F8F5]"
                >
                  <option value="auto">Auto (Provider Native → VoiceLab)</option>
                  {activeProvider.supportsNativeStt && (
                    <option value="native">{activeProvider.shortName} Native STT Only</option>
                  )}
                  <option value="voicelab">VoiceLab Multilingual ASR</option>
                </select>
              </div>
            </div>

            {srtError && (
              <div className="rounded-xl bg-red-950/50 border border-red-700/50 px-3 py-2 text-xs text-red-200">
                {srtError}
              </div>
            )}

            <button
              type="button"
              onClick={() =>
                void handleGenerateSrtFromTarget(
                  srtSourceMode === 'generated' ? latestGeneration : null,
                  srtSourceMode === 'upload'
                )
              }
              disabled={isGeneratingSrt || (srtSourceMode === 'generated' && !latestGeneration)}
              className="w-full py-2.5 px-4 rounded-xl bg-[#16A36A] hover:bg-[#16A36A]/90 disabled:opacity-50 text-xs font-semibold text-[#F4F8F5] flex items-center justify-center gap-2 cursor-pointer"
            >
              {isGeneratingSrt ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  <span>Generating Subtitles...</span>
                </>
              ) : (
                <>
                  <Captions className="w-4 h-4" />
                  <span>Generate Timed SRT</span>
                </>
              )}
            </button>
          </div>

          {/* Right: Inline Subtitle Editor & Downloads */}
          <div className="lg:col-span-7 bg-[#12231D] border border-[#19352A] rounded-2xl p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-[#19352A]">
              <div>
                <h3 className="text-sm font-bold text-[#F4F8F5]">
                  Subtitle Timeline Editor ({editableSegments.length} blocks)
                </h3>
                {srtResult && (
                  <p className="text-[11px] text-[#42D9A0]">
                    Engine: {srtResult.engineLabel} · {srtResult.languageDetected} ·{' '}
                    <span className="font-mono tabular-nums">{srtResult.processingTimeMs}ms</span>
                  </p>
                )}
              </div>

              {editableSegments.length > 0 && (
                <div className="flex items-center gap-2 flex-wrap">
                  <button
                    type="button"
                    onClick={() => {
                      void navigator.clipboard.writeText(currentSrtText);
                      setCopiedSrt(true);
                      window.setTimeout(() => setCopiedSrt(false), 2000);
                    }}
                    className="px-3 py-1.5 rounded-lg bg-[#0B1512] border border-[#19352A] text-xs text-[#F4F8F5] flex items-center gap-1.5 cursor-pointer"
                  >
                    {copiedSrt ? <Check className="w-3.5 h-3.5 text-[#42D9A0]" /> : <Copy className="w-3.5 h-3.5" />}
                    <span>{copiedSrt ? 'Copied' : 'Copy'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      handleDownloadTextFile(
                        currentSrtText,
                        `external_studio_${Date.now()}.srt`,
                        true
                      )
                    }
                    className="px-3 py-1.5 rounded-lg bg-[#16A36A] text-xs font-semibold text-[#F4F8F5] flex items-center gap-1.5 cursor-pointer"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>Download .SRT</span>
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      handleDownloadTextFile(
                        formatSegmentsToVttString(editableSegments),
                        `external_studio_${Date.now()}.vtt`,
                        false
                      )
                    }
                    className="px-3 py-1.5 rounded-lg bg-[#0B1512] border border-[#19352A] text-xs text-[#F4F8F5] flex items-center gap-1.5 cursor-pointer"
                  >
                    <Download className="w-3.5 h-3.5 text-[#42D9A0]" />
                    <span>.VTT</span>
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      handleDownloadTextFile(
                        formatSegmentsToPlainText(editableSegments),
                        `external_studio_${Date.now()}.txt`,
                        true
                      )
                    }
                    className="px-3 py-1.5 rounded-lg bg-[#0B1512] border border-[#19352A] text-xs text-[#F4F8F5] cursor-pointer"
                  >
                    .TXT
                  </button>
                </div>
              )}
            </div>

            {editableSegments.length === 0 ? (
              <div className="py-12 text-center text-xs text-[#A2B5AA]">
                Generate SRT from your speech audio to inspect, edit timestamps/text, and export .SRT or .VTT files.
              </div>
            ) : (
              <div className="space-y-2.5 max-h-[480px] overflow-y-auto pr-1">
                {editableSegments.map((seg, idx) => (
                  <div
                    key={seg.id}
                    className="rounded-xl bg-[#0B1512] border border-[#19352A] p-3 space-y-2"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <span className="font-mono text-[#42D9A0] tabular-nums">#{idx + 1}</span>
                      <div className="flex items-center gap-1.5">
                        <input
                          type="text"
                          value={seg.startTimestamp}
                          onChange={(e) => {
                            const val = e.target.value;
                            setEditableSegments((prev) =>
                              prev.map((s, i) => (i === idx ? { ...s, startTimestamp: val } : s))
                            );
                          }}
                          className="w-28 bg-[#12231D] border border-[#19352A] rounded px-2 py-1 font-mono text-[11px] text-[#F4F8F5] tabular-nums"
                        />
                        <span className="text-[#A2B5AA]">→</span>
                        <input
                          type="text"
                          value={seg.endTimestamp}
                          onChange={(e) => {
                            const val = e.target.value;
                            setEditableSegments((prev) =>
                              prev.map((s, i) => (i === idx ? { ...s, endTimestamp: val } : s))
                            );
                          }}
                          className="w-28 bg-[#12231D] border border-[#19352A] rounded px-2 py-1 font-mono text-[11px] text-[#F4F8F5] tabular-nums"
                        />
                      </div>
                    </div>
                    <textarea
                      rows={2}
                      value={seg.text}
                      onChange={(e) => {
                        const val = e.target.value;
                        setEditableSegments((prev) =>
                          prev.map((s, i) => (i === idx ? { ...s, text: val } : s))
                        );
                      }}
                      className="w-full bg-[#12231D] border border-[#19352A] rounded-lg p-2 text-xs text-[#F4F8F5]"
                    />
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB 5: API KEYS POOL, FAILOVER & ACCESS CONTROL */}
      {activeProvider && activeTab === 'keys' && (
        <div className="space-y-5">
          {/* Provider Key Pool Strategy & Auto-Failover Banner */}
          <div className="bg-[#12231D] border border-[#19352A] rounded-2xl p-4 sm:p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
            <div className="space-y-1">
              <div className="flex items-center gap-2 text-sm font-bold text-[#F4F8F5]">
                <Zap className="w-4 h-4 text-[#42D9A0]" />
                <span>{activeProvider.name} Multi-API Key Pool &amp; Safe Auto-Failover</span>
              </div>
              <p className="text-[11px] text-[#A2B5AA]">
                Add unlimited keys for {activeProvider.shortName}. Deterministic pre-execution rejections (quota, 429 rate-limit, invalid credentials) fail over safely; uncertain network timeouts block auto-retry to prevent duplicate audio or double billing.
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <div className="flex items-center bg-[#0B1512] border border-[#19352A] rounded-xl p-1 gap-1 text-[11px]">
                {(
                  [
                    { id: 'priority', label: 'Priority' },
                    { id: 'round_robin', label: 'Round Robin' },
                    { id: 'least_used', label: 'Least Used' }
                  ] as const
                ).map((st) => (
                  <button
                    key={st.id}
                    type="button"
                    disabled={isSavingPoolConfig}
                    onClick={() => void handleUpdatePoolConfig({ strategy: st.id })}
                    className={`px-2.5 py-1.5 rounded-lg font-medium cursor-pointer transition-colors ${
                      activePoolConfig.strategy === st.id
                        ? 'bg-[#19352A] text-[#42D9A0] border border-[#16A36A]/50'
                        : 'text-[#A2B5AA] hover:text-[#F4F8F5]'
                    }`}
                  >
                    {st.label}
                  </button>
                ))}
              </div>

              <button
                type="button"
                disabled={isSavingPoolConfig}
                onClick={() =>
                  void handleUpdatePoolConfig({
                    autoFailoverEnabled: !activePoolConfig.autoFailoverEnabled
                  })
                }
                className={`px-3 py-2 rounded-xl border text-xs font-semibold flex items-center gap-1.5 cursor-pointer whitespace-nowrap ${
                  activePoolConfig.autoFailoverEnabled
                    ? 'bg-[#19352A] border-[#16A36A]/60 text-[#42D9A0]'
                    : 'bg-[#0B1512] border-[#19352A] text-[#A2B5AA]'
                }`}
              >
                <Zap className="w-3.5 h-3.5" />
                <span>Auto Failover: {activePoolConfig.autoFailoverEnabled ? 'ON' : 'OFF'}</span>
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
            {/* Add Key Form */}
            <form
              onSubmit={handleSaveApiKey}
              className="lg:col-span-5 bg-[#12231D] border border-[#19352A] rounded-2xl p-5 space-y-4"
            >
              <div className="flex items-center gap-2">
                <Shield className="w-4 h-4 text-[#42D9A0]" />
                <h2 className="text-sm font-bold text-[#F4F8F5]">
                  Add {activeProvider.name} Credential
                </h2>
              </div>
              <p className="text-[11px] text-[#A2B5AA]">
                Credentials are encrypted at rest with AES-256-GCM on our server and never returned to the browser. Private keys stay isolated to your account unless marked Shared Pool by an admin.
              </p>

              {isOwner && (
                <div className="space-y-1.5">
                  <label className="text-xs font-medium text-[#A2B5AA]">Key Scope</label>
                  <div className="grid grid-cols-3 gap-1.5 text-xs">
                    {(['personal', 'shared', 'admin'] as const).map((sc) => (
                      <button
                        key={sc}
                        type="button"
                        onClick={() => setNewKeyScope(sc)}
                        className={`py-2 rounded-lg font-medium capitalize cursor-pointer ${
                          newKeyScope === sc
                            ? 'bg-[#19352A] text-[#42D9A0] border border-[#16A36A]/50'
                            : 'bg-[#0B1512] text-[#A2B5AA] border border-[#19352A]'
                        }`}
                      >
                        {sc === 'shared' ? 'Shared Pool' : sc}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                <div className="sm:col-span-2 space-y-1.5">
                  <label className="text-xs font-medium text-[#A2B5AA]">Key Label</label>
                  <input
                    type="text"
                    value={newKeyLabel}
                    onChange={(e) => setNewKeyLabel(e.target.value)}
                    placeholder={`${activeProvider.shortName} Key ${String(providerKeys.length + 1).padStart(2, '0')}`}
                    className="w-full bg-[#0B1512] border border-[#19352A] rounded-xl px-3 py-2 text-xs text-[#F4F8F5]"
                  />
                </div>
                <div className="space-y-1.5">
                  <label className="text-xs font-medium text-[#A2B5AA]">Priority (1 = First)</label>
                  <input
                    type="number"
                    min={1}
                    value={newKeyPriority}
                    onChange={(e) => setNewKeyPriority(e.target.value)}
                    placeholder={String(providerKeys.length + 1)}
                    className="w-full bg-[#0B1512] border border-[#19352A] rounded-xl px-3 py-2 text-xs text-[#F4F8F5] font-mono"
                  />
                </div>
              </div>

              {activeProvider.credentialFields.map((field) => {
                const isRevealed = Boolean(revealedCredFields[field.key]);
                return (
                  <div key={field.key} className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <label className="text-xs font-medium text-[#A2B5AA]">
                        {field.label} {field.required ? '*' : ''}
                      </label>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => void handlePasteCredentialField(field.key)}
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-[#19352A] hover:bg-[#16A36A]/25 border border-[#16A36A]/40 text-[10px] font-medium text-[#42D9A0] cursor-pointer"
                          title="Paste from clipboard"
                        >
                          <ClipboardPaste className="w-3 h-3" />
                          <span>Paste</span>
                        </button>
                        <label
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-[#0B1512] hover:bg-[#19352A] border border-[#19352A] text-[10px] font-medium text-[#A2B5AA] hover:text-[#F4F8F5] cursor-pointer"
                          title="Load API key from .txt or .json file"
                        >
                          <Upload className="w-3 h-3" />
                          <span>File</span>
                          <input
                            type="file"
                            accept=".txt,.json,.key,.env,text/plain,application/json"
                            className="hidden"
                            onChange={(e) => {
                              const file = e.target.files?.[0] || null;
                              void handleLoadCredentialFile(field.key, file);
                              e.currentTarget.value = '';
                            }}
                          />
                        </label>
                      </div>
                    </div>
                    <div className="relative flex items-center">
                      <input
                        ref={(el) => {
                          credInputRefs.current[field.key] = el;
                        }}
                        type={field.secret && !isRevealed ? 'password' : 'text'}
                        autoComplete="off"
                        autoCapitalize="none"
                        autoCorrect="off"
                        spellCheck={false}
                        value={newKeyCreds[field.key] || ''}
                        onChange={(e) =>
                          setNewKeyCreds((prev) => ({ ...prev, [field.key]: e.target.value }))
                        }
                        placeholder={field.placeholder}
                        required={field.required}
                        className={`w-full bg-[#0B1512] border border-[#19352A] rounded-xl px-3 py-2 text-xs text-[#F4F8F5] font-mono select-text ${
                          field.secret ? 'pr-10' : ''
                        }`}
                      />
                      {field.secret && (
                        <button
                          type="button"
                          onClick={() =>
                            setRevealedCredFields((prev) => ({ ...prev, [field.key]: !isRevealed }))
                          }
                          className="absolute right-2.5 p-1 rounded text-[#A2B5AA] hover:text-[#F4F8F5] cursor-pointer"
                          title={isRevealed ? 'Hide key' : 'Show key (helps mobile Paste menu appear)'}
                          aria-label={isRevealed ? 'Hide key' : 'Show key'}
                        >
                          {isRevealed ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                        </button>
                      )}
                    </div>
                    {field.helperText && (
                      <p className="text-[10px] text-[#A2B5AA]/80">{field.helperText}</p>
                    )}
                  </div>
                );
              })}

              {/* Optional Per-Key Custom Caps (0 = Unlimited) */}
              <div className="rounded-xl bg-[#0B1512] border border-[#19352A] p-3 space-y-2 text-xs">
                <div className="text-[11px] font-medium text-[#A2B5AA]">
                  Per-Key Local Caps (Optional, 0 = Unlimited)
                </div>
                <div className="grid grid-cols-3 gap-2">
                  <label className="space-y-1 block">
                    <span className="text-[10px] text-[#A2B5AA]">Daily Chars</span>
                    <input
                      type="number"
                      min={0}
                      value={newKeyCustomDailyChars}
                      onChange={(e) => setNewKeyCustomDailyChars(e.target.value)}
                      className="w-full bg-[#12231D] border border-[#19352A] rounded px-2 py-1 text-xs text-[#F4F8F5] font-mono"
                    />
                  </label>
                  <label className="space-y-1 block">
                    <span className="text-[10px] text-[#A2B5AA]">Monthly Chars</span>
                    <input
                      type="number"
                      min={0}
                      value={newKeyCustomMonthlyChars}
                      onChange={(e) => setNewKeyCustomMonthlyChars(e.target.value)}
                      className="w-full bg-[#12231D] border border-[#19352A] rounded px-2 py-1 text-xs text-[#F4F8F5] font-mono"
                    />
                  </label>
                  <label className="space-y-1 block">
                    <span className="text-[10px] text-[#A2B5AA]">Daily Reqs</span>
                    <input
                      type="number"
                      min={0}
                      value={newKeyCustomDailyReqs}
                      onChange={(e) => setNewKeyCustomDailyReqs(e.target.value)}
                      className="w-full bg-[#12231D] border border-[#19352A] rounded px-2 py-1 text-xs text-[#F4F8F5] font-mono"
                    />
                  </label>
                </div>
              </div>

              {isOwner && newKeyScope === 'shared' && (
                <div className="rounded-xl bg-[#0B1512] border border-[#19352A] p-3.5 space-y-3 text-xs">
                  <div className="font-semibold text-[#42D9A0]">
                    Shared Pool Governance &amp; Per-User Limits
                  </div>
                  <div className="grid grid-cols-3 gap-2">
                    <label className="space-y-1 block">
                      <span className="text-[10px] text-[#A2B5AA]">Daily Chars/User</span>
                      <input
                        type="number"
                        min={0}
                        value={newKeyDailyChars}
                        onChange={(e) => setNewKeyDailyChars(e.target.value)}
                        className="w-full bg-[#12231D] border border-[#19352A] rounded px-2 py-1 text-xs text-[#F4F8F5] font-mono"
                      />
                    </label>
                    <label className="space-y-1 block">
                      <span className="text-[10px] text-[#A2B5AA]">Monthly Chars</span>
                      <input
                        type="number"
                        min={0}
                        value={newKeyMonthlyChars}
                        onChange={(e) => setNewKeyMonthlyChars(e.target.value)}
                        className="w-full bg-[#12231D] border border-[#19352A] rounded px-2 py-1 text-xs text-[#F4F8F5] font-mono"
                      />
                    </label>
                    <label className="space-y-1 block">
                      <span className="text-[10px] text-[#A2B5AA]">Daily Reqs</span>
                      <input
                        type="number"
                        min={0}
                        value={newKeyDailyReqs}
                        onChange={(e) => setNewKeyDailyReqs(e.target.value)}
                        className="w-full bg-[#12231D] border border-[#19352A] rounded px-2 py-1 text-xs text-[#F4F8F5] font-mono"
                      />
                    </label>
                  </div>

                  <label className="space-y-1 block">
                    <span className="text-[10px] text-[#A2B5AA]">
                      Allowed User Emails (comma-separated, blank = all users)
                    </span>
                    <input
                      type="text"
                      value={newKeyAllowedEmails}
                      onChange={(e) => setNewKeyAllowedEmails(e.target.value)}
                      placeholder="user1@gmail.com, user2@gmail.com"
                      className="w-full bg-[#12231D] border border-[#19352A] rounded px-2.5 py-1.5 text-xs text-[#F4F8F5]"
                    />
                  </label>

                  <div className="flex flex-wrap gap-4 pt-1">
                    {activeProvider.supportsVoiceCloning && (
                      <label className="flex items-center gap-2 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={newKeyAllowCloning}
                          onChange={(e) => setNewKeyAllowCloning(e.target.checked)}
                          className="accent-[#16A36A]"
                        />
                        <span>Allow Voice Cloning on Shared Key</span>
                      </label>
                    )}
                    {activeProvider.supportsNativeStt && (
                      <label className="flex items-center gap-2 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={newKeyAllowStt}
                          onChange={(e) => setNewKeyAllowStt(e.target.checked)}
                          className="accent-[#16A36A]"
                        />
                        <span>Allow Native STT</span>
                      </label>
                    )}
                  </div>
                </div>
              )}

              {keyActionErr && (
                <div className="rounded-xl bg-red-950/50 border border-red-700/50 px-3 py-2 text-xs text-red-200">
                  {keyActionErr}
                </div>
              )}
              {keyActionMsg && (
                <div className="rounded-xl bg-[#19352A] border border-[#16A36A]/50 px-3 py-2 text-xs text-[#42D9A0]">
                  {keyActionMsg}
                </div>
              )}

              <button
                type="submit"
                disabled={isSavingKey}
                className="w-full py-2.5 px-4 rounded-xl bg-[#16A36A] hover:bg-[#16A36A]/90 disabled:opacity-50 text-xs font-semibold text-[#F4F8F5] flex items-center justify-center gap-2 cursor-pointer"
              >
                {isSavingKey ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>Encrypting &amp; Verifying...</span>
                  </>
                ) : (
                  <>
                    <KeyRound className="w-4 h-4" />
                    <span>Save &amp; Test Connection</span>
                  </>
                )}
              </button>
            </form>

            {/* Provider Key Pool Dashboard */}
            <div className="lg:col-span-7 bg-[#12231D] border border-[#19352A] rounded-2xl p-5 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-bold text-[#F4F8F5]">
                  {activeProvider.name} Key Pool Dashboard ({providerKeys.length})
                </h3>
                <span className="text-[11px] font-mono text-[#A2B5AA]">
                  {providerKeys.filter((k) => k.isActive && !k.isRevoked && k.healthState === 'healthy').length} healthy
                </span>
              </div>

              {providerKeys.length === 0 ? (
                <p className="text-xs text-[#A2B5AA] py-8 text-center">
                  No {activeProvider.name} keys configured yet. Add API Key 01, 02, ... on the left to build a failover pool.
                </p>
              ) : (
                <div className="space-y-3">
                  {[...providerKeys]
                    .sort((a, b) => (a.priority || 1) - (b.priority || 1))
                    .map((k) => {
                      const canManage = k.scope === 'personal' ? k.isCallerOwned : isOwner;
                      const badge = getKeyHealthBadgeInfo(k);
                      const isEditing = editingKeyId === k.keyId;
                      const isErrOpen = expandedErrorKeyId === k.keyId;

                      return (
                        <div
                          key={k.keyId}
                          className="rounded-xl bg-[#0B1512] border border-[#19352A] p-4 space-y-3"
                        >
                          {/* Row Header: Name, Priority, Scope, Health Badge + Masked Key + Actions */}
                          <div className="flex flex-wrap items-start justify-between gap-3">
                            <div className="min-w-0 space-y-1">
                              <div className="text-xs font-semibold text-[#F4F8F5] flex items-center gap-2 flex-wrap">
                                <span className="px-1.5 py-0.5 rounded bg-[#12231D] border border-[#19352A] font-mono text-[10px] text-[#42D9A0]">
                                  #{k.priority || 1}
                                </span>
                                <span className="truncate">{k.label}</span>
                                <span className="text-[10px] uppercase font-mono text-[#A2B5AA]">
                                  {k.scope === 'shared' ? 'Shared Pool' : k.scope}
                                </span>
                                <span
                                  className={`px-2 py-0.5 rounded-md border text-[10px] font-semibold ${badge.badgeClass}`}
                                >
                                  {badge.label}
                                </span>
                              </div>
                              <div className="text-[11px] font-mono text-[#A2B5AA]">
                                {k.maskedHint}
                                {k.remotePlanSummary ? ` · ${k.remotePlanSummary}` : ''}
                              </div>
                            </div>

                            <div className="flex items-center gap-1.5 flex-wrap">
                              {!k.isRevoked && (
                                <button
                                  type="button"
                                  onClick={() => void handleTestKey(k.keyId)}
                                  disabled={testingKeyId === k.keyId}
                                  className="px-2.5 py-1.5 rounded-lg bg-[#12231D] hover:bg-[#19352A] border border-[#19352A] text-[11px] text-[#F4F8F5] flex items-center gap-1 cursor-pointer whitespace-nowrap"
                                >
                                  {testingKeyId === k.keyId ? (
                                    <Loader2 className="w-3 h-3 animate-spin" />
                                  ) : (
                                    <CheckCircle2 className="w-3 h-3 text-[#42D9A0]" />
                                  )}
                                  <span>Test</span>
                                </button>
                              )}

                              {canManage && !k.isRevoked && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    isEditing ? setEditingKeyId(null) : startEditingKey(k)
                                  }
                                  className="px-2.5 py-1.5 rounded-lg bg-[#12231D] hover:bg-[#19352A] border border-[#19352A] text-[11px] text-[#A2B5AA] hover:text-[#F4F8F5] flex items-center gap-1 cursor-pointer whitespace-nowrap"
                                >
                                  <Pencil className="w-3 h-3" />
                                  <span>{isEditing ? 'Cancel' : 'Edit'}</span>
                                </button>
                              )}

                              {canManage && !k.isRevoked && (
                                <button
                                  type="button"
                                  onClick={() => void handleToggleKeyActive(k)}
                                  className="px-2.5 py-1.5 rounded-lg bg-[#12231D] border border-[#19352A] text-[11px] text-[#A2B5AA] hover:text-[#F4F8F5] cursor-pointer whitespace-nowrap"
                                >
                                  {k.isActive ? 'Disable' : 'Enable'}
                                </button>
                              )}

                              {canManage &&
                                !k.isRevoked &&
                                k.isActive &&
                                k.healthState !== 'healthy' && (
                                  <button
                                    type="button"
                                    onClick={() => void handleResetKeyHealth(k)}
                                    className="px-2.5 py-1.5 rounded-lg bg-[#19352A] border border-[#16A36A]/50 text-[11px] text-[#42D9A0] flex items-center gap-1 cursor-pointer whitespace-nowrap"
                                    title="Restore healthy pool status"
                                  >
                                    <RotateCcw className="w-3 h-3" />
                                    <span>Reset</span>
                                  </button>
                                )}

                              <button
                                type="button"
                                onClick={() => setActiveTab('usage')}
                                className="px-2.5 py-1.5 rounded-lg bg-[#12231D] border border-[#19352A] text-[11px] text-[#A2B5AA] hover:text-[#F4F8F5] cursor-pointer whitespace-nowrap"
                              >
                                Usage
                              </button>

                              {canManage && !k.isRevoked && (
                                <button
                                  type="button"
                                  onClick={() => void handleRevokeOrDeleteKey(k.keyId, false)}
                                  className="px-2 py-1.5 rounded-lg bg-amber-950/40 border border-amber-700/40 text-[11px] text-amber-300 cursor-pointer whitespace-nowrap"
                                >
                                  Revoke
                                </button>
                              )}

                              {canManage && (
                                <button
                                  type="button"
                                  onClick={() => void handleRevokeOrDeleteKey(k.keyId, true)}
                                  title="Delete permanently"
                                  className="p-1.5 rounded-lg bg-red-950/40 border border-red-800/40 text-red-300 cursor-pointer"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              )}
                            </div>
                          </div>

                          {/* Isolated Key Metrics Grid */}
                          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[11px]">
                            <div className="bg-[#12231D] border border-[#19352A] rounded-lg px-2.5 py-2">
                              <div className="text-[#A2B5AA] text-[10px]">Quota Status</div>
                              <div className="font-mono tabular-nums text-[#F4F8F5] mt-0.5 truncate">
                                {k.providerSupportsRemoteQuota &&
                                typeof k.remoteQuotaRemaining === 'number'
                                  ? `${k.remoteQuotaRemaining.toLocaleString()}${
                                      typeof k.remoteQuotaLimit === 'number'
                                        ? ` / ${k.remoteQuotaLimit.toLocaleString()}`
                                        : ''
                                    } left`
                                  : 'Local Usage Only'}
                              </div>
                            </div>

                            <div className="bg-[#12231D] border border-[#19352A] rounded-lg px-2.5 py-2">
                              <div className="text-[#A2B5AA] text-[10px]">Today / Month Chars</div>
                              <div className="font-mono tabular-nums text-[#42D9A0] mt-0.5 truncate">
                                {k.keyUsageTodayChars.toLocaleString()} / {k.keyUsageMonthChars.toLocaleString()}
                              </div>
                            </div>

                            <div className="bg-[#12231D] border border-[#19352A] rounded-lg px-2.5 py-2">
                              <div className="text-[#A2B5AA] text-[10px]">Total Usage</div>
                              <div className="font-mono tabular-nums text-[#F4F8F5] mt-0.5 truncate">
                                {k.keyUsageTotalChars.toLocaleString()} ch · {k.keyUsageTotalRequests} req
                              </div>
                            </div>

                            <div className="bg-[#12231D] border border-[#19352A] rounded-lg px-2.5 py-2">
                              <div className="text-[#A2B5AA] text-[10px]">Last Used</div>
                              <div className="text-[#F4F8F5] mt-0.5 truncate">
                                {formatShortTimestamp(k.lastUsedAt)}
                              </div>
                            </div>
                          </div>

                          {/* Inline Edit Priority & Custom Caps */}
                          {isEditing && (
                            <div className="rounded-lg bg-[#12231D] border border-[#16A36A]/40 p-3 space-y-2.5 text-xs">
                              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                                <label className="sm:col-span-2 space-y-1 block">
                                  <span className="text-[10px] text-[#A2B5AA]">Key Label</span>
                                  <input
                                    type="text"
                                    value={editKeyLabel}
                                    onChange={(e) => setEditKeyLabel(e.target.value)}
                                    className="w-full bg-[#0B1512] border border-[#19352A] rounded px-2.5 py-1.5 text-xs text-[#F4F8F5]"
                                  />
                                </label>
                                <label className="space-y-1 block">
                                  <span className="text-[10px] text-[#A2B5AA]">Priority</span>
                                  <input
                                    type="number"
                                    min={1}
                                    value={editKeyPriority}
                                    onChange={(e) => setEditKeyPriority(e.target.value)}
                                    className="w-full bg-[#0B1512] border border-[#19352A] rounded px-2.5 py-1.5 text-xs text-[#F4F8F5] font-mono"
                                  />
                                </label>
                              </div>
                              <div className="grid grid-cols-3 gap-2">
                                <label className="space-y-1 block">
                                  <span className="text-[10px] text-[#A2B5AA]">Daily Char Cap</span>
                                  <input
                                    type="number"
                                    min={0}
                                    value={editKeyDailyChars}
                                    onChange={(e) => setEditKeyDailyChars(e.target.value)}
                                    className="w-full bg-[#0B1512] border border-[#19352A] rounded px-2 py-1 text-xs text-[#F4F8F5] font-mono"
                                  />
                                </label>
                                <label className="space-y-1 block">
                                  <span className="text-[10px] text-[#A2B5AA]">Monthly Char Cap</span>
                                  <input
                                    type="number"
                                    min={0}
                                    value={editKeyMonthlyChars}
                                    onChange={(e) => setEditKeyMonthlyChars(e.target.value)}
                                    className="w-full bg-[#0B1512] border border-[#19352A] rounded px-2 py-1 text-xs text-[#F4F8F5] font-mono"
                                  />
                                </label>
                                <label className="space-y-1 block">
                                  <span className="text-[10px] text-[#A2B5AA]">Daily Req Cap</span>
                                  <input
                                    type="number"
                                    min={0}
                                    value={editKeyDailyReqs}
                                    onChange={(e) => setEditKeyDailyReqs(e.target.value)}
                                    className="w-full bg-[#0B1512] border border-[#19352A] rounded px-2 py-1 text-xs text-[#F4F8F5] font-mono"
                                  />
                                </label>
                              </div>
                              <div className="flex justify-end gap-2">
                                <button
                                  type="button"
                                  onClick={() => void handleSaveKeyEdits(k.keyId)}
                                  className="px-3 py-1.5 rounded-lg bg-[#16A36A] text-xs font-semibold text-[#F4F8F5] cursor-pointer"
                                >
                                  Save Key Settings
                                </button>
                              </div>
                            </div>
                          )}

                          {/* Connection Message, Last Error & Expandable Error History */}
                          <div className="space-y-1.5">
                            {k.lastTestMessage && (
                              <div
                                className={`text-[11px] ${
                                  k.lastTestOk ? 'text-[#42D9A0]' : 'text-red-300'
                                }`}
                              >
                                {k.lastTestMessage}
                              </div>
                            )}

                            {k.lastErrorMessage && (
                              <div className="rounded-lg bg-red-950/30 border border-red-800/40 px-2.5 py-2 text-[11px] text-red-200 space-y-1.5">
                                <div className="flex items-center justify-between gap-2">
                                  <span className="truncate">
                                    Last Error ({formatShortTimestamp(k.lastErrorAt)}):{' '}
                                    {k.lastErrorMessage}
                                  </span>
                                  {k.errorHistory && k.errorHistory.length > 0 && (
                                    <button
                                      type="button"
                                      onClick={() =>
                                        setExpandedErrorKeyId(isErrOpen ? null : k.keyId)
                                      }
                                      className="text-[10px] text-red-300 hover:underline flex items-center gap-0.5 shrink-0 cursor-pointer"
                                    >
                                      <span>History ({k.errorHistory.length})</span>
                                      {isErrOpen ? (
                                        <ChevronUp className="w-3 h-3" />
                                      ) : (
                                        <ChevronDown className="w-3 h-3" />
                                      )}
                                    </button>
                                  )}
                                </div>

                                {isErrOpen && k.errorHistory && (
                                  <div className="border-t border-red-800/30 pt-1.5 space-y-1 max-h-36 overflow-y-auto">
                                    {k.errorHistory.map((errItem, errIdx) => (
                                      <div
                                        key={`${errItem.timestamp}_${errItem.code}_${errIdx}`}
                                        className="text-[10px] text-red-200/90 flex flex-wrap items-center justify-between gap-1"
                                      >
                                        <span>
                                          [{errItem.operation} · {errItem.category}] {errItem.message}
                                          {errItem.failoverTriggered ? ' (Failover triggered)' : ''}
                                        </span>
                                        <span className="font-mono text-red-300/70">
                                          {formatShortTimestamp(errItem.timestamp)}
                                        </span>
                                      </div>
                                    ))}
                                  </div>
                                )}
                              </div>
                            )}
                          </div>
                        </div>
                      );
                    })}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* TAB 6: PRIVATE GENERATION HISTORY & USAGE QUOTA DASHBOARD */}
      {activeTab === 'usage' && (
        <div className="space-y-5">
          {/* Usage Totals */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div className="bg-[#12231D] border border-[#19352A] rounded-2xl p-4">
              <div className="text-[11px] text-[#A2B5AA]">Total API Requests</div>
              <div className="text-xl font-bold font-mono tabular-nums text-[#F4F8F5] mt-1">
                {(usageSummary?.totals.requestsCount || 0).toLocaleString()}
              </div>
            </div>
            <div className="bg-[#12231D] border border-[#19352A] rounded-2xl p-4">
              <div className="text-[11px] text-[#A2B5AA]">Characters Synthesized</div>
              <div className="text-xl font-bold font-mono tabular-nums text-[#42D9A0] mt-1">
                {(usageSummary?.totals.charsUsed || 0).toLocaleString()}
              </div>
            </div>
            <div className="bg-[#12231D] border border-[#19352A] rounded-2xl p-4">
              <div className="text-[11px] text-[#A2B5AA]">Audio Duration</div>
              <div className="text-xl font-bold font-mono tabular-nums text-[#F4F8F5] mt-1">
                {formatDuration(usageSummary?.totals.audioSeconds || 0)}
              </div>
            </div>
            <div className="bg-[#12231D] border border-[#19352A] rounded-2xl p-4">
              <div className="text-[11px] text-[#A2B5AA]">Clones &amp; SRT Jobs</div>
              <div className="text-xl font-bold font-mono tabular-nums text-[#F4F8F5] mt-1">
                {(usageSummary?.totals.clonesCreated || 0)} / {(usageSummary?.totals.srtJobsRun || 0)}
              </div>
            </div>
          </div>

          {/* Private Generation History */}
          <section className="bg-[#12231D] border border-[#19352A] rounded-2xl p-5 space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-bold text-[#F4F8F5]">
                Private External Studio History ({history.length})
              </h3>
              {loadingUsage && <Loader2 className="w-4 h-4 text-[#42D9A0] animate-spin" />}
            </div>

            {history.length === 0 ? (
              <p className="text-xs text-[#A2B5AA] py-6 text-center">
                No External Voice Studio audio generations recorded for your account yet.
              </p>
            ) : (
              <div className="divide-y divide-[#19352A]">
                {history.map((item) => (
                  <div
                    key={item.generationId}
                    className="py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                  >
                    <div className="min-w-0 space-y-1">
                      <div className="text-xs font-semibold text-[#F4F8F5] flex items-center gap-2 flex-wrap">
                        <span>{item.providerName}</span>
                        <span className="text-[#A2B5AA]">·</span>
                        <span className="text-[#42D9A0]">{item.voiceName}</span>
                        <span className="font-mono text-[11px] text-[#A2B5AA] tabular-nums">
                          {formatDuration(item.durationSeconds)} · {item.charCount} chars
                        </span>
                      </div>
                      <p className="text-xs text-[#A2B5AA] truncate">{item.textPreview}</p>
                    </div>

                    <div className="flex items-center gap-2 flex-wrap shrink-0">
                      <audio
                        controls
                        preload="none"
                        src={buildAuthenticatedMediaUrl(item.mp3Url)}
                        className="h-8 w-44"
                      />
                      <button
                        type="button"
                        onClick={() =>
                          void downloadAuthenticatedAudioBlob(
                            item.wavUrl,
                            `${item.providerId}_${item.generationId}.wav`
                          )
                        }
                        className="px-2.5 py-1.5 rounded-lg bg-[#0B1512] border border-[#19352A] text-[11px] text-[#F4F8F5] cursor-pointer"
                      >
                        WAV
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setLatestGeneration(item);
                          void handleGenerateSrtFromTarget(item, false);
                        }}
                        className="px-2.5 py-1.5 rounded-lg bg-[#19352A] border border-[#16A36A]/40 text-[11px] font-semibold text-[#42D9A0] cursor-pointer whitespace-nowrap"
                      >
                        To SRT
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleDeleteHistoryItem(item.generationId)}
                        className="p-1.5 rounded-lg bg-red-950/40 text-red-300 border border-red-800/40 cursor-pointer"
                        title="Delete"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* Per-Provider Breakdown */}
          {usageSummary && usageSummary.byProvider.length > 0 && (
            <section className="bg-[#12231D] border border-[#19352A] rounded-2xl p-5 space-y-3">
              <h3 className="text-sm font-bold text-[#F4F8F5]">Usage by Provider</h3>
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-[#19352A] text-[#A2B5AA]">
                      <th className="py-2 pr-4 font-medium whitespace-nowrap">Provider</th>
                      <th className="py-2 pr-4 font-medium whitespace-nowrap">Requests</th>
                      <th className="py-2 pr-4 font-medium whitespace-nowrap">Characters</th>
                      <th className="py-2 font-medium whitespace-nowrap">Audio Generated</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#19352A]/60">
                    {usageSummary.byProvider.map((row) => (
                      <tr key={row.providerId}>
                        <td className="py-2.5 pr-4 font-semibold text-[#F4F8F5]">
                          {row.providerName}
                        </td>
                        <td className="py-2.5 pr-4 font-mono tabular-nums text-[#F4F8F5]">
                          {row.requestsCount}
                        </td>
                        <td className="py-2.5 pr-4 font-mono tabular-nums text-[#42D9A0]">
                          {row.charsUsed.toLocaleString()}
                        </td>
                        <td className="py-2.5 font-mono tabular-nums text-[#A2B5AA]">
                          {formatDuration(row.audioSeconds)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}
        </div>
      )}
    </div>
  );
};
