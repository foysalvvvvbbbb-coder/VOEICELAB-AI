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
  Info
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

const BENGALI_TTS_SAMPLE_PRESETS: Array<{
  id: string;
  label: string;
  badge: string;
  text: string;
}> = [
  {
    id: 'pronunciation_core',
    label: 'বাংলা উচ্চারণ পরীক্ষা (সামান্য · আসলে · রুলস)',
    badge: 'Pronunciation QA',
    text: 'আসলে সামান্য কিছু রুলস মেনে চললে বাংলা উচ্চারণ এবং কণ্ঠস্বর একদম স্বাভাবিক, স্পষ্ট ও মানুষের মতো প্রাণবন্ত শোনায়।'
  },
  {
    id: 'storytelling_natural',
    label: 'গল্প ও স্মৃতিচারণ (Natural Storytelling)',
    badge: 'Expressive',
    text: '[calm] একপাশে পানি পড়ত বলে আম্মা রাতে কয়েকবার উঠে বিছানা সরাতেন। [pause] মাঝেমাঝে ঘুম ভেঙে দেখতাম আব্বা আমাদের মশারির নিচের অংশটা যত্ন করে গুঁজে দিচ্ছেন।'
  },
  {
    id: 'long_multi_chunk',
    label: 'দীর্ঘ স্ক্রিপ্ট ও মাল্টি-চাঙ্ক পরীক্ষা (Long Script)',
    badge: 'Multi-Chunk',
    text: '[expressive] আসলে সামান্য চেষ্টা করলেই প্রযুক্তির মাধ্যমে বাংলা ভাষার স্বাভাবিক ছন্দ, যুক্তাক্ষর এবং আবেগ নিখুঁতভাবে ফুটিয়ে তোলা সম্ভব। [pause] আমাদের এই নতুন টেক্সট টু স্পিচ সিস্টেমে অ্যাডমিনের ক্লোন করা আসল কণ্ঠস্বর ব্যবহার করা হয়েছে, যাতে প্রতিটি বাক্যে একই মানুষের স্বাভাবিক উচ্চারণ ও কণ্ঠের গভীরতা বজায় থাকে। [confidently] দীর্ঘ স্ক্রিপ্ট বা বড় গল্পের ক্ষেত্রেও এই কণ্ঠস্বর কোনো রোবটিক ভাব ছাড়াই একদম মানুষের মতো স্পষ্ট ও প্রাণবন্তভাবে কথা বলে।'
  }
];

const LANGUAGE_OPTIONS: Array<{
  code: CloningLanguageCode;
  nativeName: string;
  englishName: string;
  priorityBadge?: string;
}> = [
  {
    code: 'bn',
    nativeName: 'বাংলা',
    englishName: 'Bengali',
    priorityBadge: 'Primary · Native Prosody'
  },
  {
    code: 'hi',
    nativeName: 'हिन्दी',
    englishName: 'Hindi'
  },
  {
    code: 'en',
    nativeName: 'English',
    englishName: 'English'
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

export const TextToSpeechWorkspace: React.FC<TextToSpeechWorkspaceProps> = ({
  onNavigateBackToDashboard,
  onSendToSrtEditor,
  onActivityComplete
}) => {
  const { user, isOwner } = useFirebaseAuth();

  const [characterVoices, setCharacterVoices] = useState<TtsCharacterVoice[]>([]);
  const [defaultCharacterVoiceId, setDefaultCharacterVoiceId] = useState<string>('');
  const [selectedVoiceId, setSelectedVoiceId] = useState<string>('');
  const [canManageDefaultVoice, setCanManageDefaultVoice] = useState<boolean>(false);
  const [loadingVoices, setLoadingVoices] = useState<boolean>(true);
  const [settingDefaultVoiceId, setSettingDefaultVoiceId] = useState<string | null>(null);
  const [defaultVoiceBanner, setDefaultVoiceBanner] = useState<string | null>(null);

  const [selectedLanguage, setSelectedLanguage] = useState<CloningLanguageCode>('bn');
  const [text, setText] = useState<string>(BENGALI_TTS_SAMPLE_PRESETS[0].text);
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

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const resultSectionRef = useRef<HTMLElement | null>(null);
  const pollAbortRef = useRef<boolean>(false);
  const isSubmittingRef = useRef<boolean>(false);

  const buildAuthHeaders = useCallback(async (): Promise<Record<string, string>> => {
    const headers: Record<string, string> = {};
    if (user) {
      const token = await user.getIdToken().catch(() => null);
      if (token) {
        headers.Authorization = `Bearer ${token}`;
      }
    }
    return headers;
  }, [user]);

  const loadCharacterVoices = useCallback(async () => {
    setLoadingVoices(true);
    try {
      await ensureSessionInitialized(false);
      const authHeaders = await buildAuthHeaders();
      const data = await fetchApiJson<{
        characterVoices: TtsCharacterVoice[];
        defaultCharacterVoiceId: string;
        canManageDefaultVoice: boolean;
      }>('/api/tts/character-voices', {
        method: 'GET',
        headers: authHeaders
      });

      const voices = Array.isArray(data.characterVoices)
        ? data.characterVoices.filter((v) => v.hasConditioningAudio)
        : [];
      setCharacterVoices(voices);
      setDefaultCharacterVoiceId(data.defaultCharacterVoiceId || '');
      setCanManageDefaultVoice(Boolean(data.canManageDefaultVoice || isOwner));

      if (voices.length > 0) {
        setSelectedVoiceId((prev) => {
          if (prev && voices.some((v) => v.voiceId === prev)) {
            return prev;
          }
          const defaultMatch = voices.find((v) => v.voiceId === data.defaultCharacterVoiceId);
          return defaultMatch ? defaultMatch.voiceId : voices[0].voiceId;
        });
      }
    } catch (err: any) {
      setErrorMessage(err?.message || 'Failed to load Character Voices.');
    } finally {
      setLoadingVoices(false);
    }
  }, [buildAuthHeaders, isOwner]);

  const loadRecentTtsHistory = useCallback(async () => {
    try {
      await ensureSessionInitialized(false);
      const authHeaders = await buildAuthHeaders();
      const hist = await fetchApiJson<{ items: VoiceCloneResult[] }>('/api/clone/history', {
        method: 'GET',
        headers: authHeaders
      });
      const items = Array.isArray(hist?.items) ? hist.items : [];
      setRecentOutputs(items);
      setResult((prev) => {
        if (prev) return prev;
        const latestTts = items.find((it) => it.jobId?.startsWith('tts_')) || items[0] || null;
        return latestTts;
      });
    } catch {
      // Ignore transient history fetch errors
    }
  }, [buildAuthHeaders]);

  // Immediately clear private outputs and reload voices/history whenever the authenticated account changes
  useEffect(() => {
    setResult(null);
    setRecentOutputs([]);
    setUsedVoiceSnapshot(null);
    setErrorMessage(null);
    void loadCharacterVoices();
    void loadRecentTtsHistory();
  }, [user?.uid, loadCharacterVoices, loadRecentTtsHistory]);

  // Recover any in-progress or recently completed TTS job when returning to the TTS tab or refreshing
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
        if (runningTts && !isSubmittingRef.current) {
          isSubmittingRef.current = true;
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

          while (!pollAbortRef.current && !cancelled) {
            await new Promise((r) => window.setTimeout(r, 800));
            if (pollAbortRef.current || cancelled) break;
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
              headers: authHeaders
            });
            if (snap.operation) {
              if (snap.operation.stageLabel) setProgressStageLabel(snap.operation.stageLabel);
              if (typeof snap.operation.progressPct === 'number') setProgressPct(snap.operation.progressPct);
              if (typeof snap.operation.completedUnits === 'number') setCompletedChunks(snap.operation.completedUnits);
              if (typeof snap.operation.totalUnits === 'number') setTotalChunks(snap.operation.totalUnits);
            }
            if (snap.status === 'succeeded' && snap.result) {
              setResult(snap.result);
              setRecentOutputs((prev) => [
                snap.result!,
                ...prev.filter((item) => item.jobId !== snap.result!.jobId)
              ]);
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
          isSubmittingRef.current = false;
          setIsGenerating(false);
          setActiveJobId(null);
          return;
        }

        const latestCompletedTts = jobs.find(
          (j) => j.status === 'succeeded' && j.result && j.jobId.startsWith('tts_')
        );
        if (latestCompletedTts?.result) {
          setResult((prev) => prev || latestCompletedTts.result!);
          setRecentOutputs((prev) => {
            const exists = prev.some((it) => it.jobId === latestCompletedTts.result!.jobId);
            return exists ? prev : [latestCompletedTts.result!, ...prev];
          });
        }
      } catch {
        // Ignore recovery errors
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [buildAuthHeaders]);

  const publicCharacterVoices = useMemo(
    () =>
      characterVoices.filter(
        (v) => v.visibility === 'PUBLIC_CHARACTER_VOICE' || v.isPublicCharacter
      ),
    [characterVoices]
  );

  const myPrivateCharacterVoices = useMemo(
    () =>
      characterVoices.filter(
        (v) =>
          v.visibility !== 'PUBLIC_CHARACTER_VOICE' &&
          !v.isPublicCharacter &&
          v.isCallerOwned
      ),
    [characterVoices]
  );

  const selectedVoice = useMemo(
    () =>
      characterVoices.find((v) => v.voiceId === selectedVoiceId) ||
      characterVoices.find((v) => v.isDefault) ||
      characterVoices[0] ||
      null,
    [characterVoices, selectedVoiceId]
  );

  // Keep selectedLanguage aligned with the selected Character Voice
  useEffect(() => {
    if (selectedVoice && selectedVoice.language !== selectedLanguage) {
      setSelectedLanguage(selectedVoice.language);
    }
  }, [selectedVoice, selectedLanguage]);

  const handleLanguageChange = (lang: CloningLanguageCode) => {
    setSelectedLanguage(lang);
    const matchingVoice =
      characterVoices.find((v) => v.language === lang && v.isDefault) ||
      characterVoices.find((v) => v.language === lang);
    if (matchingVoice) {
      setSelectedVoiceId(matchingVoice.voiceId);
    }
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
      setErrorMessage(
        'No connected Character Voice is available. Please verify the Admin cloned voice in the voice vault.'
      );
      return;
    }

    if (scriptMetrics.spokenChars === 0) {
      isSubmittingRef.current = false;
      setErrorMessage('অনুগ্রহ করে বাংলা বা নির্বাচিত ভাষায় টেক্সট লিখুন (Please enter text to generate speech).');
      return;
    }

    pollAbortRef.current = false;
    setIsGenerating(true);
    setProgressPct(8);
    setCompletedChunks(0);
    setTotalChunks(scriptMetrics.chunkCount);
    setProgressStageLabel(
      `Conditioning zero-shot TTS engine with Character Voice "${selectedVoice.name}"...`
    );

    const op = startOperation({
      feature: 'voice-cloning',
      title: `Text-to-Speech · ${selectedVoice.name}`,
      stages: [
        'Normalizing Bengali pronunciation & prosody markers',
        `Conditioning speaker identity (${selectedVoice.name})`,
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
          language: selectedVoice.language,
          text,
          audioQuality,
          speakingSpeed,
          preservePitchContour: true,
          preserveSpectralTimbre: true,
          reuseCompletedChunks: true,
          asyncJob: true
        })
      });

      if (launchRes.characterVoiceUsed) {
        setUsedVoiceSnapshot(launchRes.characterVoiceUsed);
      } else {
        setUsedVoiceSnapshot(selectedVoice);
      }

      if (launchRes.result) {
        setResult(launchRes.result);
        setRecentOutputs((prev) => [
          launchRes.result!,
          ...prev.filter((item) => item.jobId !== launchRes.result!.jobId)
        ]);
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
        setIsGenerating(false);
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
          setRecentOutputs((prev) => [
            jobSnap.result!,
            ...prev.filter((item) => item.jobId !== jobSnap.result!.jobId)
          ]);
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
          void loadCharacterVoices();
          void loadRecentTtsHistory();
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
          ) : characterVoices.length === 0 ? (
            <div className="rounded-xl bg-[#0B1512] border border-amber-700/50 p-4 text-xs text-amber-200 space-y-1">
              <div className="font-semibold">No Connected Character Voices Found</div>
              <p className="text-[#A2B5AA]">
                Only cloned voices with verified speaker-conditioning audio on disk are shown here.
              </p>
            </div>
          ) : (
            <div className="space-y-4">
              {/* Group A: Public Character Voices (PUBLIC_CHARACTER_VOICE) */}
              <div className="space-y-2">
                <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-[#42D9A0]">
                  <span>Public Character Voices ({publicCharacterVoices.length})</span>
                  <span className="font-mono text-[10px] text-[#A2B5AA]">PUBLIC_CHARACTER_VOICE</span>
                </div>
                {publicCharacterVoices.length === 0 ? (
                  <div className="rounded-xl bg-[#0B1512] border border-[#19352A] p-3 text-xs text-[#A2B5AA]">
                    No published Public Character Voices available.
                  </div>
                ) : (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    {publicCharacterVoices.map((voice) => {
                      const isSelected = selectedVoice?.voiceId === voice.voiceId;
                      const isDefault = voice.voiceId === defaultCharacterVoiceId || voice.isDefault;
                      return (
                        <div
                          key={voice.voiceId}
                          onClick={() => setSelectedVoiceId(voice.voiceId)}
                          role="button"
                          tabIndex={0}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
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
                              <span className="px-2 py-0.5 rounded bg-[#0B1512] border border-[#16A36A]/40 text-[#42D9A0] font-medium">
                                Public Character Voice
                              </span>
                              <span className="px-2 py-0.5 rounded bg-[#0B1512] border border-[#19352A] text-[#A2B5AA] font-mono truncate max-w-full">
                                ID: {voice.voiceId.slice(0, 18)}...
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
                      ? 'You have no private cloned voices yet. Cloned voices you save in Voice Cloning Studio appear here privately for your account only.'
                      : 'Sign in with Google to access your private cloned voices.'}
                  </div>
                ) : (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    {myPrivateCharacterVoices.map((voice) => {
                      const isSelected = selectedVoice?.voiceId === voice.voiceId;
                      return (
                        <div
                          key={voice.voiceId}
                          onClick={() => setSelectedVoiceId(voice.voiceId)}
                          role="button"
                          tabIndex={0}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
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

              {/* Active Character Voice Conditioning Telemetry & Reference Preview Player */}
              {selectedVoice && (
                <div className="rounded-xl bg-[#0B1512] border border-[#19352A] p-3.5 space-y-3">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                    <div className="space-y-0.5">
                      <div className="text-xs font-semibold text-[#F4F8F5] flex items-center gap-2">
                        <ShieldCheck className="w-4 h-4 text-[#42D9A0] shrink-0" />
                        <span>Connected Reference Speaker: {selectedVoice.name}</span>
                      </div>
                      <div className="text-[11px] text-[#A2B5AA]">
                        Engine: <span className="text-[#F4F8F5] font-mono">{selectedVoice.modelCheckpoint}</span>
                      </div>
                    </div>
                    <div className="text-[11px] font-mono text-[#42D9A0] bg-[#12231D] border border-[#19352A] px-2.5 py-1 rounded-lg">
                      Pitch {selectedVoice.pitchMinHz}–{selectedVoice.pitchMaxHz} Hz · SNR {selectedVoice.estimatedSnrDb} dB
                    </div>
                  </div>

                  {/* Reference Voice Audio Sample Player (Strictly restricted to Voice Owner / Admin; hidden for public users on PUBLIC_CHARACTER_VOICE) */}
                  {selectedVoice.canPreviewReferenceAudio && selectedVoice.previewUrl ? (
                    <div className="space-y-1">
                      <div className="text-[11px] text-[#A2B5AA] flex items-center justify-between">
                        <span>Reference Speaker Audio Sample (10.0s 24kHz Conditioning Prompt):</span>
                        <span className="font-mono text-[10px] text-[#42D9A0]">
                          SHA256: {selectedVoice.speakerConditioningSha256.slice(0, 12)}
                        </span>
                      </div>
                      <audio
                        key={selectedVoice.voiceId}
                        controls
                        preload="metadata"
                        src={buildAuthenticatedMediaUrl(selectedVoice.previewUrl) || undefined}
                        className="w-full h-9 rounded-lg"
                      />
                    </div>
                  ) : (
                    <div className="rounded-lg bg-[#12231D] border border-[#19352A] px-3 py-2 flex items-center justify-between gap-2 text-[11px] text-[#A2B5AA]">
                      <div className="flex items-center gap-2">
                        <Lock className="w-3.5 h-3.5 text-[#42D9A0] shrink-0" />
                        <span>
                          Protected Public Character Voice · Original reference audio &amp; speaker-conditioning files are private and cannot be downloaded.
                        </span>
                      </div>
                      <span className="font-mono text-[10px] text-[#42D9A0] shrink-0">
                        SHA256: {selectedVoice.speakerConditioningSha256.slice(0, 12)}
                      </span>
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
              <span className="text-[11px] text-[#42D9A0] font-medium">Bengali Prioritized</span>
            </div>

            {/* Language Selector prioritizing Bengali */}
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-[#A2B5AA]">
                Target Speech Language
              </label>
              <div className="grid grid-cols-3 gap-2">
                {LANGUAGE_OPTIONS.map((lang) => {
                  const hasVoiceForLang = characterVoices.some((v) => v.language === lang.code);
                  const isActive = selectedLanguage === lang.code;
                  return (
                    <button
                      key={lang.code}
                      type="button"
                      onClick={() => handleLanguageChange(lang.code)}
                      disabled={!hasVoiceForLang}
                      className={`p-2.5 rounded-xl border text-left transition-all cursor-pointer ${
                        isActive
                          ? 'bg-[#19352A] border-[#42D9A0] text-[#F4F8F5]'
                          : hasVoiceForLang
                          ? 'bg-[#0B1512] border-[#19352A] hover:border-[#16A36A] text-[#A2B5AA]'
                          : 'bg-[#0B1512]/40 border-[#19352A]/50 text-[#A2B5AA]/40 cursor-not-allowed'
                      }`}
                    >
                      <div className="text-xs font-bold">{lang.nativeName}</div>
                      <div className="text-[10px] text-[#A2B5AA]">{lang.englishName}</div>
                      {lang.code === 'bn' && (
                        <div className="mt-1 inline-block px-1.5 py-0.5 rounded bg-[#16A36A]/30 text-[9px] font-semibold text-[#42D9A0]">
                          Default
                        </div>
                      )}
                    </button>
                  );
                })}
              </div>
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

      {/* Step 2: Text Input Area, Quick Presets & Bengali Prosody Controls */}
      <section className="bg-[#12231D] border border-[#19352A] rounded-2xl p-4 sm:p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-bold text-[#F4F8F5] uppercase tracking-wider">
              3. Bengali Script &amp; Expression Input
            </h2>
            <p className="text-xs text-[#A2B5AA] mt-0.5">
              Type or paste your Bengali script below. Long scripts are automatically split at natural sentence boundaries with consistent speaker identity.
            </p>
          </div>

          {/* 1-Click Sample Script Presets */}
          <div className="flex items-center gap-1.5 flex-wrap">
            {BENGALI_TTS_SAMPLE_PRESETS.map((preset) => (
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

        {/* Bengali Emotion & Delivery Tag Insertion Bar */}
        <div className="space-y-1.5">
          <div className="text-[11px] text-[#A2B5AA] flex items-center justify-between">
            <span>Insert Natural Expression / Pause Marker (spoken never literally):</span>
            <button
              type="button"
              onClick={() => setShowPhoneticPreview((prev) => !prev)}
              className="text-[#42D9A0] hover:underline font-medium cursor-pointer"
            >
              {showPhoneticPreview ? 'Hide Pronunciation Preview' : 'Show Bengali Pronunciation Preview'}
            </button>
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
                {item.rawTag} · {item.bengaliLabel}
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
            placeholder="এখানে বাংলা টেক্সট লিখুন... যেমন: আসলে সামান্য কিছু রুলস মেনে চললে বাংলা উচ্চারণ একদম স্বাভাবিক ও স্পষ্ট শোনায়।"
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

      {/* Step 3: Generated Speech Playback, Comparison & Download Section */}
      {result && (
        <section
          ref={resultSectionRef}
          className="bg-[#12231D] border border-[#42D9A0]/60 rounded-2xl p-4 sm:p-6 space-y-5 shadow-lg"
        >
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-start gap-3">
              <div className="w-10 h-10 rounded-xl bg-[#19352A] border border-[#42D9A0]/50 flex items-center justify-center shrink-0">
                <FileAudio className="w-5 h-5 text-[#42D9A0]" />
              </div>
              <div>
                <div className="flex items-center gap-2 flex-wrap">
                  <h3 className="text-base sm:text-lg font-bold text-[#F4F8F5]">
                    Generated Character Speech Ready (তৈরি হওয়া অডিও)
                  </h3>
                  <span className="px-2 py-0.5 rounded bg-[#16A36A]/30 border border-[#42D9A0]/40 text-[11px] font-semibold text-[#42D9A0]">
                    {usedVoiceSnapshot?.name || selectedVoice?.name || 'FOYSAL BANGLA'}
                  </span>
                </div>
                <p className="text-xs text-[#A2B5AA] mt-0.5">
                  Duration: <strong className="text-[#F4F8F5]">{result.outputDurationSec}s</strong> · Chunks:{' '}
                  <strong className="text-[#F4F8F5]">{result.chunkCount || 1}</strong> · Model:{' '}
                  <span className="font-mono text-[#42D9A0]">{result.routedModelUsed}</span>
                </p>
              </div>
            </div>

            {/* Download Buttons */}
            <div className="flex items-center gap-2 flex-wrap">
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

          {/* Side-by-Side Audio Players: Generated TTS vs Admin Reference Voice */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="rounded-xl bg-[#0B1512] border border-[#16A36A]/50 p-3.5 space-y-2">
              <div className="flex items-center justify-between text-xs">
                <span className="font-semibold text-[#42D9A0] flex items-center gap-1.5">
                  <Play className="w-3.5 h-3.5 fill-current" />
                  <span>Generated Text-to-Speech Output</span>
                </span>
                <span className="font-mono text-[11px] text-[#A2B5AA]">
                  {result.qualityControlReport?.separatedMetrics?.audioSignalQuality?.sampleRateHz || 48000} Hz
                </span>
              </div>
              {result.wavUrl && (
                <audio
                  key={result.wavUrl}
                  controls
                  src={buildAuthenticatedMediaUrl(result.wavUrl) || undefined}
                  className="w-full h-10 rounded-lg"
                />
              )}
            </div>

            {(usedVoiceSnapshot || selectedVoice) && (
              <div className="rounded-xl bg-[#0B1512] border border-[#19352A] p-3.5 space-y-2">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-semibold text-[#F4F8F5]">
                    Original Reference Voice ({(usedVoiceSnapshot || selectedVoice)?.name})
                  </span>
                  <span className="font-mono text-[11px] text-[#42D9A0]">
                    F0 {(usedVoiceSnapshot || selectedVoice)?.fundamentalFreqHz} Hz
                  </span>
                </div>
                {(usedVoiceSnapshot || selectedVoice)?.canPreviewReferenceAudio &&
                (usedVoiceSnapshot || selectedVoice)?.previewUrl ? (
                  <audio
                    key={(usedVoiceSnapshot || selectedVoice)?.previewUrl}
                    controls
                    preload="metadata"
                    src={
                      buildAuthenticatedMediaUrl((usedVoiceSnapshot || selectedVoice)!.previewUrl) ||
                      undefined
                    }
                    className="w-full h-10 rounded-lg"
                  />
                ) : (
                  <div className="rounded-lg bg-[#12231D] border border-[#19352A] px-3 py-2.5 flex items-center gap-2 text-[11px] text-[#A2B5AA]">
                    <Lock className="w-3.5 h-3.5 text-[#42D9A0] shrink-0" />
                    <span>
                      Protected Public Character Voice — raw reference &amp; conditioning audio are
                      private to the voice owner.
                    </span>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Acoustic & Pronunciation Telemetry Strip */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
            <div className="rounded-xl bg-[#0B1512] border border-[#19352A] p-3">
              <div className="text-[11px] text-[#A2B5AA]">Reference vs Output Pitch</div>
              <div className="font-mono font-bold text-[#F4F8F5] mt-0.5">
                {result.acousticTransferMetrics?.referencePitchHz} Hz →{' '}
                <span className="text-[#42D9A0]">
                  {result.acousticTransferMetrics?.synthesizedPitchHz} Hz
                </span>
              </div>
            </div>
            <div className="rounded-xl bg-[#0B1512] border border-[#19352A] p-3">
              <div className="text-[11px] text-[#A2B5AA]">Spectral Timbre Match (16-D)</div>
              <div className="font-mono font-bold text-[#42D9A0] mt-0.5">
                {Math.round(
                  (result.qualityControlReport?.separatedMetrics?.spectralFeatureSimilarity
                    ?.cosineSimilarity16D || 0.94) * 100
                )}
                % Cosine
              </div>
            </div>
            <div className="rounded-xl bg-[#0B1512] border border-[#19352A] p-3">
              <div className="text-[11px] text-[#A2B5AA]">Signal Quality &amp; Clipping</div>
              <div className="font-mono font-bold text-[#F4F8F5] mt-0.5">
                SNR {result.qualityControlReport?.separatedMetrics?.audioSignalQuality?.estimatedSnrDb} dB ·{' '}
                {result.qualityControlReport?.separatedMetrics?.audioSignalQuality?.clippedSamplesCount || 0} clips
              </div>
            </div>
            <div className="rounded-xl bg-[#0B1512] border border-[#19352A] p-3">
              <div className="text-[11px] text-[#A2B5AA]">Speaker Prompt Hash</div>
              <div className="font-mono font-bold text-[#42D9A0] mt-0.5 truncate">
                {(result.speakerPromptSha256 || usedVoiceSnapshot?.promptConditioningSha256 || '').slice(0, 16)}
              </div>
            </div>
          </div>

          {/* Pipeline Speed & Stage-by-Stage Timing Breakdown */}
          {result.timingBreakdownMs && (
            <div className="rounded-xl bg-[#0B1512] border border-[#19352A] p-3.5 space-y-2">
              <div className="flex items-center justify-between text-xs flex-wrap gap-2">
                <span className="font-semibold text-[#F4F8F5]">
                  TTS Pipeline Latency Breakdown
                </span>
                <span className="font-mono text-[11px] text-[#42D9A0]">
                  Total: {(result.timingBreakdownMs.totalMs / 1000).toFixed(2)}s · RTF {result.timingBreakdownMs.realtimeFactor}x
                </span>
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 text-xs font-mono">
                <div className="rounded-lg bg-[#12231D] border border-[#19352A] px-2.5 py-2">
                  <div className="text-[10px] text-[#A2B5AA] font-sans">Preprocess &amp; Prompt Cache</div>
                  <div className="text-[#42D9A0] font-bold mt-0.5">
                    {result.timingBreakdownMs.preprocessingMs + result.timingBreakdownMs.promptPrepMs} ms
                  </div>
                </div>
                <div className="rounded-lg bg-[#12231D] border border-[#19352A] px-2.5 py-2">
                  <div className="text-[10px] text-[#A2B5AA] font-sans">Model Inference Time</div>
                  <div className="text-[#F4F8F5] font-bold mt-0.5">
                    {(result.timingBreakdownMs.modelInferenceMs / 1000).toFixed(2)}s
                  </div>
                </div>
                <div className="rounded-lg bg-[#12231D] border border-[#19352A] px-2.5 py-2">
                  <div className="text-[10px] text-[#A2B5AA] font-sans">In-Memory WAV Merge</div>
                  <div className="text-[#42D9A0] font-bold mt-0.5">
                    {result.timingBreakdownMs.chunkConcatMs} ms
                  </div>
                </div>
                <div className="rounded-lg bg-[#12231D] border border-[#19352A] px-2.5 py-2">
                  <div className="text-[10px] text-[#A2B5AA] font-sans">Fused 48kHz Studio Master</div>
                  <div className="text-[#42D9A0] font-bold mt-0.5">
                    {result.timingBreakdownMs.postProcessingMs} ms
                  </div>
                </div>
              </div>
            </div>
          )}
        </section>
      )}

      {/* Step 4: Persistent Recent Generated Audio History (Survives Tab Switches & Page Reloads) */}
      {recentOutputs.length > 0 && (
        <section className="bg-[#12231D] border border-[#19352A] rounded-2xl p-4 sm:p-5 space-y-3.5">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div>
              <h3 className="text-sm font-bold text-[#F4F8F5] uppercase tracking-wider">
                Recent Generated Audios · সাম্প্রতিক তৈরি করা অডিও ({recentOutputs.length})
              </h3>
              <p className="text-xs text-[#A2B5AA] mt-0.5">
                আপনার তৈরি করা অডিওগুলো এখানে সংরক্ষিত থাকে। যেকোনো সময় প্লে অথবা WAV/MP3 ডাউনলোড করতে পারবেন।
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
            {recentOutputs.map((item, idx) => {
              const isCurrent = result?.jobId === item.jobId;
              const previewText =
                item.spokenTextPreview || 'বাংলা টেক্সট টু স্পিচ অডিও';
              return (
                <div
                  key={item.jobId}
                  className={`rounded-xl p-3.5 border transition-colors flex flex-col gap-3 ${
                    isCurrent
                      ? 'bg-[#19352A]/80 border-[#42D9A0]'
                      : 'bg-[#0B1512] border-[#19352A]'
                  }`}
                >
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                    <div className="space-y-1 min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="px-2 py-0.5 rounded bg-[#16A36A]/30 border border-[#42D9A0]/40 text-[10px] font-bold text-[#42D9A0]">
                          #{idx + 1} · {item.outputDurationSec}s
                        </span>
                        <span className="text-xs font-mono text-[#A2B5AA]">
                          {item.chunkCount || 1} chunk{(item.chunkCount || 1) > 1 ? 's' : ''}
                        </span>
                        {isCurrent && (
                          <span className="px-2 py-0.5 rounded bg-[#16A36A] text-[10px] font-bold text-[#F4F8F5]">
                            Active Player
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-[#F4F8F5] line-clamp-2 leading-relaxed">
                        {previewText}
                      </p>
                    </div>

                    <div className="flex items-center gap-2 shrink-0 flex-wrap">
                      {!isCurrent && (
                        <button
                          type="button"
                          onClick={() => {
                            setResult(item);
                            window.setTimeout(() => {
                              resultSectionRef.current?.scrollIntoView({
                                behavior: 'smooth',
                                block: 'start'
                              });
                            }, 50);
                          }}
                          className="px-3 py-1.5 rounded-lg bg-[#19352A] hover:bg-[#16A36A] text-xs font-semibold text-[#F4F8F5] cursor-pointer"
                        >
                          Open in Main Player
                        </button>
                      )}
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
                        className="px-3 py-1.5 rounded-lg bg-[#16A36A] hover:bg-[#16A36A]/90 text-xs font-semibold text-[#F4F8F5] flex items-center gap-1.5 cursor-pointer"
                      >
                        <Download className="w-3.5 h-3.5" />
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
                        className="px-3 py-1.5 rounded-lg bg-[#12231D] hover:bg-[#19352A] border border-[#16A36A]/50 text-xs font-semibold text-[#42D9A0] flex items-center gap-1.5 cursor-pointer"
                      >
                        <Download className="w-3.5 h-3.5" />
                        <span>MP3</span>
                      </button>
                    </div>
                  </div>

                  {item.wavUrl && (
                    <audio
                      controls
                      preload="metadata"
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
