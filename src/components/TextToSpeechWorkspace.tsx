import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Volume2,
  Play,
  Download,
  Sparkles,
  ShieldCheck,
  Lock,
  Crown,
  CheckCircle2,
  AlertCircle,
  Loader2,
  RefreshCw,
  FileAudio,
  Sliders,
  Captions,
  ArrowLeft,
  Check,
  Info,
  Clock,
  ChevronDown,
  ChevronUp,
  Trash2
} from 'lucide-react';
import type {
  CloningLanguageCode,
  TtsCharacterVoice,
  VoiceAudioQualityMode,
  VoiceCloneResult
} from '../types/voicelab';
import type { VoiceToSrtHandoff } from './VoiceCloningWorkspace';
import {
  buildAuthenticatedMediaUrl,
  downloadAuthenticatedAudioBlob,
  ensureSessionInitialized,
  fetchApiJson
} from '../utils/apiClient';
import {
  ALL_RECOGNIZED_TAG_LIST,
  buildEmotionPreservingChunks,
  parseEmotionTaggedScript
} from '../utils/emotionTagParser';
import { normalizeBengaliForTts } from '../utils/bengaliTextNormalizer';
import { validateSameLanguageText } from '../data/researchAndConfigs';
import { buildSrtSegmentsFromVoiceClone } from '../utils/voiceToSrt';
import {
  completeOperation,
  failOperation,
  startOperation,
  updateOperationStage
} from '../utils/activityManager';
import { useFirebaseAuth } from '../contexts/FirebaseAuthContext';

interface TextToSpeechWorkspaceProps {
  onNavigateBackToDashboard?: () => void;
  onSendToSrtEditor?: (handoff: VoiceToSrtHandoff) => void;
  onActivityComplete?: (info: {
    languageLabel: string;
    downloadUrl?: string;
    downloadFilename?: string;
  }) => void;
}

type SupportedLanguageCapability = {
  supported: boolean;
  voiceCount: number;
  engineLabel: string;
  unavailableReason?: string;
};

const TTS_SAMPLE_PRESETS_BY_LANGUAGE: Record<
  CloningLanguageCode,
  Array<{
    id: string;
    label: string;
    badge: string;
    text: string;
  }>
> = {
  bn: [
    {
      id: 'bn_pronunciation_core',
      label: 'বাংলা উচ্চারণ পরীক্ষা (সামান্য · আসলে · রুলস)',
      badge: 'Pronunciation QA',
      text: 'আসলে সামান্য কিছু রুলস মেনে চললে বাংলা উচ্চারণ এবং কণ্ঠস্বর একদম স্বাভাবিক, স্পষ্ট ও মানুষের মতো প্রাণবন্ত শোনায়।'
    },
    {
      id: 'bn_storytelling_natural',
      label: 'গল্প ও স্মৃতিচারণ (Natural Storytelling)',
      badge: 'Expressive',
      text: '[calm] একপাশে পানি পড়ত বলে আম্মা রাতে কয়েকবার উঠে বিছানা সরাতেন। [pause] মাঝেমাঝে ঘুম ভেঙে দেখতাম আব্বা আমাদের মশারির নিচের অংশটা যত্ন করে গুঁজে দিচ্ছেন।'
    },
    {
      id: 'bn_long_multi_chunk',
      label: 'দীর্ঘ স্ক্রিপ্ট ও মাল্টি-চাঙ্ক পরীক্ষা (Long Script)',
      badge: 'Multi-Chunk',
      text: '[expressive] আসলে সামান্য চেষ্টা করলেই প্রযুক্তির মাধ্যমে বাংলা ভাষার স্বাভাবিক ছন্দ, যুক্তাক্ষর এবং আবেগ নিখুঁতভাবে ফুটিয়ে তোলা সম্ভব। [pause] আমাদের এই নতুন টেক্সট টু স্পিচ সিস্টেমে অ্যাডমিনের ক্লোন করা আসল কণ্ঠস্বর ব্যবহার করা হয়েছে, যাতে প্রতিটি বাক্যে একই মানুষের স্বাভাবিক উচ্চারণ ও কণ্ঠের গভীরতা বজায় থাকে। [confidently] দীর্ঘ স্ক্রিপ্ট বা বড় গল্পের ক্ষেত্রেও এই কণ্ঠস্বর কোনো রোবটিক ভাব ছাড়াই একদম মানুষের মতো স্পষ্ট ও প্রাণবন্তভাবে কথা বলে।'
    }
  ],
  hi: [
    {
      id: 'hi_natural_welcome',
      label: 'हिन्दी स्वाभाविक उच्चारण (Natural Hindi)',
      badge: 'Native Hindi',
      text: 'नमस्ते, वॉयसलैब एआई में आपका स्वागत है। सही उच्चारण और स्वाभाविक लय के साथ हिन्दी टेक्स्ट टू स्पीच बिल्कुल स्पष्ट और सजीव सुनाई देता है।'
    },
    {
      id: 'hi_story_expressive',
      label: 'कहानी और भावनात्मक संवाद (Storytelling)',
      badge: 'Expressive',
      text: '[calm] शाम की हल्की बारिश में हर गली शांत थी। [pause] [confidently] तभी स्टेशन की ओर से एक पुरानी याद ताज़ा हो उठी और मन में नई उम्मीद जाग गई।'
    }
  ],
  en: [
    {
      id: 'en_studio_intro',
      label: 'Natural Studio Narration (English)',
      badge: 'Studio Clarity',
      text: 'Welcome to VoiceLab AI. Clear pacing, natural intonation, and studio-grade mastering make spoken English sound warm, balanced, and expressive.'
    },
    {
      id: 'en_expressive_story',
      label: 'Expressive Storytelling (Multi-Clause)',
      badge: 'Expressive',
      text: '[calm] For years, the old lighthouse stood quiet above the winter sea. [pause] [confidently] Tonight, its steady beam returned across the harbour with crystal clarity.'
    }
  ]
};

const ALL_PRESET_TEXTS_SET = new Set(
  Object.values(TTS_SAMPLE_PRESETS_BY_LANGUAGE)
    .flat()
    .map((p) => p.text.trim())
);

const LANGUAGE_OPTIONS: Array<{
  code: CloningLanguageCode;
  nativeName: string;
  englishName: string;
  placeholder: string;
  priorityBadge?: string;
}> = [
  {
    code: 'bn',
    nativeName: 'বাংলা',
    englishName: 'Bengali',
    placeholder:
      'এখানে বাংলা টেক্সট লিখুন... যেমন: আসলে সামান্য কিছু রুলস মেনে চললে বাংলা উচ্চারণ একদম স্বাভাবিক ও স্পষ্ট শোনায়।',
    priorityBadge: 'Default · Cloned Character'
  },
  {
    code: 'hi',
    nativeName: 'हिन्दी',
    englishName: 'Hindi',
    placeholder:
      'यहाँ हिन्दी (देवनागरी) टेक्स्ट लिखें... जैसे: नमस्ते, वॉयसलैब एआई में आपका स्वागत है।'
  },
  {
    code: 'en',
    nativeName: 'English',
    englishName: 'English',
    placeholder:
      'Type or paste English text here... e.g. Welcome to VoiceLab AI. Native English studio speech is ready.'
  }
];

function splitSentencesForPreview(inputText: string): string[] {
  const clean = inputText.replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  return clean
    .split(/(?<=[.!?।॥\n])\s+/u)
    .map((s) => s.trim())
    .filter(Boolean);
}

function resolveTtsResultTimestampMs(item: VoiceCloneResult): number {
  if (typeof item.createdAtMs === 'number' && Number.isFinite(item.createdAtMs)) {
    return item.createdAtMs;
  }
  const parsed = item.createdAt ? Date.parse(item.createdAt) : NaN;
  return Number.isFinite(parsed) ? parsed : Date.now();
}

function formatTtsCreationTime(item: VoiceCloneResult): string {
  try {
    return new Date(resolveTtsResultTimestampMs(item)).toLocaleString([], {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    });
  } catch {
    return 'Just now';
  }
}

function mergeUniqueHistoryByJobId(items: VoiceCloneResult[]): VoiceCloneResult[] {
  const seen = new Set<string>();
  const deduped: VoiceCloneResult[] = [];
  for (const item of items) {
    if (!item || typeof item.jobId !== 'string' || !item.jobId.startsWith('tts_')) continue;
    if (!item.wavUrl || !item.wavUrl.startsWith('/api/audio/generated/')) continue;
    if (seen.has(item.jobId)) continue;
    seen.add(item.jobId);
    deduped.push(item);
  }
  return deduped.sort((a, b) => resolveTtsResultTimestampMs(b) - resolveTtsResultTimestampMs(a));
}

export const TextToSpeechWorkspace: React.FC<TextToSpeechWorkspaceProps> = ({
  onNavigateBackToDashboard,
  onSendToSrtEditor,
  onActivityComplete
}) => {
  const { user, isOwner } = useFirebaseAuth();

  const [characterVoices, setCharacterVoices] = useState<TtsCharacterVoice[]>([]);
  const [supportedLanguages, setSupportedLanguages] = useState<
    Partial<Record<CloningLanguageCode, SupportedLanguageCapability>>
  >({});
  const [defaultCharacterVoiceId, setDefaultCharacterVoiceId] = useState<string>('');
  const [selectedVoiceId, setSelectedVoiceId] = useState<string>('');
  const [canManageDefaultVoice, setCanManageDefaultVoice] = useState<boolean>(false);
  const [loadingVoices, setLoadingVoices] = useState<boolean>(true);
  const [settingDefaultVoiceId, setSettingDefaultVoiceId] = useState<string | null>(null);
  const [defaultVoiceBanner, setDefaultVoiceBanner] = useState<string | null>(null);

  const [selectedLanguage, setSelectedLanguage] = useState<CloningLanguageCode>('bn');
  const [text, setText] = useState<string>(TTS_SAMPLE_PRESETS_BY_LANGUAGE.bn[0].text);
  const [audioQuality, setAudioQuality] = useState<VoiceAudioQualityMode>('studio');
  const [speakingSpeed, setSpeakingSpeed] = useState<number>(1.0);
  const [showPhoneticPreview, setShowPhoneticPreview] = useState<boolean>(false);

  const [isGenerating, setIsGenerating] = useState<boolean>(false);
  const [activeJobId, setActiveJobId] = useState<string | null>(null);
  const [progressStageLabel, setProgressStageLabel] = useState<string>('');
  const [progressPct, setProgressPct] = useState<number | null>(null);
  const [completedChunks, setCompletedChunks] = useState<number | undefined>(undefined);
  const [totalChunks, setTotalChunks] = useState<number | undefined>(undefined);

  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [result, setResult] = useState<VoiceCloneResult | null>(null);
  const [recentOutputs, setRecentOutputs] = useState<VoiceCloneResult[]>([]);
  const [usedVoiceSnapshot, setUsedVoiceSnapshot] = useState<TtsCharacterVoice | null>(null);
  const [downloadingFormat, setDownloadingFormat] = useState<'wav' | 'mp3' | null>(null);
  const [downloadingHistoryJobId, setDownloadingHistoryJobId] = useState<string | null>(null);
  const [deletingHistoryJobId, setDeletingHistoryJobId] = useState<string | null>(null);
  const [showVoiceDetails, setShowVoiceDetails] = useState<boolean>(false);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const resultSectionRef = useRef<HTMLElement | null>(null);
  const primaryAudioRef = useRef<HTMLAudioElement | null>(null);
  const pollAbortRef = useRef<boolean>(false);
  const isSubmittingRef = useRef<boolean>(false);
  const activeRecoveryJobIdRef = useRef<string | null>(null);
  const selectedLanguageRef = useRef<CloningLanguageCode>(selectedLanguage);
  selectedLanguageRef.current = selectedLanguage;
  const userRef = useRef(user);
  userRef.current = user;

  const buildAuthHeaders = useCallback(async (): Promise<Record<string, string>> => {
    const headers: Record<string, string> = {};
    const currentUser = userRef.current;
    if (currentUser) {
      const token = await currentUser.getIdToken().catch(() => null);
      if (token) {
        headers.Authorization = `Bearer ${token}`;
      }
    }
    return headers;
  }, []);

  const pickBestVoiceForLanguage = useCallback(
    (
      voices: TtsCharacterVoice[],
      lang: CloningLanguageCode,
      preferredVoiceId?: string,
      defaultVoiceId?: string
    ): string => {
      const compatible = voices.filter((v) => v.language === lang);
      if (compatible.length === 0) return '';
      if (preferredVoiceId) {
        const prevCompatible = compatible.find((v) => v.voiceId === preferredVoiceId);
        if (prevCompatible) return prevCompatible.voiceId;
      }
      const defaultMatch = defaultVoiceId
        ? compatible.find((v) => v.voiceId === defaultVoiceId)
        : undefined;
      if (defaultMatch) return defaultMatch.voiceId;
      const clonedPublicOrUser = compatible.find((v) => !v.isBuiltinStudioVoice);
      return clonedPublicOrUser ? clonedPublicOrUser.voiceId : compatible[0].voiceId;
    },
    []
  );

  const loadCharacterVoices = useCallback(
    async (targetLangOverride?: CloningLanguageCode) => {
      setLoadingVoices(true);
      try {
        await ensureSessionInitialized(false);
        const authHeaders = await buildAuthHeaders();
        const data = await fetchApiJson<{
          characterVoices: TtsCharacterVoice[];
          defaultCharacterVoiceId: string;
          supportedLanguages?: Partial<Record<CloningLanguageCode, SupportedLanguageCapability>>;
          canManageDefaultVoice: boolean;
        }>('/api/tts/character-voices', {
          method: 'GET',
          headers: authHeaders
        });

        const voices = Array.isArray(data.characterVoices)
          ? data.characterVoices.filter(
              (v) => v.voiceEngineType === 'studio_neural_tts' || v.hasConditioningAudio
            )
          : [];
        setCharacterVoices(voices);
        setSupportedLanguages(data.supportedLanguages || {});
        setDefaultCharacterVoiceId(data.defaultCharacterVoiceId || '');
        setCanManageDefaultVoice(Boolean(data.canManageDefaultVoice || isOwner));

        const activeLang = targetLangOverride || selectedLanguageRef.current;
        setSelectedVoiceId((prev) =>
          pickBestVoiceForLanguage(voices, activeLang, prev, data.defaultCharacterVoiceId)
        );
      } catch (err: any) {
        setErrorMessage(err?.message || 'Failed to load Character Voices.');
      } finally {
        setLoadingVoices(false);
      }
    },
    [buildAuthHeaders, isOwner, pickBestVoiceForLanguage]
  );

  const loadRecentTtsHistory = useCallback(async () => {
    try {
      await ensureSessionInitialized(false);
      const authHeaders = await buildAuthHeaders();
      const hist = await fetchApiJson<{ items: VoiceCloneResult[] }>('/api/clone/history', {
        method: 'GET',
        headers: authHeaders
      });
      const items = mergeUniqueHistoryByJobId(Array.isArray(hist?.items) ? hist.items : []);
      setRecentOutputs((prev) => mergeUniqueHistoryByJobId([...items, ...prev]));
      setResult((prev) => {
        if (prev) return prev;
        return items[0] || null;
      });
    } catch {
      // Ignore transient history fetch errors
    }
  }, [buildAuthHeaders]);

  const handleDeleteHistoryItem = async (jobId: string) => {
    setDeletingHistoryJobId(jobId);
    setErrorMessage(null);
    try {
      const authHeaders = await buildAuthHeaders();
      await fetchApiJson<{ ok: boolean }>(`/api/clone/history/${encodeURIComponent(jobId)}`, {
        method: 'DELETE',
        headers: authHeaders
      });
      setRecentOutputs((prev) => {
        const next = prev.filter((it) => it.jobId !== jobId);
        setResult((curr) => (curr?.jobId === jobId ? next[0] || null : curr));
        return next;
      });
    } catch (err: any) {
      setErrorMessage(err?.message || 'Failed to delete generated audio.');
    } finally {
      setDeletingHistoryJobId(null);
    }
  };

  // Immediately clear private outputs and reload voices/history whenever the authenticated account changes
  useEffect(() => {
    setResult(null);
    setRecentOutputs([]);
    setUsedVoiceSnapshot(null);
    setShowVoiceDetails(false);
    setErrorMessage(null);
    void loadCharacterVoices();
    void loadRecentTtsHistory();
  }, [user?.uid, loadCharacterVoices, loadRecentTtsHistory]);

  // Recover any in-progress TTS job once per signed-in account (without duplicate polling or duplicate history entries)
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        await ensureSessionInitialized(false);
        const authHeaders = await buildAuthHeaders();
        const jobsRes = await fetchApiJson<{
          jobs: Array<{
            jobId: string;
            status: 'running' | 'succeeded' | 'failed' | 'cancelled';
            operation?: {
              stageIndex?: number;
              stageLabel?: string;
              progressPct?: number | null;
              completedUnits?: number;
              totalUnits?: number;
            } | null;
            result?: VoiceCloneResult;
            error?: string;
          }>;
        }>('/api/voice-clone/jobs', {
          method: 'GET',
          headers: authHeaders
        });
        if (cancelled) return;
        const jobs = Array.isArray(jobsRes?.jobs) ? jobsRes.jobs : [];
        const runningTts = jobs.find((j) => j.status === 'running' && j.jobId.startsWith('tts_'));
        if (
          runningTts &&
          !isSubmittingRef.current &&
          activeRecoveryJobIdRef.current !== runningTts.jobId
        ) {
          isSubmittingRef.current = true;
          activeRecoveryJobIdRef.current = runningTts.jobId;
          pollAbortRef.current = false;
          setIsGenerating(true);
          setActiveJobId(runningTts.jobId);
          if (runningTts.operation?.stageLabel) {
            setProgressStageLabel(runningTts.operation.stageLabel);
          }
          if (typeof runningTts.operation?.progressPct === 'number') {
            setProgressPct(runningTts.operation.progressPct);
          }
          if (typeof runningTts.operation?.completedUnits === 'number') {
            setCompletedChunks(runningTts.operation.completedUnits);
          }
          if (typeof runningTts.operation?.totalUnits === 'number') {
            setTotalChunks(runningTts.operation.totalUnits);
          }

          try {
            while (!pollAbortRef.current && !cancelled) {
              await new Promise((r) => window.setTimeout(r, 800));
              if (pollAbortRef.current || cancelled) break;
              const headersForPoll = await buildAuthHeaders();
              const snap = await fetchApiJson<{
                jobId: string;
                status: 'running' | 'succeeded' | 'failed' | 'cancelled';
                operation?: {
                  stageIndex?: number;
                  stageLabel?: string;
                  progressPct?: number | null;
                  completedUnits?: number;
                  totalUnits?: number;
                } | null;
                result?: VoiceCloneResult;
                error?: string;
              }>(`/api/voice-clone/jobs/${encodeURIComponent(runningTts.jobId)}`, {
                method: 'GET',
                headers: headersForPoll
              });
              if (snap.operation) {
                if (snap.operation.stageLabel) setProgressStageLabel(snap.operation.stageLabel);
                if (typeof snap.operation.progressPct === 'number') setProgressPct(snap.operation.progressPct);
                if (typeof snap.operation.completedUnits === 'number') setCompletedChunks(snap.operation.completedUnits);
                if (typeof snap.operation.totalUnits === 'number') setTotalChunks(snap.operation.totalUnits);
              }
              if (snap.status === 'succeeded' && snap.result) {
                setResult(snap.result);
                setRecentOutputs((prev) => mergeUniqueHistoryByJobId([snap.result!, ...prev]));
                setProgressPct(100);
                setProgressStageLabel('Text-to-Speech generation complete.');
                window.setTimeout(() => {
                  resultSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                }, 80);
                break;
              }
              if (snap.status === 'failed' || snap.status === 'cancelled') {
                if (snap.error) setErrorMessage(snap.error);
                break;
              }
            }
          } finally {
            isSubmittingRef.current = false;
            activeRecoveryJobIdRef.current = null;
            setIsGenerating(false);
            setActiveJobId(null);
          }
          return;
        }

        const latestCompletedTts = jobs.find(
          (j) => j.status === 'succeeded' && j.result && j.jobId.startsWith('tts_')
        );
        if (latestCompletedTts?.result) {
          setResult((prev) => prev || latestCompletedTts.result!);
          setRecentOutputs((prev) => mergeUniqueHistoryByJobId([latestCompletedTts.result!, ...prev]));
        }
      } catch {
        // Ignore recovery errors
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [user?.uid, buildAuthHeaders]);

  const compatibleVoicesForLanguage = useMemo(
    () => characterVoices.filter((v) => v.language === selectedLanguage),
    [characterVoices, selectedLanguage]
  );

  const publicCharacterVoices = useMemo(
    () =>
      compatibleVoicesForLanguage.filter(
        (v) => v.visibility === 'PUBLIC_CHARACTER_VOICE' || v.isPublicCharacter
      ),
    [compatibleVoicesForLanguage]
  );

  const myPrivateCharacterVoices = useMemo(
    () =>
      compatibleVoicesForLanguage.filter(
        (v) =>
          v.visibility !== 'PUBLIC_CHARACTER_VOICE' &&
          !v.isPublicCharacter &&
          v.isCallerOwned
      ),
    [compatibleVoicesForLanguage]
  );

  const selectedVoice = useMemo(() => {
    if (compatibleVoicesForLanguage.length === 0) return null;
    return (
      compatibleVoicesForLanguage.find((v) => v.voiceId === selectedVoiceId) ||
      compatibleVoicesForLanguage.find((v) => v.isDefault) ||
      compatibleVoicesForLanguage[0] ||
      null
    );
  }, [compatibleVoicesForLanguage, selectedVoiceId]);

  const handleLanguageChange = (lang: CloningLanguageCode) => {
    setErrorMessage(null);
    setShowVoiceDetails(false);
    setSelectedLanguage(lang);
    selectedLanguageRef.current = lang;

    const langCap = supportedLanguages[lang];
    const compatibleNow = characterVoices.filter((v) => v.language === lang);

    if (compatibleNow.length > 0) {
      const nextVoiceId = pickBestVoiceForLanguage(
        characterVoices,
        lang,
        undefined,
        defaultCharacterVoiceId
      );
      setSelectedVoiceId(nextVoiceId);
    } else {
      setSelectedVoiceId('');
      if (langCap && !langCap.supported) {
        setErrorMessage(
          langCap.unavailableReason ||
            `No compatible voice or TTS engine is currently available for ${lang.toUpperCase()}.`
        );
      }
    }

    // Automatically switch unmodified default sample script to the new target language
    const trimmedCurrent = text.trim();
    if (!trimmedCurrent || ALL_PRESET_TEXTS_SET.has(trimmedCurrent)) {
      const nextPreset = TTS_SAMPLE_PRESETS_BY_LANGUAGE[lang]?.[0]?.text;
      if (nextPreset) {
        setText(nextPreset);
      }
    }

    // Refresh compatible character voices & language availability from the backend
    void loadCharacterVoices(lang);
  };

  const handleSetDefaultCharacterVoice = async (voiceId: string) => {
    if (!canManageDefaultVoice && !isOwner) return;
    setSettingDefaultVoiceId(voiceId);
    setDefaultVoiceBanner(null);
    setErrorMessage(null);
    try {
      const authHeaders = await buildAuthHeaders();
      const res = await fetchApiJson<{
        ok: boolean;
        defaultCharacterVoiceId: string;
        characterVoices: TtsCharacterVoice[];
      }>('/api/tts/default-character-voice', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...authHeaders
        },
        body: JSON.stringify({ voiceId })
      });

      if (Array.isArray(res.characterVoices)) {
        setCharacterVoices(res.characterVoices.filter((v) => v.hasConditioningAudio));
      }
      setDefaultCharacterVoiceId(res.defaultCharacterVoiceId);
      setSelectedVoiceId(res.defaultCharacterVoiceId);
      const updatedVoice = res.characterVoices?.find(
        (v) => v.voiceId === res.defaultCharacterVoiceId
      );
      setDefaultVoiceBanner(
        `Default Character Voice updated to "${updatedVoice?.name || res.defaultCharacterVoiceId}".`
      );
      window.setTimeout(() => setDefaultVoiceBanner(null), 5000);
    } catch (err: any) {
      setErrorMessage(err?.message || 'Failed to update Default Character Voice.');
    } finally {
      setSettingDefaultVoiceId(null);
    }
  };

  const handleToggleAdminVoiceVisibility = async (
    voiceId: string,
    targetAction: 'publish' | 'unpublish'
  ) => {
    if (!canManageDefaultVoice && !isOwner) return;
    setSettingDefaultVoiceId(voiceId);
    setDefaultVoiceBanner(null);
    setErrorMessage(null);
    try {
      const authHeaders = await buildAuthHeaders();
      const res = await fetchApiJson<{
        ok: boolean;
        characterVoices: TtsCharacterVoice[];
        defaultCharacterVoiceId: string;
      }>(`/api/admin/voices/${encodeURIComponent(voiceId)}/${targetAction}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...authHeaders
        }
      });
      if (Array.isArray(res.characterVoices)) {
        setCharacterVoices(res.characterVoices.filter((v) => v.hasConditioningAudio));
      }
      if (res.defaultCharacterVoiceId) {
        setDefaultCharacterVoiceId(res.defaultCharacterVoiceId);
      }
      setDefaultVoiceBanner(
        targetAction === 'publish'
          ? 'Voice published as a Public Character Voice (PUBLIC_CHARACTER_VOICE) for all users.'
          : 'Voice unpublished and moved to Private Voices (PRIVATE_USER_VOICE).'
      );
      window.setTimeout(() => setDefaultVoiceBanner(null), 5000);
    } catch (err: any) {
      setErrorMessage(err?.message || `Failed to ${targetAction} character voice.`);
    } finally {
      setSettingDefaultVoiceId(null);
    }
  };

  const handleInsertEmotionTag = (tagText: string) => {
    const el = textareaRef.current;
    if (!el) {
      setText((prev) => `${prev}${prev.endsWith(' ') || !prev ? '' : ' '}${tagText} `);
      return;
    }
    const start = el.selectionStart ?? text.length;
    const end = el.selectionEnd ?? text.length;
    const before = text.slice(0, start);
    const after = text.slice(end);
    const prefixSpace = before.length > 0 && !/\s$/.test(before) ? ' ' : '';
    const suffixSpace = after.length > 0 && !/^\s/.test(after) ? ' ' : ' ';
    const nextText = `${before}${prefixSpace}${tagText}${suffixSpace}${after}`;
    setText(nextText);
    window.setTimeout(() => {
      el.focus();
      const cursor = (before + prefixSpace + tagText + suffixSpace).length;
      el.setSelectionRange(cursor, cursor);
    }, 10);
  };

  const scriptMetrics = useMemo(() => {
    const rawChars = text.length;
    const parsed = parseEmotionTaggedScript(text);
    const spokenOnly = parsed.spokenText;
    const spokenChars = spokenOnly.length;
    const spokenWords = spokenOnly ? spokenOnly.split(/\s+/).length : 0;
    const chunks = spokenOnly
      ? buildEmotionPreservingChunks(parsed, splitSentencesForPreview, 210)
      : [];
    const normalizedPreview =
      selectedLanguage === 'bn' && spokenOnly
        ? normalizeBengaliForTts(spokenOnly).normalizedText
        : spokenOnly;
    const estimatedSeconds = Math.max(1, Math.round(spokenWords / 2.3));
    return {
      rawChars,
      spokenChars,
      spokenWords,
      chunkCount: Math.max(1, chunks.length),
      normalizedPreview,
      estimatedSeconds
    };
  }, [text, selectedLanguage]);

  const handleCancelGeneration = async () => {
    pollAbortRef.current = true;
    if (activeJobId) {
      try {
        const authHeaders = await buildAuthHeaders();
        await fetchApiJson(`/api/voice-clone/jobs/${encodeURIComponent(activeJobId)}/cancel`, {
          method: 'POST',
          headers: authHeaders
        });
      } catch {
        // Ignore cancel errors
      }
    }
    setIsGenerating(false);
    setActiveJobId(null);
    setProgressStageLabel('Generation cancelled.');
  };

  const handleGenerateSpeech = async () => {
    if (isGenerating || isSubmittingRef.current) return;
    isSubmittingRef.current = true;
    setErrorMessage(null);

    if (!selectedVoice) {
      isSubmittingRef.current = false;
      const langCap = supportedLanguages[selectedLanguage];
      setErrorMessage(
        langCap?.unavailableReason ||
          `No compatible Character Voice or TTS engine is available for ${selectedLanguage.toUpperCase()}.`
      );
      return;
    }

    if (selectedVoice.language !== selectedLanguage) {
      isSubmittingRef.current = false;
      setErrorMessage(
        `Voice/Language Mismatch: "${selectedVoice.name}" supports ${selectedVoice.languageName}, not ${selectedLanguage.toUpperCase()}. Please select a compatible voice.`
      );
      return;
    }

    if (scriptMetrics.spokenChars === 0) {
      isSubmittingRef.current = false;
      setErrorMessage('Please enter spoken text in the selected target language to generate speech.');
      return;
    }

    const scriptCheck = validateSameLanguageText(text, selectedLanguage);
    if (!scriptCheck.isValid) {
      isSubmittingRef.current = false;
      setErrorMessage(
        scriptCheck.errorMessage ||
          `Entered script does not match the selected ${selectedLanguage.toUpperCase()} language.`
      );
      return;
    }

    pollAbortRef.current = false;
    setIsGenerating(true);
    setProgressPct(8);
    setCompletedChunks(0);
    setTotalChunks(scriptMetrics.chunkCount);
    setProgressStageLabel(
      selectedVoice.isBuiltinStudioVoice
        ? `Synthesizing ${selectedVoice.languageName} speech with Studio Voice "${selectedVoice.name}"...`
        : `Conditioning zero-shot TTS engine with Character Voice "${selectedVoice.name}"...`
    );

    const op = startOperation({
      feature: 'voice-cloning',
      title: `Text-to-Speech · ${selectedVoice.name}`,
      stages: [
        selectedLanguage === 'bn'
          ? 'Normalizing Bengali pronunciation & prosody markers'
          : `Validating ${selectedVoice.languageName} script & prosody markers`,
        selectedVoice.isBuiltinStudioVoice
          ? `Generating ${selectedVoice.languageName} neural speech (${selectedVoice.name})`
          : `Conditioning speaker identity (${selectedVoice.name})`,
        'Synthesizing natural speech chunks',
        'Mastering & preparing downloadable audio'
      ],
      initialProgressPct: 10,
      progressSource: 'backend-chunks',
      canCancel: true
    });

    try {
      await ensureSessionInitialized(false);
      const authHeaders = await buildAuthHeaders();

      const clientRequestId =
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? `ttsreq_${crypto.randomUUID().replace(/-/g, '')}`
          : `ttsreq_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

      const launchRes = await fetchApiJson<{
        status?: string;
        jobId?: string;
        result?: VoiceCloneResult;
        characterVoiceUsed?: TtsCharacterVoice;
      }>('/api/tts/generate', {
        method: 'POST',
        operationId: op.operationId,
        headers: {
          'Content-Type': 'application/json',
          ...authHeaders
        },
        body: JSON.stringify({
          characterVoiceId: selectedVoice.voiceId,
          language: selectedLanguage,
          text,
          audioQuality,
          speakingSpeed,
          preservePitchContour: !selectedVoice.isBuiltinStudioVoice,
          preserveSpectralTimbre: !selectedVoice.isBuiltinStudioVoice,
          reuseCompletedChunks: true,
          asyncJob: true,
          clientRequestId
        })
      });

      if (launchRes.characterVoiceUsed) {
        setUsedVoiceSnapshot(launchRes.characterVoiceUsed);
      } else {
        setUsedVoiceSnapshot(selectedVoice);
      }

      if (launchRes.result) {
        setResult(launchRes.result);
        setRecentOutputs((prev) => mergeUniqueHistoryByJobId([launchRes.result!, ...prev]));
        setProgressPct(100);
        setProgressStageLabel('Speech generation completed.');
        completeOperation(op.operationId, 'Text-to-Speech audio ready');
        onActivityComplete?.({
          languageLabel: selectedVoice.languageName,
          downloadUrl: launchRes.result.wavUrl,
          downloadFilename: `voicelab_tts_${selectedVoice.language}_${launchRes.result.jobId}.wav`
        });
        window.setTimeout(() => {
          resultSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }, 80);
        return;
      }

      const jobId = launchRes.jobId;
      if (!jobId) {
        throw new Error('Server did not return a valid TTS generation jobId.');
      }
      setActiveJobId(jobId);

      // Poll async job status until completion
      while (!pollAbortRef.current) {
        await new Promise((r) => window.setTimeout(r, 800));
        if (pollAbortRef.current) break;

        const jobSnap = await fetchApiJson<{
          jobId: string;
          status: 'running' | 'succeeded' | 'failed' | 'cancelled';
          operation?: {
            stageIndex?: number;
            stageLabel?: string;
            progressPct?: number | null;
            completedUnits?: number;
            totalUnits?: number;
          } | null;
          result?: VoiceCloneResult;
          error?: string;
        }>(`/api/voice-clone/jobs/${encodeURIComponent(jobId)}`, {
          method: 'GET',
          headers: authHeaders
        });

        if (jobSnap.operation) {
          if (jobSnap.operation.stageLabel) {
            setProgressStageLabel(jobSnap.operation.stageLabel);
          }
          if (typeof jobSnap.operation.progressPct === 'number') {
            setProgressPct(jobSnap.operation.progressPct);
          }
          if (typeof jobSnap.operation.completedUnits === 'number') {
            setCompletedChunks(jobSnap.operation.completedUnits);
          }
          if (typeof jobSnap.operation.totalUnits === 'number') {
            setTotalChunks(jobSnap.operation.totalUnits);
          }
          updateOperationStage(op.operationId, {
            stageIndex: jobSnap.operation.stageIndex ?? 1,
            stageLabel: jobSnap.operation.stageLabel || 'Synthesizing speech...',
            progressPct: jobSnap.operation.progressPct ?? null,
            progressSource: 'backend-chunks',
            completedUnits: jobSnap.operation.completedUnits,
            totalUnits: jobSnap.operation.totalUnits
          });
        }

        if (jobSnap.status === 'succeeded' && jobSnap.result) {
          setResult(jobSnap.result);
          setRecentOutputs((prev) => mergeUniqueHistoryByJobId([jobSnap.result!, ...prev]));
          setProgressPct(100);
          setProgressStageLabel('Text-to-Speech generation complete.');
          completeOperation(op.operationId, 'Text-to-Speech audio ready');
          onActivityComplete?.({
            languageLabel: selectedVoice.languageName,
            downloadUrl: jobSnap.result.wavUrl,
            downloadFilename: `voicelab_tts_${selectedVoice.language}_${jobSnap.result.jobId}.wav`
          });
          window.setTimeout(() => {
            resultSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
          }, 80);
          break;
        }

        if (jobSnap.status === 'failed' || jobSnap.status === 'cancelled') {
          throw new Error(jobSnap.error || 'Text-to-Speech generation failed.');
        }
      }
    } catch (err: any) {
      const msg = err?.message || 'Text-to-Speech synthesis failed.';
      setErrorMessage(msg);
      failOperation(op.operationId, msg);
    } finally {
      isSubmittingRef.current = false;
      setIsGenerating(false);
      setActiveJobId(null);
    }
  };

  const handleDownloadAudio = async (format: 'wav' | 'mp3') => {
    if (!result) return;
    setDownloadingFormat(format);
    setErrorMessage(null);
    try {
      const url = format === 'mp3' ? result.mp3Url : result.wavUrl;
      const filename = `voicelab_tts_${result.language}_${result.jobId}.${format}`;
      await downloadAuthenticatedAudioBlob(url, filename);
    } catch (err: any) {
      setErrorMessage(err?.message || `Failed to download ${format.toUpperCase()} audio.`);
    } finally {
      setDownloadingFormat(null);
    }
  };

  return (
    <div className="space-y-5">
      {/* Top Workspace Header */}
      <div className="bg-[#12231D] border border-[#19352A] rounded-2xl p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="flex items-start gap-3.5">
          {onNavigateBackToDashboard && (
            <button
              type="button"
              onClick={onNavigateBackToDashboard}
              title="Back to Dashboard"
              className="mt-0.5 p-2 rounded-xl bg-[#0B1512] hover:bg-[#19352A] border border-[#19352A] text-[#A2B5AA] hover:text-[#F4F8F5] transition-colors cursor-pointer shrink-0"
            >
              <ArrowLeft className="w-4 h-4" />
            </button>
          )}
          <div className="w-11 h-11 rounded-2xl bg-[#19352A] border border-[#16A36A]/50 flex items-center justify-center shrink-0">
            <Volume2 className="w-5 h-5 text-[#42D9A0]" />
          </div>
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <h1 className="text-lg sm:text-xl font-bold text-[#F4F8F5] tracking-tight">
                Text to Speech (TTS)
              </h1>
              <span className="px-2.5 py-0.5 rounded-md bg-[#19352A] border border-[#16A36A]/50 text-[11px] font-semibold text-[#42D9A0]">
                Admin Cloned Character Voice · Bengali Priority
              </span>
            </div>
            <p className="text-xs sm:text-sm text-[#A2B5AA] mt-1">
              Generate natural, expressive Bengali speech powered by the Admin&apos;s verified cloned character voice and self-improving Bengali pronunciation engine.
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 self-start sm:self-center shrink-0">
          <button
            type="button"
            onClick={() => void loadCharacterVoices()}
            disabled={loadingVoices}
            className="px-3 py-1.5 rounded-xl bg-[#0B1512] hover:bg-[#19352A] border border-[#19352A] text-xs font-medium text-[#A2B5AA] hover:text-[#F4F8F5] flex items-center gap-1.5 transition-colors cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loadingVoices ? 'animate-spin text-[#42D9A0]' : ''}`} />
            <span>Refresh Voices</span>
          </button>
        </div>
      </div>

      {defaultVoiceBanner && (
        <div className="rounded-2xl bg-[#12231D] border border-[#16A36A] px-4 py-3 flex items-center gap-2.5 text-xs text-[#F4F8F5]">
          <CheckCircle2 className="w-4 h-4 text-[#42D9A0] shrink-0" />
          <span>{defaultVoiceBanner}</span>
        </div>
      )}

      {errorMessage && (
        <div className="rounded-2xl bg-red-950/60 border border-red-700/60 px-4 py-3.5 flex items-start justify-between gap-3 text-xs text-red-200">
          <div className="flex items-start gap-2.5">
            <AlertCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
            <div>
              <div className="font-semibold text-red-100">Speech Generation Notice</div>
              <div className="mt-0.5 leading-relaxed">{errorMessage}</div>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setErrorMessage(null)}
            className="text-red-300 hover:text-white font-semibold shrink-0 cursor-pointer"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Step 1: Character Voice Selector & Language Bar */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
        {/* Character Voice Selector Card (7 cols on desktop) */}
        <section className="lg:col-span-7 bg-[#12231D] border border-[#19352A] rounded-2xl p-4 sm:p-5 space-y-4">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="flex items-center gap-2">
              <Crown className="w-4 h-4 text-[#42D9A0]" />
              <h2 className="text-sm font-bold text-[#F4F8F5] uppercase tracking-wider">
                1. Character Voice Selector
              </h2>
            </div>
            {canManageDefaultVoice || isOwner ? (
              <span className="px-2.5 py-0.5 rounded-md bg-[#19352A] border border-[#16A36A]/50 text-[11px] font-semibold text-[#42D9A0] flex items-center gap-1">
                <Crown className="w-3 h-3" />
                <span>Admin Voice Control Active</span>
              </span>
            ) : (
              <span className="px-2.5 py-0.5 rounded-md bg-[#0B1512] border border-[#19352A] text-[11px] text-[#A2B5AA] flex items-center gap-1">
                <Lock className="w-3 h-3 text-[#42D9A0]" />
                <span>Protected Admin Character Voice</span>
              </span>
            )}
          </div>

          {loadingVoices ? (
            <div className="py-8 flex items-center justify-center gap-2 text-xs text-[#A2B5AA]">
              <Loader2 className="w-4 h-4 animate-spin text-[#42D9A0]" />
              <span>Loading verified Character Voices from vault...</span>
            </div>
          ) : compatibleVoicesForLanguage.length === 0 ? (
            <div className="rounded-xl bg-[#0B1512] border border-amber-700/50 p-4 text-xs text-amber-200 space-y-1.5">
              <div className="font-semibold">
                No Compatible {LANGUAGE_OPTIONS.find((l) => l.code === selectedLanguage)?.englishName} Voices Available
              </div>
              <p className="text-[#A2B5AA]">
                {supportedLanguages[selectedLanguage]?.unavailableReason ||
                  'No compatible Character Voice or TTS engine is available for this language. You can clone a voice in this language or switch to another supported language.'}
              </p>
            </div>
          ) : (
            <div className="space-y-4">
              {/* Group A: Public Character Voices (PUBLIC_CHARACTER_VOICE) */}
              <div className="space-y-2">
                <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-[#42D9A0]">
                  <span>
                    Public Character Voices · {LANGUAGE_OPTIONS.find((l) => l.code === selectedLanguage)?.nativeName} ({publicCharacterVoices.length})
                  </span>
                  <span className="font-mono text-[10px] text-[#A2B5AA]">PUBLIC_CHARACTER_VOICE</span>
                </div>
                {publicCharacterVoices.length === 0 ? (
                  <div className="rounded-xl bg-[#0B1512] border border-[#19352A] p-3 text-xs text-[#A2B5AA]">
                    No published Public Character Voices available for this language.
                  </div>
                ) : (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    {publicCharacterVoices.map((voice) => {
                      const isSelected = selectedVoice?.voiceId === voice.voiceId;
                      const isDefault = voice.voiceId === defaultCharacterVoiceId || voice.isDefault;
                      return (
                        <div
                          key={voice.voiceId}
                          onClick={() => {
                            setSelectedLanguage(voice.language);
                            setSelectedVoiceId(voice.voiceId);
                          }}
                          role="button"
                          tabIndex={0}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              setSelectedLanguage(voice.language);
                              setSelectedVoiceId(voice.voiceId);
                            }
                          }}
                          className={`rounded-xl p-3.5 border transition-all cursor-pointer flex flex-col justify-between gap-3 ${
                            isSelected
                              ? 'bg-[#19352A] border-[#42D9A0] shadow-sm'
                              : 'bg-[#0B1512]/90 border-[#19352A] hover:border-[#16A36A]/60'
                          }`}
                        >
                          <div className="space-y-2">
                            <div className="flex items-start justify-between gap-2">
                              <div className="min-w-0">
                                <div className="flex items-center gap-1.5 flex-wrap">
                                  <span className="text-sm font-bold text-[#F4F8F5] truncate">
                                    {voice.name}
                                  </span>
                                  {isDefault && (
                                    <span className="px-2 py-0.5 rounded bg-[#16A36A] text-[10px] font-bold uppercase text-[#F4F8F5]">
                                      Default
                                    </span>
                                  )}
                                </div>
                                <div className="text-[11px] text-[#A2B5AA] mt-0.5 flex items-center gap-1.5 flex-wrap">
                                  <span>{voice.languageName}</span>
                                  <span>·</span>
                                  {voice.isBuiltinStudioVoice ? (
                                    <span className="font-mono text-[#42D9A0]">
                                      Studio Neural Persona ({voice.prebuiltPersonaName})
                                    </span>
                                  ) : (
                                    <>
                                      <span className="font-mono text-[#42D9A0]">
                                        {voice.fundamentalFreqHz} Hz F0
                                      </span>
                                      <span>·</span>
                                      <span className="font-mono">{voice.referenceDurationSec}s ref</span>
                                    </>
                                  )}
                                </div>
                              </div>
                              <div
                                className={`w-5 h-5 rounded-full border flex items-center justify-center shrink-0 ${
                                  isSelected
                                    ? 'bg-[#16A36A] border-[#42D9A0] text-[#F4F8F5]'
                                    : 'border-[#19352A] bg-[#0B1512]'
                                }`}
                              >
                                {isSelected && <Check className="w-3 h-3" />}
                              </div>
                            </div>

                            <div className="flex items-center gap-1.5 flex-wrap text-[10px]">
                              <span className="px-2 py-0.5 rounded bg-[#0B1512] border border-[#16A36A]/40 text-[#42D9A0] font-medium">
                                {voice.isBuiltinStudioVoice ? 'Studio Language Voice' : 'Public Character Voice'}
                              </span>
                              <span className="px-2 py-0.5 rounded bg-[#0B1512] border border-[#19352A] text-[#A2B5AA] font-mono truncate max-w-full">
                                ID: {voice.voiceId}
                              </span>
                            </div>
                          </div>

                          {(canManageDefaultVoice || isOwner) && voice.isProtectedAdminVoice && (
                            <div className="flex items-center gap-1.5">
                              {!isDefault && (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    void handleSetDefaultCharacterVoice(voice.voiceId);
                                  }}
                                  disabled={settingDefaultVoiceId === voice.voiceId}
                                  className="flex-1 py-1.5 px-2 rounded-lg bg-[#0B1512] hover:bg-[#16A36A] border border-[#16A36A]/50 text-[10px] font-semibold text-[#42D9A0] hover:text-[#F4F8F5] transition-colors flex items-center justify-center gap-1 cursor-pointer"
                                >
                                  <Crown className="w-3 h-3" />
                                  <span>Set Default</span>
                                </button>
                              )}
                              {!isDefault && (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    void handleToggleAdminVoiceVisibility(voice.voiceId, 'unpublish');
                                  }}
                                  disabled={settingDefaultVoiceId === voice.voiceId}
                                  className="py-1.5 px-2 rounded-lg bg-[#0B1512] hover:bg-amber-950/60 border border-[#19352A] hover:border-amber-700/60 text-[10px] font-semibold text-[#A2B5AA] hover:text-amber-200 transition-colors cursor-pointer"
                                >
                                  Unpublish
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Group B: My Private Voices (PRIVATE_USER_VOICE) */}
              <div className="space-y-2 pt-2 border-t border-[#19352A]">
                <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-[#F4F8F5]">
                  <span className="flex items-center gap-1.5">
                    <Lock className="w-3 h-3 text-[#42D9A0]" />
                    <span>My Private Voices ({myPrivateCharacterVoices.length})</span>
                  </span>
                  <span className="font-mono text-[10px] text-[#A2B5AA]">PRIVATE_USER_VOICE · Owner Only</span>
                </div>
                {myPrivateCharacterVoices.length === 0 ? (
                  <div className="rounded-xl bg-[#0B1512]/80 border border-[#19352A] p-3 text-xs text-[#A2B5AA]">
                    {user
                      ? `You have no private cloned voices saved for ${LANGUAGE_OPTIONS.find((l) => l.code === selectedLanguage)?.englishName}. Cloned voices you save in Voice Cloning Studio appear under their matching language.`
                      : 'Sign in with Google to access your private cloned voices.'}
                  </div>
                ) : (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    {myPrivateCharacterVoices.map((voice) => {
                      const isSelected = selectedVoice?.voiceId === voice.voiceId;
                      return (
                        <div
                          key={voice.voiceId}
                          onClick={() => {
                            setSelectedLanguage(voice.language);
                            setSelectedVoiceId(voice.voiceId);
                          }}
                          role="button"
                          tabIndex={0}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              setSelectedLanguage(voice.language);
                              setSelectedVoiceId(voice.voiceId);
                            }
                          }}
                          className={`rounded-xl p-3.5 border transition-all cursor-pointer flex flex-col justify-between gap-3 ${
                            isSelected
                              ? 'bg-[#19352A] border-[#42D9A0] shadow-sm'
                              : 'bg-[#0B1512]/90 border-[#19352A] hover:border-[#16A36A]/60'
                          }`}
                        >
                          <div className="space-y-2">
                            <div className="flex items-start justify-between gap-2">
                              <div className="min-w-0">
                                <div className="flex items-center gap-1.5 flex-wrap">
                                  <span className="text-sm font-bold text-[#F4F8F5] truncate">
                                    {voice.name}
                                  </span>
                                </div>
                                <div className="text-[11px] text-[#A2B5AA] mt-0.5 flex items-center gap-1.5 flex-wrap">
                                  <span>{voice.languageName}</span>
                                  <span>·</span>
                                  <span className="font-mono text-[#42D9A0]">
                                    {voice.fundamentalFreqHz} Hz F0
                                  </span>
                                  <span>·</span>
                                  <span className="font-mono">{voice.referenceDurationSec}s ref</span>
                                </div>
                              </div>
                              <div
                                className={`w-5 h-5 rounded-full border flex items-center justify-center shrink-0 ${
                                  isSelected
                                    ? 'bg-[#16A36A] border-[#42D9A0] text-[#F4F8F5]'
                                    : 'border-[#19352A] bg-[#0B1512]'
                                }`}
                              >
                                {isSelected && <Check className="w-3 h-3" />}
                              </div>
                            </div>

                            <div className="flex items-center gap-1.5 flex-wrap text-[10px]">
                              <span className="px-2 py-0.5 rounded bg-[#0B1512] border border-[#19352A] text-[#F4F8F5] font-medium flex items-center gap-1">
                                <Lock className="w-2.5 h-2.5 text-[#42D9A0]" />
                                <span>My Private Voice</span>
                              </span>
                              <span className="px-2 py-0.5 rounded bg-[#0B1512] border border-[#19352A] text-[#A2B5AA] font-mono truncate max-w-full">
                                ID: {voice.voiceId.slice(0, 18)}...
                              </span>
                            </div>
                          </div>

                          {(canManageDefaultVoice || isOwner) && voice.isProtectedAdminVoice && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                void handleToggleAdminVoiceVisibility(voice.voiceId, 'publish');
                              }}
                              disabled={settingDefaultVoiceId === voice.voiceId}
                              className="w-full py-1.5 px-2.5 rounded-lg bg-[#0B1512] hover:bg-[#16A36A] border border-[#16A36A]/50 text-[10px] font-semibold text-[#42D9A0] hover:text-[#F4F8F5] transition-colors flex items-center justify-center gap-1 cursor-pointer"
                            >
                              <Crown className="w-3 h-3" />
                              <span>Publish as Public Character Voice</span>
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Selected Character Voice Summary + Collapsible Voice Details (Reference audio kept strictly out of main TTS/results) */}
              {selectedVoice && (
                <div className="rounded-xl bg-[#0B1512] border border-[#19352A] p-3.5 space-y-2.5">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                    <div className="space-y-0.5 min-w-0">
                      <div className="text-xs font-semibold text-[#F4F8F5] flex items-center gap-2">
                        <ShieldCheck className="w-4 h-4 text-[#42D9A0] shrink-0" />
                        <span className="truncate">Active Voice: {selectedVoice.name}</span>
                      </div>
                      <div className="text-[11px] text-[#A2B5AA] truncate">
                        {selectedVoice.isBuiltinStudioVoice
                          ? `${selectedVoice.languageName} · ${selectedVoice.conditioningMethod}`
                          : `${selectedVoice.languageName} · Pitch ${selectedVoice.pitchMinHz}–${selectedVoice.pitchMaxHz} Hz · SNR ${selectedVoice.estimatedSnrDb} dB`}
                      </div>
                    </div>
                    <button
                      type="button"
                      aria-expanded={showVoiceDetails}
                      onClick={() => setShowVoiceDetails((prev) => !prev)}
                      className="px-3 py-1.5 rounded-lg bg-[#12231D] hover:bg-[#19352A] border border-[#19352A] text-[11px] font-medium text-[#42D9A0] flex items-center gap-1.5 self-start sm:self-center shrink-0 cursor-pointer"
                    >
                      <span>Voice Details</span>
                      {showVoiceDetails ? (
                        <ChevronUp className="w-3.5 h-3.5" />
                      ) : (
                        <ChevronDown className="w-3.5 h-3.5" />
                      )}
                    </button>
                  </div>

                  {showVoiceDetails && (
                    <div className="pt-2.5 border-t border-[#19352A] space-y-2.5">
                      <div className="text-[11px] text-[#A2B5AA] font-mono break-all">
                        Voice ID: {selectedVoice.voiceId} · Model: {selectedVoice.modelCheckpoint}
                      </div>

                      {selectedVoice.isBuiltinStudioVoice ? (
                        <div className="rounded-lg bg-[#12231D] border border-[#19352A] px-3 py-2 flex items-center gap-2 text-[11px] text-[#A2B5AA]">
                          <ShieldCheck className="w-3.5 h-3.5 text-[#42D9A0] shrink-0" />
                          <span>
                            Built-in {selectedVoice.languageName} Studio Neural Voice ({selectedVoice.prebuiltPersonaName}) — uses native language synthesis with zero unrelated speaker-conditioning files.
                          </span>
                        </div>
                      ) : selectedVoice.canPreviewReferenceAudio &&
                        selectedVoice.previewUrl &&
                        (selectedVoice.isCallerOwned || isOwner) ? (
                        <div className="rounded-lg bg-[#12231D] border border-[#19352A] p-3 space-y-1.5">
                          <div className="flex items-center justify-between gap-2 text-[11px]">
                            <span className="font-semibold text-[#F4F8F5]">
                              Original Reference Audio ({selectedVoice.name})
                            </span>
                            <span className="font-mono text-[#A2B5AA]">
                              {selectedVoice.referenceDurationSec}s · Owner Read-Only
                            </span>
                          </div>
                          <audio
                            key={`ref_details_${selectedVoice.voiceId}`}
                            controls
                            preload="none"
                            controlsList="nodownload"
                            src={buildAuthenticatedMediaUrl(selectedVoice.previewUrl) || undefined}
                            className="w-full h-9 rounded-lg"
                          />
                        </div>
                      ) : (
                        <div className="rounded-lg bg-[#12231D] border border-[#19352A] px-3 py-2 flex items-center gap-2 text-[11px] text-[#A2B5AA]">
                          <Lock className="w-3.5 h-3.5 text-[#42D9A0] shrink-0" />
                          <span>
                            Protected Public Character Voice — Original Reference Audio is private to the voice owner and cannot be played or downloaded.
                          </span>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </section>

        {/* Language & Audio Fidelity Settings (5 cols on desktop) */}
        <section className="lg:col-span-5 bg-[#12231D] border border-[#19352A] rounded-2xl p-4 sm:p-5 flex flex-col justify-between gap-4">
          <div className="space-y-4">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Sliders className="w-4 h-4 text-[#42D9A0]" />
                <h2 className="text-sm font-bold text-[#F4F8F5] uppercase tracking-wider">
                  2. Language &amp; Studio Fidelity
                </h2>
              </div>
              <span className="text-[11px] text-[#42D9A0] font-medium">
                {LANGUAGE_OPTIONS.find((l) => l.code === selectedLanguage)?.englishName} Active
              </span>
            </div>

            {/* Target Speech Language Selector */}
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-[#A2B5AA]">
                Target Speech Language
              </label>
              <div className="grid grid-cols-3 gap-2">
                {LANGUAGE_OPTIONS.map((lang) => {
                  const voiceCount = characterVoices.filter((v) => v.language === lang.code).length;
                  const backendCap = supportedLanguages[lang.code];
                  const isSupported = Boolean(backendCap ? backendCap.supported || voiceCount > 0 : voiceCount > 0 || loadingVoices);
                  const isActive = selectedLanguage === lang.code;
                  return (
                    <button
                      key={lang.code}
                      type="button"
                      onClick={() => handleLanguageChange(lang.code)}
                      aria-pressed={isActive}
                      title={
                        isSupported
                          ? `${lang.englishName} (${voiceCount} voice${voiceCount === 1 ? '' : 's'} ready)`
                          : backendCap?.unavailableReason || `No compatible ${lang.englishName} voice configured`
                      }
                      className={`p-2.5 rounded-xl border text-left transition-all cursor-pointer ${
                        isActive
                          ? 'bg-[#19352A] border-[#42D9A0] text-[#F4F8F5]'
                          : isSupported
                          ? 'bg-[#0B1512] border-[#19352A] hover:border-[#16A36A] text-[#A2B5AA] hover:text-[#F4F8F5]'
                          : 'bg-[#0B1512]/50 border-amber-800/50 text-[#A2B5AA]/70 hover:border-amber-600/70'
                      }`}
                    >
                      <div className="text-xs font-bold">{lang.nativeName}</div>
                      <div className="text-[10px] text-[#A2B5AA]">{lang.englishName}</div>
                      <div className="mt-1 inline-block px-1.5 py-0.5 rounded bg-[#16A36A]/25 text-[9px] font-semibold text-[#42D9A0]">
                        {lang.code === 'bn'
                          ? 'Default'
                          : isSupported
                          ? `${voiceCount || 2} Voices`
                          : 'Setup Req.'}
                      </div>
                    </button>
                  );
                })}
              </div>
              {supportedLanguages[selectedLanguage]?.engineLabel && (
                <div className="text-[11px] text-[#A2B5AA] pt-0.5">
                  Engine: <span className="text-[#42D9A0] font-medium">{supportedLanguages[selectedLanguage]?.engineLabel}</span>
                </div>
              )}
            </div>

            {/* Audio Quality Selector */}
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-[#A2B5AA]">
                Output Mastering &amp; Sample Rate
              </label>
              <div className="grid grid-cols-3 gap-2">
                {(
                  [
                    {
                      id: 'standard',
                      title: 'Standard',
                      desc: '24 kHz Natural'
                    },
                    {
                      id: 'studio',
                      title: 'Studio',
                      desc: '48 kHz Mastered'
                    },
                    {
                      id: 'studio_plus',
                      title: 'Studio Plus',
                      desc: '48 kHz Broadcast'
                    }
                  ] as Array<{ id: VoiceAudioQualityMode; title: string; desc: string }>
                ).map((q) => (
                  <button
                    key={q.id}
                    type="button"
                    onClick={() => setAudioQuality(q.id)}
                    className={`p-2.5 rounded-xl border text-left transition-colors cursor-pointer ${
                      audioQuality === q.id
                        ? 'bg-[#19352A] border-[#42D9A0] text-[#F4F8F5]'
                        : 'bg-[#0B1512] border-[#19352A] hover:border-[#16A36A]/60 text-[#A2B5AA]'
                    }`}
                  >
                    <div className="text-xs font-bold">{q.title}</div>
                    <div className="text-[10px] text-[#A2B5AA] mt-0.5">{q.desc}</div>
                  </button>
                ))}
              </div>
            </div>

            {/* Speaking Speed & Natural Pacing Control */}
            <div className="space-y-2 pt-1">
              <div className="flex items-center justify-between">
                <label className="text-xs font-medium text-[#A2B5AA]">
                  Speaking Speed &amp; Prosody Pacing
                </label>
                <span className="text-xs font-mono font-semibold text-[#42D9A0]">
                  {speakingSpeed.toFixed(2)}x{' '}
                  {Math.abs(speakingSpeed - 1.0) <= 0.02
                    ? '(Natural)'
                    : speakingSpeed < 1.0
                    ? '(Calm / Deliberate)'
                    : '(Brisk / Energetic)'}
                </span>
              </div>
              <div className="grid grid-cols-3 gap-2">
                {(
                  [
                    { speed: 0.88, label: 'Slow · 0.88x', desc: 'Calm Storytelling' },
                    { speed: 1.0, label: 'Natural · 1.00x', desc: 'Original Cadence' },
                    { speed: 1.12, label: 'Fast · 1.12x', desc: 'Dynamic Narration' }
                  ] as const
                ).map((preset) => {
                  const isActive = Math.abs(speakingSpeed - preset.speed) < 0.025;
                  return (
                    <button
                      key={preset.label}
                      type="button"
                      onClick={() => setSpeakingSpeed(preset.speed)}
                      className={`p-2 rounded-xl border text-left transition-colors cursor-pointer ${
                        isActive
                          ? 'bg-[#19352A] border-[#42D9A0] text-[#F4F8F5]'
                          : 'bg-[#0B1512] border-[#19352A] hover:border-[#16A36A]/60 text-[#A2B5AA]'
                      }`}
                    >
                      <div className="text-[11px] font-bold">{preset.label}</div>
                      <div className="text-[10px] text-[#A2B5AA] mt-0.5">{preset.desc}</div>
                    </button>
                  );
                })}
              </div>
              <div className="flex items-center gap-3 pt-0.5">
                <span className="text-[10px] font-mono text-[#A2B5AA]">0.80x</span>
                <input
                  type="range"
                  min={0.8}
                  max={1.25}
                  step={0.02}
                  value={speakingSpeed}
                  onChange={(e) => setSpeakingSpeed(Number(e.target.value))}
                  aria-label="Speaking Speed"
                  className="w-full accent-[#42D9A0] cursor-pointer h-1.5 bg-[#19352A] rounded-lg"
                />
                <span className="text-[10px] font-mono text-[#A2B5AA]">1.25x</span>
              </div>
            </div>
          </div>

          <div className="rounded-xl bg-[#0B1512] border border-[#19352A] p-3 text-[11px] text-[#A2B5AA] space-y-1">
            <div className="font-semibold text-[#F4F8F5] flex items-center gap-1.5">
              <Info className="w-3.5 h-3.5 text-[#42D9A0] shrink-0" />
              <span>Zero-Shot Identity &amp; Pronunciation Lock</span>
            </div>
            <p className="leading-relaxed">
              Every sentence and multi-chunk paragraph is conditioned directly on the selected Character Voice&apos;s 24kHz reference audio while preserving natural pitch contour, breathing pauses, and Bengali কার-ফলা/যুক্তাক্ষর accuracy.
            </p>
          </div>
        </section>
      </div>

      {/* Step 2: Text Input Area, Quick Presets & Prosody Controls */}
      <section className="bg-[#12231D] border border-[#19352A] rounded-2xl p-4 sm:p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-bold text-[#F4F8F5] uppercase tracking-wider">
              3. {LANGUAGE_OPTIONS.find((l) => l.code === selectedLanguage)?.englishName} Script &amp; Expression Input
            </h2>
            <p className="text-xs text-[#A2B5AA] mt-0.5">
              {selectedLanguage === 'bn'
                ? 'Type or paste your Bengali script below. Long scripts are automatically split at natural sentence boundaries with consistent speaker identity.'
                : selectedLanguage === 'hi'
                ? 'Type or paste your Hindi (Devanagari) script below for native Hindi speech synthesis.'
                : 'Type or paste your English script below for studio-grade English speech synthesis.'}
            </p>
          </div>

          {/* 1-Click Sample Script Presets for Active Language */}
          <div className="flex items-center gap-1.5 flex-wrap">
            {(TTS_SAMPLE_PRESETS_BY_LANGUAGE[selectedLanguage] || []).map((preset) => (
              <button
                key={preset.id}
                type="button"
                onClick={() => setText(preset.text)}
                className="px-2.5 py-1.5 rounded-lg bg-[#0B1512] hover:bg-[#19352A] border border-[#19352A] hover:border-[#16A36A] text-[11px] font-medium text-[#F4F8F5] transition-colors cursor-pointer"
              >
                <span className="text-[#42D9A0] font-semibold mr-1">[{preset.badge}]</span>
                <span>{preset.label}</span>
              </button>
            ))}
          </div>
        </div>

        {/* Emotion & Delivery Tag Insertion Bar */}
        <div className="space-y-1.5">
          <div className="text-[11px] text-[#A2B5AA] flex items-center justify-between">
            <span>Insert Natural Expression / Pause Marker (never spoken literally):</span>
            {selectedLanguage === 'bn' && (
              <button
                type="button"
                onClick={() => setShowPhoneticPreview((prev) => !prev)}
                className="text-[#42D9A0] hover:underline font-medium cursor-pointer"
              >
                {showPhoneticPreview ? 'Hide Pronunciation Preview' : 'Show Bengali Pronunciation Preview'}
              </button>
            )}
          </div>
          <div className="flex items-center gap-1.5 overflow-x-auto pb-1">
            {ALL_RECOGNIZED_TAG_LIST.map((item) => (
              <button
                key={item.name}
                type="button"
                onClick={() => handleInsertEmotionTag(item.rawTag)}
                title={item.styleDirective}
                className="px-2.5 py-1 rounded-lg bg-[#0B1512] hover:bg-[#19352A] border border-[#19352A] hover:border-[#16A36A]/60 text-[11px] text-[#F4F8F5] whitespace-nowrap shrink-0 transition-colors cursor-pointer"
              >
                {item.rawTag} · {selectedLanguage === 'bn' ? item.bengaliLabel : item.name}
              </button>
            ))}
          </div>
        </div>

        {/* Large Textarea */}
        <div className="relative">
          <textarea
            ref={textareaRef}
            rows={6}
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder={
              LANGUAGE_OPTIONS.find((l) => l.code === selectedLanguage)?.placeholder ||
              'Enter text to generate speech...'
            }
            className="w-full rounded-xl bg-[#0B1512] border border-[#19352A] focus:border-[#42D9A0] focus:outline-none p-4 text-sm sm:text-base text-[#F4F8F5] placeholder-[#A2B5AA]/50 leading-relaxed resize-y"
          />
        </div>

        {/* Collapsible Bengali Pronunciation Engine Preview */}
        {showPhoneticPreview && selectedLanguage === 'bn' && scriptMetrics.spokenChars > 0 && (
          <div className="rounded-xl bg-[#0B1512] border border-[#16A36A]/40 p-3.5 space-y-1.5">
            <div className="flex items-center justify-between text-[11px]">
              <span className="font-semibold text-[#42D9A0]">
                Bengali Pronunciation Engine Output (v3.4.0-self-qa Context-Aware Normalization):
              </span>
              <span className="font-mono text-[#A2B5AA]">samanyo · asole · rules verified</span>
            </div>
            <p className="text-xs sm:text-sm text-[#F4F8F5] leading-relaxed font-sans">
              {scriptMetrics.normalizedPreview}
            </p>
          </div>
        )}

        {/* Character Count, Word Count, Chunk Counter & Generate Speech Action Bar */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pt-1">
          <div className="flex items-center gap-3 flex-wrap text-xs text-[#A2B5AA] font-mono">
            <span className="px-2.5 py-1 rounded-lg bg-[#0B1512] border border-[#19352A]">
              Characters: <strong className="text-[#F4F8F5]">{scriptMetrics.rawChars}</strong> / 12,000
            </span>
            <span className="px-2.5 py-1 rounded-lg bg-[#0B1512] border border-[#19352A]">
              Words: <strong className="text-[#F4F8F5]">{scriptMetrics.spokenWords}</strong>
            </span>
            <span className="px-2.5 py-1 rounded-lg bg-[#0B1512] border border-[#19352A]">
              Auto-Chunks: <strong className="text-[#42D9A0]">{scriptMetrics.chunkCount}</strong>
            </span>
            <span className="px-2.5 py-1 rounded-lg bg-[#0B1512] border border-[#19352A]">
              Est. Duration: <strong className="text-[#F4F8F5]">~{scriptMetrics.estimatedSeconds}s</strong>
            </span>
          </div>

          <div className="flex items-center gap-2.5">
            {text.length > 0 && !isGenerating && (
              <button
                type="button"
                onClick={() => setText('')}
                className="px-3.5 py-2.5 rounded-xl bg-[#0B1512] hover:bg-[#19352A] border border-[#19352A] text-xs font-medium text-[#A2B5AA] hover:text-[#F4F8F5] transition-colors cursor-pointer"
              >
                Clear
              </button>
            )}

            <button
              type="button"
              onClick={() => void handleGenerateSpeech()}
              disabled={isGenerating || loadingVoices || !selectedVoice || scriptMetrics.spokenChars === 0}
              className="px-6 py-3 rounded-xl bg-[#16A36A] hover:bg-[#16A36A]/90 disabled:opacity-50 text-[#F4F8F5] font-bold text-sm transition-all flex items-center justify-center gap-2 cursor-pointer shadow-md whitespace-nowrap"
            >
              {isGenerating ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  <span>Generating Speech...</span>
                </>
              ) : (
                <>
                  <Sparkles className="w-4 h-4" />
                  <span>Generate Speech</span>
                </>
              )}
            </button>
          </div>
        </div>

        {/* Live Audio Generation Progress Bar */}
        {isGenerating && (
          <div className="rounded-xl bg-[#0B1512] border border-[#16A36A]/60 p-4 space-y-2.5">
            <div className="flex items-center justify-between gap-2 text-xs">
              <div className="flex items-center gap-2 font-semibold text-[#F4F8F5]">
                <Loader2 className="w-4 h-4 text-[#42D9A0] animate-spin shrink-0" />
                <span>{progressStageLabel || 'Synthesizing Bengali speech with Character Voice...'}</span>
              </div>
              <div className="flex items-center gap-3 shrink-0">
                {typeof completedChunks === 'number' && typeof totalChunks === 'number' && totalChunks > 0 && (
                  <span className="font-mono text-[#42D9A0]">
                    Chunk {completedChunks}/{totalChunks}
                  </span>
                )}
                {typeof progressPct === 'number' && (
                  <span className="font-mono font-bold text-[#F4F8F5]">{Math.round(progressPct)}%</span>
                )}
                <button
                  type="button"
                  onClick={() => void handleCancelGeneration()}
                  className="px-2.5 py-1 rounded-lg bg-red-950/70 hover:bg-red-900/80 border border-red-700/50 text-[11px] font-semibold text-red-200 cursor-pointer"
                >
                  Cancel
                </button>
              </div>
            </div>
            <div className="w-full h-2 rounded-full bg-[#12231D] overflow-hidden">
              <div
                className="h-full bg-gradient-to-r from-[#16A36A] to-[#42D9A0] transition-all duration-300"
                style={{ width: `${Math.max(8, Math.min(100, progressPct ?? 18))}%` }}
              />
            </div>
          </div>
        )}
      </section>

      {/* Step 3: ONE Primary Generated Audio Player */}
      {result && (
        <section
          ref={resultSectionRef}
          className="bg-[#12231D] border border-[#42D9A0]/60 rounded-2xl p-4 sm:p-6 space-y-4 shadow-lg"
        >
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-start gap-3 min-w-0">
              <div className="w-10 h-10 rounded-xl bg-[#19352A] border border-[#42D9A0]/50 flex items-center justify-center shrink-0">
                <FileAudio className="w-5 h-5 text-[#42D9A0]" />
              </div>
              <div className="min-w-0 space-y-1">
                <div className="flex items-center gap-2 flex-wrap">
                  <h3 className="text-base sm:text-lg font-bold text-[#F4F8F5]">
                    Generated Speech Ready
                  </h3>
                  <span className="px-2 py-0.5 rounded bg-[#16A36A]/30 border border-[#42D9A0]/40 text-[11px] font-semibold text-[#42D9A0]">
                    {usedVoiceSnapshot?.name || selectedVoice?.name || 'FOYSAL BANGLA'}
                  </span>
                  <span className="px-2 py-0.5 rounded bg-[#0B1512] border border-[#19352A] text-[10px] font-mono text-[#A2B5AA]">
                    ID: {result.jobId}
                  </span>
                </div>
                <p className="text-xs text-[#A2B5AA]">
                  Duration: <strong className="text-[#F4F8F5]">{result.outputDurationSec}s</strong> · Chunks:{' '}
                  <strong className="text-[#F4F8F5]">{result.chunkCount || 1}</strong> · Created:{' '}
                  <span className="text-[#F4F8F5]">{formatTtsCreationTime(result)}</span>
                </p>
                {result.spokenTextPreview && (
                  <p className="text-xs text-[#A2B5AA] line-clamp-2">
                    &ldquo;{result.spokenTextPreview}&rdquo;
                  </p>
                )}
              </div>
            </div>

            {/* Download & SRT Actions */}
            <div className="flex items-center gap-2 flex-wrap shrink-0">
              <button
                type="button"
                onClick={() => void handleDownloadAudio('wav')}
                disabled={downloadingFormat !== null}
                className="px-4 py-2.5 rounded-xl bg-[#16A36A] hover:bg-[#16A36A]/90 text-[#F4F8F5] font-semibold text-xs flex items-center gap-2 cursor-pointer shadow-sm"
              >
                {downloadingFormat === 'wav' ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <Download className="w-4 h-4" />
                )}
                <span>Download WAV</span>
              </button>

              <button
                type="button"
                onClick={() => void handleDownloadAudio('mp3')}
                disabled={downloadingFormat !== null}
                className="px-4 py-2.5 rounded-xl bg-[#19352A] hover:bg-[#16A36A]/40 border border-[#16A36A]/50 text-[#F4F8F5] font-semibold text-xs flex items-center gap-2 cursor-pointer"
              >
                {downloadingFormat === 'mp3' ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <Download className="w-4 h-4 text-[#42D9A0]" />
                )}
                <span>Download MP3</span>
              </button>

              {onSendToSrtEditor && (
                <button
                  type="button"
                  onClick={() => {
                    const segments = buildSrtSegmentsFromVoiceClone(result);
                    onSendToSrtEditor({
                      fileName: `voicelab_tts_${result.language}_${result.jobId}.wav`,
                      audioUrl: result.wavUrl,
                      languageCode: result.language,
                      languageName:
                        usedVoiceSnapshot?.languageName ||
                        selectedVoice?.languageName ||
                        'বাংলা (Bengali)',
                      scriptName:
                        result.language === 'bn'
                          ? 'Bengali (বাংলা)'
                          : result.language === 'hi'
                            ? 'Devanagari'
                            : 'Latin',
                      durationSeconds: result.outputDurationSec,
                      segments
                    });
                  }}
                  className="px-3.5 py-2.5 rounded-xl bg-[#0B1512] hover:bg-[#19352A] border border-[#19352A] text-[#A2B5AA] hover:text-[#F4F8F5] font-medium text-xs flex items-center gap-1.5 cursor-pointer"
                >
                  <Captions className="w-3.5 h-3.5 text-[#42D9A0]" />
                  <span>Generate SRT</span>
                </button>
              )}
            </div>
          </div>

          {/* Single Primary Generated Audio Player */}
          <div className="rounded-xl bg-[#0B1512] border border-[#16A36A]/50 p-4 space-y-2.5">
            <div className="flex items-center justify-between text-xs">
              <span className="font-semibold text-[#42D9A0] flex items-center gap-1.5">
                <Play className="w-3.5 h-3.5 fill-current" />
                <span>Generated Audio Player</span>
              </span>
              <span className="font-mono text-[11px] text-[#A2B5AA]">
                {result.qualityControlReport?.separatedMetrics?.audioSignalQuality?.sampleRateHz || 48000} Hz ·{' '}
                SNR {result.qualityControlReport?.separatedMetrics?.audioSignalQuality?.estimatedSnrDb || '—'} dB
              </span>
            </div>
            {result.wavUrl && (
              <audio
                key={result.jobId}
                ref={primaryAudioRef}
                controls
                preload="metadata"
                src={buildAuthenticatedMediaUrl(result.wavUrl) || undefined}
                className="w-full h-10 rounded-lg"
              />
            )}
          </div>
        </section>
      )}

      {/* Step 4: Recent Generated Audios (Unique Generation IDs, No Duplicate Active Audio Element) */}
      {recentOutputs.length > 0 && (
        <section className="bg-[#12231D] border border-[#19352A] rounded-2xl p-4 sm:p-5 space-y-3.5">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div>
              <h3 className="text-sm font-bold text-[#F4F8F5] uppercase tracking-wider">
                Recent Generated Audios ({recentOutputs.length})
              </h3>
              <p className="text-xs text-[#A2B5AA] mt-0.5">
                Each generation is stored once under its unique ID with private account isolation.
              </p>
            </div>
            <button
              type="button"
              onClick={() => void loadRecentTtsHistory()}
              className="px-2.5 py-1.5 rounded-lg bg-[#0B1512] hover:bg-[#19352A] border border-[#19352A] text-xs text-[#A2B5AA] hover:text-[#F4F8F5] flex items-center gap-1.5 cursor-pointer"
            >
              <RefreshCw className="w-3.5 h-3.5 text-[#42D9A0]" />
              <span>Refresh List</span>
            </button>
          </div>

          <div className="space-y-2.5">
            {recentOutputs.map((item) => {
              const isCurrentInPrimaryPlayer = result?.jobId === item.jobId;
              const previewText = item.spokenTextPreview || 'Generated speech output';
              return (
                <div
                  key={item.jobId}
                  className={`rounded-xl p-3.5 border transition-colors flex flex-col gap-3 ${
                    isCurrentInPrimaryPlayer
                      ? 'bg-[#19352A]/60 border-[#42D9A0]/60'
                      : 'bg-[#0B1512] border-[#19352A]'
                  }`}
                >
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                    <div className="space-y-1 min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="px-2 py-0.5 rounded bg-[#12231D] border border-[#19352A] text-[10px] font-mono text-[#42D9A0]">
                          {item.jobId}
                        </span>
                        <span className="px-2 py-0.5 rounded bg-[#16A36A]/20 text-[10px] font-semibold text-[#42D9A0]">
                          {item.outputDurationSec}s
                        </span>
                        <span className="text-[11px] text-[#A2B5AA] flex items-center gap-1">
                          <Clock className="w-3 h-3 text-[#42D9A0]" />
                          <span>{formatTtsCreationTime(item)}</span>
                        </span>
                        {isCurrentInPrimaryPlayer && (
                          <span className="px-2 py-0.5 rounded bg-[#16A36A] text-[10px] font-bold text-[#F4F8F5]">
                            In Primary Player
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-[#F4F8F5] line-clamp-2 leading-relaxed">
                        {previewText}
                      </p>
                    </div>

                    <div className="flex items-center gap-2 shrink-0 flex-wrap">
                      {isCurrentInPrimaryPlayer ? (
                        <button
                          type="button"
                          onClick={() => {
                            resultSectionRef.current?.scrollIntoView({
                              behavior: 'smooth',
                              block: 'start'
                            });
                            primaryAudioRef.current?.play().catch(() => {});
                          }}
                          className="px-3 py-1.5 rounded-lg bg-[#16A36A] hover:bg-[#16A36A]/90 text-xs font-semibold text-[#F4F8F5] flex items-center gap-1.5 cursor-pointer"
                        >
                          <Play className="w-3.5 h-3.5 fill-current" />
                          <span>Play Above</span>
                        </button>
                      ) : null}

                      <button
                        type="button"
                        disabled={downloadingHistoryJobId === `${item.jobId}_wav`}
                        onClick={async () => {
                          setDownloadingHistoryJobId(`${item.jobId}_wav`);
                          try {
                            await downloadAuthenticatedAudioBlob(
                              item.wavUrl,
                              `voicelab_tts_${item.language}_${item.jobId}.wav`
                            );
                          } catch (err: any) {
                            setErrorMessage(err?.message || 'Failed to download WAV.');
                          } finally {
                            setDownloadingHistoryJobId(null);
                          }
                        }}
                        className="px-3 py-1.5 rounded-lg bg-[#12231D] hover:bg-[#19352A] border border-[#16A36A]/50 text-xs font-semibold text-[#F4F8F5] flex items-center gap-1.5 cursor-pointer"
                      >
                        <Download className="w-3.5 h-3.5 text-[#42D9A0]" />
                        <span>WAV</span>
                      </button>
                      <button
                        type="button"
                        disabled={downloadingHistoryJobId === `${item.jobId}_mp3`}
                        onClick={async () => {
                          setDownloadingHistoryJobId(`${item.jobId}_mp3`);
                          try {
                            await downloadAuthenticatedAudioBlob(
                              item.mp3Url,
                              `voicelab_tts_${item.language}_${item.jobId}.mp3`
                            );
                          } catch (err: any) {
                            setErrorMessage(err?.message || 'Failed to download MP3.');
                          } finally {
                            setDownloadingHistoryJobId(null);
                          }
                        }}
                        className="px-3 py-1.5 rounded-lg bg-[#12231D] hover:bg-[#19352A] border border-[#19352A] text-xs font-semibold text-[#42D9A0] flex items-center gap-1.5 cursor-pointer"
                      >
                        <Download className="w-3.5 h-3.5" />
                        <span>MP3</span>
                      </button>
                      <button
                        type="button"
                        disabled={deletingHistoryJobId === item.jobId}
                        onClick={() => void handleDeleteHistoryItem(item.jobId)}
                        title="Delete generated audio"
                        className="p-1.5 rounded-lg bg-[#12231D] hover:bg-red-950/70 border border-[#19352A] hover:border-red-700/50 text-[#A2B5AA] hover:text-red-300 cursor-pointer disabled:opacity-50"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>

                  {/* Render a playback element ONLY for past history rows not already loaded in the Primary Player */}
                  {!isCurrentInPrimaryPlayer && item.wavUrl && (
                    <audio
                      key={`hist_${item.jobId}`}
                      controls
                      preload="none"
                      src={buildAuthenticatedMediaUrl(item.wavUrl) || undefined}
                      className="w-full h-9 rounded-lg"
                    />
                  )}
                </div>
              );
            })}
          </div>
        </section>
      )}
    </div>
  );
};
